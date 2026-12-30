/** `KeepAliveRoute()`: an outlet that keeps the pages it has shown. */

import { registerDisposer } from "../../core/rendering/dispose";
import { registerNodesRange } from "../../core/rendering/range";
import { bindOwnerScope, captureFrozen, holdSubtree, reactiveBinding } from "../../reactivity/track";
import type { StructuralBinding } from "../../reactivity/track-core";
import { registerOutlet } from "../outletRegistry";
import { encodePath } from "../routePattern";
import { attachRetry } from "./attach";
import { forgetOutlet, matchShown, outletWait, settleEmpty } from "./bootstrap";
import { cancellations, commitPass, pauseGate, whenActive } from "./gate";
import { _routerRef, routerRevision } from "./instance";
import { componentOf, type InstanceKey, instanceKey, isSameInstance } from "./instanceKey";
import { outletProgress } from "./loading";
import {
  activeRouteScope,
  disposeOwned,
  instanceScopes,
  instantiateScoped,
  outletDepth,
  renderedIndex,
  scopedRoute,
  updateInstanceRoute,
} from "./scope";
import type { RouteContext } from "./types";
import { queryIdentity } from "./urls";
import { isRedirect } from "./utils";

/**
 * A route outlet that caches rendered components using KeepAlive.
 * Routes are preserved in the DOM cache so signals, form state, and scroll
 * position survive navigation.
 *
 * Uses the `keepAlive` option from RouterOptions if set, or accepts
 * explicit options. `keepAlive: false` on the router caches nothing (unless
 * the outlet's `include` names routes), and `keepAlive: false` on a route
 * keeps that route out of the cache.
 *
 * ## Cache identity
 *
 * A cached view is keyed by the **full location** — path + query + hash — so
 * `/search?q=a`, `/search?q=b`, and `/docs#one` are three distinct cached views.
 * Keying on `route.path` alone would serve one query's cached DOM and state for
 * another.
 *
 * With nested routes the outlet renders the same record `Route()` (or, inside a
 * layout, `Outlet()`) would, and a cached view is that record with everything
 * nested in it. `include` names the view by any of those records, and any of
 * them opts it out with `keepAlive: false`. A layout that is not cached stays
 * mounted while only its child changes.
 *
 * ## Reuse and disposal
 *
 * | Event | Effect on a cached view |
 * |---|---|
 * | navigated away from, or no route matches | detached, kept in cache, **not** disposed |
 * | navigated back to | the same node is re-attached — no remount |
 * | evicted past `max` (LRU) | disposed and dropped |
 * | excluded by `include` or `keepAlive: false` | never cached; disposed on navigation away |
 * | outlet disposed | whole cache disposed and cleared |
 *
 * ## Inactive pages: live by default, suspended on request
 *
 * By default a cached page stays live while it is hidden: its bindings,
 * effects and async work keep running against the current state. With
 * `suspendInactive: true` a page is PAUSED when it is cached and resumed when
 * it is shown again — the same pause a leaving `when()` branch gets:
 *
 * - its DOM, local state, form values and route context are kept as they are
 *   (nothing is disposed or rebuilt);
 * - its bindings, effects created while it rendered, and `lifecycleScope()`
 *   work do not run; what changed meanwhile is caught up in ONE run when it
 *   is shown, against the current state and the route it is shown for;
 * - async work it owns (a `Suspense` result, a nested outlet's page, a core
 *   `lazy()` component) is held, not committed, until then;
 * - a page shown inside a branch that is itself paused stays paused until
 *   that branch resumes;
 * - eviction and outlet disposal end a suspended page without a catch-up run
 *   for what the page owns: its DOM bindings, `lifecycleScope()` work, and
 *   effects whose disposal is tied to the page (`scope.effect()`, an effect
 *   whose stop is registered on one of its nodes).
 *
 * A plain `effect()` created while the page rendered pauses with it, but
 * nothing disposes it: the page never returned its stop function to anyone.
 * When the page is evicted it is no longer paused, so it runs ONE catch-up
 * against the current state and stays subscribed, re-running on later
 * changes like any unowned effect (as it would have kept doing without
 * `suspendInactive`). Create such work with `scope.effect()`, or register its
 * stop on a node of the page, when eviction must end it.
 *
 * Only the framework's reactive work pauses. Timers, sockets, media and
 * requests keep going unless the page stops them: capture a
 * `lifecycleScope()` while it renders and use `scope.onPause()` /
 * `scope.onResume()` (called in the page's own route context). Pages that
 * are not cached are disposed as before.
 *
 * ## Cache identity is not async ownership
 *
 * The cache key answers *"which cached view is this?"*. It never answers *"may
 * this async completion still commit?"* — that is what the update generation is
 * for, because `same route value !== same navigation generation`. See
 * `docs/architecture/router.md`.
 *
 * @param options Optional: override the router-level keepAlive setting
 *
 * @example
 * ```ts
 * // Cache all routes (max 10)
 * createRouter(routes, { keepAlive: 10 });
 * mount(() => div([nav, KeepAliveRoute()]), root);
 *
 * // Or cache specific routes by name
 * createRouter(routes, { keepAlive: ["dashboard", "settings"] });
 * mount(() => div([nav, KeepAliveRoute()]), root);
 *
 * // Or override per-outlet
 * KeepAliveRoute({ max: 5, include: ["dashboard"] })
 * ```
 */
export function KeepAliveRoute(options?: {
  max?: number;
  include?: string[];
  /** Pause a cached page while it is hidden (see above). Default `false`. */
  suspendInactive?: boolean;
}): Node {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");

  const anchor = document.createComment("keep-alive-route");
  const parentScope = activeRouteScope();
  const cache = new Map<string, Node>();
  const lruOrder: string[] = [];
  /** What each page was built with: the route may have another component since. */
  const components = new WeakMap<Node, unknown>();
  // Captured while the outlet is created, in its structural context: whether
  // the branch holding it has since frozen (begun its leave). Every async
  // continuation re-checks it before running a component factory or
  // committing, and leaves the outgoing content as it is when it has.
  const frozen = captureFrozen();
  const gate = pauseGate(frozen);

  // Resolve options from router config or explicit args
  const routerOpts = _routerRef.current["options"];
  const keepAliveOpt = routerOpts.keepAlive;
  const maxCache = options?.max ?? (typeof keepAliveOpt === "number" ? keepAliveOpt : 20);
  const includeNames = options?.include ?? (Array.isArray(keepAliveOpt) ? keepAliveOpt : undefined);
  // `keepAlive: false` on the router caches nothing, unless the outlet's own
  // `include` names routes to cache.
  const cacheNone = keepAliveOpt === false && options?.include === undefined;

  // `suspendInactive`: the cached pages that are paused, with what pauses them
  // (the instance's own lifecycle, and a hold on its DOM for bindings created
  // outside it — by an async continuation, say).
  const suspendInactive = options?.suspendInactive === true;
  const suspended = new Map<Node, { owner: StructuralBinding | null; unhold: () => void }>();
  const suspend = (node: Node): void => {
    if (!suspendInactive || suspended.has(node)) return;
    const owner = instanceScopes.get(node)?.owner ?? null;
    owner?.freeze?.();
    suspended.set(node, { owner, unhold: holdSubtree(node) });
  };
  /** Shown again: resume it (an enclosing paused branch still holds it). */
  const activate = (node: Node): void => {
    const paused = suspended.get(node);
    if (paused === undefined) return;
    suspended.delete(node);
    paused.unhold();
    paused.owner?.thaw?.();
  };
  /** Dispose a cached page; a paused one ends without catching up. */
  const disposeCached = (node: Node): void => {
    const paused = suspended.get(node);
    suspended.delete(node);
    try {
      disposeOwned(node);
    } finally {
      // Released only after the disposal: what it skipped is dropped.
      paused?.unhold();
    }
  };

  let currentNode: Node | null = null;
  let currentKey = "";
  let currentCached = false;
  /** The instance key of the current page (see `instanceKey`). */
  let currentInstance: InstanceKey | null = null;
  /**
   * Monotonic update generation — the same temporal-ownership model `Route()`
   * uses for `navSeq`.
   *
   * An update claims a generation on entry and may commit only while it still
   * holds the newest one. Ownership is deliberately NOT inferred from route
   * values: `same route value !== same navigation generation`. Two navigations
   * that differ only in query share a pathname, and an A → B → A round trip
   * returns to identical values under a different generation — so pathname,
   * query, hash, and cache-key equality are all useless as commit permission.
   *
   * Cache identity and async ownership answer different questions:
   *   - `cacheKey`   — "which cached view is this?"
   *   - `updateSeq`  — "may this async completion still commit?"
   */
  let updateSeq = 0;
  /** Set once the outlet is disposed; no generation may commit afterwards. */
  let kaTorn = false;
  // Pending until the current pass commits (see `Route`).
  const again = bindOwnerScope(() => whenActive(gate, update));
  const loaded = outletProgress(anchor, gate, again);
  // Re-runs a pass that could not tell its level yet (see `outletDepth`).
  const built = outletWait(again);
  // Settles a pass that has nothing to show (see `settleEmpty`).
  const empty = outletWait(() => loaded.done());

  const update = async () => {
    routerRevision();
    const router = _routerRef.current;
    if (kaTorn || !router) return;
    built.cancel();
    empty.cancel();

    // Claim the latest update slot. Any update still in flight for an earlier
    // slot is now superseded and must not cache, mount, or move anything.
    const seq = ++updateSeq;
    // A pass still building the previous instance is abandoned now, by
    // application code that may end this pass (see `Route`).
    gate.next();
    if (kaTorn || seq !== updateSeq || _routerRef.current !== router) return;
    loaded.start(router, currentNode);

    const route = scopedRoute(router);
    const match = matchShown(router, route, anchor, again);
    /** Nothing to show here: an outcome of its own, and the old page goes. */
    const showNothing = () => {
      hideCurrent();
      settleEmpty(route, empty, !kaTorn && seq === updateSeq);
    };
    if (!match) {
      showNothing();
      return;
    }

    const leaf = match.route;
    if (isRedirect(leaf)) {
      const redirectPath = typeof leaf.redirect === "function" ? leaf.redirect(route) : leaf.redirect;
      queueMicrotask(() => {
        _routerRef.current?.navigate(redirectPath).catch((err) => {
          if (typeof console !== "undefined") console.error("[router] redirect failed:", err);
        });
      });
      return;
    }

    // The record this outlet renders: the top-level one, as `Route()` does, or
    // inside a layout the next one down, as `Outlet()` does.
    const { matched } = match;
    const depth = outletDepth(router, parentScope, anchor, 0, built);
    if (depth === null) return;
    const index = renderedIndex(matched, depth);
    const routeDef = matched[index];
    if (!routeDef || !("component" in routeDef)) {
      showNothing();
      return;
    }

    // Key the cached view by the full location, not just `route.path`.
    // `route.path` strips the query/hash, so "/search?q=a" and "/search?q=b"
    // would collide and KeepAlive would serve one query's cached DOM/state
    // for the other. The query part is `queryIdentity()`, so a reordered query
    // is the same cached view, as it is the same route everywhere else.
    const cacheKey = JSON.stringify([encodePath(route.path), queryIdentity(route.queryAll), encodePath(route.hash)]);

    // Check if this route should be cached. The view is the rendered record
    // with everything nested in it, so any of those records can name it in the
    // include list, and any of them opts it out with `keepAlive: false`.
    const shown = matched.slice(index);
    const shouldCache =
      !cacheNone &&
      shown.every((record) => record.keepAlive !== false) &&
      (!includeNames || shown.some((record) => record.name != null && includeNames.includes(record.name)));

    // Same route: skip. So does an uncached layout whose child changed: it
    // stays mounted and its own outlet renders the child, as under `Route()`.
    let instance: InstanceKey;
    try {
      instance = instanceKey(routeDef, matched.slice(depth, index + 1), route);
    } catch (error) {
      // The `key` of the record is application code.
      console.error("[KeepAliveRoute] Component error:", error);
      loaded.fail(currentNode);
      return;
    }
    if (
      currentNode &&
      ((cacheKey === currentKey && components.get(currentNode) === componentOf(routeDef)) ||
        (!currentCached &&
          !shouldCache &&
          index < matched.length - 1 &&
          isSameInstance(router, instance, currentInstance)))
    ) {
      currentKey = cacheKey;
      updateInstanceRoute(currentNode, route);
      loaded.done();
      return;
    }

    // Not mounted yet — `track()` runs this once at creation, before the caller
    // has appended the anchor. Short-circuit before loading anything and
    // re-run once the anchor is attached, whenever that is. (The post-await
    // check further down is the one that matters for ownership; this one only
    // avoids pointless work.)
    if (!anchor.parentNode) {
      attachWait.request();
      return;
    }

    // ── Resolve the view, without touching the live DOM ────────────────────
    // The currently mounted view stays put until a replacement is in hand.
    // Tearing it down first would let a generation that never earns the right
    // to commit leave the outlet permanently empty.
    let node: Node | null = null;
    let fromCache = false;

    const component = componentOf(routeDef);
    const cached = cache.get(cacheKey);
    if (cached && components.get(cached) !== component) {
      // The page of a route that was replaced is not shown again.
      uncache(cacheKey);
      if (cached === currentNode) currentCached = false;
      else disposeCached(cached);
      if (kaTorn || seq !== updateSeq) return;
    }
    if (shouldCache && cache.has(cacheKey)) {
      node = cache.get(cacheKey)!;
      fromCache = true;
    } else {
      try {
        // Resolving the plan never invokes the component factory. (LOAD-001)
        const plan = await router.loadPlan(routeDef, route.path);

        // A paused branch (playing a leave) builds nothing until it resumes.
        while (gate.held()) if (!(await gate.until())) return;

        // Ownership check BEFORE building anything. A superseded generation
        // must not even *create* the node: creation runs user code that
        // registers effects and listeners, and none of it would ever be owned.
        if (kaTorn || seq !== updateSeq) return;

        node = await instantiateScoped(
          router,
          plan,
          routeDef,
          route.path,
          route,
          null,
          gate,
          () => !kaTorn && seq === updateSeq,
          index,
        );
      } catch (error) {
        // Reported when observed; a cancellation is not a failure.
        if (cancellations.has(error as object) || kaTorn || seq !== updateSeq) return;
        console.error("[KeepAliveRoute] Component error:", error);
        // No error view: the failure is the current pass's terminal outcome.
        // Nothing was committed for it, so it releases the readiness without
        // content.
        loaded.fail(currentNode);
        return;
      }

      if (!node) {
        if (!kaTorn && seq === updateSeq) loaded.done();
        return;
      }
    }
    // Re-checked at every step of the commit. `component()` is user code: it
    // can navigate, or collapse the layout owning this outlet, synchronously
    // — and so can the new node's catch-up and the outgoing view's teardown.
    // A new node exists and holds resources now, so losing ownership means
    // disposing it — returning would leak every disposer it registered. A
    // paused branch holds a new node until it resumes, or ends; a cached page
    // is not shown in a paused branch either.
    await commit(seq, node as Node, fromCache, cacheKey, shouldCache, route, component, instance);
  };

  /**
   * Take the current page off the screen: disposed, or kept in the cache (and
   * paused, with `suspendInactive`). Returns whether there was one.
   */
  const hideCurrent = (): boolean => {
    const outgoing = currentNode;
    if (outgoing === null) return false;
    const wasCached = currentCached;
    forgetCurrent();
    // The removal runs a custom element's `disconnectedCallback`: if that tore
    // the outlet down, a cached page went with the cache: it is not suspended
    // (held) again.
    outgoing.parentNode?.removeChild(outgoing);
    if (!wasCached) disposeOwned(outgoing);
    else if (!kaTorn) suspend(outgoing);
    return true;
  };

  const uncache = (key: string): void => {
    cache.delete(key);
    const at = lruOrder.lastIndexOf(key);
    if (at !== -1) lruOrder.splice(at, 1);
  };

  const forgetCurrent = () => {
    currentNode = null;
    currentKey = "";
    currentCached = false;
    currentInstance = null;
  };

  /** Commit a resolved view, once its pass may still commit (see `commitPass`). */
  const commit = (
    seq: number,
    node: Node,
    fromCache: boolean,
    cacheKey: string,
    shouldCache: boolean,
    route: RouteContext,
    component: unknown,
    instance: InstanceKey,
  ): Promise<void> =>
    commitPass(gate, {
      node: fromCache ? null : node,
      owned: () => !kaTorn && seq === updateSeq,
      discard: () => {
        if (!fromCache) disposeOwned(node);
      },
      // The outgoing view goes first: detached, and disposed unless it is
      // cached (then paused, with `suspendInactive`). Once only: it is no
      // longer the current view afterwards.
      teardown: () => currentNode !== node && anchor.parentNode !== null && hideCurrent(),
      insert: () => {
        const parent = anchor.parentNode;
        if (!parent) {
          if (!fromCache) disposeOwned(node);
          attachWait.request();
          return;
        }
        if (fromCache) {
          // A cached view shown again follows the navigation that shows it;
          // while it was cached it kept its own route.
          updateInstanceRoute(node, route);
          // Touch LRU order.
          const idx = lruOrder.indexOf(cacheKey);
          if (idx !== -1) lruOrder.splice(idx, 1);
          lruOrder.push(cacheKey);
        } else if (shouldCache) {
          cache.set(cacheKey, node);
          lruOrder.push(cacheKey);
        }
        // Recorded (and cached) before the insertion, which runs a custom
        // element's `connectedCallback`: a teardown from there reaches it.
        components.set(node, component);
        currentNode = node;
        currentCached = fromCache || shouldCache;
        currentKey = cacheKey;
        currentInstance = instance;
        try {
          parent.insertBefore(node, anchor.nextSibling);
        } catch (error) {
          // Nothing was inserted. A cached page stays cached; a new one is
          // dropped from the cache and disposed.
          if (currentNode === node) forgetCurrent();
          if (!fromCache) {
            if (cache.get(cacheKey) === node) uncache(cacheKey);
            disposeOwned(node);
          }
          // The pass's terminal outcome, as a throwing component's is.
          console.error("[KeepAliveRoute] Component error:", error);
          if (!kaTorn && seq === updateSeq) loaded.fail(currentNode);
          return;
        }
        // Torn down from inside the insertion: the node went with the outlet.
        if (kaTorn) return;
        if (seq === updateSeq) loaded.done();
        // Resumed only now, with the route it is shown for already in place:
        // its catch-up runs once, against the current state — after the
        // insertion, which nothing it does can undo except through this
        // outlet's own teardown. Shown, so resumed even if the insertion
        // started a newer pass: that pass tears it down when it commits.
        if (fromCache) activate(node);
        // Evict the oldest past `max`: application code too, so after the
        // view is in place. Stops if the outlet was torn down meanwhile.
        while (!kaTorn && lruOrder.length > maxCache) {
          const evictKey = lruOrder.shift()!;
          // Never evict the view just committed — disposing it would leave a
          // dead node mounted. Only reachable with a pathological `max` (< 1).
          if (evictKey === cacheKey) {
            lruOrder.push(evictKey);
            break;
          }
          const evictNode = cache.get(evictKey);
          cache.delete(evictKey);
          if (evictNode) {
            disposeCached(evictNode);
            evictNode.parentNode?.removeChild(evictNode);
          }
        }
      },
    });

  let initialized = false;
  const wrappedUpdate = async () => {
    await update();
    initialized = true;
  };
  const attachWait = attachRetry(anchor, () => whenActive(gate, update));
  // Anchored, as in `Route`.
  const kaTeardown = reactiveBinding(wrappedUpdate, anchor);
  if (!initialized) {
    // In a paused branch the first pass waits for it to resume.
    queueMicrotask(
      bindOwnerScope(() => {
        whenActive(
          gate,
          bindOwnerScope(() => {
            if (!initialized && anchor.parentNode) wrappedUpdate();
          }),
        );
      }),
    );
  }

  const kaCleanup = () => {
    if (kaTorn) return;
    unregister();
    kaTorn = true;
    gate.close();
    forgetOutlet(anchor);
    loaded.cancel();
    // Advance the generation as well as setting the flag. Both are checked at
    // every commit boundary, so an update parked on a lazy import is superseded
    // the moment the outlet dies — it cannot re-insert into the DOM, cannot
    // repopulate the cache we are about to clear, and cannot resurrect a view.
    updateSeq++;
    kaTeardown();
    attachWait.cancel();
    built.cancel();
    empty.cancel();
    for (const node of cache.values()) {
      disposeCached(node);
      if (node.parentNode) node.parentNode.removeChild(node);
    }
    cache.clear();
    suspended.clear();
    lruOrder.length = 0;
    if (currentNode?.parentNode) currentNode.parentNode.removeChild(currentNode);
    // An uncached current view is not in `cache`, so it would otherwise be
    // detached but never torn down.
    if (currentNode && !currentCached) disposeOwned(currentNode);
    forgetCurrent();
  };
  // The cached detached subtrees are the heaviest leak here — release them when
  // the outlet's anchor subtree is disposed, not only on destroyRouter().
  // What the outlet renders sits after its anchor; a `when` / `match` branch
  // holding this anchor takes it along (see core/rendering/range.ts).
  registerNodesRange(anchor, () => [currentNode]);
  registerDisposer(anchor, kaCleanup);
  const unregister = registerOutlet(kaCleanup);

  return anchor;
}
