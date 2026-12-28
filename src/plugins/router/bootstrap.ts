/** What outlets show before the first navigation is through, and where no route matches. */
import { globalSingleton } from "../../utils/globalSingleton";
import { _routerRef } from "./instance";
import type { RouteMatcher } from "./matcher";
import { activeRouteScope } from "./scope";
import type { SibuRouter } from "./sibuRouter";
import type { RouteContext } from "./types";

// The placeholder route a router holds until its initial location resolves.
// An outlet rendering nothing for it has not reached an outcome yet: the
// initial navigation re-runs it — unless that navigation (and every one after
// it) ends leaving the placeholder in place, see `SibuRouter.settleBootstrap`.
// Shared by duplicate copies of this module: the outlet may be another copy's.
export const { bootstrapRoutes, bootstrapWaiters } = globalSingleton(Symbol.for("sibujs.router.bootstrap.v1"), () => ({
  bootstrapRoutes: new WeakSet<RouteContext>(),
  /** Outlet passes that rendered nothing for a placeholder route, until the router's navigations are over. */
  bootstrapWaiters: new WeakMap<RouteContext, Set<OutletWait>>(),
}));

/** The routes routers start with, for as long as they are anywhere: not only while the first navigation is under way. */
export const placeholderRoutes = globalSingleton(
  Symbol.for("sibujs.router.placeholder.v1"),
  () => new WeakSet<RouteContext>(),
);

/**
 * What a top-level outlet shows for `route`: nothing for a router's placeholder,
 * whose path is that of a page. The guards of that page have not answered, or
 * have refused it. The same when the table has another page for the address by now
 * (see `SibuRouter.isOutdated`).
 */
export function matchShown(
  router: SibuRouter,
  route: RouteContext,
  anchor: Node,
  again: () => void,
): Omit<NonNullable<ReturnType<RouteMatcher["match"]>>, "pattern"> | null {
  router.held?.delete(anchor);
  if (placeholderRoutes.has(route)) return null;
  // What a nested outlet shows is up to its layout.
  if (!activeRouteScope()) {
    if (router.isOutdated?.(route)) {
      router.held.set(anchor, again);
      return null;
    }
    router.showing?.add(anchor);
  }
  const { matched } = route;
  // The records whose guards have answered, whatever the table has by now.
  if (matched.length > 0) return { ...route, route: matched[matched.length - 1] };
  // One that is added later gets there by a navigation (see `askLate`). Not in a
  // router of an older copy of this module.
  return "askLate" in router ? null : (router as SibuRouter)["matcher"].match(route.path);
}

/** A top-level outlet is gone. */
export function forgetOutlet(anchor: Node): void {
  _routerRef.current?.showing?.delete(anchor);
  _routerRef.current?.held?.delete(anchor);
}

/**
 * An outlet pass found nothing to render for `route`: a terminal empty
 * outcome, settled now — unless `route` is the placeholder a router holds
 * until its navigation completes. That is no outcome yet: the pass settles
 * once the router has no navigation in flight and the placeholder is still in
 * place (a guard cancelled the initial navigation). The same for a route whose page
 * is asked for late (see `askLate`). Never while a navigation is
 * pending: a newer one decides.
 *
 * Nothing happens for a pass that is no longer `current`: the cleanups of the
 * old page may have disposed the outlet or run it again.
 */
export function settleEmpty(route: RouteContext, wait: OutletWait, current: boolean): void {
  if (!current) return;
  _routerRef.current?.readTable?.();
  if (!bootstrapRoutes.has(route)) {
    wait.retry();
    return;
  }
  let waiting = bootstrapWaiters.get(route);
  if (waiting === undefined) bootstrapWaiters.set(route, (waiting = new Set()));
  wait.join(waiting);
}

/** `route` is a placeholder no longer. Returns the outlets that waited for that, taken off its list. */
export function endBootstrap(route: RouteContext): OutletWait[] {
  bootstrapRoutes.delete(route);
  const waiting = [...(bootstrapWaiters.get(route) ?? [])];
  bootstrapWaiters.delete(route);
  for (const wait of waiting) wait.cancel();
  return waiting;
}

/**
 * One outlet's place on a list of outlets that wait for something. It is
 * cancelled when the outlet is disposed and at the start of each pass, so what
 * is waited for holds no outlet that has stopped waiting, even if it never
 * happens.
 */
export interface OutletWait {
  /** What the outlet does once the wait is over. */
  retry: () => void;
  /** The list it is on while it waits. */
  list: Set<OutletWait> | null;
  join(list: Set<OutletWait>): void;
  cancel(): void;
}

export function outletWait(retry: () => void): OutletWait {
  const wait: OutletWait = {
    retry,
    list: null,
    join: (list) => {
      wait.cancel();
      wait.list = list;
      list.add(wait);
    },
    cancel: () => {
      wait.list?.delete(wait);
      wait.list = null;
    },
  };
  return wait;
}
