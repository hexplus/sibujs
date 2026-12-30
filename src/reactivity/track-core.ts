import { type RuntimeErrorPhase, reportError } from "../core/errors";
import {
  beginDisposerCapture,
  currentDisposerCapture,
  type DisposerCapture,
  endDisposerCapture,
} from "../core/rendering/dispose";
import type { ReactiveSignal } from "./signal";

// ---------------------------------------------------------------------------
// Reactivity core — doubly-linked-list subscription edges.
//
// Each (signal, subscriber) pair is represented by a `SubNode` allocated once
// and spliced into two lists:
//
//   signal.subsHead ─▶ node ─▶ node ─▶ ...      (via sigNext)
//                      ↑
//   subscriber.depsHead ─▶ node ─▶ node ─▶ ...  (via subNext)
//
// This replaces the prior `Set<Subscriber>` on signals plus `Map<Signal,
// epoch>` on subscribers. Wins:
//
//  * O(1) subscribe and O(1) unsubscribe (no hash ops, pointer splice)
//  * Cache-friendly pointer traversal in propagate / notify / cleanup
//  * One allocation per edge instead of two (was Set entry + Map entry)
//  * A node pool eliminates per-edge GC pressure on create/destroy churn
//
// The `__f` single-subscriber cache is no longer needed — a signal with one
// subscriber IS a one-step linked list walk, which already beats the prior
// Set iteration. `__sc` (subscriber count) is maintained for O(1) devtools
// reads.
//
// ---------------------------------------------------------------------------
// This module holds the IMPLEMENTATIONS and their module-local coordination
// state. It is consumed only through `./track.ts`, which on first load
// publishes these functions on a `globalThis` registry and on every subsequent
// (duplicate) load re-exports the first copy's functions instead. That makes
// exactly one copy's code run — using plain module-local `let`/`const` state,
// byte-identical to a single-instance build — so duplicate reactive runtimes
// (as produced by bundler dependency pre-bundling) all coordinate through one
// source of truth without any hot-path indirection. See ./track.ts for why.
// ---------------------------------------------------------------------------

type Subscriber = () => void;

// ---------- Subscription edge ---------------------------------------------

interface SubNode {
  // The edge endpoints — null only while the node is sitting in the free pool.
  sig: ReactiveSignal | null;
  sub: Subscriber | null;
  // Epoch stamp refreshed on every recordDependency() call. `retrack()` uses
  // this to detect deps that were present before the run but not re-read.
  epoch: number;
  // The signal's `__v` at the moment this subscriber last OBSERVED it.
  //
  // WHY: invalidation is not notification. `propagateDirty` enqueues every
  // downstream effect as soon as an upstream source dirties a computed —
  // before the computed has recomputed and decided whether its own output
  // actually changed. Comparing this stamp against the signal's current
  // version just before the effect runs is what lets `derived({ equals })`
  // stop propagation instead of merely deduplicating it.
  //
  // `NaN` means "unversioned source": NaN !== anything, so such a dependency
  // always counts as changed. That is the safe default for any reactive token
  // that does not maintain `__v` (see `depsChanged`).
  depVersion: number;
  // Doubly-linked into signal.subsHead (most-recent-first insertion order).
  sigPrev: SubNode | null;
  sigNext: SubNode | null;
  // Doubly-linked into subscriber.depsHead (record order).
  subPrev: SubNode | null;
  subNext: SubNode | null;
  // Saved value of `signal.__activeNode` from when THIS node was activated —
  // lets nested tracking runs restore the outer context's active marker when
  // they finish, and lets recordDependency refresh existing edges in O(1).
  prevActive: SubNode | null;
}

type SignalWithList = ReactiveSignal & {
  subsHead?: SubNode | null;
  subsTail?: SubNode | null;
  __sc?: number;
  __name?: string;
  // Pointer to the subscription edge whose subscriber is CURRENTLY mid-eval.
  // Non-null only during a tracking run. Gives recordDependency O(1)
  // "have I already recorded this signal for the current sub?" detection
  // without walking the subscriber's dep list.
  __activeNode?: SubNode | null;
  // The graph epoch at its last walk inside a batch (see
  // `queueBatchedNotification`).
  _b?: number;
  // Monotonic version, bumped ONLY when the source's value actually changed.
  // `signal()` bumps it on a non-equal write; `derived()` bumps it only when a
  // recompute produced a value its comparator considers different. Absent on
  // unversioned reactive tokens, which `depsChanged` treats as always-changed.
  __v?: number;
  // Set on computeds by `derived()`. `_d` is the dirty flag; `_validate`
  // recomputes a dirty computed and refreshes `__v`. The drain calls it to
  // settle a computed's value BEFORE deciding whether dependents must run.
  _d?: boolean;
  _validate?: () => void;
  // Set on a computed whose last recompute threw while it was live. It stays
  // dirty (the next read must retry), but its dependents have already been
  // notified and have run — so `propagateDirty` must not treat "already dirty"
  // as "dependents already enqueued" for it. Cleared when the walk passes it.
  _f?: boolean;
  // Set on computeds by `derived()`, for `settleComputedInputs`: `_sub` is the
  // computed's own subscriber (whose dep list is its inputs) and `_attempt`
  // recomputes it once; `_e` is true while it recomputes, `_q` while an
  // interrupted recompute waits in a trampoline (see derived.ts), `_x` once
  // disposed, `_p` while a failure waits for its reader. Any of the four means
  // "cannot be settled now".
  _sub?: Subscriber;
  _attempt?: (inputsSettled?: boolean) => void;
  _e?: boolean;
  _q?: boolean;
  _x?: boolean;
  _p?: boolean;
};

// ---------- Node pool -----------------------------------------------------
//
// High-churn workloads (create/destroy cycles, wide track()+cleanup) allocate
// many edges. Pooling avoids GC pressure by reusing node objects. Cap the
// pool so a pathological spike doesn't retain memory forever.
//
// Shape-stable allocation in `createNode`: every node is born with the same
// hidden class, which matters for V8 inline caches on property reads.
// ---------------------------------------------------------------------------
const POOL_MAX = 4096;
const nodePool: SubNode[] = [];

function createNode(): SubNode {
  return {
    sig: null,
    sub: null,
    epoch: 0,
    depVersion: 0,
    sigPrev: null,
    sigNext: null,
    subPrev: null,
    subNext: null,
    prevActive: null,
  };
}

function allocNode(sig: ReactiveSignal, sub: Subscriber, epoch: number): SubNode {
  const n = nodePool.pop();
  if (n) {
    n.sig = sig;
    n.sub = sub;
    n.epoch = epoch;
    // prev/next pointers left over from last life are overwritten by link ops.
    return n;
  }
  const fresh = createNode();
  fresh.sig = sig;
  fresh.sub = sub;
  fresh.epoch = epoch;
  return fresh;
}

function freeNode(node: SubNode): void {
  node.sig = null;
  node.sub = null;
  node.sigPrev = null;
  node.sigNext = null;
  node.subPrev = null;
  node.subNext = null;
  node.prevActive = null;
  if (nodePool.length < POOL_MAX) nodePool.push(node);
}

// ---------- List splice helpers -------------------------------------------
//
// Inlined by the JIT in most call sites but factored for correctness — a
// single point of truth for each list's prev/next/head/tail invariant.
// ---------------------------------------------------------------------------

function linkSignal(sig: SignalWithList, node: SubNode): void {
  // Insert at the HEAD of signal.subsHead. O(1).
  //
  // NOTE ON FIRING ORDER: because subscribers are prepended and the notify
  // paths walk subsHead → tail, sibling effects/bindings observing the same
  // signal fire in *reverse subscription order* (most-recently-subscribed
  // first / LIFO). This is an intentional consequence of O(1) head insertion.
  // The system is still glitch-free and converges (computeds are pulled lazily;
  // effects run to a fixed point), so correctness does not depend on order —
  // but do NOT rely on two sibling effects running in declaration order.
  const oldHead = sig.subsHead ?? null;
  node.sigPrev = null;
  node.sigNext = oldHead;
  if (oldHead) oldHead.sigPrev = node;
  else sig.subsTail = node;
  sig.subsHead = node;
  sig.__sc = (sig.__sc ?? 0) + 1;
}

function unlinkSignal(node: SubNode): void {
  const sig = node.sig as SignalWithList | null;
  if (!sig) return;
  const prev = node.sigPrev;
  const next = node.sigNext;
  if (prev) prev.sigNext = next;
  else sig.subsHead = next;
  if (next) next.sigPrev = prev;
  else sig.subsTail = prev;
  sig.__sc = (sig.__sc ?? 1) - 1;
  // If the signal currently holds `node` as its active marker (rare — only
  // if we unlink mid-eval, e.g. during pruneStaleDeps), restore to the
  // saved prior marker so outer tracking contexts keep working.
  if (sig.__activeNode === node) sig.__activeNode = node.prevActive;
  // When a signal has no subscribers at all, clear the head/tail slots so
  // isolated signals don't pin stale node references through their state
  // objects' hidden class slots.
  if (sig.__sc === 0) {
    sig.subsHead = null;
    sig.subsTail = null;
  }
}

function linkSub(sub: SubWithList, node: SubNode): void {
  // Append to TAIL of subscriber.depsHead. Appending (vs prepending) keeps
  // recordDependency order aligned with dep-read order, which helps any
  // future position-based tracking and keeps cleanup traversal predictable.
  const oldTail = sub.depsTail ?? null;
  node.subPrev = oldTail;
  node.subNext = null;
  if (oldTail) oldTail.subNext = node;
  else sub.depsHead = node;
  sub.depsTail = node;
}

function unlinkSub(node: SubNode): void {
  const sub = node.sub as SubWithList | null;
  if (!sub) return;
  const prev = node.subPrev;
  const next = node.subNext;
  if (prev) prev.subNext = next;
  else sub.depsHead = next;
  if (next) next.subPrev = prev;
  else sub.depsTail = prev;
}

// ---------- Module state --------------------------------------------------

// `currentSubscriber` is the single source of truth for "who is reading?".
// track() and retrack() save/restore it around the body via a local prev;
// suspendTracking() captures it into `suspendSavedSub` and restores on resume.
// No stack is needed — nested tracking runs each keep their own local prev.
let currentSubscriber: Subscriber | null = null;
// Captured by suspendTracking at entry (when suspendDepth transitions 0→1);
// restored by the matching resumeTracking. Nested suspends just bump depth.
let suspendSavedSub: Subscriber | null = null;

// Notification queue for cascading propagation with deduplication.
let notifyDepth = 0;
let pendingQueue: Subscriber[] = [];
let pendingSet = new Set<Subscriber>();

// Reusable worklist for iterative propagateDirty.
const propagateStack: ReactiveSignal[] = [];

// Subscribers carry a `depsHead` / `depsTail` pair plus epoch/cycle fields.
// Kept as a typed alias for readability — at runtime a Subscriber is just
// a plain function, we attach these as untyped props.
type SubWithList = Subscriber & {
  depsHead?: SubNode | null;
  depsTail?: SubNode | null;
  _epoch?: number;
  _structDirty?: boolean;
  _runEpoch?: number;
  _runs?: number;
  _c?: number;
  _sig?: ReactiveSignal;
  __name?: string;
  // Error-reporting metadata, stamped once by whoever created the subscriber
  // and read ONLY on the failure path. The drain cannot otherwise tell an
  // effect from a DOM binding, nor find the node a binding belongs to.
  //
  // `_errorNode` is set only for DOM bindings, which already own that node for
  // their whole lifetime, so it adds no retention beyond what the binding
  // itself holds. Generic effects leave it undefined — attaching DOM to them
  // would retain unrelated subtrees.
  _errorPhase?: RuntimeErrorPhase;
  _errorNode?: unknown;
  // The render transaction this subscriber was created in, if any (see
  // withDisposerRollback). Its re-runs register disposers into that transaction
  // and are rolled back with it; re-runs of subscribers created outside one
  // never are, whichever transaction happens to be open at drain time.
  _cap?: DisposerCapture | null;
  // True when at least one dependency recorded during the most recent run was
  // a COMPUTED. Rebuilt from scratch by every `retrack`.
  //
  // WHY: the stabilization check only has something to prove when a computed is
  // involved. A subscriber is enqueued only by a source that actually changed
  // value — plain `signal()` setters bump `__v` and notify solely on a non-equal
  // write — so for a subscriber reading only plain signals the check can never
  // suppress the run, and walking its dep list is pure overhead on the hottest
  // path in the engine. Only a dirty computed can turn out to be unchanged.
  _hasComputedDep?: boolean;
  // On a computed's subscriber (whose state object is `_sig`): true while
  // `settleComputedInputs` has it on its walk stack.
  _w?: boolean;
  // Cached disposer returned by track() — allocated once on first track(),
  // reused for the life of the subscriber. Avoids per-invocation closure
  // allocation in hot paths (Wide Graph sink: 10k+ calls, Memory benchmark:
  // 25k+ effect creations).
  _dispose?: () => void;
  // The owner scope this subscriber was created in (see "Owner scope" below).
  // Absent for an effect or binding created outside any scope.
  _scope?: unknown;
  // Set only on a STRUCTURAL binding: one whose run can replace the DOM
  // subtree it renders (when / match / each / KeepAlive / a reactive child).
  // Anything created while it runs is owned by it, through this token. See
  // "Structural ownership" below.
  _tok?: OwnerToken | null;
  // The token of the nearest structural binding that was running when this
  // subscriber was created, or null/absent. The drain runs a pending owner
  // before its descendants, so a branch that is about to be replaced is
  // disposed before its bindings get a chance to observe the state that
  // replaces it.
  _owner?: OwnerToken | null;
  // Set on a structural binding whose subtree is FROZEN: it stays in the DOM
  // (a branch playing its leave transition) but must not react any more. Every
  // subscriber it owns is skipped by the drain. See `StructuralBinding.freeze`.
  _frozen?: boolean;
};

// Indirection between an owned subscriber and its owner. Children point at the
// token, never at the owner itself, and the owner's disposal empties it: a
// child that outlives its owner — an effect created in a branch and never tied
// to a node, which is allowed — must not keep the disposed directive's closure
// (factories, row buffers, old nodes) reachable.
interface OwnerToken {
  sub: SubWithList | null;
}

// ---------- Safe invoke ---------------------------------------------------

function safeInvoke(sub: Subscriber): void {
  try {
    sub();
  } catch (err) {
    // Contain, but do not silence. Aborting the drain here would let one broken
    // component freeze every unrelated binding on the page; swallowing it (the
    // previous behaviour outside dev builds) made an application exception
    // indistinguishable from success in production. See ../core/errors.ts.
    //
    // The phase and node come from metadata the subscriber's creator stamped on
    // it. The drain invokes effects and DOM bindings through the same call, so
    // without that metadata every binding failure would be mislabelled
    // `"effect"` and — worse — would carry no node, leaving the ErrorBoundary
    // branch of the pipeline permanently unreachable for DOM bindings.
    const s = sub as SubWithList;
    reportError(err, { phase: s._errorPhase ?? "effect", name: s.__name, node: s._errorNode });
  }
}

// ---------- Value-change validation --------------------------------------
//
// INVALIDATION IS NOT NOTIFICATION.
//
// `propagateDirty` runs at WRITE time and cannot know whether a computed's
// output actually changed — deciding that would require recomputing every
// computed eagerly, which is exactly the lazy-evaluation property the engine
// is built around. So it over-approximates: it dirties computeds and enqueues
// every downstream effect.
//
// This function is the compensating step, run at DRAIN time, immediately
// before a subscriber would execute. It settles any dirty computed the
// subscriber depends on (pull-based, so laziness is preserved: nothing is
// recomputed unless an effect is actually about to observe it) and compares
// each dependency's version against the version the subscriber last observed.
// If no dependency's VALUE changed, the subscriber does not run — which is
// what makes `derived({ equals })` stop propagation rather than merely
// deduplicate it.
//
// Conservative in every uncertain case: no tracked deps, a freed edge, an
// unversioned source (`__v === undefined` → stamped NaN → never equal), or a
// computed whose recompute threw all report "changed" so the subscriber runs
// and the error surfaces at its normal site.
// ---------------------------------------------------------------------------
function depsChanged(sub: SubWithList): boolean {
  let node = sub.depsHead ?? null;
  // A subscriber with no tracked dependencies cannot prove it is stable.
  if (node === null) return true;

  while (node !== null) {
    const sig = node.sig as SignalWithList | null;
    if (sig === null) return true;

    // A dirty computed's version is meaningless until it has recomputed.
    // Settling it here is what allows equality to stop propagation.
    if (sig._d === true && sig._validate !== undefined) {
      try {
        sig._validate();
      } catch {
        // Let the subscriber run so the failure surfaces where the user
        // expects it, rather than being attributed to the scheduler.
        return true;
      }
    }

    if (node.depVersion !== sig.__v) return true;
    node = node.subNext;
  }

  return false;
}

// ---------- Settling a computed's inputs before it recomputes ------------
//
// Reading a dirty computed recomputes it, and its getter reads its inputs: a
// dirty input recomputes in turn, inside that call. Left alone, a fully
// invalidated chain of N computeds is therefore N nested recomputations, one
// group of JS frames per link, and a deep enough chain overflows the stack.
//
// This walk runs just before a computed recomputes and settles its dirty
// computed inputs first, deepest first, with an explicit stack instead of
// recursion. By the time the getter runs, the inputs it read last time are
// clean and each read returns at once.
//
// It settles exactly what the getter itself would have: inputs in the order
// they were recorded, stopping at the first one whose value changed (the rule
// `depsChanged` applies for effects). Up to that point every input has the
// value the last run saw, so a getter that depends only on its tracked inputs
// reads the same inputs in the same order and reaches the same next one; past
// it the getter may branch elsewhere, so whatever comes after is left to the
// getter to read, or not. A computed that cannot be settled here (in the middle
// of a recompute, interrupted, disposed, holding a failure, or from a runtime
// copy without this protocol) also stops the scan: the getter reads it and
// decides.
//
// Inputs the getter reaches for the first time (a branch it did not take last
// run) are not on any list yet; derived.ts bounds the recursion those reads
// can cause with a trampoline.
//
// A settled input is recomputed through `_attempt(true)`: its own inputs are
// already settled, so it skips its own walk, and the trampoline entry is not
// needed because the walk only runs inside a recompute that already has one.
// ---------------------------------------------------------------------------

/** Whether a dirty computed can be recomputed by the walk right now. */
function settleable(sig: SignalWithList, s: SubWithList | undefined): s is SubWithList {
  return (
    s !== undefined &&
    s._w !== true &&
    sig._attempt !== undefined &&
    sig._e !== true &&
    sig._q !== true &&
    sig._x !== true &&
    sig._p !== true
  );
}

const walkSubs: SubWithList[] = [];
const walkCursor: (SubNode | null)[] = [];
// Where `scan` stopped when it returned an input to descend into.
let scanStop: SubNode | null = null;

/**
 * Scan inputs from `node` in record order. A dirty input whose own inputs are
 * plain signals is recomputed in place; the scan ends at the first input whose
 * value changed or that cannot be settled. Returns the first dirty input with
 * computed inputs of its own (its edge left in `scanStop`), or null.
 */
function scan(node: SubNode | null): SubWithList | null {
  for (; node !== null; node = node.subNext) {
    const sig = node.sig as SignalWithList | null;
    if (sig === null) break;
    if (sig._d === true) {
      const s = sig._sub as SubWithList | undefined;
      if (!settleable(sig, s)) break;
      if (s._hasComputedDep === true) {
        scanStop = node;
        return s;
      }
      (sig._attempt as (settled: boolean) => void)(true);
    }
    if (node.depVersion !== sig.__v) break;
  }
  return null;
}

/**
 * Settle the dirty computed inputs of the computed whose subscriber is
 * `subscriber`, without recursion. The computed itself is left dirty. @internal
 */
export function settleComputedInputs(subscriber: Subscriber): void {
  const root = subscriber as SubWithList;
  // Inputs that are all plain signals are never dirty: nothing to settle.
  if (root._hasComputedDep !== true) return;
  // No frames until an input needs a walk of its own (the common case never
  // does: shallow graphs settle in this first scan).
  const child = scan(root.depsHead ?? null);
  if (child === null) return;
  // Re-entrant: a computed recomputed below can start another walk for an
  // input its getter reaches for the first time, on top of these frames.
  const base = walkSubs.length;
  root._w = true;
  walkSubs.push(root);
  walkCursor.push(scanStop);
  try {
    let next: SubWithList | null = child;
    for (;;) {
      if (next !== null) {
        // Descend; the parent resumes at the same edge once `next` has
        // settled, to compare its new version.
        walkCursor[walkSubs.length - 1] = scanStop;
        next._w = true;
        walkSubs.push(next);
        walkCursor.push(next.depsHead ?? null);
      } else {
        const done = walkSubs.pop() as SubWithList;
        walkCursor.pop();
        done._w = false;
        if (walkSubs.length === base) return;
        // An input whose own inputs are now settled: recompute it. (The root
        // is recomputed by its caller, so it never gets here.)
        const sig = done._sig as SignalWithList | undefined;
        if (sig?._d === true) (sig._attempt as (settled: boolean) => void)(true);
      }
      next = scan(walkCursor[walkSubs.length - 1]);
    }
  } finally {
    for (let i = walkSubs.length - 1; i >= base; i--) walkSubs[i]._w = false;
    walkSubs.length = base;
    walkCursor.length = base;
  }
}

// ---------- Tracking suspension -------------------------------------------

let suspendDepth = 0;
let trackingSuspended = false;

/**
 * Stop recording dependency edges until the matching {@link resumeTracking}.
 * Nestable — the depth is counted, so an inner pair does not resume early.
 *
 * Prefer {@link untracked}, which pairs the two calls for you even when the
 * body throws. Reach for the raw pair only when the suspended region cannot be
 * expressed as a single function.
 *
 * @returns Nothing.
 */
export function suspendTracking(): void {
  if (suspendDepth === 0) {
    // Capture the ACTUAL current subscriber (not null). Resume restores
    // to this, so `untracked()` inside a tracking context returns control
    // to that context with the right subscriber, without needing a stack.
    suspendSavedSub = currentSubscriber;
    currentSubscriber = null;
    trackingSuspended = true;
  }
  suspendDepth++;
}

/**
 * Undo one {@link suspendTracking}. Dependency recording resumes only when the
 * outermost pair closes.
 *
 * @returns Nothing.
 */
export function resumeTracking(): void {
  suspendDepth--;
  if (suspendDepth === 0) {
    currentSubscriber = suspendSavedSub;
    suspendSavedSub = null;
    trackingSuspended = false;
  }
}

// ---------- Tracking runs nested in a suspension ----------------------------
//
// `untracked()` suspends recording for ITS OWN reads. A tracking run that starts
// inside it — a binding or effect created in an `untracked()` body, or a derived
// recomputing because it was read there — is a separate scope with its own
// subscriber, and must record its dependencies normally.
//
// `retrack` and `track` therefore stash the suspension state on entry and
// restore it on exit. Without that, two things went wrong inside the nested run:
//
//   * `derived()` reads consult `isTrackingSuspended()` and skipped
//     `recordDependency`. A binding created inside `untracked()` never
//     subscribed to the deriveds it read, and — worse — a derived-of-derived
//     that recomputed there had its upstream edge PRUNED by retrack's
//     stale-dep pass, leaving it permanently stale.
//   * A nested `untracked()` only bumped the depth and did not clear
//     `currentSubscriber`, so its reads leaked into the nested run.
//
// The stash costs one boolean test on the hot path when nothing is suspended.
// ---------------------------------------------------------------------------

/** Read the "tracking suspended" flag (used by derived's lazy path). */
export function isTrackingSuspended(): boolean {
  return trackingSuspended;
}

/**
 * Run `fn` without recording anything it reads as a dependency.
 *
 * The suspension is released even if `fn` throws, which is the reason to prefer
 * this over a manual suspend/resume pair.
 *
 * @param fn Function to run outside dependency tracking.
 * @returns Whatever `fn` returns.
 */
export function untracked<T>(fn: () => T): T {
  suspendTracking();
  try {
    return fn();
  } finally {
    resumeTracking();
  }
}

// ---------- Owner scope -----------------------------------------------------
//
// An opaque value that follows reactive OWNERSHIP rather than the call stack.
// Every subscriber stamps the scope that is current when it first runs, and
// every later run — whenever and from wherever the scheduler invokes it —
// reinstates that scope for its own body. A subscriber created during another
// subscriber's run therefore inherits the creator's scope, so a scope set
// around a component factory reaches every effect, derived and binding the
// component creates, including those created later by its directives.
//
// The core never interprets the value. The router uses it to give each route
// instance its own committed route (see `route()` in plugins/router/api.ts): an
// outgoing page keeps reading the route it was created for until it is
// disposed, instead of observing the next page's params.
//
// Work scheduled outside any subscriber run (a microtask, a timer, an awaited
// continuation) does not carry the scope by itself; framework code that defers
// rendering captures it with `bindOwnerScope`.
// ---------------------------------------------------------------------------

let currentOwnerScope: unknown = null;

/** The owner scope in effect right now (`null` when there is none). @internal */
export function getOwnerScope(): unknown {
  return currentOwnerScope;
}

/**
 * Run `fn` with `scope` as the current owner scope, restoring the previous
 * scope afterwards (even if `fn` throws). @internal
 */
export function runWithOwnerScope<T>(scope: unknown, fn: () => T): T {
  const prev = currentOwnerScope;
  currentOwnerScope = scope;
  try {
    return fn();
  } finally {
    currentOwnerScope = prev;
  }
}

/**
 * Capture the current owner scope into `fn`, for work that runs later (a
 * deferred first render, a lifecycle callback). Returns `fn` itself when there
 * is no scope to carry. @internal
 */
export function bindOwnerScope<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const scope = currentOwnerScope;
  if (scope === null) return fn;
  return (...args: A) => runWithOwnerScope(scope, () => fn(...args));
}

// ---------- Structural ownership --------------------------------------------
//
// A signal's subscribers are notified newest-first (see `linkSignal`), and the
// bindings inside a directive's branch are always newer than the directive. So
// when one write both switches a branch and changes what the branch reads, the
// branch's bindings used to run FIRST, against state that is only valid while
// the branch is mounted (`span(() => selected()!.name)` after a deselect), and
// throw — once per binding — before the directive disposed them.
//
// Order of notification cannot fix this in general: the branch may switch on a
// different signal than the one its bindings read, written earlier in the same
// batch. Ownership can. Every subscriber records the structural binding that
// was running when it was created (`_owner`). When the drain is about to run a
// subscriber whose owner chain holds a binding that is ALSO pending, it runs the
// outermost such owner first. If that owner replaces the branch, the branch's
// subscribers are disposed by the time their turn comes, and their disposed
// guard skips them; if it keeps the branch, they run normally right after.
//
// Nothing else is reordered: a subscriber with no pending owner runs exactly
// where it did before, so flushes that involve no branch switch are unchanged.
// ---------------------------------------------------------------------------

let currentStructOwner: OwnerToken | null = null;

/**
 * The structural owner in effect now, as an opaque identity (`null` outside
 * any). Two reads return the same value only while the same owner is current:
 * `each()` uses it to tell its row's own render from a directive branch built
 * inside the row. @internal
 */
export function currentOwnerToken(): unknown {
  return currentStructOwner;
}

// Number of live frozen structural bindings. While it is zero, which is always
// unless a directive is playing a leave transition, the drain's frozen check is
// a single compare.
let frozenOwners = 0;

// ---------- Paused subtrees -------------------------------------------------
//
// A structural owner is ACTIVE, PAUSED (frozen: its branch is playing a leave,
// and may still be taken back) or ENDED (disposed: its branch was released).
// Pausing keeps a subtree as it is: its subscribers are skipped, and deferred
// work done on its behalf waits. Resuming (`thaw`) re-runs what was skipped and
// releases the waiting work; ending releases the waiting work as ended.
//
// A held ROOT is the same thing for a detached DOM subtree that no structural
// owner reaches (a `Suspense` result that resolved while its boundary was
// paused, built in an async continuation): bindings whose node lies inside it
// are skipped until it is released.

/** Lifecycle of a captured owner: 0 active, 1 paused, 2 ended. @internal */
export type OwnerState = 0 | 1 | 2;
const ACTIVE: OwnerState = 0;
const PAUSED: OwnerState = 1;
const ENDED: OwnerState = 2;
const NOOP = (): void => {};

/**
 * A check on the structural owner that was current when it was captured.
 * `()` is true while that owner (or one above it) is paused or ended — the
 * work it guards must not run. @internal
 */
export interface HeldCheck {
  (): boolean;
  /** The owner's state now. */
  state(): OwnerState;
  /**
   * Call `onActive` once the owner is active again, or `onEnd` once it has
   * ended — whichever comes first, exactly once — without polling: both are
   * driven by `thaw` and disposal. Returns a function that drops the wait.
   */
  wait(onActive: () => void, onEnd: () => void): () => void;
  /**
   * Call `onEnd` once the owner has ended (whatever its state now), exactly
   * once. Returns a function that drops the watch. Unlike `wait`, it is called
   * SYNCHRONOUSLY, inside the disposal that ended the owner: by the time any
   * other subscriber can run, what it tears down is gone.
   */
  onEnd(onEnd: () => void): () => void;
  /**
   * Run `fn` with the captured owner as the structural owner, so what it
   * creates (an effect, a binding) is owned by it: skipped while it is
   * paused, re-run when it resumes.
   */
  run<T>(fn: () => T): T;
  /**
   * Call `listener` with the owner's new state whenever it switches between
   * active and paused, a microtask after the switch (a pause and resume in
   * the same task are coalesced: nothing is delivered). Never called once it
   * ended; the listener is dropped then. Returns a function that drops it.
   */
  onChange(listener: (state: OwnerState) => void): () => void;
  /** Whether the captured owner is `owner`, or lies below it. */
  within(owner: StructuralBinding): boolean;
}

interface Waiter {
  check: HeldCheck;
  onActive: () => void;
  onEnd: () => void;
}

// Subscribers skipped while their subtree was held; re-queued when it resumes.
const skippedWhileHeld = new Set<SubWithList>();
const waiters = new Set<Waiter>();
const heldRoots = new Set<{ contains(node: unknown): boolean }>();

function ownerState(tok: OwnerToken): OwnerState {
  let state = ACTIVE;
  for (let t: OwnerToken | null = tok; t !== null; ) {
    const o: SubWithList | null = t.sub;
    // A disposed owner anywhere up the chain: its subtree was released.
    if (o === null) return ENDED;
    if (o._frozen === true) state = PAUSED;
    t = o._owner ?? null;
  }
  return state;
}

const endWatchers = new Set<Waiter>();

interface StateWatcher {
  check: HeldCheck;
  last: OwnerState;
  listener: (state: OwnerState) => void;
}
const stateWatchers = new Set<StateWatcher>();
let stateCheckQueued = false;

/** After a freeze, thaw or end: deliver state changes a microtask later. */
function queueStateCheck(): void {
  if (stateCheckQueued || stateWatchers.size === 0) return;
  stateCheckQueued = true;
  queueMicrotask(() => {
    stateCheckQueued = false;
    for (const watcher of [...stateWatchers]) {
      if (!stateWatchers.has(watcher)) continue;
      const state = watcher.check.state();
      if (state === ENDED) stateWatchers.delete(watcher);
      if (state === ENDED || state === watcher.last) continue;
      watcher.last = state;
      try {
        watcher.listener(state);
      } catch (err) {
        reportError(err, { phase: "effect" });
      }
    }
  });
}

/** Run `fn` with `tok` as the structural owner, restoring the previous one. */
function asOwner<T>(tok: OwnerToken | null, fn: () => T): T {
  const prev = currentStructOwner;
  currentStructOwner = tok;
  try {
    return fn();
  } finally {
    currentStructOwner = prev;
  }
}

const ALWAYS_ACTIVE: HeldCheck = Object.assign(() => false, {
  state: () => ACTIVE,
  wait: (onActive: () => void) => {
    onActive();
    return NOOP;
  },
  onEnd: () => NOOP,
  // Captured outside any owner: run as nothing's, whatever owner is current
  // at the call (another row's or branch's render), as a captured owner that
  // ended does.
  run: <T>(fn: () => T): T => asOwner(null, fn),
  onChange: () => NOOP,
  within: () => false,
});

/**
 * Capture the structural owner in effect now (see {@link HeldCheck}). Deferred
 * work scheduled on a subtree's behalf — a first render queued in a microtask,
 * an async continuation — which the drain's frozen check never sees, consults
 * it before it reads state or builds DOM, and can wait for the owner to
 * resume. @internal
 */
export function captureFrozen(): HeldCheck {
  const tok = currentStructOwner;
  if (tok === null) return ALWAYS_ACTIVE;
  const state = (): OwnerState => ownerState(tok);
  const check = Object.assign(() => state() !== ACTIVE, {
    state,
    wait: (onActive: () => void, onEnd: () => void): (() => void) => {
      const now = state();
      if (now !== PAUSED) {
        (now === ACTIVE ? onActive : onEnd)();
        return NOOP;
      }
      const waiter: Waiter = { check, onActive, onEnd };
      waiters.add(waiter);
      return () => {
        waiters.delete(waiter);
      };
    },
    onEnd: (onEnd: () => void): (() => void) => {
      if (state() === ENDED) {
        onEnd();
        return NOOP;
      }
      const watcher: Waiter = { check, onActive: NOOP, onEnd };
      endWatchers.add(watcher);
      return () => {
        endWatchers.delete(watcher);
      };
    },
    run: <T>(fn: () => T): T => asOwner(tok.sub && tok, fn),
    onChange: (listener: (state: OwnerState) => void): (() => void) => {
      const last = state();
      if (last === ENDED) return NOOP;
      const watcher: StateWatcher = { check, last, listener };
      stateWatchers.add(watcher);
      return () => {
        stateWatchers.delete(watcher);
      };
    },
    within: (owner: StructuralBinding): boolean => {
      // The binding's token is what it installs as the structural owner.
      const target = owner.run(() => currentStructOwner);
      if (target === null) return false;
      for (let t: OwnerToken | null = tok; t !== null; ) {
        if (t === target) return true;
        const o: SubWithList | null = t.sub;
        if (o === null) return false;
        t = o._owner ?? null;
      }
      return false;
    },
  }) as HeldCheck;
  return check;
}

/**
 * Hold a detached DOM subtree: bindings whose node lies inside it are skipped
 * (and re-run once released), as for a paused owner. Returns the release.
 * @internal
 */
export function holdSubtree(root: { contains(node: unknown): boolean }): () => void {
  heldRoots.add(root);
  return () => {
    if (heldRoots.delete(root)) settleHeld();
  };
}

function isHeld(sub: SubWithList): boolean {
  if (frozenOwners !== 0 && hasFrozenOwner(sub)) return true;
  if (heldRoots.size !== 0) {
    const node = sub._errorNode;
    if (node != null) for (const root of heldRoots) if (root.contains(node)) return true;
  }
  return false;
}

/**
 * An owner ended: call, synchronously, every end watcher whose owner chain is
 * now ended. Runs before `settleHeld` re-queues what the owner skipped, so work
 * torn down here (a `lifecycleScope()` effect) is disposed before the drain
 * could run it. Each callback is contained: one failing teardown does not
 * strand the others.
 */
function notifyEnded(): void {
  for (const watcher of stateWatchers) if (watcher.check.state() === ENDED) stateWatchers.delete(watcher);
  let ended: Waiter[] | null = null;
  for (const watcher of endWatchers) {
    if (watcher.check.state() !== ENDED) continue;
    endWatchers.delete(watcher);
    (ended ??= []).push(watcher);
  }
  if (ended === null) return;
  for (const watcher of ended) {
    try {
      watcher.onEnd();
    } catch (err) {
      reportError(err, { phase: "cleanup" });
    }
  }
}

/**
 * Drop the skipped subscribers that were disposed since they were skipped:
 * a disposed binding, or a subscriber whose edges were torn down (a disposed
 * effect). A live one cannot have lost its edges — it was skipped because one
 * of them notified it, and it has not run since — so nothing that is still
 * owed a catch-up run is dropped.
 */
function dropReleasedSkipped(): void {
  for (const sub of skippedWhileHeld) {
    if ((sub as { _disposed?: boolean })._disposed === true || sub.depsHead == null) skippedWhileHeld.delete(sub);
  }
}

/** Number of subscribers skipped while held and kept for a resume, for leak tests. @internal */
export function heldSkippedCount(): number {
  return skippedWhileHeld.size;
}

/** Number of pending lifecycle waits and end watches, for leak tests. @internal */
export function heldListenerCount(): number {
  return waiters.size + endWatchers.size + stateWatchers.size;
}

/** Number of detached subtrees currently held (`holdSubtree`), for leak tests. @internal */
export function heldRootCount(): number {
  return heldRoots.size;
}

/**
 * After a resume, an end or a released root: re-queue the subscribers that are
 * no longer held, settle the waiters, and run what was queued.
 */
function settleHeld(): void {
  for (const sub of skippedWhileHeld) {
    if ((sub as { _disposed?: boolean })._disposed === true) skippedWhileHeld.delete(sub);
    else if (!isHeld(sub)) {
      skippedWhileHeld.delete(sub);
      if (!pendingSet.has(sub)) {
        pendingSet.add(sub);
        pendingQueue.push(sub);
      }
    }
  }
  // Nothing can be held any more: whatever is left belonged to a released
  // subtree, and must not be retained.
  if (frozenOwners === 0 && heldRoots.size === 0) skippedWhileHeld.clear();
  // Waiters are settled a microtask later, not in the middle of whatever
  // resumed them (a directive taking a branch back is mid-rebuild, under its
  // own structural owner): by then the skipped subscribers have re-run, and
  // the state is read again — a branch paused again meanwhile keeps waiting.
  let ready: Waiter[] | null = null;
  for (const waiter of waiters) {
    if (waiter.check.state() === PAUSED) continue;
    waiters.delete(waiter);
    (ready ??= []).push(waiter);
  }
  if (ready !== null) {
    const settle = ready;
    queueMicrotask(() => {
      // Each contained: one failing continuation (a deferred registration
      // that throws) does not strand the others.
      for (const waiter of settle) {
        const state = waiter.check.state();
        if (state === PAUSED) waiters.add(waiter);
        else
          try {
            (state === ACTIVE ? waiter.onActive : waiter.onEnd)();
          } catch (err) {
            reportError(err, { phase: "effect" });
          }
      }
    });
  }
  if (pendingQueue.length > 0) drainNotificationQueue();
}

/** Whether any owner up `sub`'s ownership chain is frozen. */
function hasFrozenOwner(sub: SubWithList): boolean {
  for (let t = sub._owner ?? null; t !== null; ) {
    const o = t.sub;
    // A disposed owner ends the chain, as in `runPendingOwners`.
    if (o === null) return false;
    if (o._frozen === true) return true;
    t = o._owner ?? null;
  }
  return false;
}

// ---------- Epoch counter for retrack-based pruning -----------------------

// Besides stamping runs, the counter moves whenever an edge is added, a run ends
// or a batch ends, so "unchanged since" means the same batch and no subscriber
// re-run or subscribed (see `queueBatchedNotification`).
let subscriberEpochCounter = 0;

// ---------- retrack -------------------------------------------------------
//
// Re-run a subscriber body. Stable deps have their epoch stamp refreshed;
// deps that are no longer read are pruned at the end. Used by `derived()`
// to validate / recompute without paying the full Set.delete + re-add cycle
// of `track()`'s cleanup phase.
// ---------------------------------------------------------------------------
export function retrack(effectFn: () => void, subscriber: Subscriber): void {
  const prev = currentSubscriber;
  // A tracking run is a fresh scope even when it starts inside `untracked()` —
  // see "Tracking runs nested in a suspension" above.
  let savedDepth = 0;
  let savedSuspendSub: Subscriber | null = null;
  if (trackingSuspended) {
    savedDepth = suspendDepth;
    savedSuspendSub = suspendSavedSub;
    suspendDepth = 0;
    suspendSavedSub = null;
    trackingSuspended = false;
  }
  currentSubscriber = subscriber;
  const sub = subscriber as SubWithList;
  // Stamped on the first tracking run, which happens where the subscriber is
  // created.
  if (sub._cap === undefined) sub._cap = currentDisposerCapture();
  // Owner scope: stamped on the subscriber's first run, then reinstated for
  // every run. Only a scoped subscriber stores one — `_scope` stays absent
  // (meaning "none") on the common unscoped path, which keeps that path to a
  // compare. A zero/absent `_epoch` identifies the first run of an effect or
  // binding; a derived's first run goes through `track()`, which always
  // stamps, so this never re-stamps it.
  const prevScope = currentOwnerScope;
  if (prevScope !== null && !sub._epoch && sub._scope === undefined) sub._scope = prevScope;
  const scope = sub._scope === undefined ? null : sub._scope;
  if (scope !== prevScope) currentOwnerScope = scope;
  // Structural owner (see "Structural ownership" above): stamped on the first
  // run of an effect or binding — never on a computed, which is never queued —
  // and, for a structural binding, made current for its own body so whatever
  // it builds is owned by it.
  const prevStructOwner = currentStructOwner;
  if (prevStructOwner !== null && !sub._epoch && !sub._c && sub._owner == null) sub._owner = prevStructOwner;
  if (sub._tok != null) currentStructOwner = sub._tok;
  const epoch = ++subscriberEpochCounter;
  sub._epoch = epoch;
  sub._structDirty = false;
  // NOTE: `_hasComputedDep` is deliberately NOT cleared here. It is sticky, so
  // that `recordDependency` only has to test for a computed when an edge is
  // created rather than on every re-read of an existing one. A subscriber that
  // stops depending on any computed keeps the flag and pays for one redundant
  // (and still correct) validation walk per run — the safe direction.

  // Pre-walk: activate every existing dep on its signal so in-body
  // recordDependency hits can refresh the existing edge in O(1) via
  // `signal.__activeNode === existingNode && existingNode.sub === sub`.
  // Each node stashes the prior `__activeNode` value in `prevActive` so
  // outer tracking contexts' markers can be restored at post-walk.
  for (let n: SubNode | null = sub.depsHead ?? null; n !== null; n = n.subNext) {
    const sig = n.sig as SignalWithList;
    n.prevActive = sig.__activeNode ?? null;
    sig.__activeNode = n;
  }

  try {
    effectFn();
  } finally {
    subscriberEpochCounter++;
    currentSubscriber = prev;
    currentOwnerScope = prevScope;
    currentStructOwner = prevStructOwner;
    if (savedDepth !== 0) {
      suspendDepth = savedDepth;
      suspendSavedSub = savedSuspendSub;
      trackingSuspended = true;
    }
    // Combined post-walk + stale-prune. For each node: restore the signal's
    // `__activeNode` to whatever outer tracking context had, then drop the
    // node if it wasn't refreshed during this run.
    let node = sub.depsHead ?? null;
    while (node !== null) {
      const next: SubNode | null = node.subNext;
      const sig = node.sig as SignalWithList;
      sig.__activeNode = node.prevActive;
      node.prevActive = null;
      if (node.epoch !== epoch) {
        unlinkSub(node);
        unlinkSignal(node);
        freeNode(node);
      }
      node = next;
    }
  }
}

// ---------- track ---------------------------------------------------------
//
// Full-cleanup + re-run. Used by effects (and one-shot initial setup of
// computeds). Returns a disposer that clears all remaining subs.
//
// Stack-free: saves `currentSubscriber` in a local and restores it in
// `finally`. Nested tracking runs each keep their own local prev; the old
// `subscriberStack` was only ever needed because `suspend/resumeTracking`
// used to push/pop null markers through it. suspend/resume now capture
// the current subscriber directly, so no shared stack is needed.
// ---------------------------------------------------------------------------
export function track(effectFn: () => void, subscriber?: Subscriber): () => void {
  // No explicit subscriber → this is an eagerly-re-running reactive binding
  // (the common `track(commit)` form used by class/style getters, directives,
  // router views, `watch`, `each`, etc.). Route it through `reactiveBinding`
  // so every re-run re-tracks dependencies. Using the body itself as the
  // subscriber (the old behavior) meant re-runs were invoked WITHOUT a tracking
  // context, so signals first read on a later run were never subscribed — the
  // per-run-tracking correctness bug. An EXPLICIT subscriber (e.g. `derived`'s
  // `markDirty`) keeps the run-once semantics below; such callers drive their
  // own re-evaluation via `retrack`.
  if (!subscriber) return reactiveBinding(effectFn);
  cleanup(subscriber);

  const prev = currentSubscriber;
  let savedDepth = 0;
  let savedSuspendSub: Subscriber | null = null;
  if (trackingSuspended) {
    savedDepth = suspendDepth;
    savedSuspendSub = suspendSavedSub;
    suspendDepth = 0;
    suspendSavedSub = null;
    trackingSuspended = false;
  }
  currentSubscriber = subscriber;
  const sub = subscriber as SubWithList;
  // Owner scope (see "Owner scope" above). An explicit subscriber — a
  // derived — has its creation run here: stamp it, `null` included, so a
  // later `retrack()` never mistakes a recompute for a first run.
  if (sub._scope === undefined) sub._scope = currentOwnerScope;
  const prevScope = currentOwnerScope;
  currentOwnerScope = sub._scope;

  try {
    effectFn();
  } finally {
    currentSubscriber = prev;
    currentOwnerScope = prevScope;
    if (savedDepth !== 0) {
      suspendDepth = savedDepth;
      suspendSavedSub = savedSuspendSub;
      trackingSuspended = true;
    }

    // Post-walk: restore each signal's `__activeNode` to what outer
    // tracking contexts had before this track() started. We never do a
    // pre-walk here because cleanup() emptied the dep list up-front.
    for (let n: SubNode | null = sub.depsHead ?? null; n !== null; n = n.subNext) {
      const sig = n.sig as SignalWithList;
      sig.__activeNode = n.prevActive;
      n.prevActive = null;
    }
  }

  // Cache the disposer on the subscriber so repeated track() calls (effects
  // re-running, derived re-setup) don't each allocate a fresh `() => cleanup`
  // closure. For a 10k-subscriber workload this eliminates 10k allocations.
  return sub._dispose ?? (sub._dispose = () => cleanup(subscriber));
}

// ---------- reactiveBinding ------------------------------------------------
//
// Eagerly re-running reactive binding used by the DOM binding paths
// (bindChildNode / bindTextNode / bindAttribute). The subtlety it fixes:
//
//   A bare `track(commit)` registers `commit` ITSELF as the subscriber. On the
//   first run `commit` records its deps, but when a signal later notifies, the
//   drain invokes `commit()` DIRECTLY — with no `currentSubscriber` set and no
//   epoch reset. So `recordDependency` is a no-op on every re-run: deps read
//   for the FIRST time on a later run are never subscribed, and deps no longer
//   read are never pruned. The binding is reactive only to whatever it read on
//   its very first evaluation.
//
// The fix mirrors `effect()` / `derived()`: register a self-retracking
// subscriber. Every notification re-runs `commit` through `retrack`, which
// re-establishes the dependency set per run — adding newly-read deps and
// pruning stale ones. Returns a disposer that tears down all edges.
//
// The `_reentrant` guard makes every `retrack` of a given subscriber mutually
// exclusive. It is REQUIRED for correctness, not just loop safety: a `commit`
// that writes to one of its own deps mid-run (e.g. ErrorBoundary's content
// getter calls `setError` when a child render throws) would otherwise trigger
// the drain to re-invoke the subscriber synchronously, nesting a second
// `retrack` inside the first. The nested run bumps shared dep edges to a newer
// epoch, and the OUTER run's post-walk then prunes those edges as "stale" —
// silently dropping live subscriptions. Skipping the synchronous re-entry
// keeps the epoch bookkeeping single-threaded; the write still re-enqueues the
// subscriber, so the drain re-runs it once the outer run unwinds (eventual
// consistency, bounded by the drain's `tickRepeat` cap).
//
// The guard wraps BOTH the initial run and every notification-driven run.
// ---------------------------------------------------------------------------
export function reactiveBinding(commit: () => void, ownerNode?: unknown, structural?: boolean): () => void {
  return createBinding(commit, ownerNode, structural === true)._dispose as () => void;
}

/**
 * Handle returned by {@link structuralBinding}.
 * @internal
 */
export interface StructuralBinding {
  /** Dispose the binding. Idempotent. */
  stop: () => void;
  /**
   * Run `fn` with this binding as the structural owner, for a render that
   * happens outside the binding's own run (a directive's deferred first
   * render), so what it builds is owned exactly as a later rebuild would be.
   */
  run: <T>(fn: () => T) => T;
  /**
   * Stop every subscriber created under this binding (through `run`, or while
   * it ran) from running again, without disposing anything. Their DOM stays
   * as it is and their disposers stay registered, so a subtree can keep
   * showing its last state, and keep its lifecycle alive, until it is removed.
   * Disposing the binding lifts the freeze. Absent on a structural binding
   * provided by an older copy of the runtime.
   */
  freeze?: () => void;
  /**
   * Resume a frozen binding (its branch was taken back before it finished
   * leaving): the subscribers it skipped re-run, and deferred work waiting on
   * it continues. Unlike `stop`, the subtree stays alive. Absent on an older
   * runtime copy.
   */
  thaw?: () => void;
}

/**
 * A {@link reactiveBinding} whose run may REPLACE the subtree it renders —
 * the binding behind `when`, `match`, `each` and `KeepAlive`. Subscribers
 * created while it runs are owned by it, and the drain runs it before any of
 * them when both are pending (see "Structural ownership").
 * @internal
 */
export function structuralBinding(commit: () => void, ownerNode?: unknown): StructuralBinding {
  const sub = createBinding(commit, ownerNode, true);
  return {
    stop: sub._dispose as () => void,
    run: <T>(fn: () => T): T => asOwner(sub._tok ?? null, fn),
    freeze: () => {
      const s = sub as SubWithList & { _disposed?: boolean };
      if (s._disposed || s._frozen) return;
      s._frozen = true;
      frozenOwners++;
      queueStateCheck();
    },
    thaw: () => {
      if (!sub._frozen) return;
      sub._frozen = false;
      frozenOwners--;
      queueStateCheck();
      settleHeld();
    },
  };
}

function createBinding(commit: () => void, ownerNode: unknown, structural: boolean): SubWithList {
  const run = (): void => {
    const s = subscriber as SubWithList & { _reentrant?: boolean; _disposed?: boolean };
    // A binding can be queued for notification and then disposed before the
    // drain reaches it (e.g. an enclosing when/each row is removed mid-drain).
    // Without this guard, re-running would re-read its signals and RE-SUBSCRIBE
    // the just-cleaned-up edges — a zombie binding that fires forever. Mirrors
    // the effect `disposed` guard so "dispose" reliably means "stop".
    if (s._disposed || s._reentrant) return;
    s._reentrant = true;
    try {
      retrack(commit, subscriber);
    } finally {
      s._reentrant = false;
    }
  };
  const subscriber = run as SubWithList & { _reentrant?: boolean; _disposed?: boolean };

  // Pre-initialize every field the core touches so all binding subscribers
  // share one hidden class (monomorphic inline caches in retrack / cleanup).
  subscriber.depsHead = null;
  subscriber.depsTail = null;
  subscriber._epoch = 0;
  subscriber._structDirty = false;
  subscriber._hasComputedDep = false;
  subscriber._runEpoch = 0;
  subscriber._runs = 0;
  subscriber._reentrant = false;
  subscriber._disposed = false;
  // A binding that fails on a LATER scheduled run is reported from the drain,
  // which has no other way to locate the DOM position it belongs to. Stamping
  // the owning node here is what makes ErrorBoundary routing real for bindings
  // rather than only for errors raised during synchronous rendering.
  subscriber._errorPhase = "binding";
  subscriber._errorNode = ownerNode;
  subscriber._tok = null;
  subscriber._owner = null;
  subscriber._frozen = false;
  if (structural) subscriber._tok = { sub: subscriber };

  // Initial run establishes the first dependency set (guarded, see above).
  //
  // It is wrapped because a commit that reads a signal and THEN throws would
  // otherwise leave a subscriber nobody can reach: `retrack` has already linked
  // the edge, but the throw escapes before the disposer below exists, so no
  // caller ever receives one. The binding is then a zombie — the next write to
  // that signal re-runs the commit and mutates DOM belonging to a construction
  // that failed. For `enhance()` that silently broke the documented transaction
  // ("a failed setup claims nothing"): its rollback drains a teardown list the
  // binding was never added to.
  //
  // Unwinding here is what makes "the binding was never created" true rather
  // than merely intended. The subscriber is marked disposed first, so anything
  // already queued for it in the current drain is skipped by the guard above;
  // the owner node is dropped so a failed binding cannot retain a DOM subtree;
  // and the edges go through the same `cleanup()` every disposal uses, so there
  // is exactly one place that knows how to unlink a subscriber. The original
  // error is rethrown untouched — the caller's `catch` must see what its own
  // code threw, not a framework wrapper.
  try {
    run();
  } catch (err) {
    subscriber._disposed = true;
    subscriber._errorNode = undefined;
    if (subscriber._tok != null) {
      subscriber._tok.sub = null;
      // Its run may have captured the lifecycle (`lifecycleScope()`) first.
      if (endWatchers.size !== 0 || stateWatchers.size !== 0) notifyEnded();
    }
    cleanup(subscriber);
    throw err;
  }

  subscriber._dispose = () => {
    (subscriber as { _disposed?: boolean })._disposed = true;
    const wasFrozen = subscriber._frozen === true;
    if (wasFrozen) {
      subscriber._frozen = false;
      frozenOwners--;
    }
    // Drop the DOM reference so a disposed binding cannot keep a detached
    // subtree alive through the subscriber object.
    subscriber._errorNode = undefined;
    // Release every subscriber this one owned (see `OwnerToken`).
    if (subscriber._tok != null) {
      subscriber._tok.sub = null;
      // Work bound to this subtree's lifetime is torn down now, before
      // anything it skipped is re-queued; work waiting on it to resume
      // learns that it ended.
      if (endWatchers.size !== 0 || stateWatchers.size !== 0) notifyEnded();
      // What that teardown disposed while it was skipped (a paused branch's
      // `lifecycleScope()` effect) is dropped now, not kept for a resume.
      if (skippedWhileHeld.size !== 0) dropReleasedSkipped();
      if (wasFrozen || waiters.size !== 0) settleHeld();
    }
    cleanup(subscriber);
  };
  return subscriber;
}

// ---------- recordDependency ----------------------------------------------
//
// Called for every signal read inside a tracking context. O(1) in all cases
// via the `signal.__activeNode` back-pointer:
//
//   * Pre-walk (retrack) or recordDependency-at-first-read (track) sets
//     `signal.__activeNode` to the edge for the current subscriber.
//   * Subsequent reads see `__activeNode.sub === currentSubscriber` and
//     refresh epoch in place — no linked-list walk.
//
// This is Preact Signals' approach. Without it, a subscriber with N deps
// (e.g. a sink effect in a wide fan-out graph) pays O(N²) per track run.
// ---------------------------------------------------------------------------
export function recordDependency(signal: ReactiveSignal) {
  if (!currentSubscriber) return;

  const sub = currentSubscriber as SubWithList;
  const sig = signal as SignalWithList;
  const epoch = sub._epoch ?? 0;

  // Stamp the version the subscriber is observing RIGHT NOW. `depsChanged`
  // compares against this before re-running the subscriber, so it must be the
  // version of the value actually being returned to the caller — `derived()`
  // therefore settles its value and bumps `__v` BEFORE calling us.
  // `?? Number.NaN` marks an unversioned source as permanently "changed".
  // O(1) dup check: if the signal's active edge already points at us,
  // it's a re-read within this run (or the first touch of an edge that
  // survived from the previous run). Refresh the epoch and version stamp.
  //
  // This is the hottest branch in the engine — a wide fan-in re-reads hundreds
  // of stable edges per run — so it does the minimum: no computed-detection
  // check, which the new-edge path below handles instead.
  const active = sig.__activeNode ?? null;
  if (active !== null && active.sub === sub) {
    active.epoch = epoch;
    active.depVersion = sig.__v ?? Number.NaN;
    return;
  }

  // Only a computed can be dirty-but-unchanged, so only a computed makes the
  // drain's stabilization check worth running for this subscriber. A computed
  // dependency can only ENTER the dep set here, and the flag is sticky (a
  // subscriber that later drops the computed merely pays for one redundant
  // walk, which is safe), so the check belongs on this cold path rather than on
  // every re-read above.
  if (sig._validate !== undefined) sub._hasComputedDep = true;

  // New edge. Stash whatever `__activeNode` was (may be null, may be an
  // outer tracking context's node) into `prevActive` so the post-walk
  // restores it.
  subscriberEpochCounter++;
  const node = allocNode(signal, sub, epoch);
  node.depVersion = sig.__v ?? Number.NaN;
  node.prevActive = active;
  sig.__activeNode = node;
  linkSub(sub, node);
  linkSignal(sig, node);
  sub._structDirty = true;
}

// ---------- cleanup --------------------------------------------------------
//
// Tear down every edge attached to this subscriber. Called by track() before
// re-running and by the dispose handle. Nodes are returned to the pool.
//
// Exported so callers can dispose a subscriber without track() having to
// allocate a per-call closure `() => cleanup(sub)`. Effect.ts calls this
// directly on dispose, eliminating ~1 closure allocation per track() call.
// ---------------------------------------------------------------------------
export function cleanup(subscriber: Subscriber): void {
  const sub = subscriber as SubWithList;
  // A torn-down subscriber must not keep its owner's closure (and through it
  // the owner's DOM range) reachable. Tested first so subscribers that never
  // had an owner — every computed — keep their hidden class.
  if (sub._owner != null) sub._owner = null;
  let node = sub.depsHead ?? null;
  // We clear the subscriber's head/tail up-front so we don't have to
  // repeatedly adjust them while unlinking — each node still needs its own
  // signal-side unlink to maintain the signal's list invariant.
  sub.depsHead = null;
  sub.depsTail = null;
  while (node) {
    const next = node.subNext;
    unlinkSignal(node);
    freeNode(node);
    node = next;
  }
}

// ---------- Cycle detection -----------------------------------------------
//
// Per-subscriber repeat count within a single drain. A subscriber that fires
// more than `maxSubscriberRepeats` times in one drain is almost certainly a
// write-reads-self cycle — bail loudly instead of wasting cycles. Counts
// live on the subscriber itself via an epoch to avoid end-of-drain walks.
// ---------------------------------------------------------------------------
// A subscriber that fires more than this many times in ONE drain is treated as
// a write-reads-self cycle.
//
// WHY 1000 AND NOT A TIGHTER BOUND: this is a cycle heuristic, and the only
// thing separating "cycle" from "legitimate deep cascade" is how many times a
// subscriber legitimately re-runs. A fan-in subscriber observing an N-link
// cascade re-runs N times — entirely finite and correct. The previous ceiling
// of 50 misclassified such graphs as cycles and, worse, aborted the whole
// drain, so a 60-link cascade terminated half-propagated with WRONG values in
// the un-drained tail. A genuine infinite cycle still terminates here in
// microseconds; a legitimate graph deeper than this is vanishingly rare, and
// `maxDrainIterations` remains the absolute backstop.
let maxSubscriberRepeats = 1000;
let maxDrainIterations = 1_000_000;
let drainEpoch = 0;

// Subscribers that tripped the repeat ceiling during the CURRENT drain.
// They are skipped for the remainder of the drain instead of aborting it —
// see `drainQueue`. Cleared when the outermost drain completes.
const quarantined = new Set<Subscriber>();

/**
 * Cap how many times one subscriber may re-run within a single drain before it
 * is quarantined as a runaway cycle. A safety valve, not a tuning knob.
 *
 * @param n New limit; ignored unless finite and positive.
 * @returns The previous limit, so a caller can restore it.
 */
export function setMaxSubscriberRepeats(n: number): number {
  const prev = maxSubscriberRepeats;
  if (Number.isFinite(n) && n > 0) maxSubscriberRepeats = Math.floor(n);
  return prev;
}

/**
 * Cap how many passes one notification drain may make before giving up on a
 * self-refeeding update cycle.
 *
 * @param n New limit; ignored unless finite and positive.
 * @returns The previous limit, so a caller can restore it.
 */
export function setMaxDrainIterations(n: number): number {
  const prev = maxDrainIterations;
  if (Number.isFinite(n) && n > 0) maxDrainIterations = Math.floor(n);
  return prev;
}

function tickRepeat(sub: Subscriber): boolean {
  const s = sub as SubWithList;
  if (s._runEpoch !== drainEpoch) {
    s._runEpoch = drainEpoch;
    s._runs = 1;
    return false;
  }
  s._runs = (s._runs ?? 0) + 1;
  return s._runs > maxSubscriberRepeats;
}

function cycleError(sub: Subscriber): void {
  const name = (sub as SubWithList).__name ?? "<unnamed>";
  reportError(
    new Error(
      `subscriber "${name}" fired more than ${maxSubscriberRepeats} times — ` +
        "likely a write-reads-self cycle between effects/signals. This subscriber is " +
        "quarantined for the rest of this update; other pending work still runs.",
    ),
    { phase: "scheduler", name },
  );
}

function absoluteDrainError(): void {
  reportError(
    new Error(
      `Notification drain exceeded ${maxDrainIterations} iterations — ` +
        "absolute safety net tripped. Breaking to prevent infinite loop.",
    ),
    { phase: "scheduler" },
  );
}

// ---------- Drain ---------------------------------------------------------

function drainQueue(): void {
  let i = 0;
  while (i < pendingQueue.length) {
    if (i >= maxDrainIterations) {
      absoluteDrainError();
      break;
    }
    const sub = pendingQueue[i++];
    // Remove from pendingSet BEFORE invoking so a cascading write during
    // this sub's execution can re-enqueue it. Enables sibling-effect
    // convergence; tickRepeat caps runaway loops.
    //
    // A queue slot whose subscriber is no longer pending was already run
    // ahead of its turn as a structural owner (see `runPendingOwners`), so the
    // slot is spent. Outside that case every slot at or after `i` is pending:
    // a subscriber is pushed only while absent from the set.
    if (!pendingSet.delete(sub)) continue;

    // Run any pending structural owner of this subscriber first. If it
    // replaces the branch `sub` lives in, `sub` is disposed by the time it
    // runs below and its disposed guard makes the run a no-op.
    if ((sub as SubWithList)._owner != null && pendingSet.size > 0) {
      runPendingOwners(sub as SubWithList);
      // The owner's run re-queued `sub`; it runs once, at its new slot.
      if (pendingSet.has(sub)) continue;
    }

    runQueued(sub);
  }
}

/**
 * Run, outermost first, every owner of `sub` that is itself waiting in the
 * queue. Re-walks after each run: an inner owner may still be pending once the
 * outer one has decided to keep its branch.
 */
function runPendingOwners(sub: SubWithList): void {
  for (;;) {
    let outer: SubWithList | null = null;
    for (let t = sub._owner ?? null; t !== null; ) {
      const o = t.sub;
      // A disposed owner ends the chain: it owns nothing that can still run.
      if (o === null) break;
      if (pendingSet.has(o)) outer = o;
      t = o._owner ?? null;
    }
    if (outer === null) return;
    pendingSet.delete(outer);
    runQueued(outer);
  }
}

/** Run one dequeued subscriber through the drain's gates. */
function runQueued(sub: Subscriber): void {
  // Owned by a frozen subtree (a branch playing its leave transition): it keeps
  // its last output and does not run. Its dependency edges stay until the
  // subtree is disposed, so a later write just lands here again.
  if ((frozenOwners !== 0 || heldRoots.size !== 0) && isHeld(sub as SubWithList)) {
    skippedWhileHeld.add(sub as SubWithList);
    return;
  }
  // An offender identified earlier in THIS drain stays parked. Skipping only
  // the offender is what breaks the cycle — a quarantined subscriber stops
  // writing, so its partner stops being re-enqueued.
  if (quarantined.size > 0 && quarantined.has(sub)) return;

  // Stabilization gate: an upstream source changing does not mean this
  // subscriber's observable inputs changed. Checked BEFORE tickRepeat so a
  // suppressed run never counts toward the cycle ceiling.
  //
  // Skipped entirely for subscribers with no computed dependency: they were
  // enqueued by a source that provably changed value, so the walk could only
  // ever return true. This keeps the plain-signal hot path allocation- and
  // traversal-free, which is what the un-batched update workload exercises.
  if ((sub as SubWithList)._hasComputedDep === true && !depsChanged(sub as SubWithList)) return;

  if (tickRepeat(sub)) {
    cycleError(sub);
    // Quarantine the offender and KEEP DRAINING. Aborting the whole queue
    // here let one pathological subscriber discard unrelated, already-valid
    // pending work — leaving legitimate effects un-run and application state
    // half-updated. Containment must be scoped to the offender.
    quarantined.add(sub);
    return;
  }

  // Each re-run registers into the transaction that created this subscriber
  // — nothing, for one created outside any (see withDisposerRollback).
  const pushed = beginDisposerCapture((sub as SubWithList)._cap ?? null);
  try {
    safeInvoke(sub);
  } finally {
    if (pushed) endDisposerCapture();
  }
}

/**
 * Flush queued signal notifications, running every dirty subscriber.
 *
 * Re-entrant calls are ignored: a write performed from inside a subscriber adds
 * to the queue the current drain is already working through, rather than
 * starting a nested one.
 *
 * @returns Nothing.
 */
export function drainNotificationQueue(): void {
  if (notifyDepth > 0) return;
  notifyDepth++;
  drainEpoch++;
  try {
    drainQueue();
  } finally {
    notifyDepth--;
    if (notifyDepth === 0) {
      pendingQueue.length = 0;
      pendingSet.clear();
      // Quarantine is scoped to a single drain: a cycle broken here should not
      // permanently disable the subscriber for later, unrelated transactions.
      if (quarantined.size > 0) quarantined.clear();
    }
  }
}

// ---------- propagateDirty ------------------------------------------------
//
// Walks downstream from a changed signal, marking computed subscribers dirty
// and enqueuing effect subscribers. Iterative via a module-level worklist so
// deep chains (1000+ levels) don't consume the JS call stack.
// ---------------------------------------------------------------------------
function propagateDirty(sub: Subscriber): void {
  sub(); // markDirty: sets the computed's _d flag
  const rootSig: ReactiveSignal | undefined = (sub as SubWithList)._sig;
  if (!rootSig) return;

  const stack = propagateStack;
  const baseLen = stack.length;
  stack.push(rootSig);

  while (stack.length > baseLen) {
    const sig = stack.pop() as SignalWithList;
    let node = sig.subsHead ?? null;
    while (node) {
      const s = node.sub as SubWithList | null;
      // node.sub is null only inside freeNode — shouldn't happen mid-walk,
      // but the guard keeps us safe against a freed-but-still-linked corner
      // case during a throwing effect body.
      if (s) {
        if (s._c) {
          const nSig = s._sig as (SignalWithList & { _d?: boolean }) | undefined;
          if (nSig) {
            // Avoid redundant downstream walks when the same signal is
            // reached by multiple diamond paths — mark dirty inline and
            // only push the signal if it wasn't already dirty.
            //
            // A computed left dirty by a FAILED recompute is the exception:
            // it was already dirty before this write, yet its dependents are
            // not queued — they ran and received the error. Skipping it here
            // would stop the write from ever reaching them again, so a reader
            // behind a failed intermediate computed never recovered. Clearing
            // `_f` keeps diamond deduplication within this walk.
            if (!nSig._d || nSig._f === true) {
              nSig._d = true;
              nSig._f = false;
              stack.push(nSig);
            }
            // Defensive: every `_c` (computed) subscriber carries a `_sig`
            // (set in derived()), so this fallback is unreachable in practice.
            /* v8 ignore next 3 */
          } else {
            s();
          }
        } else if (!pendingSet.has(s)) {
          pendingSet.add(s);
          pendingQueue.push(s);
        }
      }
      node = node.sigNext;
    }
  }
}

// ---------- Public notification entrypoints ------------------------------

export function queueSignalNotification(signal: ReactiveSignal): void {
  const sig = signal as SignalWithList;
  let node = sig.subsHead ?? null;
  while (node) {
    const s = node.sub as SubWithList | null;
    if (s) {
      if (s._c) {
        propagateDirty(s);
      } else if (!pendingSet.has(s)) {
        pendingSet.add(s);
        pendingQueue.push(s);
      }
    }
    node = node.sigNext;
  }
}

// ---------- Batched notifications -----------------------------------------
//
// A write inside `batch()` is split in two. Its INVALIDATION happens at once:
// every computed downstream is marked dirty, so a read later in the batch body
// recomputes instead of returning the value from before the write. The
// EXECUTION of effects and bindings waits: the ones the write reaches are set
// aside here and queued when the outermost batch ends.
//
// They are kept apart from `pendingQueue` because a drain can start while the
// batch is open (a resumed branch calls `settleHeld`), and it must not run them
// early or clear them.
// ---------------------------------------------------------------------------
let heldQueue: Subscriber[] = [];
let heldSet = new Set<Subscriber>();

/** Exchange the held subscribers with the pending ones. */
function swapHeld(): void {
  const queue = pendingQueue;
  const set = pendingSet;
  pendingQueue = heldQueue;
  pendingSet = heldSet;
  heldQueue = queue;
  heldSet = set;
}

/**
 * Invalidate what `signal` reaches, and hold its effects for {@link drainBatchedNotifications}.
 *
 * Writing the same signal again while nothing has re-run or subscribed reaches
 * exactly the same subscribers, so the walk is skipped: N writes of one signal
 * stay one walk, in whatever order the signals of a batch are written. This
 * holds for one subscriber too: a computed can have any number behind it.
 */
export function queueBatchedNotification(signal: ReactiveSignal): void {
  const sig = signal as SignalWithList;
  if (sig._b === subscriberEpochCounter) return;
  sig._b = subscriberEpochCounter;
  swapHeld();
  try {
    queueSignalNotification(sig);
  } finally {
    swapHeld();
  }
}

/** The outermost batch ended: queue the held effects and drain. */
export function drainBatchedNotifications(): void {
  // No walk of this batch counts for a later one.
  subscriberEpochCounter++;
  const queue = heldQueue;
  const set = heldSet;
  // Nothing pending, as usual: the held pair becomes the pending one.
  if (pendingQueue.length === 0) swapHeld();
  const merge = set !== pendingSet;
  for (const sub of queue) {
    // No edges left: it was disposed during the batch. The drain passes over a
    // slot whose subscriber is not in the set.
    if ((sub as SubWithList).depsHead == null) set.delete(sub);
    else if (merge && !pendingSet.has(sub)) {
      pendingSet.add(sub);
      pendingQueue.push(sub);
    }
  }
  if (merge) {
    queue.length = 0;
    set.clear();
  }
  drainNotificationQueue();
}

/**
 * Mark every subscriber of `signal` dirty and queue them for the next drain.
 *
 * @param signal The signal that changed.
 * @returns Nothing.
 */
export function notifySubscribers(signal: ReactiveSignal) {
  const sig = signal as SignalWithList;
  const head = sig.subsHead;
  if (!head) return;

  if (notifyDepth > 0) {
    // Cascading: enqueue everything with dedup.
    let node: SubNode | null = head;
    while (node) {
      const s = node.sub as SubWithList | null;
      if (s) {
        if (s._c) {
          propagateDirty(s);
        } else if (!pendingSet.has(s)) {
          pendingSet.add(s);
          pendingQueue.push(s);
        }
      }
      node = node.sigNext;
    }
    return;
  }

  // Outermost notification: snapshot direct subs into the queue, then drain.
  // Using the existing pendingQueue/pendingSet keeps the drain semantics
  // (eventual-consistency via pre-invoke pendingSet.delete) identical to the
  // Set-based implementation.
  notifyDepth++;
  drainEpoch++;
  try {
    let node: SubNode | null = head;
    while (node) {
      const s = node.sub as SubWithList | null;
      if (s) {
        if (s._c) {
          propagateDirty(s);
        } else if (!pendingSet.has(s)) {
          pendingSet.add(s);
          pendingQueue.push(s);
        }
      }
      node = node.sigNext;
    }
    drainQueue();
  } finally {
    notifyDepth--;
    if (notifyDepth === 0) {
      pendingQueue.length = 0;
      pendingSet.clear();
      // Quarantine is scoped to a single drain: a cycle broken here should not
      // permanently disable the subscriber for later, unrelated transactions.
      if (quarantined.size > 0) quarantined.clear();
    }
  }
}

// ---------- Devtools helpers ----------------------------------------------

/** O(1) subscriber count for devtools / introspection. */
export function getSubscriberCount(signal: ReactiveSignal): number {
  return (signal as SignalWithList).__sc ?? 0;
}

/** Return the signals a subscriber currently depends on, in record order. */
export function getSubscriberDeps(subscriber: Subscriber): ReactiveSignal[] {
  const sub = subscriber as SubWithList;
  const out: ReactiveSignal[] = [];
  let node = sub.depsHead ?? null;
  while (node) {
    if (node.sig) out.push(node.sig);
    node = node.subNext;
  }
  return out;
}

/** Iterate subscribers of a signal (devtools graph walk). */
export function forEachSubscriber(signal: ReactiveSignal, visit: (sub: Subscriber) => void): void {
  let node = (signal as SignalWithList).subsHead ?? null;
  while (node) {
    const s = node.sub;
    if (s) visit(s);
    node = node.sigNext;
  }
}
