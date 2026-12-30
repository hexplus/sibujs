/** Small helpers that several parts of the router share. */
import type { RedirectRoute, RouteDef } from "./types";

/** Not by the key alone: a record may be written with `redirect: undefined`. */
export const isRedirect = (route: RouteDef): route is RedirectRoute =>
  "redirect" in route && route.redirect !== undefined;

export const last = <T>(list: readonly T[] | undefined): T | undefined => list?.[list.length - 1];

/** What `setTimeout` can wait: a longer time (`Infinity`) would be none at all. */
export const timerDelay = (ms: number): number => Math.min(ms, 0x7fffffff);

export const NOOP = (): void => {};
