/** The current router: one for the page, or for each request on a server. */

import { signal } from "../../core/signals/signal";
import { getRequestStore } from "../../core/ssr-context";
import { globalSingleton } from "../../utils/globalSingleton";
import type { SibuRouter } from "./sibuRouter";

// The global router instance is shared across duplicate copies of this module
// (first-copy-wins, via a globalThis registry — the same mechanism the reactive
// core uses). Without it, a bundler that duplicates the `plugins` chunk would
// leave navigation / `Outlet` / `Link` helpers bundled in a second copy reading
// a null router ("Router not initialized"), even though `createRouter()` ran in
// the first copy. `_routerRef.current` is the single source of truth.
const ROUTER_KEY = Symbol.for("sibujs.router.v1");

const _globalRouterRef: { current: SibuRouter | null } = ((
  globalThis as typeof globalThis & {
    [ROUTER_KEY]?: { current: SibuRouter | null };
  }
)[ROUTER_KEY] ??= { current: null });

/**
 * The router `route()`, `navigate()`, `Route()` and `RouterLink` talk to: the
 * current server request's memory router when one exists (see `createRouter`),
 * the process-wide router otherwise. A request without its own router sees the
 * global one, exactly as before request routers existed.
 */
export const REQUEST_ROUTER = "router";

export const _routerRef = {
  get current(): SibuRouter | null {
    const own = getRequestStore()?.slots?.get(REQUEST_ROUTER) as SibuRouter | null | undefined;
    return own ?? _globalRouterRef.current;
  },
  set current(router: SibuRouter | null) {
    const slots = getRequestStore()?.slots;
    if (slots?.get(REQUEST_ROUTER)) slots.set(REQUEST_ROUTER, router);
    else _globalRouterRef.current = router;
  },
};

// The router may come from another copy of this module, of any version from 5.0.2
// on. Code outside `SibuRouter` therefore builds on what that version already
// had, and calls a method added later as `router.method?.()`: with an older
// router the feature behind it is missing, not the page.

// Bumped by every `createRouter()`. Outlets read it in their tracked pass, so
// one built before the router existed renders once it does, and one built
// against a router that has since been replaced follows the new router instead
// of staying subscribed to the destroyed one. `_routerRef` is a plain record,
// so without this the outlet's pass read no signal and never re-ran. Shared by
// duplicate copies of this module, as the router itself is.
export const [routerRevision, setRouterRevision] = globalSingleton(Symbol.for("sibujs.router.revision.v1"), () =>
  signal(0),
);
