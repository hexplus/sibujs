/** Navigation targets: what may be navigated to, and the path, query and hash of one. */

import { devWarn } from "../../core/dev";
import { sanitizeUrl, stripControlChars } from "../../utils/sanitize";
import { encodePath, pathUnderBase, rootedPath, trimTrailingSlashes } from "../routePattern";
import type { RouterLocation } from "./routerLocation";
import type { NavigationQuery, NavigationTarget, Params, QueryValues } from "./types";

/**
 * Split a router URL into path, query and hash at the FIRST `#` and then the
 * first `?` before it. Everything after a delimiter belongs to that part, so a
 * query value like `redirect=/login?next=home` and a fragment like
 * `section#details` survive intact — array destructuring over `split()` used to
 * keep only the first two pieces and silently drop the rest.
 */
export function splitRouteUrl(url: string): { path: string; query: string; hash: string } {
  const hashIndex = url.indexOf("#");
  const beforeHash = hashIndex === -1 ? url : url.slice(0, hashIndex);
  const hash = hashIndex === -1 ? "" : url.slice(hashIndex + 1);
  const queryIndex = beforeHash.indexOf("?");
  const path = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  const query = queryIndex === -1 ? "" : beforeHash.slice(queryIndex + 1);
  return { path, query, hash };
}

// ─── Navigation protocol guard ──────────────────────────────────────────────
//
// Block `javascript:`, `data:`, `vbscript:`, and `blob:` URIs from ever
// reaching `history.pushState`. Modern browsers do not execute a
// `javascript:` URI stored via pushState directly — but any subsequent
// render that copies `location.href` into an `<a href>` would turn it
// into a live XSS vector. Same for reflected links that use `routeState.path`.
//
// The allowlist is "path-ish strings" — we accept anything that does NOT
// look like a dangerous scheme. `sanitizeUrl` returns the empty string for
// blocked schemes, so we can reuse it.
/**
 * How the router regards a navigation target.
 *
 * - `internal` — a path, `?query`, `#hash`, or relative reference. SPA routing
 *   can service it.
 * - `external` — an absolute URL with an allowed scheme (`http:`, `https:`,
 *   `mailto:`, `tel:`, `ftp:`). Not dangerous, but not something SPA routing
 *   can service either, so it keeps native browser behaviour.
 * - `unsafe` — a dangerous scheme (`javascript:`, `data:`, `vbscript:`,
 *   `blob:`, `file:`, …) **or a protocol-relative `//host`**. Never rendered as
 *   a live href, never navigated.
 *
 * Protocol-relative `//host` is classified `unsafe` rather than `external`
 * because it carries no scheme to vet and is the classic open-redirect
 * obfuscation (CWE-601); collapsing its href to `#` is the safe rendering.
 *
 * Internal, not public. Single source of truth for every target decision in
 * this module, so the rules cannot drift between entrypoints. (NAV-001)
 */
type NavigationTargetKind = "internal" | "external" | "unsafe";

export function classifyNavigationTarget(path: string): NavigationTargetKind {
  // An originally-empty input is legitimate ("" → root relative).
  if (path === "") return "internal";
  // Browsers ignore leading control chars / whitespace and treat "\" as "/"
  // when parsing a URL. Normalize the same way *before* the checks, otherwise
  // "\t//evil.com" or "/\/evil.com" slip past the scheme/host guard and the
  // browser resolves them to an off-origin host (open redirect, CWE-601).
  const normalized = stripControlChars(path).replace(/\\/g, "/");
  if (normalized === "") return "internal";
  // Protocol-relative ("//host") navigation points off the current origin.
  if (normalized.startsWith("//")) return "unsafe";
  // Classification inspects the target's *structure*, never arbitrary
  // substrings: a scheme exists only when the ":" precedes any "/", "?" or "#".
  // That is what keeps `/search?q=https%3A%2F%2Fexample.com` and
  // `/path/javascript%3Afoo` correctly internal — the dangerous-looking text is
  // query/path *data*, not a scheme.
  if (!/^[a-z][a-z0-9+.-]*:/i.test(normalized)) return "internal";
  // Dangerous scheme (javascript:, data:, vbscript:, blob:, ...) → empty.
  return sanitizeUrl(normalized) === "" ? "unsafe" : "external";
}

/**
 * May the SPA router navigate to `path`?
 *
 * Internal targets only. Both refusals report `unsafe-target`: `external`
 * because SPA routing cannot service an off-origin URL (and an absolute
 * redirect derived from untrusted input is an open-redirect vector), `unsafe`
 * because the scheme is dangerous. One policy, applied identically by
 * `navigate()`, route redirects, and every guard redirect. (NAV-002)
 */
export function isRouterNavigable(path: string): boolean {
  return classifyNavigationTarget(path) === "internal";
}

/** Whether `to` is for the page the reader is on, as `#install` and `?page=2` are: it has no path of its own. */
export function isRelativeTarget(to: NavigationTarget): boolean {
  if (typeof to === "string") return /^[?#]/.test(to);
  if (to.path) return /^[?#]/.test(to.path);
  return !to.name && (to.query !== undefined || to.hash !== undefined);
}

/**
 * `before`, the start of a target up to the first character of a param, ends in its query
 * or its hash. The `?` of an optional param (`/:id?/`) is neither.
 */
export function isPastPath(before: string): boolean {
  return /[?#]/.test(before.replace(/\/:[^/?#]+\?(?=[/?#])/g, ""));
}

/**
 * A request URL relative to the router's `base`: the base is removed when the
 * path is the base itself or continues it at a segment boundary (`/app`,
 * `/app/`, `/app/x` under `/app`; never `/application`). Query and hash are
 * kept. Applied once, to an incoming URL — never to a navigation target.
 */
export function stripBase(url: string, base: string | undefined): string {
  const prefix = base ? trimTrailingSlashes(base) : "";
  if (!prefix) return url;
  const cut = url.search(/[?#]/);
  const path = cut === -1 ? url : url.slice(0, cut);
  const rest = cut === -1 ? "" : url.slice(cut);
  const inside = pathUnderBase(path, prefix);
  return inside === null ? url : inside + rest;
}

/**
 * Strip a trailing slash so `/users/` and `/users` compare equal; root stays `/`.
 * A target may be written without the one in front. Encoded, as the browser's own path is.
 * Several in a row stay: whether they are one is for the route table to say.
 */
export function normalizePathname(path: string): string {
  return encodePath(trimTrailingSlashes(rootedPath(path))) || "/";
}

/**
 * Parse a raw query string (without the leading `?`) into route `Params`.
 *
 * The one parser behind `RouteContext.query` and every query comparison.
 * Decoding is `URLSearchParams`' (`+` is a space, `%XX` is decoded). A repeated
 * key keeps its **last** value — `Params` is `Record<string, string>`, so
 * `?tag=a&tag=b` is `{ tag: "b" }`.
 */
export function parseQuery(query: string): Params {
  return Object.fromEntries(new URLSearchParams(query));
}

/**
 * Parse a raw query string into EVERY value of every key, in URL order —
 * `?tag=a&tag=b` is `{ tag: ["a", "b"] }`. Same decoding as {@link parseQuery}.
 * Collected in a `Map` and converted with `Object.fromEntries`, so a
 * `__proto__` key is an own property rather than a prototype write.
 */
export function parseQueryAll(query: string): QueryValues {
  const all = new Map<string, string[]>();
  for (const [key, value] of new URLSearchParams(query)) {
    const values = all.get(key);
    if (values) values.push(value);
    else all.set(key, [value]);
  }
  return Object.fromEntries(all);
}

/**
 * Serialize a query for a URL. An array value repeats its key once per value,
 * in order, so `{ tag: ["a", "b"] }` is `tag=a&tag=b` and an empty array emits
 * nothing. The one serializer behind `resolvePath()` and the history write.
 */
export function serializeQuery(query: NavigationQuery): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (Array.isArray(value)) for (const v of value) search.append(key, String(v));
    else search.append(key, String(value));
  }
  return search.toString();
}

/**
 * Canonical identity of a record: its entries sorted by key and serialized as
 * JSON. Order-independent, and collision-free because JSON escapes every
 * structural character inside a key or value. Keys are unique in a record, so
 * sorting by key alone is a total order; the comparator is still a proper
 * three-way one, as `Array.prototype.sort()` requires.
 */
export function paramsIdentity(params: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(Object.entries(params).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/**
 * Canonical identity of a query — the ONE definition of "same query" the router
 * uses: duplicate-navigation detection, `RouterLink` exact-active matching, and
 * the `KeepAliveRoute` cache key. A raw string is parsed exactly as
 * `RouteContext.queryAll` is, so a URL and the route it produces always agree.
 *
 * Every value of a repeated key counts, in order: `?tag=a&tag=b` is not
 * `?tag=b`. Comparing the last value only made adding a value to a multi-value
 * filter (`?s=b` → `?s=a&s=b`) a "duplicate" navigation that was refused.
 * Parameter order across keys still does not matter.
 *
 * It replaced a `k=v` join of *decoded* entries (`?a=x%26b%3Dy` and `?a=x&b=y`
 * collapsed onto `a=x&b=y`) and an insertion-ordered `JSON.stringify` in
 * `isSameRoute()` (`?b=2&a=1` differed from `?a=1&b=2` there, but not for
 * `RouterLink`).
 */
export function queryIdentity(query: string | QueryValues): string {
  return paramsIdentity(typeof query === "string" ? parseQueryAll(query) : query);
}

/**
 * Is `target` the current pathname, or one of its ancestors on a *segment*
 * boundary? `/user` is an ancestor of `/user/123` but never of `/users`.
 *
 * Root is deliberately not an ancestor of everything: a "Home" link highlighted
 * on every page in the app is not useful navigation UI, so `/` is active only
 * on `/`. Both arguments must already be normalized.
 */
export function isPathnameAncestor(target: string, current: string): boolean {
  if (target === current) return true;
  if (target === "/") return false;
  return current.startsWith(`${target}/`);
}

/** Whether two route paths (or hashes) are one. The browser's own is percent-encoded, an application's may not be. */
export function samePath(a: string, b: string): boolean {
  return a === b || encodePath(a) === encodePath(b);
}

const warnedOfParams = new Set<string>();

/** Once each. The URL is built all the same: a link may be there before what it needs. */
export function warnMissing(target: string, param: string): void {
  const message = `Router: the URL for ${target} has no value for the param "${param}", which its path needs.`;
  if (warnedOfParams.has(message)) return;
  warnedOfParams.add(message);
  devWarn(message);
}

/** Whether `to` is only a name, and no route has it: its path is empty then, which is not the root. */
export function hasUnknownName(
  router: RouterLocation,
  to: NavigationTarget,
): to is Exclude<NavigationTarget, string> & { name: string } {
  return typeof to !== "string" && !to.path && !!to.name && router["matcher"].findPathByName(to.name) === null;
}
