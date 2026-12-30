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
 * Values (but a trailing `*`) are percent-decoded; a malformed escape stays
 * as written. Literal text matches however it is written: a browser's (and a
 * request's) `/caf%C3%A9` is the route `/café`. Not so an escape of a character
 * that needs none: `/%61dmin` is not `/admin`, or a guard that compares
 * `to.path` could be walked around. Param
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
  /** The same pattern with its literal text percent-encoded, once it was needed. */
  encoded?: CompiledRoutePattern;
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

/**
 * One way to write a path, for comparing: applications write `/café`,
 * `location.pathname` and a request say `/caf%C3%A9`. What is encoded already
 * stays as it is, but for `[` and `]`: a browser leaves them alone, and what
 * hands on a link (a redirect, a chat) may not. A `%` of its own is `%25`, for the
 * same reason. Never throws.
 * @internal
 */
export function encodePath(path: string): string {
  return path.replace(/[^\x21-\x7e]+|["<>`{}^|]|%[0-9a-f]{2}|%/gi, (part) => {
    if (part.length === 3 && part.charCodeAt(0) === 37 /* "%" */) {
      const upper = part.toUpperCase();
      return upper === "%5B" ? "[" : upper === "%5D" ? "]" : upper;
    }
    try {
      return encodeURIComponent(part);
    } catch {
      return part; // half a surrogate pair
    }
  });
}

/**
 * The part of `path` after `prefix` (`"/"` for the prefix itself), or `null` when
 * it does not start with it at a segment boundary, however the two are written.
 * @internal
 */
export function pathUnderBase(path: string, prefix: string): string | null {
  for (const [full, start] of [
    [path, prefix],
    [encodePath(path), encodePath(prefix)],
  ]) {
    if (full === start || full.startsWith(`${start}/`)) return full.slice(start.length) || "/";
  }
  // `//app/docs` and `/a//b/docs` are under `/app` and `/a/b`. What is behind keeps its slashes.
  if (!path.includes("//")) return null;
  const start = encodePath(prefix).split("/").slice(1).map(escapeRegex).join("/+");
  const under = encodePath(path).match(new RegExp(`^/+${start}(/.*)?$`, "s"));
  return under && (under[1] ?? "/");
}

/** `encodePath()` for a route's path, whose params keep their names. @internal */
export function encodeRoutePath(routePath: string): string {
  return routePath
    .split("/")
    .map((segment) => (segment.startsWith(":") ? segment : encodePath(segment)))
    .join("/");
}

/** `decodeURIComponent` that never throws: a malformed escape stays as written, the others are decoded. @internal */
export function decodeRouteParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    // A browser leaves a `%` of its own: `/100% é` is `/100%%20%C3%A9` in its URL.
    return raw.replace(/(?:%[0-9a-f]{2})+/gi, (escapes) => {
      try {
        return decodeURIComponent(escapes);
      } catch {
        return escapes;
      }
    });
  }
}

/**
 * The value of key `i` from a successful match, or `undefined` for an absent
 * optional param. An empty rest capture is `""`; a trailing `*` capture is
 * not decoded.
 * @internal
 */
export function routeParamValue(
  raw: string | undefined,
  compiled: CompiledRoutePattern,
  i: number,
): string | undefined {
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

/**
 * `path` with the slash that every path of the table has, for a target written
 * without it (`about`). Whatever a browser would take for a slash, or skip, goes
 * from the front: `\evil.com` is `/evil.com`, as it is on a page at the root, and
 * must not become `/\evil.com`, which is another host.
 *
 * Without `.` and `..` segments too, which a browser resolves: `/x/../docs` is `/docs`
 * in the address bar, and so is `/x/..\docs`: `\` is a slash there. A query or a hash
 * after the path stays as it is.
 * @internal
 */
export function rootedPath(url: string): string {
  const written = url.slice(0, url.search(/[?#]|$/));
  let path = written.replace(/\\/g, "/");
  if (DOT_SEGMENT.test(`/${path}/`)) path = resolveDots(path);
  if (path === written && path.startsWith("/")) return url;
  // What is in front of a segment that goes may be a slash as well.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional, as in `stripControlChars()`
  return path.replace(/^[\x00-\x20\x7f-\x9f/]*/, "/") + url.slice(written.length);
}

const DOT_SEGMENT = /\/(?:\.|%2e){1,2}\//i;

function resolveDots(path: string): string {
  const kept: string[] = [];
  const segments = path.split("/");
  segments.forEach((segment, i) => {
    const dots = /^(?:\.|%2e){1,2}$/i.test(segment) ? segment.replace(/%2e/gi, ".").length : 0;
    if (dots === 2) kept.pop();
    if (dots === 0) kept.push(segment);
    // `/a/.` and `/a/b/..` are `/a/`.
    else if (i === segments.length - 1) kept.push("");
  });
  return kept.join("/");
}

/** `path` ends with a slash that follows a segment (`"a/"`, not `""` or `"/"`). */
function hasOwnTrailingSlash(path: string): boolean {
  const { length } = trimTrailingSlashes(path);
  return length > 0 && length < path.length;
}

/**
 * A route path with params or wildcards, matched by pattern instead of by exact
 * lookup. Whole segments, as `compileRoutePattern()` reads them: the `:` of
 * `/a:b` is literal text.
 * @internal
 */
export function isPatternRoutePath(routePath: string): boolean {
  return /(^|\/)(\*(\/|$)|:[^/])/.test(routePath);
}

// Specificity per segment: static (2) > param `:x` (1) > wildcard `*` or rest
// param `:x*` (0).
function specificity(routePath: string): number[] {
  return routePath
    .split("/")
    .filter(Boolean)
    .map((seg) => (!isPatternRoutePath(seg) ? 2 : seg.endsWith("*") ? 0 : 1));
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
 * can cache it. Returns `null`, or the path with its literal text as the route
 * has it: `/caf%C3%A9/42` is `/café/42` for `/café/:id`. A guard that compares
 * the path with the route's sees one path, however the reader came. `encodedPath` is
 * `encodePath(path)`: once for all the routes a path is matched against.
 * @internal
 */
export function matchRoutePath(
  path: string,
  encodedPath: string,
  routePath: string,
  compiled: () => CompiledRoutePattern,
  params: Record<string, string>,
): string | null {
  if (routePath === "*") {
    params.pathMatch = path;
    return path;
  }
  const pattern = compiled();
  // The root, where every segment of the pattern is left out: `/:lang?`.
  let match = path.match(pattern.regex) ?? (path === "/" ? "".match(pattern.regex) : null);
  const asWritten = match !== null;
  if (!match) {
    // As written it does not match; its literal text may be encoded on one side.
    if (pattern.encoded === undefined) {
      const encodedRoute = encodeRoutePath(routePath);
      pattern.encoded = encodedRoute === routePath ? pattern : compileRoutePattern(encodedRoute);
    }
    if (encodedPath === path && pattern.encoded === pattern) return null;
    match = encodedPath.match(pattern.encoded.regex);
    if (!match) return null;
  }
  // The other form has the same segments, so what a param took is found in `path`
  // by counting them.
  const segments = path.split("/");
  const parts = routePath.split("/");
  let at = 1;
  let key = 0;
  const written = parts.slice(1).map((part): string => {
    const isParam = part === "*" || (part.length > 1 && part.startsWith(":"));
    if (!isParam) {
      at++;
      return `/${part}`;
    }
    const i = key++;
    // The slash is a part of what a trailing `*` takes, and of no other.
    const taken = match[i + 1] === undefined ? 0 : match[i + 1].split("/").length - (pattern.raw[i] ? 1 : 0);
    const own = segments
      .slice(at, at + taken)
      .map((segment) => `/${segment}`)
      .join("");
    at += taken;
    if (!isUnsafeKey(pattern.keys[i])) {
      // From `path`: the encoded form has the escapes in capitals, and more of them.
      const taken = match[i + 1] === undefined || asWritten ? match[i + 1] : pattern.raw[i] ? own : own.slice(1);
      const value = routeParamValue(taken, pattern, i);
      if (value !== undefined) params[pattern.keys[i]] = value;
    }
    return own;
  });
  return asWritten ? path : parts[0] + written.join("");
}

/**
 * `path` without its trailing slashes. A loop, not `/\/+$/`: that regex
 * backtracks quadratically on a long run of slashes not at the end (a request
 * path like `/a//////…//x`).
 */
export function trimTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === 47) end--;
  return end === path.length ? path : path.slice(0, end);
}

/**
 * What `match` finds for `path`, or for the same with one slash where it has several
 * (`/docs//intro`), if that leads to a more specific route: `path` to none, or a wider one.
 * Not at once: a rest param may have them (`/proxy/https%3A//host`). None of them stays
 * in front, where a browser would read a host.
 * @internal
 */
export function matchSlashes<M extends { pattern: string }>(path: string, match: (path: string) => M | null): M | null {
  const found = match(path.replace(/^\/+/, "/"));
  if (!path.includes("//")) return found;
  const other = match(path.replace(/\/{2,}/g, "/"));
  if (other === null || found === null) return other ?? found;
  return compareRouteSpecificity(other.pattern, found.pattern) < 0 ? other : found;
}

/**
 * Whether the last of `records`, each in the one before, is the page for what has no other: `*`,
 * or `/*` for all. (Under a layout, `/*` is a page that takes the rest of the path, as
 * `/files/*` is.) It is that page under an alias too (`/404`), but one with the alias `*` only
 * if that is the `pattern` that led to it. Without a pattern there is no page.
 */
export function isNotFoundRoute(
  records: readonly { path: string; alias?: string | string[] }[],
  pattern: string | undefined,
): boolean {
  if (pattern === undefined || pattern === "/*") return true;
  const { path = "", alias = [] } = records[records.length - 1] ?? {};
  const parent = records.slice(0, -1).reduce((at, record) => joinRoutePath(at, record.path), "");
  if (path === "*" || joinRoutePath(parent, path) === "/*") return true;
  return [alias].flat().includes("*") && pattern === joinRoutePath(parent, "*");
}

/** An entry of a route table: `chain` is one array for all the paths a record is put in the table with. */
interface Spelled {
  path: string;
  route: object;
  chain: readonly object[];
  /** `path` is an alias of the record. */
  alias: boolean;
}

/**
 * Whether a record that comes to an address the table has already only writes it
 * another way (`/café` and `/caf%C3%A9`, or `/about` and `/about/` where a trailing
 * slash is dropped), and is to leave the one before as it is:
 * an alias of the record itself, or a redirect to the page. The table has one entry
 * for both, which either of them would take the place of. A redirect to its own address
 * is one with no page `before` as well: a pattern may have the page, and the redirect
 * would lead to itself. Where a redirect that is a function leads is not known here: to
 * the page, what else is it at that address for.
 */
export function isOtherSpelling(before: Spelled | undefined, entry: Spelled, keepTrailingSlash: boolean): boolean {
  const { path, route, chain } = entry;
  const redirectOf = (record: object) => (record as { redirect?: unknown }).redirect;
  const redirect = redirectOf(route);
  if (typeof redirect === "string") {
    const [written] = redirect.split(/[?#]/, 1);
    const target = joinRoutePath("", written, keepTrailingSlash);
    // `/a` that leads to `/a` is no spelling, but a loop, and is to fail as one.
    const isLoop = rootedPath(written) === path && spellingOf(entry) === "same";
    if (!isLoop && encodePath(target) === encodeRoutePath(path)) return true;
  }
  if (before === undefined) return false;
  if (before.chain === chain) return true;
  if (typeof redirect !== "function" || redirectOf(before.route) !== undefined) return false;
  return before.path !== path || (spellingOf(entry) === "slash" && spellingOf(before) === "same");
}

/**
 * Whether `entry` leaves its path to the route `before`, whichever comes later: a layout
 * without a path of its own (`""` with children), or a redirect that is not in one, has the
 * address of the page next to it only by the way.
 */
export function leavesPath(before: Spelled | undefined, entry: Spelled): boolean {
  const isPathless = ({ route, chain }: Spelled): boolean => {
    const { path, children, redirect } = route as { path: string; children?: readonly object[]; redirect?: unknown };
    return path === "" && (!!children?.length || (chain.length === 1 && redirect !== undefined));
  };
  return before !== undefined && isPathless(entry) && !isPathless(before) && !entry.chain.includes(before.route);
}

/** How the application wrote the path of an entry, the full one of its record: with a slash that was dropped, as an alias, or so. */
function spellingOf({ path, route, alias }: Spelled): "same" | "slash" | "alias" {
  if (alias) return "alias";
  const own = (route as { path: string }).path;
  return hasOwnTrailingSlash(own) && !hasOwnTrailingSlash(path) ? "slash" : "same";
}
