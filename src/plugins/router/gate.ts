/** Outlet work in a branch that may be paused or end. */

import { type CommitSlot, commitWhenActive, type HeldCommit } from "../../core/rendering/heldCommit";
import { type HeldCheck, untracked } from "../../reactivity/track";
import { NOOP } from "./utils";

/**
 * Async work an outlet does on behalf of the branch holding it, gated on that
 * branch's lifecycle (see `captureFrozen`): `until()` resolves `true` once the
 * branch is active, `false` once it ended or the outlet was torn down
 * (`close`). Driven by the runtime's resume / end notifications — no polling.
 */
export interface PauseGate {
  /** The branch is paused or ended: gated work must not run now. */
  held(): boolean;
  until(): Promise<boolean>;
  /** The error an instantiation cancelled by this gate rejects with. */
  cancellation(): DOMException;
  close(): void;
  /** Run `fn` as the branch's structural owner (see `HeldCheck.run`). */
  run<T>(fn: () => T): T;
  /** The branch's lifecycle. */
  frozen: HeldCheck;
  /** Whether `close()` was called. */
  closed(): boolean;
  /** Call `fn` on `close()`, unless the returned function was called first. */
  onClose(fn: () => void): () => void;
  /**
   * Call `fn` when the outlet's current pass is superseded (`next()`) or the
   * gate closes, unless the returned function was called first.
   */
  onNext(fn: () => void): () => void;
  /** A new pass started: what waits on the previous one is abandoned. */
  next(): void;
}

// Errors that cancel a gated instantiation, so outlets can tell them from a
// component failure by identity.
export const cancellations = new WeakSet<object>();

export function pauseGate(frozen: HeldCheck): PauseGate {
  let closed = false;
  const pending = new Set<() => void>();
  const passes = new Set<() => void>();
  // Untracked: what it runs is teardown (the abandoned instance's lifecycle
  // and what it registered), and the outlet's update calls it. A signal a
  // teardown reads is no dependency of the update; tracked, its change re-ran
  // the update and restarted the page that took over.
  const next = () =>
    untracked(() => {
      const abandoned = [...passes];
      passes.clear();
      for (const fn of abandoned) fn();
    });
  return {
    held: () => closed || frozen(),
    until: () => {
      if (closed) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const settle = (active: boolean) => {
          pending.delete(cancel);
          resolve(active && !closed);
        };
        let drop: () => void = NOOP;
        const cancel = () => {
          drop();
          settle(false);
        };
        pending.add(cancel);
        // Last: a branch that has already ended answers at once.
        drop = frozen.wait(
          () => settle(true),
          () => settle(false),
        );
      });
    },
    cancellation: () => {
      const error = new DOMException("Route instantiation cancelled: its branch was released", "AbortError");
      cancellations.add(error);
      return error;
    },
    close: () => {
      closed = true;
      for (const cancel of [...pending]) cancel();
      next();
    },
    run: frozen.run,
    frozen,
    closed: () => closed,
    onClose: (fn) => {
      pending.add(fn);
      return () => {
        pending.delete(fn);
      };
    },
    onNext: (fn) => {
      passes.add(fn);
      return () => {
        passes.delete(fn);
      };
    },
    next,
  };
}

/** The promise callbacks of one `unlessClosed()`, or `null` once it is over. */
interface Waiting<T> {
  to: { resolve: (value: T) => void; reject: (error: unknown) => void } | null;
}

/**
 * `work`, or the gate's cancellation as soon as the gate closes. A lazy module
 * is shared and may never load, so it must not hold an outlet that is gone.
 */
export function unlessClosed<T>(work: Promise<T>, gate: PauseGate | null | undefined): Promise<T> {
  if (!gate) return work;
  if (gate.closed()) {
    // Starting the work may be what closed the gate. If it fails, nobody is left
    // to tell, but the failure must not be reported as unhandled.
    work.catch(NOOP);
    return Promise.reject(gate.cancellation());
  }
  return new Promise<T>((resolve, reject) => {
    const cell: Waiting<T> = { to: null };
    const untrack = gate.onClose(() => {
      cell.to = null;
      reject(gate.cancellation());
    });
    cell.to = {
      resolve: (value) => {
        untrack();
        resolve(value);
      },
      reject: (error) => {
        untrack();
        reject(error);
      },
    };
    passOn(work, cell);
  });
}

/** On its own, so that all `work` keeps is `cell`. */
function passOn<T>(work: Promise<T>, cell: Waiting<T>): void {
  work.then(
    (value) => cell.to?.resolve(value),
    (error) => cell.to?.reject(error),
  );
}

/**
 * Run `fn` once the branch is active, never if it ends. Every resume
 * notification is checked again when it arrives: the branch may have paused
 * again in between, and then the wait goes on.
 */
export function whenActive(gate: PauseGate, fn: () => unknown): void {
  if (!gate.held()) fn();
  else
    void gate.until().then((active) => {
      if (active) whenActive(gate, fn);
    });
}

/**
 * `commitWhenActive` (see core/rendering/heldCommit.ts) for an outlet's pass:
 * the result is inserted once the branch is active, the pass still `owned`,
 * the result caught up and the outgoing content torn down — everything
 * checked again after each step that runs application code. The gate closing
 * (the outlet torn down) discards it at any point before the insertion.
 * Resolves once it was inserted or discarded; rejects with what `insert` or
 * `discard` threw.
 *
 * A resume (or end) notification is looked at one microtask after it is
 * delivered, as every other continuation of an outlet's pass is (they await
 * `gate.until()`): work queued in the turn the branch resumed — pausing it
 * again, say — is seen by then.
 */
export function commitPass(
  gate: PauseGate,
  c: Omit<HeldCommit, "held" | "owned"> & { owned: () => boolean },
): Promise<void> {
  const frozen = gate.frozen;
  const held: HeldCommit["held"] = {
    state: frozen.state,
    wait: (onActive, onEnd) => {
      let live = true;
      const later = (fn: () => void) => () => {
        void Promise.resolve().then(() => {
          if (live) fn();
        });
      };
      const drop = frozen.wait(later(onActive), later(onEnd));
      return () => {
        live = false;
        drop();
      };
    },
  };
  return new Promise<void>((resolve, reject) => {
    const slot: CommitSlot = { cancel: NOOP };
    const untrack = gate.onClose(() => slot.cancel());
    const settle = (fn: () => void) => () => {
      untrack();
      try {
        fn();
        resolve();
      } catch (error) {
        reject(error);
      }
    };
    commitWhenActive(slot, {
      held,
      node: c.node,
      owned: () => !gate.closed() && c.owned(),
      teardown: c.teardown,
      insert: settle(c.insert),
      discard: settle(c.discard),
    });
  });
}
