/** The functions an application calls on the current router. */

import { devWarnLazy } from "../../core/dev";
import { _routerRef } from "./instance";
import { scopedRoute } from "./scope";
import type { SibuRouter } from "./sibuRouter";
import type {
  NavigationGuard,
  NavigationResult,
  NavigationTarget,
  Params,
  QueryValues,
  RouteContext,
  RouteDef,
  RouteMeta,
} from "./types";
import { hasUnknownName } from "./urls";

/**
 * Read the current route as a plain snapshot.
 *
 * Reading it once in a route component's setup is safe: when a navigation
 * changes that route's own params, the outlet mounts a fresh instance (see
 * `RouteBase.key`). Inside a getter — `() => route().params.id` — the read is
 * reactive, which is what a long-lived layout or a constant-`key` route needs.
 *
 * Inside a route instance (anything its component creates, and any effect,
 * derived or binding created from there) this is the route THAT INSTANCE was
 * committed with. An instance the outlet keeps across a navigation follows it;
 * an instance being replaced keeps its own route until it is disposed, so its
 * effects and teardown never observe the next page's params. Everywhere else
 * it is the router's current route.
 *
 * @returns The active {@link RouteContext} (path, params, query, hash).
 * @throws If no router has been created yet.
 */
export function route(): RouteContext {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  return scopedRoute(_routerRef.current);
}

/**
 * Handle onto the global router's navigation surface.
 *
 * @returns An object exposing the current route plus `push`, `replace`, `go`,
 * `back`, `forward` and the three guard registrars.
 * @throws If no router has been created yet.
 */
export function router() {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");

  return {
    currentRoute: scopedRoute(_routerRef.current),
    isReady: _routerRef.current.isReady,
    isNavigating: _routerRef.current.isNavigating,
    push: (to: NavigationTarget) => _routerRef.current?.push(to),
    replace: (to: NavigationTarget) => _routerRef.current?.replace(to),
    go: (delta: number) => _routerRef.current?.go(delta),
    back: () => _routerRef.current?.back(),
    forward: () => _routerRef.current?.forward(),
    beforeEach: (guard: NavigationGuard) => _routerRef.current?.beforeEach(guard),
    beforeResolve: (guard: NavigationGuard) => _routerRef.current?.beforeResolve(guard),
    afterEach: (hook: (to: RouteContext, from: RouteContext) => void) => _routerRef.current?.afterEach(hook),
  };
}

/**
 * Resolves once the router has resolved the page's initial location AND loaded
 * the components that location matched (lazy route chunks included).
 *
 * Await it before `hydrate()` on a pre-rendered page: the client tree is then
 * built with every route component already loaded, so the outlet renders in
 * the same task and the swap from pre-rendered markup shows no empty frame.
 * Also resolves if the initial navigation fails or the router is destroyed.
 *
 * @returns A promise that never rejects.
 * @throws If no router has been created yet.
 *
 * @example
 * ```ts
 * createRouter(routes, { mode: "history" });
 * await routerReady();
 * hydrate(App, document.getElementById("app")!);
 * ```
 */
export function routerReady(): Promise<void> {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  return _routerRef.current.whenReady();
}

/**
 * Navigate to a target, running every registered guard.
 *
 * @param to Path string or location descriptor.
 * @param options `replace` swaps the current history entry instead of pushing;
 * `state` is stored on the history entry.
 * @returns A promise for the {@link NavigationResult} — resolved even when a
 * guard cancels, so the outcome must be inspected rather than assumed.
 * @throws If no router has been created yet.
 */
export function navigate(
  to: NavigationTarget,
  options?: { replace?: boolean; state?: unknown },
): Promise<NavigationResult> {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  return _routerRef.current.navigate(to, options);
}

/**
 * Navigate by pushing a new history entry.
 *
 * @param to Path string or location descriptor.
 * @returns A promise for the {@link NavigationResult}.
 */
export function push(to: NavigationTarget): Promise<NavigationResult> {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  return _routerRef.current.push(to);
}

/**
 * Navigate by replacing the current history entry.
 *
 * @param to Path string or location descriptor.
 * @returns A promise for the {@link NavigationResult}.
 */
export function replace(to: NavigationTarget): Promise<NavigationResult> {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  return _routerRef.current.replace(to);
}

/**
 * Move through history by a relative offset, as `history.go` does. A memory
 * router moves through its own entries instead (with the usual guards) and
 * never touches the global `history`.
 *
 * @param delta Number of entries to move; negative goes back.
 * @returns Nothing — history moves asynchronously, so nothing is awaited here.
 */
export function go(delta: number): void {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  _routerRef.current.go(delta);
}

/** Go back one history entry. Equivalent to `go(-1)`. */
export function back(): void {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  _routerRef.current.back();
}

/** Go forward one history entry. Equivalent to `go(1)`. */
export function forward(): void {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  _routerRef.current.forward();
}

/**
 * Register a guard that runs before every navigation is confirmed.
 *
 * @param guard Called with the target and current routes, and `next`, which it has to
 * call: `next()` lets the navigation through, `next(false)` cancels it, and
 * `next("/login")` or `next({ name: "login" })` redirects. What it returns counts for
 * nothing, and a navigation whose guard does not call `next` fails after `guardTimeout`.
 * @returns An unregister function.
 */
export function beforeEach(guard: NavigationGuard): () => void {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  return _routerRef.current.beforeEach(guard);
}

/**
 * Register a guard that runs after the `beforeEach` and `beforeEnter` guards, and
 * after redirects, as the last one before the route commits. The `lazy()` modules of
 * the page may not be loaded yet: the outlets load them once the route has committed.
 *
 * @param guard Called with the target and current routes, and `next`, as in `beforeEach()`.
 * @returns An unregister function.
 */
export function beforeResolve(guard: NavigationGuard): () => void {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  return _routerRef.current.beforeResolve(guard);
}

/**
 * Register a hook that runs after every confirmed navigation. It cannot cancel
 * or redirect — by the time it runs the route has already committed.
 *
 * @param hook Called with the new and previous routes.
 * @returns An unregister function.
 */
export function afterEach(hook: (to: RouteContext, from: RouteContext) => void): () => void {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  return _routerRef.current.afterEach(hook);
}

/**
 * Validates if a route exists
 */
/**
 * Current navigation generation for the active router, or `-1` when no router
 * exists (including after `destroyRouter()`).
 *
 * @internal Not part of the public API. Exists so asynchronous work that can
 * acquire DOM ownership — notably `hydrateRouter()`'s bootstrap — can prove it
 * has not been superseded. Capture before the async gap, re-check immediately
 * before committing. A URL comparison cannot serve this purpose: an A→B→A
 * navigation returns to the same URL under a *newer* generation, and stale work
 * must stay superseded.
 */
export function __getNavigationEpoch(): number {
  return _routerRef.current?.navigationEpoch ?? -1;
}

/**
 * Whether a named route is registered.
 *
 * @param name The route's `name`.
 * @returns `true` when a route with that name exists; `false` when it does not,
 * and also when no router has been created yet.
 */
export function hasRoute(name: string): boolean {
  if (!_routerRef.current) return false;
  return _routerRef.current["matcher"].findByName(name) !== null;
}

/**
 * Gets route information by name
 */
export function getRouteInfo(name: string): RouteDef | null {
  if (!_routerRef.current) return null;
  return _routerRef.current["matcher"].findByName(name);
}

/**
 * Builds a URL for a route. For a name no route has, the result is `""` (which
 * leads to the home page), with a warning in development.
 */
export function buildURL(to: NavigationTarget): string {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  if (hasUnknownName(_routerRef.current, to)) devWarnLazy(() => `buildURL(): no route is named "${to.name}".`);
  // One without a path is relative (`?page=2`), as it is written in a link.
  const router = _routerRef.current;
  // A router of an older copy (see `_routerRef`) has only the other, which does the same there.
  return "buildPath" in router ? router["buildPath"](to) : (router as SibuRouter)["resolvePath"](to);
}

/**
 * Add a route at runtime, nested under the record whose full path is
 * `parentPath` when one is given (joined like a child in the route table).
 * Accepts the `{ path, lazy }` shorthand, as `createRouter()` does.
 */
export function addRoute(route: RouteDef, parentPath?: string): void {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  _routerRef.current.addRoute(route, parentPath);
}

/**
 * Remove a route at runtime.
 */
export function removeRoute(path: string): void {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  _routerRef.current.removeRoute(path);
}

/**
 * routerState provides centralized reactive access to router state.
 */
export function routerState(): {
  currentPath: () => string;
  params: () => Params;
  query: () => Params;
  queryAll: () => QueryValues;
  hash: () => string;
  meta: () => RouteMeta;
  isNavigating: () => boolean;
  isReady: () => boolean;
} {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");

  const router = _routerRef.current;
  // Route reads are scoped like `route()`: inside a route instance they are
  // that instance's committed route.
  return {
    currentPath: () => scopedRoute(router).path,
    params: () => scopedRoute(router).params,
    query: () => scopedRoute(router).query,
    queryAll: () => scopedRoute(router).queryAll,
    hash: () => scopedRoute(router).hash,
    meta: () => scopedRoute(router).meta,
    isNavigating: () => router.isNavigating,
    isReady: () => router.isReady,
  };
}
