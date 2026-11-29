/**
 * Lifecycle hooks for SibuJS components.
 *
 * These hooks schedule callbacks to run after the component's DOM
 * has been mounted or when it is removed from the document.
 *
 * @example
 * ```ts
 * function MyComponent() {
 *   onMount(() => {
 *     console.log("Component is in the DOM");
 *   });
 *
 *   onUnmount(() => {
 *     console.log("Component was removed");
 *   });
 *
 *   return div("Hello");
 * }
 * ```
 */

import { getOwnerScope, runWithOwnerScope } from "../../reactivity/track";
import { type RuntimeErrorPhase, reportError } from "../errors";
import { isSSR } from "../ssr-context";
import { registerDisposer } from "./dispose";

type CleanupFn = () => void;

/**
 * What an `onMount` callback may return: nothing, or a cleanup function.
 * `void` rather than `undefined`, because a block body with no `return` is
 * inferred as `() => void`. Any other return value — including a promise — is
 * not part of this type.
 */
// biome-ignore lint/suspicious/noConfusingVoidType: intentional "cleanup or nothing" return — `undefined` would reject a block body with no `return`.
type MountCallback = () => void | CleanupFn;

/**
 * `fn`, pinned to the owner scope `scope`: it runs in that scope wherever it is
 * eventually called from — a dispose walk, the mutation observer, another
 * owner's teardown — and `null` ("no scope") is pinned like any other value.
 *
 * Lifecycle callbacks are stored and invoked later by someone else, so the scope
 * current at invocation time says nothing about who they belong to. A callback
 * belongs to the render that registered it. (`bindOwnerScope` is not enough
 * here: it leaves an unscoped callback to inherit its caller's scope.)
 */
function pinScope<R>(scope: unknown, fn: () => R): () => R {
  return () => (getOwnerScope() === scope ? fn() : runWithOwnerScope(scope, fn));
}

/** Safely invoke a lifecycle callback, containing and REPORTING any failure.
 *  Returns the callback's return value (used to capture onMount cleanup functions).
 *
 *  The callback is user code. Containment keeps one broken hook from aborting
 *  the rest of the lifecycle run, but reporting it only through `devWarn` made
 *  it vanish entirely in production — the failure pattern the central pipeline
 *  exists to remove. Unmount-side hooks are reported as `"cleanup"`, mount-side
 *  as `"effect"`; neither carries a node, because a hook may well be running
 *  after its element has already been detached. */
function safeCall(cb: () => unknown, hookName: string): unknown {
  try {
    return cb();
  } catch (err) {
    const phase: RuntimeErrorPhase = hookName.toLowerCase().includes("unmount") ? "cleanup" : "effect";
    reportError(err, { phase, name: hookName });
    return undefined;
  }
}

/**
 * Run onMount callback and tie the cleanup it returns (if any) to the element's
 * unmount. `isDisposed` reports whether the element was disposed — possibly by
 * the callback itself.
 *
 * `scope` is the owner scope `onMount()` was registered in. The callback is
 * already pinned to it; the cleanup it RETURNS must be pinned explicitly, since
 * by the time it is returned the callback's scope has been restored away.
 */
function runMountCallback(
  callback: MountCallback,
  hookName: string,
  element: Element,
  isDisposed: () => boolean,
  scope: unknown,
): void {
  const returned = safeCall(callback, hookName);
  if (typeof returned !== "function") return;
  const cleanup = pinScope(scope, returned as CleanupFn);
  if (isDisposed() || !element.isConnected) {
    // The callback removed or disposed its own element: the unmount already
    // happened. `dispose()` leaves the element connected, so connectivity alone
    // misses that case, and a cleanup registered after the disposer queue has
    // drained would never run.
    safeCall(cleanup, "onUnmount");
  } else {
    // Same once-only path as onUnmount(): dispose() AND a native .remove()
    // both run it. Registering it only as a disposer skipped it whenever the
    // element left the DOM without being disposed.
    watchUnmount(cleanup, element);
  }
}

// ─── Shared module-level MutationObserver ──────────────────────────────────
// Previously each onMount/onUnmount call attached its own MutationObserver
// to document.body — O(N) observers for N lifecycle hooks. This replaces
// that with a SINGLE shared observer keyed by WeakMap<Element, callbacks[]>.
// The observer is lazily created on first registration and disconnected
// when both maps are empty.

type ConnectCb = () => void;
type DisconnectCb = () => void;

const mountWatchers = new WeakMap<Element, ConnectCb[]>();
const unmountWatchers = new WeakMap<Element, DisconnectCb[]>();
// Since WeakMap is not iterable, we track a parallel Set of elements that
// currently have watchers. Entries are removed once watchers fire/clear.
const watchedMountElements = new Set<Element>();
const watchedUnmountElements = new Set<Element>();
// When each element joined its set. A subtree walk finds watched descendants
// in document order; this puts them back in the order a scan of the set
// yields, so callbacks run in registration order whichever path found them.
let watchSeq = 0;
const mountOrder = new WeakMap<Element, number>();
const unmountOrder = new WeakMap<Element, number>();
const NO_ELEMENTS: readonly Element[] = [];

let sharedObserver: MutationObserver | null = null;
// Fallback counter — every N mutations, do a full sweep to catch any
// watchers that were missed due to edge cases (e.g. a watched element
// that was moved via a sequence we failed to walk into).
let mutationCounter = 0;
const FULL_SWEEP_INTERVAL = 256;

// Subtrees already searched in the current observer batch. A subtree appended
// or removed several times before delivery is reported once per operation, and
// searching it again would find what the first search found, as long as no
// user code has run in between: see fireMount().
const walkedAdded = new Set<Element>();
const walkedRemoved = new Set<Element>();

/** Runs `el`'s mount watchers; true when there were any to run. */
function fireMount(el: Element): boolean {
  const cbs = mountWatchers.get(el);
  if (!cbs) return false;
  mountWatchers.delete(el);
  watchedMountElements.delete(el);
  for (const cb of cbs) {
    try {
      cb();
      /* v8 ignore next 3 -- watcher callbacks are safeCall-wrapped and do not throw */
    } catch {
      /* already logged inside safeCall */
    }
  }
  // Mount callbacks run synchronously inside the batch and may have moved
  // watched elements into or out of a subtree already searched.
  walkedAdded.clear();
  walkedRemoved.clear();
  return true;
}

// Elements with an unmount check already queued. One check settles them, so a
// subtree moved many times and then removed queues one per watched element,
// not one per removal record.
const pendingUnmount = new Set<Element>();

function fireUnmount(el: Element): void {
  const cbs = unmountWatchers.get(el);
  if (!cbs || pendingUnmount.has(el)) return;
  pendingUnmount.add(el);
  // Defer one microtask + re-check connection. A synchronous re-parent
  // (removeChild + appendChild in the same tick) would otherwise fire a
  // false unmount because the MutationObserver sees the removal before
  // observing the addition.
  queueMicrotask(() => {
    pendingUnmount.delete(el);
    if (el.isConnected) return;
    const stillCbs = unmountWatchers.get(el);
    if (!stillCbs) return;
    unmountWatchers.delete(el);
    watchedUnmountElements.delete(el);
    for (const cb of stillCbs) {
      try {
        cb();
        /* v8 ignore next 3 -- unmount callbacks are safeCall-wrapped and do not throw */
      } catch {
        /* ignore */
      }
    }
  });
}

// ─── Shadow roots ───────────────────────────────────────────────────────────
// An observer on the body sees nothing inside a shadow root, so a watched
// element inserted into or removed from one went unnoticed. The shared
// observer also observes every shadow root that holds, or may come to hold, a
// watched element, and the subtree walks below enter open shadow roots.
//
// Which roots: the ones a watched element sits in when it is registered, the
// ones a moved element lands in, the open ones inside inserted subtrees, and —
// for an element waiting to mount in a detached tree, which may later be
// inserted into any shadow root — every open shadow root in the document. A
// closed shadow root is found only from inside, through `getRootNode()`; once
// found, walks reach it from its host too (`shadowRootOf`).

const OBSERVE_OPTIONS: MutationObserverInit = { childList: true, subtree: true };

// Shadow roots the current observer watches. `disconnect()` drops every
// registration at once, so the set is replaced then, never iterated.
let observedShadowRoots = new WeakSet<Node>();
// Set once any shadow root is found. Until then containment checks skip the
// shadow-including path.
let shadowDomSeen = false;
// True while every open shadow root under the body is observed: set by a
// document scan, cleared when an inserted element goes unwalked.
let shadowRootsCurrent = false;
// Whether the last `watchedInside()` walk entered a shadow root, or could not
// tell. The probe observes only the body.
let walkCrossedShadow = false;

/** `node` is a shadow root, from any realm. A plain fragment has no `host`. */
function isShadowRoot(node: Node): node is ShadowRoot {
  return node.nodeType === 11 && !!(node as ShadowRoot).host;
}

// Every shadow root found so far, by host. A closed root is invisible from its
// host (`host.shadowRoot` is null), so a walk of a removed or inserted host
// skipped it: removing the host of a closed root holding a watched element ran
// none of its unmount hooks. A root once found from inside stays reachable
// from its host here. Weak, and kept across observer restarts: it is knowledge
// of the DOM, not an observer registration.
const shadowRootsByHost = new WeakMap<Element, ShadowRoot>();

/** `el`'s shadow root: an open one, or a closed one found earlier from inside. */
function shadowRootOf(el: Element): ShadowRoot | null {
  return el.shadowRoot ?? shadowRootsByHost.get(el) ?? null;
}

function observeShadowRoot(root: ShadowRoot): void {
  shadowDomSeen = true;
  shadowRootsByHost.set(root.host, root);
  if (!sharedObserver || observedShadowRoots.has(root)) return;
  sharedObserver.observe(root, OBSERVE_OPTIONS);
  observedShadowRoots.add(root);
}

/** Observes every shadow root `node` is nested in, and returns the outermost root: the document when connected. */
function observeRootsOf(node: Node): Node {
  let root = node.getRootNode();
  while (isShadowRoot(root)) {
    observeShadowRoot(root);
    root = root.host.getRootNode();
  }
  return root;
}

/** Observes every open shadow root under the body, nested ones included. */
function scanShadowRoots(): void {
  shadowRootsCurrent = true;
  const body = observedRoot as Element;
  const scopes: (Element | ShadowRoot)[] = [];
  const bodyShadow = shadowRootOf(body);
  if (bodyShadow) scopes.push(bodyShadow);
  for (let scope: Element | ShadowRoot | undefined = body; scope; scope = scopes.pop()) {
    if (scope !== body) observeShadowRoot(scope as ShadowRoot);
    for (let n = scope.firstElementChild; n; n = nextElementInside(n, scope)) {
      const shadow = shadowRootOf(n);
      if (shadow) scopes.push(shadow);
    }
  }
}

/**
 * `node` is `root` or inside it, a node in a shadow tree counting as inside its
 * host: `Node.contains()` stops at shadow boundaries.
 */
function containsComposed(root: Node, node: Node): boolean {
  if (root.contains(node)) return true;
  if (!shadowDomSeen) return false;
  for (let top = node.getRootNode(); isShadowRoot(top); top = top.host.getRootNode()) {
    if (root.contains(top.host)) return true;
  }
  return false;
}

/** The element after `node` in a pre-order walk of `root`'s descendants (a shadow root's included). */
function nextElementInside(node: Element, root: Node): Element | null {
  const child = node.firstElementChild;
  if (child) return child;
  let cur: Element | null = node;
  while (cur && cur !== root) {
    const sibling: Element | null = cur.nextElementSibling;
    if (sibling) return sibling;
    cur = cur.parentElement;
  }
  return null;
}

/**
 * The members of `watched` strictly inside `root`, in registration order.
 *
 * Walks the subtree while it is no larger than the set, and scans the set once
 * the subtree turns out larger, so the work per root is bounded by the smaller
 * of the two. Copying and scanning the whole set for every visited root made a
 * bulk move or removal cost O(records × watched elements).
 *
 * The walk enters open shadow roots, and with `observe` (an inserted, connected
 * subtree) observes them. A walk cut short by the scan leaves the shadow roots
 * it did not reach unobserved, so the document's are no longer all known.
 */
function watchedInside(
  root: Element,
  watched: Set<Element>,
  order: WeakMap<Element, number>,
  observe: boolean,
): readonly Element[] {
  let found: Element[] | null = null;
  let budget = watched.size;
  walkCrossedShadow = false;
  // Shadow roots met on the way, walked after the tree hosting them; their
  // order does not matter, since the matches are sorted below.
  const shadows: ShadowRoot[] = [];
  const rootShadow = shadowRootOf(root);
  if (rootShadow) shadows.push(rootShadow);
  let scope: Element | ShadowRoot = root;
  for (;;) {
    for (let node = scope.firstElementChild; node; node = nextElementInside(node, scope)) {
      if (budget-- === 0) {
        // A set scan already yields registration order.
        found = null;
        for (const el of watched) {
          if (el !== root && containsComposed(root, el)) (found ??= []).push(el);
        }
        walkCrossedShadow = shadowDomSeen;
        if (observe) shadowRootsCurrent = false;
        return found ?? NO_ELEMENTS;
      }
      if (watched.has(node)) (found ??= []).push(node);
      const shadow = shadowRootOf(node);
      if (shadow) shadows.push(shadow);
    }
    const next = shadows.pop();
    if (!next) break;
    walkCrossedShadow = true;
    if (observe) observeShadowRoot(next);
    scope = next;
  }
  if (found && found.length > 1) found.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
  return found ?? NO_ELEMENTS;
}

// The node the shared observer watches, document.body when it was created.
let observedRoot: Node | null = null;

// Records the DOM changes mount callbacks make while the observer runs, from
// the first descendant match of a batch until the batch ends. A second
// observer, whose records are only ever taken and dropped: taking the shared
// observer's own records would handle a callback's changes in the current
// delivery, ahead of the microtasks the callback queued before making them.
let probe: MutationObserver | null = null;
let probing = false;

/** Starts the probe for this batch, or drops what it has recorded so far. */
function startProbe(): void {
  if (probing) {
    probe!.takeRecords();
    return;
  }
  probe ??= new MutationObserver(() => {});
  probe.observe(observedRoot!, { childList: true, subtree: true });
  probing = true;
}

function stopProbe(): void {
  if (!probing) return;
  probe!.disconnect();
  probing = false;
}

/**
 * True when a mount callback that just ran may have inserted, inside `root`,
 * an element that is or holds a pending mount watcher: something a walk of
 * `root` made before the callback ran did not see.
 *
 * Removals and moves out of `root` are not reported: a match that left is
 * caught by the containment check made before it fires.
 */
function callbackInserted(root: Element): boolean {
  const records = probe!.takeRecords();
  // The probe sees only the observed tree. A subtree moved out of it before
  // delivery, into a shadow root or outside the body, is answered
  // conservatively.
  if (!observedRoot!.contains(root)) return true;
  for (const record of records) {
    const added = record.addedNodes;
    for (let i = 0; i < added.length; i++) {
      const node = added[i]!;
      if (node.nodeType !== 1 /* ELEMENT_NODE */) continue;
      const candidate = node as Element;
      if ((candidate.firstElementChild || watchedMountElements.has(candidate)) && root.contains(candidate)) {
        return true;
      }
    }
  }
  return false;
}

function visitAddedNode(node: Node): void {
  if (node.nodeType !== 1 /* ELEMENT_NODE */) return;
  if (watchedMountElements.size === 0) {
    // Not walked, so a shadow root inside it goes unobserved.
    shadowRootsCurrent = false;
    return;
  }
  const el = node as Element;
  // An added subtree that left the document again before the observer ran
  // mounts nothing: everything still inside it is disconnected with it.
  if (!el.isConnected) return;
  // The callback may detach its own element, and the subtree with it: the
  // descendants mount when it is inserted again.
  if (watchedMountElements.has(el) && fireMount(el) && !el.isConnected) return;
  // A leaf insertion can't contain any watched element, unless it hosts a
  // shadow root.
  if ((!el.firstElementChild && !shadowRootOf(el)) || walkedAdded.has(el)) return;
  walkedAdded.add(el);
  const matches = watchedInside(el, watchedMountElements, mountOrder, true);
  // The probe sees only the body; changes a callback makes in a shadow root
  // this subtree holds are answered conservatively, like a subtree outside it.
  const crossed = walkCrossedShadow;
  // The walk saw everything callbacks did before it; record what comes after.
  if (matches.length > 0) startProbe();
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i]!;
    // A match an earlier callback detached, or moved elsewhere in the
    // document, is left to the record of that move: it mounts in its new
    // place, after the ancestors it now has.
    if (!match.isConnected || !containsComposed(el, match) || !fireMount(match)) continue;
    // The walk stays exact until a callback inserts into this subtree, which
    // most callbacks never do. One that did may have moved in watched elements
    // the walk never saw. Finish as a scan of the set: in registration order,
    // among elements registered when the scan began, checking containment as
    // each comes up. No copy: fireMount() only deletes the entry the loop is
    // on, and nothing registers a mount watcher synchronously.
    if (!callbackInserted(el) && !crossed) continue;
    const after = mountOrder.get(match) ?? 0;
    const last = watchSeq;
    for (const watched of watchedMountElements) {
      const seq = mountOrder.get(watched) ?? 0;
      if (seq > after && seq <= last && watched !== el && watched.isConnected && containsComposed(el, watched)) {
        fireMount(watched);
      }
    }
    return;
  }
}

function visitRemovedNode(node: Node): void {
  if (watchedUnmountElements.size === 0) return;
  if (node.nodeType !== 1 /* ELEMENT_NODE */) return;
  const el = node as Element;
  // A removed subtree that is connected again by the time the observer runs
  // was moved, not unmounted, and so was everything still inside it. Skipping
  // it keeps a keyed reorder from visiting watchers once per moved row. It may
  // have moved into a shadow root not yet observed, where its removal would
  // otherwise go unseen.
  if (el.isConnected) {
    observeRootsOf(el);
    return;
  }
  if (watchedUnmountElements.has(el)) fireUnmount(el);
  if ((el.firstElementChild || shadowRootOf(el)) && !walkedRemoved.has(el)) {
    walkedRemoved.add(el);
    for (const watched of watchedInside(el, watchedUnmountElements, unmountOrder, false)) {
      fireUnmount(watched);
    }
  }
}

function fullSweep(): void {
  // Mount safety-net: fires watchers the MutationObserver missed. Because the
  // observer reliably catches additions in the test environment, a watched
  // element is never still pending-and-connected when the sweep runs.
  /* v8 ignore start */
  if (watchedMountElements.size > 0) {
    for (const el of Array.from(watchedMountElements)) {
      if (el.isConnected) fireMount(el);
    }
  }
  /* v8 ignore stop */
  // No copy: fireUnmount() only queues, so the set doesn't change mid-loop.
  for (const el of watchedUnmountElements) {
    if (!el.isConnected) fireUnmount(el);
  }
}

function ensureObserver(): void {
  if (sharedObserver || typeof document === "undefined") return;
  sharedObserver = new MutationObserver((mutations) => {
    try {
      for (const m of mutations) {
        if (m.type !== "childList") continue;
        if (m.addedNodes.length > 0) {
          for (let i = 0; i < m.addedNodes.length; i++) {
            visitAddedNode(m.addedNodes[i]!);
          }
        }
        if (m.removedNodes.length > 0) {
          for (let i = 0; i < m.removedNodes.length; i++) {
            visitRemovedNode(m.removedNodes[i]!);
          }
        }
      }
    } finally {
      stopProbe();
      // The caches hold only this batch's subtrees; keeping them would also
      // keep detached nodes alive.
      walkedAdded.clear();
      walkedRemoved.clear();
    }
    // Periodic fallback in case descendant tracking missed something.
    mutationCounter += mutations.length;
    if (mutationCounter >= FULL_SWEEP_INTERVAL) {
      mutationCounter = 0;
      fullSweep();
    }
    maybeDisconnectObserver();
  });
  observedRoot = document.body;
  sharedObserver.observe(observedRoot, OBSERVE_OPTIONS);
}

function maybeDisconnectObserver(): void {
  if (!sharedObserver) return;
  if (watchedMountElements.size === 0 && watchedUnmountElements.size === 0) {
    sharedObserver.disconnect();
    sharedObserver = null;
    mutationCounter = 0;
    // `disconnect()` dropped the shadow roots too.
    observedShadowRoots = new WeakSet();
    shadowRootsCurrent = false;
  }
}

function registerMountWatcher(element: Element, cb: ConnectCb): () => void {
  let list = mountWatchers.get(element);
  if (!list) {
    list = [];
    mountWatchers.set(element, list);
    mountOrder.set(element, ++watchSeq);
  }
  list.push(cb);
  watchedMountElements.add(element);
  ensureObserver();
  // The element waits in a detached tree, possibly inside a detached host's
  // shadow root. Wherever that tree is inserted later — any shadow root in the
  // document included — must be observed. One scan serves every registration
  // until an insertion goes unwalked.
  if (sharedObserver && observeRootsOf(element).nodeType !== 9 /* DOCUMENT_NODE */ && !shadowRootsCurrent) {
    scanShadowRoots();
  }
  return () => {
    const cbs = mountWatchers.get(element);
    if (cbs) {
      const idx = cbs.indexOf(cb);
      if (idx !== -1) cbs.splice(idx, 1);
      if (cbs.length === 0) {
        mountWatchers.delete(element);
        watchedMountElements.delete(element);
      }
    }
    maybeDisconnectObserver();
  };
}

function registerUnmountWatcher(element: Element, cb: DisconnectCb): () => void {
  let list = unmountWatchers.get(element);
  if (!list) {
    list = [];
    unmountWatchers.set(element, list);
    unmountOrder.set(element, ++watchSeq);
  }
  list.push(cb);
  watchedUnmountElements.add(element);
  ensureObserver();
  // The element is connected: observe the shadow roots it sits in, so its
  // removal from one is seen.
  if (sharedObserver) observeRootsOf(element);
  return () => {
    const cbs = unmountWatchers.get(element);
    if (cbs) {
      const idx = cbs.indexOf(cb);
      if (idx !== -1) cbs.splice(idx, 1);
      if (cbs.length === 0) {
        unmountWatchers.delete(element);
        watchedUnmountElements.delete(element);
      }
    }
    maybeDisconnectObserver();
  };
}

/**
 * Runs a callback once the component's element has been inserted into the DOM.
 * Uses queueMicrotask to defer execution until after the current synchronous
 * rendering pass completes.
 *
 * The callback may return nothing or a cleanup function. When an `element` is
 * provided, the returned cleanup runs once, when that element is unmounted or
 * disposed (if you also use onUnmount, prefer that for explicit cleanup).
 *
 * Other return values are not part of the typed API; the runtime ignores them
 * if they are encountered. Async callbacks are not supported: a promise is not
 * a cleanup.
 *
 * @param callback Function to run after mount. Returns nothing or a cleanup function.
 * @param element Optional element to observe (HTML or SVG); if provided, waits until it's connected.
 */
export function onMount(callback: MountCallback, element?: Element): void {
  // No-op during SSR — lifecycle hooks are client-only. Checked by the SSR
  // flag as well as by `document`: with happy-dom / jsdom (or the server DOM)
  // registered, a server render has a document but must not run mount code.
  if (typeof document === "undefined" || isSSR()) return;
  // The callback runs after the render that registered it, so it runs in that
  // render's owner scope: an effect it creates belongs where the component
  // does. The cleanup it returns is pinned to the same scope.
  const scope = getOwnerScope();
  callback = pinScope(scope, callback);

  if (element) {
    // Disposed flag — if the element is disposed before it ever connects,
    // the microtask must not register an observer watcher.
    let disposed = false;
    const isDisposed = () => disposed;
    registerDisposer(element, () => {
      disposed = true;
    });

    if (element.isConnected) {
      queueMicrotask(() => {
        if (disposed) return;
        runMountCallback(callback, "onMount", element, isDisposed, scope);
      });
      return;
    }

    queueMicrotask(() => {
      if (disposed) return;
      if (element.isConnected) {
        runMountCallback(callback, "onMount", element, isDisposed, scope);
        return;
      }
      const unregister = registerMountWatcher(element, () => {
        if (disposed) return;
        runMountCallback(callback, "onMount", element, isDisposed, scope);
      });
      // Ensure watcher is removed on dispose
      registerDisposer(element, unregister);
    });
  } else {
    // No element specified — just defer to next microtask (after render)
    queueMicrotask(() => {
      safeCall(callback, "onMount");
    });
  }
}

/**
 * Runs a callback when the given element is removed from the DOM.
 * Uses a shared MutationObserver to watch for disconnection, plus
 * `registerDisposer` so explicit dispose() paths also trigger the callback.
 *
 * @param callback Function to run on unmount
 * @param element The element to watch for removal (HTML or SVG)
 */
export function onUnmount(callback: CleanupFn, element: Element): void {
  if (typeof document === "undefined" || isSSR()) return;
  // Teardown runs in the owner scope of the render that registered it, however
  // the element leaves (dispose, or a native removal seen by the observer) and
  // whoever triggers it.
  watchUnmount(pinScope(getOwnerScope(), callback), element);
}

/** `onUnmount()` for a callback already pinned to its owner scope. */
function watchUnmount(callback: CleanupFn, element: Element): void {
  let fired = false;
  const fireOnce = () => {
    if (fired) return;
    fired = true;
    safeCall(callback, "onUnmount");
  };

  // Primary path: registerDisposer handles dispose()/when()/match()/each().
  registerDisposer(element, fireOnce);

  // Fallback: shared MutationObserver catches manual .remove() calls.
  const startWatching = () => {
    if (fired) return;
    const unregister = registerUnmountWatcher(element, fireOnce);
    registerDisposer(element, unregister);
  };

  if (element.isConnected) {
    startWatching();
  } else {
    // Wait until connected before starting disconnect-watch
    onMount(() => {
      startWatching();
      return undefined;
    }, element);
  }
}

/**
 * Register a cleanup callback that runs when the given element is disposed.
 * Integrates with `when()`, `match()`, and `each()` which call `dispose()`
 * on removed nodes, triggering all registered cleanup functions.
 *
 * @param callback Cleanup function (close sockets, clear intervals, etc.)
 * @param element The component's root node to attach cleanup to
 *
 * @example
 * ```ts
 * function RealtimeBar(siteId: string) {
 *   const ws = new WebSocket(`/ws/sites/${siteId}/realtime`);
 *   const root = div("Realtime data...");
 *   onCleanup(() => ws.close(), root);
 *   return root;
 * }
 * ```
 */
export function onCleanup(callback: CleanupFn, element: Node): void {
  registerDisposer(element, callback);
}
