/** Creates and destroys the router. */

import { getRequestStore } from "../../core/ssr-context";
import { destroyOutlets } from "../outletRegistry";
import { _routerRef, REQUEST_ROUTER, setRouterRevision } from "./instance";
import { normalizeRoutes } from "./normalizeRoutes";
import { SibuRouter } from "./sibuRouter";
import type { RouteDef, RouterOptions } from "./types";

/**
 * Create the global router and make it the one `route()`, `navigate()` and
 * `RouterLink` talk to. Any previously created router is destroyed first.
 *
 * @param routesOrOptions Either the route table, or the options object when
 * routes are supplied later via {@link setRoutes}.
 * @param options Router options when the first argument is the route table.
 * @returns The created router instance.
 */
export function createRouter(routesOrOptions: RouteDef[] | RouterOptions, options: RouterOptions = {}): SibuRouter {
  // Handle overload: createRouter(options) without routes array
  let routes: RouteDef[];
  if (Array.isArray(routesOrOptions)) {
    routes = normalizeRoutes(routesOrOptions);
  } else {
    options = routesOrOptions;
    routes = [];
  }

  // A memory router created inside a server request is that request's alone:
  // it neither replaces nor destroys the process-wide router, and concurrent
  // requests each see their own.
  const store = getRequestStore();
  if (options.mode === "memory" && store) {
    const slots = (store.slots ??= new Map());
    (slots.get(REQUEST_ROUTER) as SibuRouter | null | undefined)?.destroy();
    const router = new SibuRouter(routes, options);
    slots.set(REQUEST_ROUTER, router);
    return router;
  }

  if (_routerRef.current) {
    _routerRef.current.destroy();
  }

  _routerRef.current = new SibuRouter(routes, options);
  ensureRouterPagehide();
  setRouterRevision((n) => n + 1);
  return _routerRef.current;
}

/**
 * Set routes on the global router (replaces existing routes).
 */
export function setRoutes(routes: RouteDef[]): void {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  _routerRef.current.updateRoutes(normalizeRoutes(routes));
}

export function destroyRouter(): void {
  // Clean up Route-rendered DOM nodes
  destroyOutlets();

  if (_routerRef.current) {
    _routerRef.current.destroy();
    _routerRef.current = null;
  }
}

// Cleanup on page unload.
// Use `pagehide` instead of `beforeunload` so the browser's back/forward
// cache (bfcache) is not disabled. Only actually destroy when the page is
// being discarded (persisted === false); if it may be restored from bfcache,
// keep the router intact so a user returning via Back sees a working app.
//
// Previously registered at module top-level — that contradicts the package's
// `sideEffects: false` claim and fires per-import in test/HMR loops. Now
// installed lazily on first `createRouter()` call and de-duplicated via
// the `_routerPagehideHandler` module variable.
let _routerPagehideHandler: ((event: PageTransitionEvent) => void) | null = null;

function ensureRouterPagehide(): void {
  if (_routerPagehideHandler || typeof window === "undefined") return;
  _routerPagehideHandler = (event: PageTransitionEvent) => {
    if (event.persisted === false) {
      destroyRouter();
    }
  };
  window.addEventListener("pagehide", _routerPagehideHandler);
}

/**
 * Remove the module-level `pagehide` listener. Intended for HMR and tests —
 * normal apps never need to call this (the listener is page-lifetime).
 *
 * @internal
 */
export function __removeRouterPagehideHandler(): void {
  if (_routerPagehideHandler && typeof window !== "undefined") {
    window.removeEventListener("pagehide", _routerPagehideHandler);
    _routerPagehideHandler = null;
  }
}
