/**
 * Structural sharing for the data layer.
 *
 * A refetch almost always produces a brand-new object graph, even when the
 * server sent back exactly what it sent last time. Committing that graph to a
 * signal notifies every subscriber — signals compare with `Object.is` — so a
 * background refresh that changed nothing still re-ran every binding reading
 * the data, and a `when(() => q.data(), …)` or a `() => q.data() && Form()`
 * child rebuilt its subtree and threw away whatever the user was typing.
 *
 * `replaceEqualDeep(prev, next)` reconciles the new graph against the old one:
 *
 * - deeply equal → returns `prev` itself, so the signal write is a no-op and
 *   nothing is notified;
 * - partially equal → returns a new container in which every unchanged
 *   subtree is the OLD reference, so an `each()` keyed by reference, a
 *   `derived` over one branch, or an `equals`-less signal holding a sub-object
 *   stays stable while only the changed path gets fresh identities.
 *
 * Only plain objects (prototype `Object.prototype` or `null`) and arrays are
 * reconciled. Everything else — Date, Map, Set, class instances — is opaque
 * and compared by identity: its enumerable keys say nothing about its state,
 * and rebuilding it as a plain object would change its type.
 *
 * Internal to the data layer; not re-exported from `data.ts`.
 */

/**
 * The public knob shared by `query()` and `resource()`.
 *
 * - `true` (default) — reconcile with {@link replaceEqualDeep}.
 * - `false` — commit every result as-is (a fresh reference notifies).
 * - a function — custom reconciliation. It receives the previously committed
 *   value and the new one and returns what to commit; returning `prev` means
 *   "unchanged" and notifies nobody.
 */
export type StructuralSharingOption<T> = boolean | ((prev: T, next: T) => T);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isPlainArray(value: unknown): value is unknown[] {
  // `Array.isArray` alone admits subclasses; those carry behaviour that a
  // rebuilt plain array would silently drop.
  return Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype;
}

/**
 * Recursion state for one reconciliation.
 *
 * `path` maps every `next` container on the current recursion path to its
 * depth, and every container already reconciled to {@link DONE}. Data with
 * back-references (`{ children: [{ parent: root }] }`) used to recurse until the
 * stack overflowed, on every single commit. Reaching a container that is on the
 * path is a cycle; reaching a finished one means `next` shares a subgraph.
 *
 * `cycleTo` is the shallowest depth a cycle below the current frame points
 * back to. Every container from that depth down to the back-reference is part
 * of the cycle, and none of them may be rebuilt or swapped for an old one: a
 * copy would leave the back-reference pointing at the ORIGINAL object, and an
 * old reference would pair `prev`'s cycle with `next`'s. Those containers are
 * returned as `next` unchanged — the branch is treated as changed, never
 * shared.
 */
interface Walk {
  path: Map<object, number>;
  cycleTo: number;
  /**
   * Whether `next` (`root`) is free of cycles: unknown until the walk first
   * reaches a finished container again, which a plain tree never does.
   */
  acyclic: boolean | undefined;
  root: unknown;
  /**
   * Completed pairs, recorded once `next` is known to be acyclic: the result
   * of every (`next`, `prev`) pair of containers reconciled since. A shared
   * subgraph (one object reachable along several paths) was reconciled again
   * along every path, so a graph that doubles its fan-in at each level took
   * 2^depth visits for depth + 1 objects. Both objects are the key: a `next`
   * container met against several `prev`s, alternately, keeps every result.
   *
   * Reusing a pair is exact only without cycles, because a walk that can reach
   * the current path depends on that path. A cyclic `next` records nothing and
   * is walked exactly as before.
   *
   * Containers finished before recording started are walked once more when
   * reached again, and may yield a second, equal copy; each is recorded then,
   * so the whole reconciliation stays within twice the work of a tree walk.
   */
  done: Map<object, Map<object, unknown>> | null;
}

/** `path` value of a container that has been reconciled. */
const DONE = -1;

function newWalk(root: unknown): Walk {
  return {
    path: new Map(),
    cycleTo: Number.POSITIVE_INFINITY,
    acyclic: undefined,
    root,
    done: null,
  };
}

function isContainer(value: unknown): value is object {
  return isPlainArray(value) || isPlainObject(value);
}

/**
 * The children `reconcile()` may descend into: every own array index up to
 * `length`, enumerable or not, and an object's own enumerable string keys.
 */
function childrenOf(node: object): unknown[] {
  if (!Array.isArray(node)) return Object.values(node);
  const children: unknown[] = [];
  for (let i = 0; i < node.length; i++) {
    if (Object.hasOwn(node, i)) children.push(node[i]);
  }
  return children;
}

/**
 * Whether no plain object or array reachable from `root` through plain objects
 * and arrays reaches itself again, following the same edges `reconcile()` can.
 * Iterative, and linear in the distinct containers: a shared subgraph is
 * entered once.
 */
function isAcyclic(root: unknown): boolean {
  if (!isContainer(root)) return true;
  // On the current DFS path -> true; finished -> false.
  const state = new Map<object, boolean>();
  const stack: Array<{ node: object; children: unknown[]; next: number }> = [];
  const enter = (node: object) => {
    state.set(node, true);
    stack.push({ node, children: childrenOf(node), next: 0 });
  };
  enter(root);
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.next === frame.children.length) {
      state.set(frame.node, false);
      stack.pop();
      continue;
    }
    const child = frame.children[frame.next++];
    if (!isContainer(child)) continue;
    const onPath = state.get(child);
    if (onPath === true) return false;
    if (onPath === undefined) enter(child);
  }
  return true;
}

function reconcile(prev: unknown, next: unknown, depth: number, walk: Walk, newRoot: boolean): unknown {
  if (Object.is(prev, next)) return prev;

  const arrays = isPlainArray(prev) && isPlainArray(next);
  if (!arrays && !(isPlainObject(prev) && isPlainObject(next))) return next;
  // `{}` vs `Object.create(null)`: equal keys, but returning `prev` would hand
  // back a different kind of object than the caller just produced.
  if (Object.getPrototypeOf(prev) !== Object.getPrototypeOf(next)) return next;

  const nextObject = next as object;
  const seenAt = walk.path.get(nextObject);
  if (seenAt !== undefined && seenAt !== DONE) {
    walk.cycleTo = Math.min(walk.cycleTo, seenAt);
    return next;
  }
  if (seenAt === DONE) {
    // A finished container reached again along another path. The first time,
    // find out whether pairs can be reused; this subtree is walked once more,
    // and recorded from then on.
    if (walk.acyclic === undefined) {
      walk.acyclic = isAcyclic(walk.root);
      if (walk.acyclic) walk.done = new Map();
    }
    const results = walk.done?.get(nextObject);
    if (results?.has(prev as object)) return results.get(prev as object);
  }

  const prevRecord = prev as Record<string | number, unknown>;
  const nextRecord = next as Record<string | number, unknown>;
  const nextKeys: Array<string | number> = arrays
    ? Array.from({ length: (next as unknown[]).length }, (_, i) => i)
    : Object.keys(nextRecord);
  const prevSize = arrays ? (prev as unknown[]).length : Object.keys(prevRecord).length;

  // Allocated only once the result can be neither `prev` nor `next`: most
  // reconciliations end with one of the two, and building a candidate copy of
  // every container they traverse was most of their allocation.
  let copy: Record<string | number, unknown> | null = null;

  // `allFromPrev`: every child resolved to the old reference → `prev` is equal.
  // `allFromNext`: no child was swapped for an old one → `next` already IS the
  // shared result, so return it rather than an identical copy (idempotency).
  let allFromPrev = prevSize === nextKeys.length;
  let allFromNext = true;

  const outerCycleTo = walk.cycleTo;
  walk.cycleTo = Number.POSITIVE_INFINITY;
  walk.path.set(nextObject, depth);
  for (let k = 0; k < nextKeys.length; k++) {
    const key = nextKeys[k]!;
    // Array indices are iterated by length, so a hole is visited too. It must
    // stay a hole: a hole and an explicit `undefined` are different arrays
    // (`0 in a`, `Object.keys`, `map` and `forEach` all tell them apart), so
    // comparing by value made `[ <empty> ]` → `[undefined]` look unchanged and
    // the fetch notified nobody. The hole is not written into `copy`, which
    // was created with holes; writing `undefined` would turn it into a real
    // element.
    if (arrays && !Object.hasOwn(nextRecord, key)) {
      if (allFromPrev && Object.hasOwn(prevRecord, key)) {
        // Every earlier child resolved to its `prev` child.
        if (copy === null && !allFromNext) copy = startCopy(next as unknown[], nextKeys, prevRecord, k);
        allFromPrev = false;
      }
      continue;
    }
    const nextChild = nextRecord[key];
    // A key absent from `prev` has nothing to share with. `hasOwn` rather than
    // a value check so `{ a: undefined }` → `{ b: undefined }` is a change, and
    // a hole in `prev` → a real element in `next` is one too.
    const hasPrev = Object.hasOwn(prevRecord, key);
    const shared = hasPrev ? reconcile(prevRecord[key], nextChild, depth + 1, walk, false) : nextChild;
    const fromPrev: boolean = allFromPrev && hasPrev && Object.is(shared, prevRecord[key]);
    const fromNext: boolean = allFromNext && Object.is(shared, nextChild);
    if (copy === null && !fromPrev && !fromNext) {
      // The first child after which the result can be neither `prev` nor
      // `next`. Every earlier child resolved to the source whose flag was
      // still set: the `next` child while `allFromNext` held, else the `prev`
      // one.
      copy = startCopy(next as object, nextKeys, allFromNext ? nextRecord : prevRecord, k);
    }
    if (copy !== null) assign(copy, key, shared);
    allFromPrev = fromPrev;
    allFromNext = fromNext;
  }
  walk.path.set(nextObject, DONE);
  const reached = walk.cycleTo;
  // A cycle pointing at THIS container is closed here; one pointing higher is
  // still open and marks the ancestors in between.
  walk.cycleTo = Math.min(outerCycleTo, reached < depth ? reached : Number.POSITIVE_INFINITY);

  if (reached <= depth) return next;
  let result: unknown;
  if (allFromPrev && !newRoot) result = prev;
  else if (allFromNext) result = next;
  // No copy yet means every child resolved to its `prev` child: an explicit
  // write (`newRoot`) still gets a new top-level reference.
  else result = copy ?? startCopy(next as object, nextKeys, prevRecord, nextKeys.length);
  // Recorded only for an acyclic `next`. (`newRoot` applies at depth 0: the
  // root is never reached again without a cycle.)
  if (walk.done) {
    let results = walk.done.get(nextObject);
    if (!results) walk.done.set(nextObject, (results = new Map()));
    results.set(prev as object, result);
  }
  return result;
}

/**
 * The copy `reconcile()` returns once neither `prev` nor `next` can be, holding
 * the first `count` keys of `next`, each taken from `source`. Array holes stay
 * holes: the copy is created with them, and nothing is written there.
 */
function startCopy(
  next: object,
  nextKeys: Array<string | number>,
  source: Record<string | number, unknown>,
  count: number,
): Record<string | number, unknown> {
  const arrays = Array.isArray(next);
  const copy: Record<string | number, unknown> = arrays
    ? (new Array(nextKeys.length) as unknown as Record<number, unknown>)
    : Object.create(Object.getPrototypeOf(next));
  for (let j = 0; j < count; j++) {
    const key = nextKeys[j]!;
    if (arrays && !Object.hasOwn(next, key)) continue;
    assign(copy, key, source[key]);
  }
  return copy;
}

/**
 * `copy[key] = value`, except `"__proto__"`, which is DEFINED, never assigned.
 * `copy` inherits from `Object.prototype`, so `copy["__proto__"] = x` would
 * invoke the inherited setter and turn a JSON payload's OWN `"__proto__"` key
 * into the rebuilt object's prototype — `{"__proto__": {"isAdmin": true}}` from
 * a server response surfacing as an inherited `data.isAdmin === true`. It is
 * the only key with an inherited setter, so every other key keeps the cheap
 * assignment rather than paying for a descriptor on large payloads.
 */
function assign(copy: Record<string | number, unknown>, key: string | number, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(copy, key, { value, writable: true, enumerable: true, configurable: true });
  } else {
    copy[key] = value;
  }
}

/**
 * Return `prev` when `next` is deeply equal to it; otherwise return a value
 * equal to `next` that reuses every unchanged subtree of `prev`.
 *
 * Idempotent in its second argument: `replaceEqualDeep(prev, x)` where `x` is
 * itself a previous result returns `x` unchanged rather than a fresh copy.
 *
 * Cyclic data never throws: a container that is part of a cycle is returned as
 * `next` unshared (see {@link Walk}).
 */
export function replaceEqualDeep<T>(prev: unknown, next: T): T {
  return reconcile(prev, next, 0, newWalk(next), false) as T;
}

/**
 * Apply a {@link StructuralSharingOption}.
 *
 * `prev === undefined` means "nothing committed yet" — there is nothing to
 * share with, and a custom function is not asked to reconcile against a value
 * that never existed.
 *
 * `explicit` marks a value the caller WROTE (`setQueryData`, `resource.mutate`)
 * rather than one that was fetched. A fetched result is fully shared: deeply
 * equal means "nothing happened". An explicit write handing over a new
 * top-level reference is a statement that something changed — commonly an
 * in-place edit followed by `return { ...prev }`, where every child is still
 * `===` its old self and full sharing would hand back `prev` and drop the
 * write. So when `next !== prev`, the result is always a new top-level
 * reference: the default reconciliation still reuses every unchanged subtree
 * beneath it, and a custom function that answers `prev` is overridden with
 * `next`.
 */
export function applyStructuralSharing<T>(
  option: StructuralSharingOption<T>,
  prev: T | undefined,
  next: T,
  explicit = false,
): T {
  if (option === false || prev === undefined) return next;
  const forceNew = explicit && !Object.is(prev, next);
  if (typeof option === "function") {
    const shared = option(prev, next);
    return forceNew && Object.is(shared, prev) ? next : shared;
  }
  return reconcile(prev, next, 0, newWalk(next), forceNew) as T;
}
