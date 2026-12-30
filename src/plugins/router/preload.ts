/** `lazy()` components, and loading them ahead of a navigation. */

import { untracked } from "../../reactivity/track";
import { _routerRef } from "./instance";
import type { SibuRouter } from "./sibuRouter";
import type { Component, LazyComponent, NavigationTarget, RouteDef } from "./types";
import { hasUnknownName } from "./urls";
import { NOOP } from "./utils";

export const LAZY_MARKER = Symbol.for("sibujs:lazy");

/**
 * Creates a lazy-loaded component.
 * Marks the function with a symbol so the router can detect it reliably
 * (no AsyncFunction heuristic needed).
 */
export function lazy(importFn: () => Promise<{ default: Component }>): LazyComponent {
  (importFn as any)[LAZY_MARKER] = true;
  return importFn;
}

/**
 * Load the modules of every record in `matched` at once, layouts included,
 * without instantiating any. Never rejects: a load that fails is handed to
 * `onError` and otherwise leaves no trace, so whoever renders the record makes
 * an attempt of its own and reports that one's error.
 */
export async function preloadRecords(
  router: SibuRouter,
  matched: readonly RouteDef[],
  routePath: string,
  onError: (error: unknown) => void = NOOP,
): Promise<void> {
  await Promise.all(
    matched.map(async (record) => {
      if (!("component" in record)) return;
      try {
        await router.preloadPlan(record, routePath);
      } catch (error) {
        onError(error);
      }
    }),
  );
}

/**
 * The work of `preloadRoute()` for a target already built into a path. Warns
 * about each module that cannot be loaded.
 */
export async function preloadPath(router: SibuRouter, path: string): Promise<void> {
  // The records a navigation to `path` would match, `trailingSlash` applied.
  const { matched } = router["createRouteContext"](path);
  if (matched.length === 0 || !("component" in matched[matched.length - 1])) return;
  await preloadRecords(router, matched, path, (error) => {
    console.warn("[Router] Preload failed:", error);
  });
}

/** Whether `path` leads to the route that is already current. */
export function isCurrentTarget(router: SibuRouter, path: string): boolean {
  return router["isSameRoute"](
    untracked(() => router["currentRouteGetter"]()),
    router["createRouteContext"](path),
  );
}

/**
 * Load the code of the route `to` leads to ahead of the navigation: the
 * `lazy()` modules of every record it matches, parent layouts included, all at
 * once. Nothing else happens: no guard, loader or component runs, and a route
 * whose component is a plain factory has nothing to load.
 *
 * It is a hint. A module that cannot be loaded is reported with
 * `console.warn()` and the promise still resolves. The failure is not
 * remembered: the next navigation loads the module as if nothing had happened,
 * without waiting for `errorRetryDelay`, and a navigation that was already
 * waiting for the failed load tries once on its own before it shows an error.
 *
 * @param to Path string or location descriptor. One that matches no route, or
 * a `redirect` record, loads nothing.
 * @returns A promise that settles once every load has settled. It rejects only
 * when no router exists or `to` cannot be built into a path.
 */
export async function preloadRoute(to: NavigationTarget): Promise<void> {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");

  if (hasUnknownName(_routerRef.current, to)) return;
  await preloadPath(_routerRef.current, _routerRef.current["resolvePath"](to));
}
