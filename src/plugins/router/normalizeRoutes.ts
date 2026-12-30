/** Route tables as an application may write them, read as the router does. */
import { lazy } from "./preload";
import type { AsyncRoute, LazyRoute, RouteBase, RouteDef } from "./types";

/** What `normalizeRoute()` made of a record, and what the record was like. */
const normalizedRoutes = new WeakMap<RouteDef, { source: RouteDef; result: RouteDef }>();

/**
 * Normalize a route tree so that any `{ lazy: () => import(...) }`
 * shorthand is converted to the canonical `{ component: lazy(...) }`
 * form used by the matcher. Runs recursively over `children`. A record that has not
 * changed gives the same one again: it is the same page, and its guards know it.
 */
export function normalizeRoutes(routes: RouteDef[]): RouteDef[] {
  return routes.map(normalizeRoute);
}

function normalizeRoute(route: RouteDef): RouteDef {
  const { children } = route;
  const normalized = children?.length ? normalizeRoutes(children) : children;
  const sameList = (list?: RouteDef[]) => list === normalized || !!list?.every((child, i) => child === normalized?.[i]);
  const isLazy = "lazy" in route && typeof route.lazy === "function";
  if (!isLazy && sameList(children)) return route;

  const known = normalizedRoutes.get(route);
  if (known && known.result.children?.length === normalized?.length && sameList(known.result.children)) {
    const before = known.source as unknown as Record<string, unknown>;
    const now = { ...route, children: before.children } as unknown as Record<string, unknown>;
    const keys = Object.keys({ ...before, ...now });
    if (keys.every((key) => before[key] === now[key])) return known.result;
  }

  let result = { ...route, children: normalized } as RouteDef;
  if (isLazy) {
    // Strip `lazy` and emit an AsyncRoute with `component: lazy(importFn)`
    const { lazy: importFn, ...rest } = route as LazyRoute;
    result = { ...(rest as RouteBase), component: lazy(importFn), children: normalized } as AsyncRoute;
  }
  normalizedRoutes.set(route, { source: { ...route }, result });
  return result;
}
