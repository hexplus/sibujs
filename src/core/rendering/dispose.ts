import { globalSingleton } from "../../utils/globalSingleton";
import { DEV, devWarn } from "../dev";
import { reportError } from "../errors";
import { collectCreated } from "./adoptScope";
import { isHydrating } from "./hydrationHooks";

// ---------------------------------------------------------------------------
// The disposer registry, shared by every copy of this module on the page: the
// published entry points are bundled separately (each CommonJS entry point
// carries its own copy), and a bundler can load a copy twice. A node a router
// outlet registered its teardown on must still be torn down when a core
// directive disposes it. So the state lives in one first-copy-wins object
// (see `globalSingleton`), the way the reactive runtime is shared (see
// reactivity/track.ts) — which also drives the render-transaction captures
// below, from whichever copy runs it. Bump the key's version only on an
// incompatible change to its shape; copies of the same version always share
// it.
// ---------------------------------------------------------------------------

interface DisposerState {
  /** Each node's registered teardowns. */
  disposers: WeakMap<Node, Array<() => void>>;
  /** Open render-transaction captures, innermost last (see `withDisposerRollback`). */
  captures: (DisposerCapture | null)[];
  /** Dev only: registered teardowns not run yet (see `checkLeaks`). */
  bindings: { count: number };
}

const state = globalSingleton<DisposerState>(Symbol.for("sibujs.disposers.v1"), () => ({
  disposers: new WeakMap(),
  captures: [],
  bindings: { count: 0 },
}));

const elementDisposers = state.disposers;

/**
 * Safety ceiling on the **total number of teardowns a single drain may execute**.
 *
 * A cleanup registering another cleanup is legitimate — a parent teardown
 * releasing a child, a lifecycle hook re-arming — so a drain keeps going until
 * the queue is stable, and ordinary finite chains of practical depth complete.
 *
 * The ceiling counts total teardown executions, not iterations over the queue.
 * Capping iterations abandons finite work purely for crossing the boundary,
 * which is indistinguishable from a leak; capping total work distinguishes
 * ordinary reentrant chains from typical runaway behaviour far better.
 *
 * It is nonetheless an **absolute work bound**, not a recursion detector. It
 * primarily protects against cleanup production that does not terminate — most
 * often recursive self-registration — but an exceptionally large *finite* chain
 * needing more than this many executions reaches it just the same. Either way
 * the condition is reported rather than silently swallowed, so bounded
 * protection never passes as completed cleanup — see {@link reportDrainRunaway}.
 */
export const MAX_DRAIN_TEARDOWNS = 10_000;

/**
 * Report a cleanup queue that did not stabilise within {@link MAX_DRAIN_TEARDOWNS}.
 *
 * Uses the existing console-based lifecycle convention; deliberately not a new
 * public error API. Reported unconditionally (not dev-gated) because it means
 * the framework stopped doing teardown work it was asked to do.
 */
export function reportDrainRunaway(label: string, executed: number, remaining: number): void {
  if (typeof console === "undefined") return;
  console.error(
    `[SibuJS ${label}] runaway cleanup: stopped after running ${executed} teardowns with ${remaining} still queued. ` +
      "Cleanup production did not stabilize before the teardown safety ceiling was reached — the remaining work was NOT run.",
    { executed, remaining },
  );
}

// Dev-mode only: track active bindings to detect orphans.
const bindings = state.bindings;

/**
 * One open render transaction's registration record. Frames are identities, not
 * just arrays: a subscriber created inside a transaction keeps a reference to
 * its frame, so its later re-runs register into that transaction (and are rolled
 * back with it) while everything else stays out. A closed frame accepts nothing.
 *
 * @internal
 */
export interface DisposerCapture {
  entries: [Node, () => void][];
  closed: boolean;
  /**
   * Set when a transaction SUCCEEDS inside another: its registrations were
   * handed to the enclosing one, so a subscriber it created keeps registering
   * there. Absent after a rollback (that transaction owns nothing any more) and
   * at the outermost level (later re-runs are captured by nobody).
   */
  forwardTo?: DisposerCapture;
  /**
   * One set per {@link createdDuring} call this frame is part of: the nodes
   * that held no teardown when one was registered on them during that call.
   * Weak, since a subscriber keeps its frame for its whole life.
   */
  firsts?: WeakSet<Node>[];
}

/** The frame a capture stands for now: itself, or whoever inherited it. */
function resolveCapture(capture: DisposerCapture | null | undefined): DisposerCapture | null {
  let frame = capture;
  while (frame?.closed) frame = frame.forwardTo;
  return frame ?? null;
}

// Open captures, innermost last. A `null` frame suppresses capturing entirely.
const registrationCaptures = state.captures;

/** The capture a subscriber created right now belongs to. @internal */
export function currentDisposerCapture(): DisposerCapture | null {
  // Asked for every subscriber created, and usually nothing is open. Reading
  // index -1 of the empty array would be many times slower than this test.
  const open = registrationCaptures.length;
  return open === 0 ? null : resolveCapture(registrationCaptures[open - 1]);
}

/**
 * Make `capture` (or no capture at all) the active one for the code that
 * follows, and report whether a frame was pushed. The reactive runtime brackets
 * every subscriber re-run with this: a re-run registers into the transaction
 * that created the subscriber, and an unrelated subscriber's registrations do
 * not leak into whatever transaction happens to be open.
 *
 * @internal
 */
export function beginDisposerCapture(capture: DisposerCapture | null): boolean {
  // Nothing to isolate: no transaction is open and the subscriber owns none.
  if (capture === null && registrationCaptures.length === 0) return false;
  // A closed frame resolves to whoever inherited its work (see forwardTo), so a
  // subscriber created by a successful nested transaction keeps registering into
  // the enclosing one until that finishes too.
  registrationCaptures.push(resolveCapture(capture));
  return true;
}

/** Undo a {@link beginDisposerCapture} that returned `true`. @internal */
export function endDisposerCapture(): void {
  registrationCaptures.pop();
}

/**
 * Register a teardown function for a DOM node.
 * When dispose(node) is called, all registered teardowns run.
 */
export function registerDisposer(node: Node, teardown: () => void): void {
  const capture = currentDisposerCapture();
  let disposers = elementDisposers.get(node);
  if (!disposers) {
    disposers = [];
    elementDisposers.set(node, disposers);
    for (const set of capture?.firsts ?? []) set.add(node);
  }
  disposers.push(teardown);
  if (DEV) bindings.count++;
  if (capture) capture.entries.push([node, teardown]);
}

/** A frame for a new transaction, part of the `createdDuring` calls around it. */
function newCapture(): DisposerCapture {
  return { entries: [], closed: false, firsts: currentDisposerCapture()?.firsts };
}

/**
 * Run `build` as a render transaction.
 *
 * Every disposer registered while it runs is recorded. If `build` throws, those
 * registrations — and only those — are run and unregistered in reverse order,
 * then the error is rethrown; ownership that existed before the attempt (a host
 * element's own disposers, say) is untouched. This is what lets a failed
 * rebuild release the bindings and listeners it created before throwing, even
 * though the half-built nodes were never returned to the caller.
 *
 * On success the registrations stay, and an enclosing transaction inherits
 * them, so an outer failure rolls back nested successful work too. They are
 * also added to `kept`, if given, for an owner that learns only later that the
 * build failed (see {@link rollBackDisposers}).
 *
 * @internal
 */
export function withDisposerRollback<T>(build: () => T, kept?: [Node, () => void][]): T {
  const frame = newCapture();
  const captured = frame.entries;
  registrationCaptures.push(frame);
  let result: T;
  try {
    result = build();
  } catch (err) {
    // The capture stays open while rolling back: a teardown that registers more
    // cleanup lands in `captured` and is drained too (newest first), bounded by
    // the same ceiling as dispose(). Popping it first left those registrations
    // attached to nodes the failed render never returned.
    let executed = 0;
    try {
      while (captured.length > 0) {
        if (executed >= MAX_DRAIN_TEARDOWNS) {
          // Leave the remainder registered (reachable via dispose/checkLeaks).
          reportDrainRunaway("rollback", executed, captured.length);
          break;
        }
        const [node, teardown] = captured.pop()!;
        // Only teardowns still registered are owed a run: one already executed
        // (or removed) by a dispose() during the build must not run twice.
        if (!unregisterDisposer(node, teardown)) continue;
        executed++;
        try {
          teardown();
        } catch (cleanupErr) {
          reportError(cleanupErr, { phase: "cleanup", name: "disposer" });
        }
      }
    } finally {
      frame.closed = true;
      // Whatever the ceiling left behind stays REGISTERED (reachable through
      // dispose()), but this frame stops referencing it.
      captured.length = 0;
      registrationCaptures.pop();
    }
    throw err;
  }
  frame.closed = true;
  registrationCaptures.pop();
  const parent = currentDisposerCapture();
  if (parent) {
    // Hand up only registrations that are still live; ones a dispose() already
    // ran are not the enclosing transaction's to roll back.
    for (const entry of captured) {
      if (elementDisposers.get(entry[0])?.includes(entry[1])) parent.entries.push(entry);
    }
    // Subscribers created by this transaction now belong to the enclosing one.
    frame.forwardTo = parent;
  }
  // A subscriber created here keeps a reference to this frame for its whole
  // life, so the frame must not keep the transaction's nodes and teardowns
  // alive: the live ones now belong to the parent (or to nobody), and the
  // disposed ones are gone. Registrations made later resolve through
  // `forwardTo`, never into this array.
  if (kept) for (const entry of captured) kept.push(entry);
  captured.length = 0;
  return result;
}

/**
 * {@link withDisposerRollback}, reporting whether the node `build` returned was
 * created by it. `fresh(node)` is false only on evidence: no builder created
 * the node during the build, and something in it (the node itself included)
 * held a teardown before. A teardown the build registered is no evidence
 * either way, since a factory can register one on any node. A node of unknown
 * origin (`document.createElement`, a clone) with nothing to tear down but
 * what the build registered counts as created here: disposing it destroys
 * nothing older.
 *
 * @internal
 */
export function createdDuring<T>(build: (fresh: (node: Node) => boolean) => T): T {
  const born = new Set<Node>();
  const firsts = new WeakSet<Node>();
  return collectCreated(born, () =>
    withDisposerRollback(() => {
      const frame = currentDisposerCapture() as DisposerCapture;
      frame.firsts = (frame.firsts ?? []).concat(firsts);
      return build((node) => {
        if (born.has(node)) return true;
        // A node that held a teardown before the build existed before it, and
        // so does everything around it. Asked of the node, not of its first
        // teardown: the build may register that same function again.
        const stack: Node[] = [node];
        for (let n = stack.pop(); n; n = stack.pop()) {
          if (elementDisposers.has(n) && !firsts.has(n)) return false;
          stack.push(...Array.from(n.childNodes));
        }
        return true;
      });
    }),
  );
}

/** Thrown inside a transaction only to make it roll back. */
const ROLL_BACK = {};

/**
 * Roll back registrations kept from a transaction that succeeded (see the
 * `kept` of {@link withDisposerRollback}), as if it had thrown: what is still
 * registered runs and is unregistered, newest first, and what those teardowns
 * register is drained too. `kept` is emptied.
 *
 * @internal
 */
export function rollBackDisposers(kept: [Node, () => void][]): void {
  try {
    withDisposerRollback(() => {
      const frame = currentDisposerCapture();
      for (const entry of kept.splice(0)) frame?.entries.push(entry);
      throw ROLL_BACK;
    });
  } catch (err) {
    if (err !== ROLL_BACK) throw err;
  }
}

/**
 * {@link withDisposerRollback} for a build whose outcome is known only later,
 * such as an async component: whether its promise resolves to something that
 * can be mounted. What `build` registers, and what the subscribers it created
 * register meanwhile, is kept until `end` is called: `end(false)` rolls it back,
 * `end(true)` keeps it as a transaction that succeeded. A `build` that throws
 * is rolled back at once and the error rethrown.
 *
 * The frame is not left open across the wait, so other work done meanwhile
 * never joins it. Only the first call of `end` counts.
 *
 * Opened inside another transaction, it stays part of it while undecided: a
 * rollback of the enclosing one ends this one as failed there and then, before
 * it settles, and a later `end(true)` keeps nothing. One that the enclosing
 * transaction committed first is not affected.
 *
 * @internal
 */
export function openDisposerTransaction<T>(build: () => T): [T, (ok: boolean) => void] {
  const enclosing = currentDisposerCapture();
  const frame = newCapture();
  // The enclosing transaction's handle on this one: a registration of its own,
  // on a key nothing else holds, whose rollback ends this one as failed. Handed
  // up with the rest if the enclosing one succeeds first; dropped by `end`.
  const link = {} as Node;
  const cancel = (): void => end(false);
  if (enclosing) registerDisposer(link, cancel);
  const end = (ok: boolean): void => {
    if (frame.closed) return;
    frame.closed = true;
    unregisterDisposer(link, cancel);
    const captured = frame.entries.splice(0);
    if (ok) {
      const parent = resolveCapture(enclosing);
      if (parent) {
        for (const entry of captured) {
          if (elementDisposers.get(entry[0])?.includes(entry[1])) parent.entries.push(entry);
        }
        frame.forwardTo = parent;
      }
      return;
    }
    rollBackDisposers(captured);
  };
  registrationCaptures.push(frame);
  let result: T;
  try {
    result = build();
  } catch (err) {
    registrationCaptures.pop();
    end(false);
    throw err;
  }
  registrationCaptures.pop();
  return [result, end];
}

/**
 * Drop a previously registered teardown for a node without running it.
 *
 * For owners that can be released independently of their node — an enhancement
 * disposed while its server markup stays on the page, and possibly re-enhanced
 * afterwards — the node-level entry would otherwise accumulate one dead closure
 * per generation, since `dispose()` is the only thing that clears the map.
 * The teardown is assumed to have already run (or to be deliberately abandoned);
 * this only releases the reference.
 */
export function unregisterDisposer(node: Node, teardown: () => void): boolean {
  const disposers = elementDisposers.get(node);
  if (!disposers) return false;
  const index = disposers.indexOf(teardown);
  if (index === -1) return false;
  disposers.splice(index, 1);
  if (DEV) bindings.count--;
  if (disposers.length === 0) elementDisposers.delete(node);
  return true;
}

/**
 * Run all registered teardowns for a node and its descendants,
 * cleaning up reactive subscriptions to prevent memory leaks.
 * Call this when removing elements from the DOM.
 *
 * Uses an iterative depth-first traversal to avoid stack overflow
 * on deeply nested DOM trees.
 */
export function dispose(node: Node): void {
  // Collect nodes in pre-order, then dispose in reverse (post-order)
  // to ensure children are disposed before parents.
  const stack: Node[] = [node];
  const order: Node[] = [];

  while (stack.length > 0) {
    const current = stack.pop()!;
    order.push(current);
    // Snapshot childNodes — it's a live NodeList. If a disposer mutates the
    // tree mid-traversal (removeChild/replaceChild), reading it lazily can
    // skip or duplicate children.
    const children = Array.from(current.childNodes);
    for (let i = 0; i < children.length; i++) {
      stack.push(children[i]);
    }
  }

  for (let i = order.length - 1; i >= 0; i--) {
    disposeNodeOwn(order[i]);
  }
}

/**
 * Run the teardowns registered for `node` ITSELF, leaving its descendants
 * alone.
 *
 * For an owner that holds cleanup on a node whose children belong to someone
 * else — a custom element disconnecting, where the light-DOM children are the
 * consumer's and the rendered content was already disposed through its own root
 * — a recursive `dispose()` would destroy that unrelated content.
 *
 * Drains to stability, like `dispose()`: a teardown may register another on the
 * same node, and that follow-up is owed the same guarantee, bounded by
 * {@link MAX_DRAIN_TEARDOWNS} and reported when the ceiling is reached.
 *
 * @internal
 */
export function disposeNodeOwn(node: Node): void {
  if (!elementDisposers.has(node)) return;
  let executed = 0;
  let runaway = false;

  while (!runaway) {
    const pending = elementDisposers.get(node);
    if (!pending || pending.length === 0) break;

    // Snapshot + delete BEFORE running so re-entrant dispose() on the
    // same node (e.g. parent disposer triggering child cleanup) doesn't
    // re-run these or land in an infinite cycle.
    const snapshot = pending.slice();
    elementDisposers.delete(node);
    if (DEV) bindings.count -= snapshot.length;

    for (let i = 0; i < snapshot.length; i++) {
      if (executed >= MAX_DRAIN_TEARDOWNS) {
        // Put the untouched remainder back rather than dropping it: unlike
        // an enhancement's local queue, this one is node-keyed, so restored
        // entries stay reachable through a later dispose(node) and stay
        // visible to checkLeaks(). The runaway is still reported — bounded
        // protection must never look like completed cleanup.
        const rest = snapshot.slice(i);
        const added = elementDisposers.get(node);
        elementDisposers.set(node, added ? rest.concat(added) : rest);
        if (DEV) bindings.count += rest.length;
        reportDrainRunaway("dispose", executed, rest.length + (added?.length ?? 0));
        runaway = true;
        break;
      }
      executed++;
      try {
        snapshot[i]();
      } catch (err) {
        // A disposer is user teardown. Containment is deliberate — the
        // remaining disposers must still run — but gating the report on dev
        // mode meant a leaking teardown was invisible in production.
        reportError(err, { phase: "cleanup", name: "disposer" });
      }
    }
  }
}

/**
 * Replace every child of `parent` with `next`, disposing the outgoing children
 * first.
 *
 * Native `replaceChildren()` detaches nodes without running SibuJS teardown, so
 * any reactive binding, lifecycle hook, or listener inside the removed subtree
 * survives as an unreachable zombie: it keeps firing against detached DOM and
 * is never collected. This helper enforces the disposal invariant — a
 * SibuJS-owned node removed permanently from the DOM is disposed exactly once.
 *
 * **A node in `next` is never disposed, even when it currently sits somewhere
 * inside an outgoing subtree.** Native `replaceChildren()` would move such a
 * node out of the content being replaced and keep it alive, and this helper
 * preserves those semantics: incoming nodes are detached *before* the outgoing
 * roots are disposed, so the dispose-walk cannot reach them. Everything else in
 * those outgoing subtrees is still torn down, so preserving one descendant does
 * not leak its former siblings or ancestors.
 */
export function replaceChildrenSafely(parent: ParentNode, ...next: Node[]): void {
  // Adopting hydration: the incoming nodes may already be the parent's first
  // children (claimed server nodes). Detaching them would drop focus and
  // restart media; keep them and release only what follows.
  if (isHydrating() && next.length > 0 && next[0] === parent.firstChild) {
    let ok = true;
    for (let i = 1; i < next.length && ok; i++) ok = next[i - 1].nextSibling === next[i];
    if (ok) {
      let rest = next[next.length - 1].nextSibling;
      while (rest) {
        const following: ChildNode | null = rest.nextSibling;
        dispose(rest);
        parent.removeChild(rest);
        rest = following;
      }
      return;
    }
  }
  // Detach incoming nodes first. This is what keeps a node that is currently a
  // *descendant of an outgoing child* alive: once it is out of the tree, the
  // dispose() walk below cannot reach it. Doing this before the childNodes
  // snapshot also removes any incoming node that was already a direct child
  // from the outgoing set, so no separate keep-list is needed.
  for (let i = 0; i < next.length; i++) {
    const node = next[i];
    node.parentNode?.removeChild(node);
  }

  // Snapshot: childNodes is live and replaceChildren mutates it. Everything
  // still here is genuinely outgoing.
  const current = Array.from(parent.childNodes);
  for (let i = 0; i < current.length; i++) {
    dispose(current[i]);
  }

  parent.replaceChildren(...next);
}

/**
 * {@link replaceChildrenSafely} in two stages, for a commit that must check
 * again between the outgoing teardown — application code — and the
 * insertion (see `commitWhenActive`). `teardown()` disposes the outgoing
 * children not disposed yet (incoming nodes protected, and kept in place when
 * hydration adopted them, exactly as there) and returns whether it disposed
 * any; `insert()` then completes the replacement, reading `parent`'s children
 * fresh. Nothing is disposed twice.
 *
 * Neither stage is free of application code, whatever `teardown()` returns:
 * protecting the incoming nodes detaches them, and the removal and insertion
 * of a custom element run its `disconnectedCallback` / `connectedCallback`
 * synchronously. The caller checks again after every `teardown()` call, and
 * makes the incoming nodes reachable from its cleanup before `insert()`.
 *
 * @internal
 */
export function stageReplaceChildren(
  parent: ParentNode,
  next: readonly Node[],
): { teardown: () => boolean; insert: () => void } {
  const done = new Set<Node>();
  // Adopted by hydration: `next` already leads `parent`, contiguously.
  const adopted = (): boolean => {
    if (!isHydrating() || next.length === 0 || next[0] !== parent.firstChild) return false;
    for (let i = 1; i < next.length; i++) if (next[i - 1].nextSibling !== next[i]) return false;
    return true;
  };
  const outgoing = (): Node[] => {
    if (adopted()) {
      const out: Node[] = [];
      for (let n = next[next.length - 1].nextSibling; n !== null; n = n.nextSibling) out.push(n);
      return out;
    }
    for (let i = 0; i < next.length; i++) next[i].parentNode?.removeChild(next[i]);
    return Array.from(parent.childNodes);
  };
  return {
    teardown: () => {
      let ran = false;
      for (const node of outgoing()) {
        if (done.has(node)) continue;
        done.add(node);
        ran = true;
        dispose(node);
      }
      return ran;
    },
    insert: () => {
      if (!adopted()) {
        parent.replaceChildren(...next);
        return;
      }
      const last = next[next.length - 1];
      while (last.nextSibling) parent.removeChild(last.nextSibling);
    },
  };
}

/**
 * Check for potential binding leaks. Returns the number of active DOM bindings.
 * In dev mode, logs a warning if the count exceeds the threshold.
 * In production, DEV is false so the counter is always 0.
 *
 * @returns Diagnostic counts of nodes still holding registered disposers.
 */
export function checkLeaks(warnThreshold = 0): number {
  if (!DEV) return 0;
  if (warnThreshold > 0 && bindings.count > warnThreshold) {
    devWarn(
      `checkLeaks: ${bindings.count} active DOM bindings detected. ` +
        `Expected ≤${warnThreshold}. This may indicate a component was removed from the DOM without calling dispose().`,
    );
  }
  return bindings.count;
}
