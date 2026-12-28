import { getOwnerScope } from "../reactivity/track";
import { globalSingleton } from "../utils/globalSingleton";

// Every live urlState() instance, keyed by its sync function. History API writes
// do not fire `popstate`, so after a framework write every instance is told to
// re-read the location — otherwise independently mounted instances disagree
// about the URL until the next native navigation. Shared through
// globalSingleton so duplicate copies of this module coordinate too.
const _url = globalSingleton(Symbol.for("sibujs.urlState.v1"), () => ({
  instances: new Set<() => void>(),
}));

/** What a route instance's scope says of the address (see `RouteScope` of the router). */
interface PageScope {
  /** Another route is the current one: the page is being left, or is kept off the screen. */
  isLeft?(): boolean;
  /** The browser has moved to an address that is not the page's. */
  isElsewhere?(): boolean;
  /** The page is gone. */
  isGone?(): boolean;
}

/**
 * The scope each was created in: a route instance's, for what a page has created. One of
 * a copy of this module that is older has none here.
 */
const scopes = globalSingleton(Symbol.for("sibujs.urlScopes.v1"), () => new WeakMap<() => void, PageScope | null>());

/** Runs `sync` after each write of a `urlState()` or a router, until the returned function is called. */
export function onUrlWrite(sync: () => void): () => void {
  _url.instances.add(sync);
  scopes.set(sync, (getOwnerScope() as PageScope | undefined) ?? null);
  return () => {
    _url.instances.delete(sync);
  };
}

/** Tells the others of an address that a `urlState()` has written: no event does. Not a page that has another route. */
export function notifyUrlWrite(): void {
  for (const sync of Array.from(_url.instances)) if (!scopes.get(sync)?.isLeft?.()) sync();
}

/**
 * The same for one that the router has written. A page that is being left is on screen
 * until the next one is there, or is kept by `KeepAliveRoute()`, and would take the address
 * for its own. It is told with its next route, if it gets one: with `only`, what was
 * created in that scope is. What a page has left behind is not told: it may write.
 */
export function notifyNavigation(only?: object): void {
  for (const sync of Array.from(_url.instances)) {
    const scope = scopes.get(sync);
    if (only ? scope === only : scope === null || (scope && !scope.isGone?.() && !scope.isLeft?.())) sync();
  }
}

/** Whether the browser has moved away from the page that `sync` is of: the router tells it, once it knows where to. */
export function isElsewhere(sync: () => void): boolean {
  return scopes.get(sync)?.isElsewhere?.() ?? false;
}
