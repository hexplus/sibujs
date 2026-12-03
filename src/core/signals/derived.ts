import type { ReactiveSignal } from "../../reactivity/signal";
import {
  cleanup,
  isTrackingSuspended,
  recordDependency,
  retrack,
  settleComputedInputs,
  track,
} from "../../reactivity/track";
import { globalSingleton } from "../../utils/globalSingleton";
import { devAssert } from "../dev";
import { emitDevtools } from "../devtoolsHook";
import type { Accessor } from "./signal";

// ---------- Bounded recursion: the evaluation trampoline --------------------
//
// Before a computed recomputes, `settleComputedInputs` settles the inputs it
// read last time without recursion (see track-core.ts). What that walk cannot
// see is an input the getter reaches for the first time: a branch it did not
// take on its previous run. Reading such an input while it is dirty recomputes
// it inside the getter, and a chain whose every link switches branch at once
// nests one recomputation per link.
//
// So recomputations count their nesting. Below MAX_EVAL_DEPTH nothing changes.
// A read of a dirty computed at that depth does not recompute it: it records
// the computed as the target and throws the private `token`. Every recompute
// on the way out leaves its computed dirty and rethrows, up to the OUTERMOST
// validation (depth 0), which runs a trampoline: it recomputes the target
// (again starting at depth 0), then retries the computed that was interrupted,
// which now finds the target clean. An interrupted getter therefore runs again,
// but only in a chain nested deeper than MAX_EVAL_DEPTH; shallower graphs never
// see a retry.
//
// A getter that catches the token (a `try`/`catch` around a read) would
// return a value computed without the input it needed: a recompute that ends
// while a target is pending discards its result and rethrows the token.
//
// Shared between runtime copies, so a token thrown by one copy's accessor is
// recognized by another copy's validation.
const evalState = globalSingleton(Symbol.for("sibujs.derivedEval.v1"), () => ({
  depth: 0,
  target: null as DerivedState | null,
  token: Object.freeze({ sibujsDerivedSuspend: true }) as object,
}));

/**
 * Nested recomputations allowed before a read defers to the trampoline. Each
 * level costs a handful of JS frames (accessor, validation, retrack, getter),
 * so 200 levels stay far below every engine's stack limit even when the
 * outermost read itself happens deep in application code.
 */
const MAX_EVAL_DEPTH = 200;

/** Fields of a computed's state object used across computeds. */
interface DerivedState {
  _d: boolean;
  _e: boolean;
  _q: boolean;
  _x: boolean;
  _p: boolean;
  _attempt: (inputsSettled?: boolean) => void;
}

/**
 * Recompute `first` from depth 0, settling whatever its getter (or the getters
 * it nests) defers. Throws only an error the trampoline itself raises.
 */
function settleRoot(first: DerivedState): void {
  try {
    first._attempt();
    return;
  } catch (err) {
    if (err !== evalState.token) throw err;
  }
  // A computed on this stack is waiting for the one above it. `_q` marks it, so
  // that reading it again before it settles reports a circular dependency, as
  // reading a computed in the middle of its own recomputation does.
  const stack: DerivedState[] = [first];
  first._q = true;
  let steps = 0;
  try {
    for (;;) {
      const target = evalState.target;
      evalState.target = null;
      if (target !== null) {
        target._q = true;
        stack.push(target);
      }
      // Pop what is settled (or can no longer be: disposed, failed) and retry
      // the newest computed still dirty.
      let top = stack[stack.length - 1];
      while (!(top._d && !top._x && !top._p)) {
        top._q = false;
        stack.pop();
        if (stack.length === 0) return;
        top = stack[stack.length - 1];
      }
      // Each retry either settles `top` or defers to a computed it needs, so
      // the stack makes progress; a getter that keeps re-dirtying its own
      // inputs does not, and is stopped here instead of looping forever.
      if (++steps > 10_000_000) {
        throw new Error("[SibuJS] derived evaluation did not settle: a getter keeps invalidating its own inputs.");
      }
      top._q = false;
      try {
        top._attempt();
      } catch (err) {
        if (err !== evalState.token) throw err;
        top._q = true;
      }
    }
  } finally {
    for (const s of stack) s._q = false;
    evalState.target = null;
  }
}

/**
 * Settle a dirty computed: `this` is its state object. Shared by every
 * computed and called as a method (`cs._validate()`), including by the
 * scheduler, which holds the state object rather than the accessor (see
 * `depsChanged` in track-core).
 *
 * The outermost validation (no recomputation in progress) owns the trampoline;
 * a nested one is a plain attempt, whose token travels up to it.
 */
function validateDerived(this: DerivedState): void {
  // A disposed computed must not recompute: `retrack` would re-link the very
  // source edges `dispose()` released. A failure still waiting for its reader
  // must not be overwritten by a retry that nobody has asked for yet.
  if (!this._d || this._x || this._p) return;
  if (evalState.depth === 0) settleRoot(this);
  else this._attempt();
}

/** A dirty read too deep for another nested recomputation: defer it to the trampoline. */
function defer(cs: DerivedState): never {
  evalState.target = cs;
  throw evalState.token;
}

/**
 * The state object of one computed. Every field is assigned here, in one order,
 * so all computeds share one object shape from the start; the reactive core
 * adds nothing later.
 *
 * A constructor, not an object literal: V8 counts how many objects from one
 * literal survive, and once most do (deriveds usually live long) it allocates
 * them all in the old generation, which made creating a derived almost twice as
 * slow. Objects from a constructor always start in the young one.
 */
function ComputedState(this: any, getter: () => unknown): void {
  this._v = undefined;
  this._d = false;
  // Becomes true once the getter has produced at least one value. Used to
  // gate the custom-`equals` short-circuit: comparing against
  // `_v !== undefined` wrongly disabled `equals` whenever the previous value
  // was a legitimate `undefined`, causing spurious version bumps and
  // downstream notifications.
  this._init = false;
  // A live recompute threw; see `_f` in track-core's SignalWithList.
  this._f = false;
  this._g = getter;
  // Monotonic version counter, bumped only when re-evaluation produces a
  // value different from the previous (Object.is comparison).
  this.__v = 0;
  // Read from outside by the input walk (track-core) and the trampoline:
  // `_e` while the getter runs, `_q` while an interrupted recompute waits on
  // the trampoline's stack, `_x` once disposed (inert), `_p` while a failure
  // waits for its reader.
  this._e = false;
  this._q = false;
  this._x = false;
  this._p = false;
  this._sub = undefined;
  this._attempt = undefined;
  this._validate = validateDerived;
  this.__name = undefined;
  // Owned by the reactive core (see SignalWithList in track-core).
  this.subsHead = null;
  this.subsTail = null;
  this.__sc = 0;
  this.__activeNode = null;
}

/**
 * derived creates a derived reactive signal whose value updates when dependencies change.
 *
 * Uses lazy pull-based evaluation with a single dirty flag:
 * - When a dependency changes, the computed is marked dirty (no re-evaluation).
 * - Dirtiness propagates downstream via propagateDirty.
 * - The getter only re-evaluates when actually read (pull-based).
 * - On re-evaluation, dependencies are re-tracked via retrack() so that
 *   derived-of-derived chains propagate correctly without paying the full
 *   Set-delete + re-add cost of track()'s cleanup phase.
 *
 * STABILIZATION — why a dirty flag is enough:
 *
 * A dirty computed does NOT imply a changed value. Downstream effects are
 * enqueued by `propagateDirty` at write time, before this computed has had a
 * chance to recompute and compare. Rather than adding a three-color
 * (CLEAN/CHECK/DIRTY) propagation pass — which an earlier revision measured as
 * a regression on every benchmark, because the extra state has nothing to skip
 * when values genuinely change — the engine settles the question lazily at
 * DRAIN time: `cs._validate` recomputes a dirty computed and `cs.__v` is bumped
 * ONLY when the new value differs under this computed's comparator. The
 * scheduler compares that version against what each subscriber last observed
 * and suppresses the run when nothing changed (see `depsChanged` in
 * ../../reactivity/track-core.ts).
 *
 * That keeps the cheap boolean dirty flag AND makes `equals` actually stop
 * propagation, with recomputation still fully lazy: `_validate` only ever runs
 * when an effect is genuinely about to observe the value.
 *
 * OWNERSHIP IS EXPLICIT: a derived subscribes to its sources when it is
 * created and stays subscribed until `dispose()` is called. Nothing disposes
 * it for you: not the component that created it, not the row or branch it was
 * created in, not removing or disposing its nodes. A derived created for
 * something short-lived (one per row, per branch, per component instance) must
 * be tied to that lifetime when it is created, with
 * `onCleanup(flag.dispose, rowNode)` or `lifecycleScope().register(...)`;
 * otherwise its sources keep it, and everything its getter closes over, alive.
 * An app-wide derived needs no owner. A disposed accessor is inert: it keeps
 * returning the last value it settled, never recomputes, never re-subscribes,
 * and never wakes downstream readers. Disposal is idempotent.
 *
 * DEPTH: reading the end of a fully invalidated chain does not recurse once per
 * link, so chain depth is bounded by memory, not by the JS stack. See
 * `settleComputedInputs` in reactivity/track-core.ts and the trampoline at the
 * top of this file.
 *
 * ERRORS — a recomputation that throws is thrown to the next reader, in that
 * reader's context: a binding reports it with its node (so the nearest
 * `ErrorBoundary` can claim it), an effect reports it, a direct caller can catch
 * it, and a derived reading another derived passes it on. A live derived stays
 * dirty and recomputes on the following read; a derived that disposed itself
 * during the failing run returns its frozen value afterwards.
 *
 * @returns An accessor for the computed value. It recomputes lazily on read
 * after any dependency changes, and carries `dispose()` to release its source
 * subscriptions.
 */
export function derived<T>(
  getter: () => T,
  options?: {
    name?: string;
    /** Custom equality — when the recomputed value equals the previous,
     *  downstream subscribers are not notified. Defaults to `Object.is`. */
    equals?: (a: T, b: T) => boolean;
  },
): DerivedAccessor<T> {
  devAssert(typeof getter === "function", "derived: argument must be a getter function.");
  const debugName = options?.name;
  const equals = options?.equals;
  const cs: any = new (ComputedState as any)(getter);

  // The exception from the last failed recomputation, kept until one reader
  // takes it. See `attempt` for why it cannot be thrown on the spot.
  let pendingError: { error: unknown } | undefined;

  const markDirty = (): void => {
    // Inert once disposed: nothing may make a released computed dirty again.
    if (cs._d || cs._x) return;
    cs._d = true;
  };
  (markDirty as any)._c = 1;
  (markDirty as any)._sig = cs;
  cs._sub = markDirty;

  // Recompute body, allocated ONCE per derived (not per recompute). Hoisting it
  // out of the getter avoids a closure allocation on every propagation — the
  // dominant overhead in deep-chain / high-fanout recompute workloads. On entry
  // to a recompute `cs._d` is always true; this sets it false only after the
  // getter succeeds, so a throwing getter simply leaves the computed dirty (it
  // will retry) without any extra `threw` bookkeeping.
  //
  // Stack depth: dirty MARKING is iterative (see propagateDirty in track.ts),
  // and so is settling the inputs a recompute read last time (see
  // settleComputedInputs in track-core.ts). Inputs a getter reaches for the
  // first time can still nest recomputations; the trampoline above bounds that
  // nesting at MAX_EVAL_DEPTH.
  const recompute = (): void => {
    const next = getter();
    // A deeper read deferred to the trampoline and this getter caught the
    // token: `next` was computed without the input it needed.
    if (evalState.target !== null) throw evalState.token;
    cs._v = equals && cs._init ? (equals(cs._v, next) ? cs._v : next) : next;
    cs._d = false;
    cs._init = true;
  };

  // Initial evaluation — sets up dependencies. A throwing first run never
  // returns the accessor, so nothing could ever call `dispose()`: release the
  // edges it recorded before the throw, or its sources keep `markDirty` — and
  // through it this whole computed — alive for as long as they live.
  try {
    track(() => {
      const first = getter();
      if (evalState.target !== null) throw evalState.token;
      cs._v = first;
      cs._d = false;
      cs._init = true;
    }, markDirty);
  } catch (err) {
    cs._x = true;
    cleanup(markDirty);
    throw err;
  }

  // DevTools: emit computed:create
  const hook = (globalThis as any).__SIBU_DEVTOOLS_GLOBAL_HOOK__;

  // One recomputation of a dirty computed: settle its inputs, recompute, then
  // bump `__v` ONLY if the result differs from the previous value. `recompute`
  // already applies the custom comparator by keeping the OLD reference when
  // `equals` says they match, so the `Object.is` here covers both the default
  // and custom-`equals` cases.
  //
  // Throws only the trampoline's token, leaving the computed dirty for the
  // retry; every other failure is kept for the next reader.
  const attempt = (inputsSettled?: boolean): void => {
    // Before this getter runs (and before `_e` is set, so the walk may settle
    // anything but this computed), recompute the dirty inputs it read last time
    // without recursion. The walk itself passes `true`: it has just done that.
    // (Skipped without a call when every input is a plain signal, the common
    // leaf case: nothing there can be dirty.)
    if (inputsSettled !== true && (markDirty as { _hasComputedDep?: boolean })._hasComputedDep === true) {
      settleComputedInputs(markDirty);
    }
    const oldValue = cs._v;
    cs._e = true;
    evalState.depth++;
    try {
      retrack(recompute, markDirty);
      if (!Object.is(oldValue, cs._v)) cs.__v++;
    } catch (err) {
      // Interrupted, not failed: the outermost validation retries it.
      if (err === evalState.token) throw err;
      // The failure is kept for the NEXT reader, which takes it exactly once,
      // instead of being thrown from here.
      //
      // Thrown from here, it is lost whenever the caller is the scheduler's
      // validation step, which swallows it expecting the subscriber's own read
      // to throw again. That expectation fails whenever the retry cannot
      // reproduce the error: a computed that disposed itself returns its frozen
      // value, and a computed downstream of one recomputes against that frozen
      // value and succeeds. Reporting it from here instead would bypass the
      // reader's error handling — a binding reports with its node, which is
      // what lets the nearest ErrorBoundary claim it — and a direct caller
      // could no longer catch it.
      //
      // Every failed validation keeps its error, not only a self-disposing one,
      // so a failure travels up a derived chain: the downstream computed's
      // recomputation reads this one, receives the error, fails, and keeps it
      // in turn, until a binding, effect or direct caller reads it.
      //
      // Bumping the version marks the value as changed, so the scheduler runs
      // the subscriber it was validating for. A live computed stays dirty and
      // recomputes on the read after the one that takes the error; a disposed
      // one is marked dirty only so readers check for the pending error.
      pendingError = { error: err };
      cs._p = true;
      cs.__v++;
      if (cs._x) cs._d = true;
      else cs._f = true;
    } finally {
      evalState.depth--;
      cs._e = false;
      // The getter may have disposed this computed mid-run. `dispose()` already
      // released the edges that existed at that moment, but any source read
      // AFTER the call was linked by this very retrack — and its stale-dep pass
      // only prunes edges that were not re-read, so those survive it. Release
      // them now that the run is over, so a disposed computed holds no edges.
      if (cs._x) cleanup(markDirty);
    }
    // A getter that disposed this computed has already emitted
    // `computed:destroy`; an update after it would describe a node DevTools no
    // longer tracks.
    if (hook && !cs._x && !Object.is(oldValue, cs._v)) {
      emitDevtools(hook, "computed:update", { signal: cs, oldValue, newValue: cs._v });
    }
  };
  cs._attempt = attempt;

  // Hand the pending failure to exactly one reader. A disposed computed is
  // clean again afterwards and keeps returning its frozen value; a live one
  // stays dirty, so the next read retries.
  const throwPending = (): never => {
    const { error } = pendingError as { error: unknown };
    pendingError = undefined;
    cs._p = false;
    if (cs._x) cs._d = false;
    throw error;
  };

  function computedGetter(): T {
    if (cs._e || cs._q) {
      throw new Error(
        `[SibuJS] Circular dependency detected in derived${debugName ? ` "${debugName}"` : ""}. ` +
          "A derived signal cannot read itself (directly or through a chain).",
      );
    }

    // The dirty test is inlined at both call sites rather than living inside
    // `validate()`. Reading a CLEAN computed is the hottest operation in the
    // engine — a diamond or wide fan-in reads its computeds many times per
    // update — and folding the check into the callee turned every one of those
    // reads into a function call that immediately returned. Inline, the clean
    // path is a single boolean load again.
    if (isTrackingSuspended() || cs._x) {
      if (cs._d) {
        if (evalState.depth >= MAX_EVAL_DEPTH && !cs._x && !cs._p) defer(cs);
        cs._validate();
        if (pendingError !== undefined) throwPending();
      }
      return cs._v;
    }

    // Settle BEFORE recording the edge. `recordDependency` stamps the edge with
    // `cs.__v`, and that stamp must describe the value we are about to return —
    // stamping a pre-recompute version would make the reader look permanently
    // stale and re-run it on every unrelated upstream write.
    if (cs._d) {
      if (evalState.depth >= MAX_EVAL_DEPTH && !cs._p) {
        // Record the edge first, as below: the interrupted reader is retried,
        // but until then it must stay subscribed to this computed.
        recordDependency(cs as ReactiveSignal);
        defer(cs);
      }
      cs._validate();
      if (pendingError !== undefined) {
        // Record the edge BEFORE delivering the error. A reader that catches it
        // (a binding, `bindBoolAttr`) otherwise ends its run without having
        // re-read this computed, and `retrack`'s stale-dependency pass prunes
        // the edge — the reader never runs again when the sources recover.
        recordDependency(cs as ReactiveSignal);
        throwPending();
      }
    }
    recordDependency(cs as ReactiveSignal);
    return cs._v;
  }

  // Tag getter for devtools introspection
  if (debugName) {
    (computedGetter as unknown as Record<string, unknown>).__name = debugName;
    cs.__name = debugName;
  }
  (computedGetter as unknown as Record<string, unknown>).__signal = cs;

  (computedGetter as DerivedAccessor<T>).dispose = () => {
    if (cs._x) return;
    cs._x = true;
    // Clearing the dirty flag keeps the drain's stabilization check from
    // treating this computed as pending, and `cleanup` unlinks every source
    // edge so the sources stop retaining it. When called from inside this
    // computed's own recomputation, `attempt()` runs `cleanup` once more after
    // the run, for edges the rest of the getter records.
    //
    // A failure still waiting for its reader keeps the flag set: readers only
    // look for a pending error on a dirty computed, so clearing it here would
    // make that error unreachable. `throwPending` clears it once delivered.
    cs._d = pendingError !== undefined;
    cleanup(markDirty);
    // Read the hook NOW, not the one captured at creation: DevTools may have
    // been attached (or detached) since, and its node inventory retains this
    // computed until it hears about the disposal.
    const h = (globalThis as any).__SIBU_DEVTOOLS_GLOBAL_HOOK__;
    if (h) {
      try {
        h.emit("computed:destroy", { signal: cs, getter: computedGetter });
      } catch {
        /* devtools hook errors should not break user teardown */
      }
    }
  };

  if (hook) emitDevtools(hook, "computed:create", { signal: cs, name: debugName, getter: computedGetter });

  return computedGetter as DerivedAccessor<T>;
}

/** Accessor returned by {@link derived}: read it like any getter, release it with `dispose()`. */
export type DerivedAccessor<T> = Accessor<T> & {
  /** Release every source subscription. The accessor then returns its last settled value. Idempotent. */
  dispose: () => void;
};
