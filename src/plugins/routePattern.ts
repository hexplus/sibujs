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
 *    (`/files/*`) it captures the remainder with its leading slash, not
 *    decoded (`"/a/b"`), and also matches the base itself (`/files`, `""`).
 *    The base may hold params: `/users/:id/*` matches `/users/42/posts` with
 *    `id` `"42"` and `pathMatch` `"/posts"`. As a middle segment it captures
 *    any text after its slash, slashes included.
 *  - anything else is literal text.
 *
 * Values (but a trailing `*`) are percent-decoded; a malformed escape leaves
 * the raw text. Param
 * names that would pollute a prototype (`__proto__`, `constructor`,
 * `prototype`) are never set.
 *
 * @internal
 */

import { isUnsafeKey } from "../utils/guards";

export interface CompiledRoutePattern {
  regex: RegExp;
  keys: string[];
  /** Per key: a `:name*` or trailing `*` capture, which reads as `""` when empty. */
  rest: boolean[];
  /** Per key: a trailing `*` capture, returned as matched, not decoded. */
  raw: boolean[];
}

const escapeRegex = (s: string): string => s.replace(/[.+*?^${}()|[\]\\]/g, "\\$&");

/** @internal */
export function compileRoutePattern(routePath: string): CompiledRoutePattern {
  const keys: string[] = [];
  const rest: boolean[] = [];
  const raw: boolean[] = [];
  const segments = routePath.split("/");
  // Text before the first slash (normally empty) is literal.
  let pattern = escapeRegex(segments[0]);
  for (let i = 1; i < segments.length; i++) {
    const segment = segments[i];
    if (segment === "*") {
      keys.push("pathMatch");
      if (i === segments.length - 1) {
        // A trailing wildcard: the remainder with its slash, or nothing, so the
        // base (`/files` for `/files/*`) matches too. Compiled with the rest of
        // the pattern, so params in the base are matched and captured.
        rest.push(true);
        raw.push(true);
        pattern += "(/.*)?";
      } else {
        rest.push(false);
        raw.push(false);
        pattern += "/(.*)";
      }
      continue;
    }
    const restParam = /^:([^*]+)\*$/.exec(segment);
    if (restParam) {
      keys.push(restParam[1]);
      rest.push(true);
      raw.push(false);
      pattern += "(?:/(.*))?";
      continue;
    }
    const optional = /^:([^?]+)\?$/.exec(segment);
    if (optional) {
      keys.push(optional[1]);
      rest.push(false);
      raw.push(false);
      pattern += "(?:/([^/]+))?";
      continue;
    }
    if (segment.length > 1 && segment.charCodeAt(0) === 58 /* ":" */) {
      keys.push(segment.slice(1));
      rest.push(false);
      raw.push(false);
      pattern += "/([^/]+)";
      continue;
    }
    pattern += `/${escapeRegex(segment)}`;
  }
  return { regex: new RegExp(`^${pattern}$`), keys, rest, raw };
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
 * The value of key `i` from a successful match, or `undefined` for an absent
 * optional param. An empty rest capture is `""`; a trailing `*` capture is
 * not decoded.
 * @internal
 */
export function routeParamValue(
  match: RegExpMatchArray,
  compiled: CompiledRoutePattern,
  i: number,
): string | undefined {
  const raw = match[i + 1];
  if (raw === undefined) return compiled.rest[i] ? "" : undefined;
  return compiled.raw[i] ? raw : decodeRouteParam(raw);
}

/**
 * The full path of a nested route record: the parent's full path and the
 * child's path joined with ONE slash, repeated slashes collapsed and a leading
 * slash ensured. Under `/settings` the children `"profile"` and `"/profile"`
 * are both `/settings/profile`; `""` and `"/"` are `/settings` itself (the
 * parent's index route). Aliases join the same way. The browser and SSR
 * routers both build their tables with it.
 *
 * A trailing slash is dropped (root stays `/`), unless `keepTrailingSlash`
 * (strict trailing-slash matching) and the path it belongs to ends with one:
 * the child's, so `"profile/"` is `/settings/profile/`, a different path from
 * `/settings/profile`, as the same route at the top level would be; or, for
 * an index child (`""`, `"/"`), the parent's, so under `/settings/` it is
 * `/settings/`, the parent's own path.
 * @internal
 */
export function joinRoutePath(parentPath: string, childPath: string, keepTrailingSlash = false): string {
  let joined = `${parentPath}/${childPath}`.replace(/\/+/g, "/");
  if (!joined.startsWith("/")) joined = `/${joined}`;
  if (joined.length > 1 && joined.endsWith("/")) {
    const owner = /^\/*$/.test(childPath) ? parentPath : childPath;
    if (!(keepTrailingSlash && hasOwnTrailingSlash(owner))) joined = joined.slice(0, -1);
  }
  return joined;
}

/** `path` ends with a slash that follows a segment (`"a/"`, not `""` or `"/"`). */
function hasOwnTrailingSlash(path: string): boolean {
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === 47) end--;
  return end > 0 && end < path.length;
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
