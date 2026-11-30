/**
 * Route matching shared by the browser router and the SSR router, so a path
 * selects the same route with the same params on the server and after
 * hydration: the same pattern compiler, the same trailing-wildcard rules and
 * the same most-specific-first order.
 *
 * Per `/`-separated segment:
 *  - `:name`  — one segment, required.
 *  - `:name?` — one segment, optional (its leading slash is optional too).
 *  - `:name*` — the rest of the path, zero or more segments: `/files/:path*`
 *    matches `/files` (`path` is `""`) and `/files/a/b` (`path` is `"a/b"`).
 *  - `*`      — a catch-all, captured as `pathMatch`. As the whole route
 *    (`*`) it captures the whole path (`"/a/b"`); as the last segment
 *    (`/files/*`) it captures the remainder with its leading slash
 *    (`"/a/b"`) and also matches the base itself (`/files`, `""`). As a
 *    middle segment it captures any text after its slash, slashes included.
 *  - anything else is literal text.
 *
 * Values are percent-decoded; a malformed escape leaves the raw text. Param
 * names that would pollute a prototype (`__proto__`, `constructor`,
 * `prototype`) are never set.
 *
 * @internal
 */

import { isUnsafeKey } from "../utils/guards";

export interface CompiledRoutePattern {
  regex: RegExp;
  keys: string[];
  /** Per key: a `:name*` rest capture, which reads as `""` when empty. */
  rest: boolean[];
}

const escapeRegex = (s: string): string => s.replace(/[.+*?^${}()|[\]\\]/g, "\\$&");

/** @internal */
export function compileRoutePattern(routePath: string): CompiledRoutePattern {
  const keys: string[] = [];
  const rest: boolean[] = [];
  const segments = routePath.split("/");
  // Text before the first slash (normally empty) is literal.
  let pattern = escapeRegex(segments[0]);
  for (let i = 1; i < segments.length; i++) {
    const segment = segments[i];
    if (segment === "*") {
      keys.push("pathMatch");
      rest.push(false);
      pattern += "/(.*)";
      continue;
    }
    const restParam = /^:([^*]+)\*$/.exec(segment);
    if (restParam) {
      keys.push(restParam[1]);
      rest.push(true);
      pattern += "(?:/(.*))?";
      continue;
    }
    const optional = /^:([^?]+)\?$/.exec(segment);
    if (optional) {
      keys.push(optional[1]);
      rest.push(false);
      pattern += "(?:/([^/]+))?";
      continue;
    }
    if (segment.length > 1 && segment.charCodeAt(0) === 58 /* ":" */) {
      keys.push(segment.slice(1));
      rest.push(false);
      pattern += "/([^/]+)";
      continue;
    }
    pattern += `/${escapeRegex(segment)}`;
  }
  return { regex: new RegExp(`^${pattern}$`), keys, rest };
}

/** `decodeURIComponent` that never throws: a malformed escape keeps the raw text. @internal */
export function decodeRouteParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * The decoded value of key `i` from a successful match, or `undefined` for an
 * absent optional param. An empty rest capture is `""`.
 * @internal
 */
export function routeParamValue(
  match: RegExpMatchArray,
  compiled: CompiledRoutePattern,
  i: number,
): string | undefined {
  const raw = match[i + 1];
  if (raw === undefined) return compiled.rest[i] ? "" : undefined;
  return decodeRouteParam(raw);
}

/** A route path with params or wildcards, matched by pattern instead of by exact lookup. @internal */
export function isPatternRoutePath(routePath: string): boolean {
  return routePath.includes(":") || routePath.includes("*");
}

// Specificity per segment: static (2) > param `:x` (1) > wildcard `*` or rest
// param `:x*` (0).
function specificity(routePath: string): number[] {
  return routePath
    .split("/")
    .filter(Boolean)
    .map((seg) => (seg.includes("*") ? 0 : seg.startsWith(":") ? 1 : 2));
}

/**
 * Sort comparator putting the more specific of two pattern routes first,
 * segment by segment. Equal ones compare as 0, so a stable sort keeps their
 * declaration order.
 * @internal
 */
export function compareRouteSpecificity(a: string, b: string): number {
  const ka = specificity(a);
  const kb = specificity(b);
  const len = Math.max(ka.length, kb.length);
  for (let i = 0; i < len; i++) {
    const va = ka[i] ?? -1;
    const vb = kb[i] ?? -1;
    if (va !== vb) return vb - va;
  }
  return 0;
}

/**
 * Match `path` against the pattern route `routePath`, writing its params into
 * `params`. `compiled` supplies the compiled pattern on demand, so a caller
 * can cache it.
 * @internal
 */
export function matchRoutePath(
  path: string,
  routePath: string,
  compiled: () => CompiledRoutePattern,
  params: Record<string, string>,
): boolean {
  if (routePath === "*") {
    params.pathMatch = path;
    return true;
  }
  if (routePath.endsWith("/*")) {
    const basePath = routePath.slice(0, -2);
    if (path !== basePath && !path.startsWith(`${basePath}/`)) return false;
    params.pathMatch = path.slice(basePath.length);
    return true;
  }
  const pattern = compiled();
  const match = path.match(pattern.regex);
  if (!match) return false;
  for (let i = 0; i < pattern.keys.length; i++) {
    const key = pattern.keys[i];
    if (isUnsafeKey(key)) continue;
    const value = routeParamValue(match, pattern, i);
    if (value !== undefined) params[key] = value;
  }
  return true;
}
