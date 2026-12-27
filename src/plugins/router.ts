import { devAssert, devWarn, devWarnLazy, isDev } from "../core/dev";
import { type AdoptScope, captureScope, createScopedElement, inScope, keyedScope } from "../core/rendering/adoptScope";
import { dispose, openDisposerTransaction, registerDisposer } from "../core/rendering/dispose";
import { type CommitSlot, commitWhenActive, type HeldCommit } from "../core/rendering/heldCommit";
import { isHydrating } from "../core/rendering/hydrationHooks";
import { beginLoading, registerNodesRange } from "../core/rendering/range";
import { appendChildren, resolveClassValue, type TagEventHandlers, type TagProps } from "../core/rendering/tagFactory";
import type { NodeChildren, Component as PublicComponent } from "../core/rendering/types";
import { signal } from "../core/signals/signal";
import { getRequestStore, isServer } from "../core/ssr-context";
import { recordServerHead } from "../platform/serverHead";
import { bindAttribute } from "../reactivity/bindAttribute";
import {
  bindOwnerScope,
  captureFrozen,
  getOwnerScope,
  type HeldCheck,
  holdSubtree,
  reactiveBinding,
  runWithOwnerScope,
  structuralBinding,
  untracked,
} from "../reactivity/track";
import type { StructuralBinding } from "../reactivity/track-core";
import { globalSingleton } from "../utils/globalSingleton";
import { prerenderWait } from "../utils/prerenderHook";
import { sanitizeUrl, stripControlChars } from "../utils/sanitize";
import { setSafeAttribute } from "../utils/setSafeAttribute";
import { preloadOnTrigger } from "./linkPreload";
import { destroyOutlets, registerOutlet } from "./outletRegistry";
import {
  createRouteHeadController,
  type RouteHead,
  type RouteHeadController,
  type RouterHeadOptions,
  routeHasHead,
  serverHeadLayer,
} from "./routeHead";
import {
  type CompiledRoutePattern,
  compareRouteSpecificity,
  compileRoutePattern,
  isPatternRoutePath,
  joinRoutePath,
  matchRoutePath,
} from "./routePattern";
import { normalizeRouterBase } from "./routerBase";

/**
 * Split a router URL into path, query and hash at the FIRST `#` and then the
 * first `?` before it. Everything after a delimiter belongs to that part, so a
 * query value like `redirect=/login?next=home` and a fragment like
 * `section#details` survive intact — array destructuring over `split()` used to
 * keep only the first two pieces and silently drop the rest.
 */
function splitRouteUrl(url: string): { path: string; query: string; hash: string } {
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

function classifyNavigationTarget(path: string): NavigationTargetKind {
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
function isRouterNavigable(path: string): boolean {
  return classifyNavigationTarget(path) === "internal";
}

/**
 * `path` without its trailing slashes. A loop, not `/\/+$/`: that regex
 * backtracks quadratically on a long run of slashes not at the end (a request
 * path like `/a//////…//x`).
 */
function trimTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === 47) end--;
  return end === path.length ? path : path.slice(0, end);
}

/**
 * A request URL relative to the router's `base`: the base is removed when the
 * path is the base itself or continues it at a segment boundary (`/app`,
 * `/app/`, `/app/x` under `/app`; never `/application`). Query and hash are
 * kept. Applied once, to an incoming URL — never to a navigation target.
 */
function stripBase(url: string, base: string | undefined): string {
  const prefix = base ? trimTrailingSlashes(base) : "";
  if (!prefix) return url;
  const cut = url.search(/[?#]/);
  const path = cut === -1 ? url : url.slice(0, cut);
  const rest = cut === -1 ? "" : url.slice(cut);
  if (path !== prefix && !path.startsWith(`${prefix}/`)) return url;
  return (path.slice(prefix.length) || "/") + rest;
}

/** Strip a trailing slash so `/users/` and `/users` compare equal; root stays `/`. */
function normalizePathname(path: string): string {
  if (!path) return "/";
  const trimmed = path.length > 1 ? trimTrailingSlashes(path) : path;
  return trimmed || "/";
}

/**
 * Parse a raw query string (without the leading `?`) into route `Params`.
 *
 * The one parser behind `RouteContext.query` and every query comparison.
 * Decoding is `URLSearchParams`' (`+` is a space, `%XX` is decoded). A repeated
 * key keeps its **last** value — `Params` is `Record<string, string>`, so
 * `?tag=a&tag=b` is `{ tag: "b" }`.
 */
function parseQuery(query: string): Params {
  return Object.fromEntries(new URLSearchParams(query));
}

/**
 * Parse a raw query string into EVERY value of every key, in URL order —
 * `?tag=a&tag=b` is `{ tag: ["a", "b"] }`. Same decoding as {@link parseQuery}.
 * Collected in a `Map` and converted with `Object.fromEntries`, so a
 * `__proto__` key is an own property rather than a prototype write.
 */
function parseQueryAll(query: string): QueryValues {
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
function serializeQuery(query: NavigationQuery): string {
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
function paramsIdentity(params: Readonly<Record<string, unknown>>): string {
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
function queryIdentity(query: string | QueryValues): string {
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
function isPathnameAncestor(target: string, current: string): boolean {
  if (target === current) return true;
  if (target === "/") return false;
  return current.startsWith(`${target}/`);
}

// ============================================================================
// TYPES & INTERFACES
// ============================================================================

/**
 * A route component. An alias of the public `Component` (props-less, any
 * `Element` root), kept under this name so existing imports of the router's
 * `Component` continue to work.
 */
export type Component = PublicComponent<void, Element>;
export type AsyncComponent = () => Promise<Element>;
export type LazyComponent = () => Promise<{ default: Component }>;
export type Params = Record<string, string>;
/** Every value of every query key, in URL order: `?tag=a&tag=b` is `{ tag: ["a", "b"] }`. */
export type QueryValues = Readonly<Record<string, readonly string[]>>;
/**
 * The query of a navigation object. An array value repeats its key once per
 * value, in order: `{ tag: ["a", "b"] }` is `?tag=a&tag=b`.
 */
export type NavigationQuery = Readonly<Record<string, string | readonly string[]>>;

export interface RouteContext {
  readonly path: string;
  readonly params: Params;
  /**
   * The decoded query (`+` is a space, `%XX` is decoded). A repeated key keeps
   * its last value here: `?tag=a&tag=b` is `{ tag: "b" }`. Read
   * {@link RouteContext.queryAll} for every value.
   */
  readonly query: Params;
  /**
   * Every value of every query key, in URL order, with the same decoding as
   * `query`: `?tag=a&tag=b` is `{ tag: ["a", "b"] }`. Two locations are the
   * same route — for duplicate detection and `RouterLink` exact-active — when
   * these match, key order aside.
   */
  readonly queryAll: QueryValues;
  readonly hash: string;
  readonly meta: RouteMeta;
  readonly matched: RouteDef[];
}

export type GuardResult = boolean | string | Promise<boolean | string>;
/**
 * A route's `beforeEnter` guard: `true` lets the navigation through, `false`
 * cancels it, a string redirects to that target.
 *
 * A cancelled Back / Forward (or any move the browser made first, such as a
 * `hashchange`) returns the browser to the entry of the route that stays, so
 * the address bar, a reload and a copied link keep showing it. With the
 * Navigation API (`navigation.traverseTo`) that is the very entry, and the
 * history list is untouched. Without it the current URL is pushed again on top
 * of the entry the browser moved to: after a refused Back that is the same
 * list, less any entries ahead of it. The same holds for a navigation that
 * fails (a guard that throws or times out), and for `beforeEach` /
 * `beforeResolve`.
 *
 * A redirect writes history as the navigation it redirects would have: a
 * `push()` pushes one entry (at the target), a `replace()` replaces. When the
 * navigation resolves the URL the browser is already on (the page load, a
 * back/forward entry, a `hashchange`), the redirect REPLACES that entry with
 * the target and keeps its `history.state`, so the address bar shows the route
 * that committed. The same holds for a `redirect` record and for redirects from
 * `beforeEach` / `beforeResolve`. Return the target rather than calling
 * `navigate()` from the guard: a `navigate()` is a separate push.
 */
export type Guard = (to: RouteContext, from?: RouteContext) => GuardResult;

export type NavigationGuard = (to: RouteContext, from: RouteContext, next: NavigationNext) => void;

export type NavigationNext = (result?: boolean | string | Error) => void;

export type RouteMeta = Record<string, unknown>;

export interface RouteBase {
  readonly path: string;
  readonly name?: string;
  readonly meta?: RouteMeta;
  /**
   * The document head while this route is committed: `title`, `description`,
   * `canonical`, Open Graph (`og`), Twitter cards, translations (`alternates`),
   * JSON-LD, and extra `meta` and `link` entries. Values may be getters
   * `(route) => string`, evaluated reactively. Nested records merge, the
   * deepest winning; `createRouter({ head })` provides the defaults.
   *
   * The router manages the head only once some route (or the router) declares
   * one, so an app without `head` is never touched.
   */
  readonly head?: RouteHead;
  readonly children?: RouteDef[];
  readonly beforeEnter?: Guard | Guard[];
  readonly alias?: string | string[];
  /**
   * Identity of the mounted instance of this route's component.
   *
   * When a navigation stays on this route but the key changes, the outlet
   * disposes the old instance (running its `onUnmount` / `onCleanup`
   * callbacks and releasing its bindings) and mounts a fresh one — so a page
   * that reads `route().params.id` once at setup always sees the right id.
   *
   * **Default:** the path params this record declares in its *own* path (and
   * aliases). `/records/1` → `/records/2` remounts; `?tab=a` → `?tab=b` or a
   * hash change does not. A parent layout is not remounted when only a child's
   * param changes — the child's `Outlet()` remounts the child instead. A
   * record with no params of its own is never remounted by a param change, and
   * a `*` tail (`pathMatch`) is not part of the default: a catch-all keeps its
   * instance and reads `pathMatch` reactively (`key: (r) => r.params.pathMatch`
   * remounts per path).
   *
   * **Override:** return any string derived from the route. Return a constant
   * to keep one long-lived instance across param changes (the instance must
   * then read params reactively, e.g. `routerState().params()` or
   * `() => route().params.id`). Include query values to also remount on a
   * query change.
   *
   * Called untracked with the committed route. Ignored by `KeepAliveRoute()`,
   * which already keeps one instance per full location.
   *
   * @example
   * ```ts
   * // Keep one instance for every record; the page reads params reactively.
   * { path: "/records/:id", component: RecordPage, key: () => "record" }
   * // Also remount when ?tab changes.
   * { path: "/records/:id", component: RecordPage, key: (r) => `${r.params.id}|${r.query.tab ?? ""}` }
   * ```
   */
  readonly key?: (route: RouteContext) => string;
  /**
   * HTTP status a server render of this route answers with. A `*` record
   * answers 404 without it; a `redirect` record answers 302 (set `301` for a
   * permanent move). The deepest matched record that declares one wins.
   */
  readonly status?: number;
  /**
   * `false` keeps this route out of a `KeepAliveRoute()` cache: it is rebuilt
   * on every visit and disposed when left, whatever the router's `keepAlive`
   * option or the outlet's `include` say. Omitted, the router and the outlet
   * decide.
   */
  readonly keepAlive?: boolean;
  /**
   * How a server render treats this route (the deepest record that declares
   * it wins; the default is to render it):
   *
   * - `"prerender"` — rendered at build time and on a per-request server.
   * - `"ssr"` — rendered per request only; the build-time pre-renderer emits
   *   the app shell plus the route's `head` for it, because its content is
   *   per-request (a status page).
   * - `"client"` — never rendered on a server: the shell plus the route's
   *   `head` (a canvas designer, an admin panel). Excluded from the sitemap.
   */
  readonly render?: "ssr" | "prerender" | "client";
  /**
   * The concrete paths of a dynamic route, for the build-time pre-renderer:
   * each entry is a params object for this record's path (`{ id: "taza" }`
   * for `/producto/:id`) or a ready path string. May be async (read the
   * catalog from the API at build time).
   */
  readonly getStaticPaths?: () => Iterable<Params | string> | Promise<Iterable<Params | string>>;
}

export interface ComponentRoute extends RouteBase {
  readonly component: Component;
}

export interface AsyncRoute extends RouteBase {
  readonly component: AsyncComponent | LazyComponent;
}

export interface RedirectRoute extends RouteBase {
  readonly redirect: string | ((to: RouteContext) => string);
}

/**
 * A route whose component is loaded on first visit via a dynamic
 * `import()`. This is the ergonomic shorthand for
 * `{ component: lazy(() => import("./Page")) }`.
 *
 * The loader must return a module with a `default` Component export.
 */
export interface LazyRoute extends RouteBase {
  readonly lazy: () => Promise<{ default: Component }>;
}

/**
 * A route that renders a component: what {@link ComponentRoute} and
 * {@link AsyncRoute} accept, as ONE member of {@link RouteDef}.
 *
 * Two members that both have a `component` made TypeScript report a wrong
 * field in the wrong place. A record that matches no member of the union is
 * compared against a single one for the error message, and that was
 * `AsyncRoute`: an invalid `head` also reported the (valid) `component` as "not
 * assignable to type 'AsyncComponent | LazyComponent'".
 */
export interface PageRoute extends RouteBase {
  readonly component: Component | AsyncComponent | LazyComponent;
}

export type RouteDef = PageRoute | RedirectRoute | LazyRoute;

export interface RouterOptions {
  /**
   * `"history"` (default) and `"hash"` read and write the browser location.
   * `"memory"` keeps the location in the router itself: it starts at `url`
   * and never touches `window`, `history` or `location`. Created inside a
   * server request scope (`runInSSRContext`, `renderRoute`), a memory router
   * belongs to that request only, so concurrent renders each have their own.
   */
  readonly mode?: "history" | "hash" | "memory";
  /**
   * Initial location of a `"memory"` router (`"/cotizar?servicio=dtf"`).
   * Default `"/"`. It is the REQUEST URL, like the browser's location: with a
   * `base`, a path under it (`/app/cotizar`, `/app`, `/app/`) has the base
   * stripped at a segment boundary, the query and hash kept; a path not under
   * it (`/application`) is taken as it is. Navigation targets (`navigate()`,
   * links, redirects) are application paths, without the base, in every mode.
   */
  readonly url?: string;
  /**
   * `"strict"` (default): `/cotizar/` and `/cotizar` are different paths, and
   * a route written with a trailing slash (`"cotizar/"`, top level or nested)
   * matches only the URL that has one.
   * `"ignore"`: a trailing slash is dropped before matching, from the URL and
   * from route paths, so `/cotizar/` is the `/cotizar` route: what a static
   * server serving `cotizar/index.html` at `/cotizar/` (FastAPI
   * `StaticFiles`, nginx, S3) needs. The server resolver (`routerSSR`) takes
   * the same option; give both the same value.
   */
  readonly trailingSlash?: "strict" | "ignore";
  /**
   * The path the app is served under (`"/app"`). Normalized to one leading
   * slash and no trailing one, so `"/app/"`, `"app"` and `"/app"` are the same
   * base, and `"/"` is no base.
   */
  readonly base?: string;
  readonly linkActiveClass?: string;
  readonly linkExactActiveClass?: string;
  readonly fallback?: boolean;
  /**
   * Scroll position to restore after a navigation commits.
   *
   * A **browser-only, post-navigation side effect**:
   *
   * - In a runtime without the required scrolling primitives
   *   (`requestAnimationFrame` and `window.scrollTo`) the hook is **not invoked
   *   at all** — it is browser code, and its result would be discarded anyway.
   * - It runs *after* the route and history have committed, and once the new
   *   page has replaced the outgoing one: with a page that is still loading (a
   *   `lazy()` chunk, an async component), that is when it arrives, not when the
   *   navigation resolves. Until then the outgoing page is on screen and stays
   *   where it is. So the hook can measure the new page (the element `to.hash`
   *   names, say), and the position it returns is applied before that page is
   *   painted. The error view of a page that failed counts as the page.
   * - A new layout whose nested page is still loading counts as the new page. If
   *   the element `to.hash` names is not there yet, or the page is still too
   *   short for `savedPosition`, the hook is called **a second time** when the
   *   nested page has arrived, unless the page was scrolled in the meantime, by
   *   the reader or by the application.
   *   Work a page does later on its own (`Suspense`, a core `lazy()` component,
   *   a request) is never waited for.
   * - For the first page of the router it runs at the commit, whether the page is
   *   loaded or not: there is no outgoing page, and the reader may already be
   *   scrolling the server's markup.
   * - It is not called for a navigation that a newer one replaced before its
   *   page was shown, and a position not applied yet is dropped with it.
   * - An exception it throws is reported to the console but never retroactively fails an
   *   already-committed navigation: `NavigationResult.success` stays `true` and
   *   `currentRoute` stays authoritative.
   * - Returning a falsy value means "do not scroll" and is not an error.
   * - `savedPosition` is the scroll position the destination history entry
   *   had when the user left it, on a back/forward navigation (`popstate`, or
   *   `hashchange` in hash mode) to an entry this router has seen, even one
   *   with the same URL as the entry being left (the hook still runs, though
   *   the route does not change); `null` on a
   *   push, a replace, the first navigation, after a reload, and in a memory
   *   router. To recognise its entries the router adds a key to the
   *   `history.state` objects it writes (only while `scrollBehavior` is set);
   *   an entry whose state is not a plain object has no saved position.
   */
  readonly scrollBehavior?: ScrollBehavior;
  /**
   * Milliseconds a guard may take to answer (`beforeEach`, `beforeEnter`,
   * `beforeResolve`; default 5000). After that the navigation fails.
   */
  readonly guardTimeout?: number;
  readonly cacheSize?: number;
  readonly errorRetryDelay?: number;
  /**
   * When a `RouterLink` loads the code of its target ahead of the click, as
   * {@link preloadRoute} does: the `lazy()` modules of the page and its layouts,
   * and nothing else (no guard, loader or component runs).
   *
   * - `"none"` (default): never. No listeners, no observer.
   * - `"hover"`: when the reader points at the link: `pointerenter`, `focus`,
   *   and `pointerdown` for touch.
   * - `"visible"`: when the link comes into view. Not while
   *   `navigator.connection` reports `saveData` or a 2g connection. `"hover"`
   *   does not look at either: it loads one link, the one about to be followed.
   *
   * A target is loaded once; one that failed is tried again on the next
   * trigger. Links the router does not navigate itself (external, `target`,
   * `download`) and links to the current route are skipped. Nothing happens on
   * a server.
   */
  readonly preloadStrategy?: "none" | "hover" | "visible";
  /**
   * What `Route()` shows while the page of a navigation is on its way: a
   * `lazy()` module being imported, or an async component building its element.
   * A page that is already available shows nothing, and an outgoing page stays
   * on screen until the new one is ready.
   *
   * By default, after 200 ms, a `<div class="route-loading" role="status">`
   * without any styles, inserted before the outgoing page. `false` shows
   * nothing; see {@link RouteLoadingOptions} for the delay and your own element.
   * `Outlet()` and `KeepAliveRoute()` show no loading view.
   */
  readonly loading?: false | RouteLoadingOptions;
  /**
   * Which routes a `KeepAliveRoute()` outlet caches.
   * - `true` (or omitted): cache all routes
   * - `false`: cache none (the outlet renders like `Route()`), unless the
   *   outlet's own `include` names some
   * - string[]: cache only named routes matching these names
   * - number: cache all routes with this max cache size
   *
   * A route with `keepAlive: false` is never cached.
   */
  readonly keepAlive?: boolean | string[] | number;
  /**
   * Head defaults for every route, plus `titleTemplate`. Declaring it (or a
   * `head` on any route) makes the router own `document.title` and the
   * description / canonical / Open Graph tags; see {@link RouteBase.head}.
   */
  readonly head?: RouterHeadOptions;
}

/** The loading view of `Route()`; see {@link RouterOptions.loading}. */
export interface RouteLoadingOptions {
  /**
   * Milliseconds to wait before showing the view (default 200): a page that
   * arrives sooner shows none. `0` shows it at once. Not applied on a server.
   */
  readonly delay?: number;
  /**
   * Builds the element to show instead of the default one. Called each time a
   * view is shown; `route()` in it is the route being loaded. The element is
   * disposed when the page or its error view is shown, when a newer navigation
   * replaces this one, and with the outlet. It is inserted in the document flow
   * before the outgoing page: position it (`position: fixed`, say) to keep that
   * page from moving, and give it a `role="status"` with a text.
   */
  readonly render?: () => Element;
}

export type ScrollBehavior = (
  to: RouteContext,
  from: RouteContext,
  savedPosition: ScrollPosition | null,
) => ScrollPosition | null;

export interface ScrollPosition {
  readonly x: number;
  readonly y: number;
}

/** A committed navigation's scroll (see `SibuRouter.settleScroll`). */
interface PendingScroll {
  to: RouteContext;
  from: RouteContext;
  savedPosition: ScrollPosition | null;
  /** A frame is on its way to settle this scroll with an inner page still loading. */
  framed: boolean;
  /**
   * Set once the hook has been called for a layout whose inner page is still to
   * come: tells whether the page was scrolled since, which ends the pending
   * scroll at any time before the second position is applied.
   */
  reader: ReaderWatch | null;
  /** What the hook returned, waiting for the next frame; `null` until it is called. */
  position: ScrollPosition | null;
}

/** An outlet whose pass has not reached its outcome yet (see `SibuRouter.outletBusy`). */
interface BusyOutlet {
  gate: PauseGate;
  /** It still shows the page of an earlier pass. */
  shows: boolean;
  /** What is on screen in its place is the page the committed navigation leaves. */
  replaces: boolean;
}

/**
 * Whether only a part of the page that is still loading can take the reader
 * where `pending` leads: the element of the hash is not there yet, or the
 * document is too short for the saved position.
 */
function needsInnerPage({ to: { hash }, savedPosition: saved }: PendingScroll): boolean {
  if (saved) {
    const root = document.scrollingElement ?? document.documentElement;
    // A pixel of tolerance: positions can be fractional, these sizes are rounded.
    return (
      saved.y > root.scrollHeight - root.clientHeight + 1 || Math.abs(saved.x) > root.scrollWidth - root.clientWidth + 1
    );
  }
  // What a browser looks for: an element with the id, or an `<a>` with the name,
  // as written or decoded. `#top` is the top of any page.
  const there = (id: string) => document.getElementById(id) ?? document.anchors.namedItem(id);
  if (!hash || /^top$/i.test(hash) || there(hash)) return false;
  try {
    return !there(decodeURIComponent(hash));
  } catch {
    return true;
  }
}

/** An element whose top edge is in view, and where that edge is in the window. */
interface Landmark {
  element: Element;
  top: number;
}

/**
 * Something in view to tell a scroll by. An element that starts above the window
 * will not do: content that goes in above the window may go into that element.
 */
function findLandmark(): Landmark | null {
  if (typeof document.elementFromPoint !== "function") return null;
  for (const part of [0.5, 0.3, 0.7, 0.1, 0.9]) {
    const element = document.elementFromPoint(window.innerWidth / 2, window.innerHeight * part);
    const top = element?.getBoundingClientRect().top ?? -1;
    if (element && top >= 0) return { element, top };
  }
  return null;
}

/**
 * Whether `landmark` is where it was in the window, so that a new scroll
 * position is the browser's doing: it moves the page along when content goes in
 * above what the reader is looking at (scroll anchoring). A pinned element never
 * moves and says nothing.
 */
function staysInView({ element, top }: Landmark): boolean {
  if (!element.isConnected || Math.abs(element.getBoundingClientRect().top - top) > 1) return false;
  for (let el: Element | null = element; el; el = el.parentElement) {
    if (/fixed|sticky/.test(getComputedStyle(el).position)) return false;
  }
  return true;
}

interface ReaderWatch {
  /** Whether the page was scrolled away. Up to date before the `scroll` event is delivered. */
  moved(): boolean;
  stop(): void;
}

/**
 * Call `onMove` when the page is scrolled away from `target`, where the router
 * has just sent it, by the reader or by the application. Coming closer is not
 * their doing, or does no harm: a smooth scroll on its way, the browser restoring
 * the same position, a page that was too short for it growing. Neither is the
 * browser keeping what is in view in place.
 */
function watchReader(target: ScrollPosition, onMove: () => void): ReaderWatch {
  const distance = () => Math.abs(window.scrollX - target.x) + Math.abs(window.scrollY - target.y);
  let rest = distance();
  let landmark = findLandmark();
  const moved = (): boolean => {
    const now = distance();
    if (now === rest) return false;
    // A pixel of tolerance, for fractional positions.
    if (now > rest + 1) {
      if (!landmark || !staysInView(landmark)) return true;
    } else if (now > rest) return false;
    rest = now;
    landmark = findLandmark();
    return false;
  };
  const onScroll = (): void => {
    if (moved()) onMove();
  };
  window.addEventListener("scroll", onScroll, { passive: true });
  return { moved, stop: () => window.removeEventListener("scroll", onScroll) };
}

/**
 * Why a navigation failed, at a finer grain than `type`.
 *
 * `type: "aborted"` alone cannot tell a caller whether the user was denied
 * access, whether they simply clicked a newer link, or whether the app tore the
 * router down — three situations that call for very different handling (show a
 * message / stay silent / stay silent). `reason` disambiguates them without
 * changing the existing `type` values, so code branching on `type` keeps
 * working unchanged.
 *
 * - `guard` — a navigation guard returned `false`.
 * - `superseded` — a newer navigation started before this one could commit.
 *   Expected during rapid navigation; normally not surfaced to users.
 * - `router-destroyed` — the router was destroyed while this navigation was in
 *   flight.
 * - `redirect-loop` — redirect resolution exceeded the maximum hop count.
 * - `unsafe-target` — the target or a redirect used a blocked URI scheme, or was
 *   an absolute/protocol-relative URL (open-redirect protection).
 * - `duplicate` — the target is identical to the current route.
 * - `error` — an unexpected error escaped the navigation pipeline.
 */
export type NavigationFailureReason =
  | "guard"
  | "superseded"
  | "router-destroyed"
  | "redirect-loop"
  | "unsafe-target"
  | "duplicate"
  | "error";

export interface NavigationFailure {
  readonly type: "aborted" | "cancelled" | "duplicated" | "timeout";
  /**
   * Finer-grained cause. Additive — existing checks on `type` are unaffected.
   */
  readonly reason?: NavigationFailureReason;
  readonly from: RouteContext;
  readonly to: RouteContext;
  readonly error?: Error;
}

export type NavigationResult =
  | { success: true; route: RouteContext }
  | {
      success: false;
      type: NavigationFailure["type"];
      /** Mirrors `failure.reason`; see {@link NavigationFailureReason}. */
      reason?: NavigationFailureReason;
      failure: NavigationFailure;
    };

/**
 * Abort reason stamped onto a navigation's `AbortSignal` so the pipeline can
 * report *why* it was cancelled. Anything else is treated as supersession.
 */
const ABORT_ROUTER_DESTROYED = "sibu:router-destroyed";

/** History-state property holding the router's scroll key for an entry (see `scrollBehavior`). */
const SCROLL_ENTRY_STATE_KEY = "__sibuRouterScrollKey";

/** What the router uses of the Navigation API, where there is one. */
interface NavigationApi {
  readonly currentEntry: { readonly key: string } | null;
  entries(): ReadonlyArray<{ readonly key: string }>;
  traverseTo(key: string): { readonly committed: Promise<unknown>; readonly finished: Promise<unknown> };
  addEventListener(type: "currententrychange", listener: (event: EntryChange) => void): void;
  removeEventListener(type: "currententrychange", listener: (event: EntryChange) => void): void;
}
interface EntryChange {
  readonly navigationType: string | null;
  readonly from: { readonly key: string } | null;
}

function navigationApi(): NavigationApi | null {
  const nav = (globalThis as { navigation?: Partial<NavigationApi> }).navigation;
  return typeof nav?.traverseTo === "function" ? (nav as NavigationApi) : null;
}

/** One `SibuRouter.navigate()` call; see `latestNavigation`. */
interface NavigationAttempt {
  options: NavigateOptions & { redirectStatus?: number; redirectBy?: "route" | "guard" };
  result: Promise<NavigationResult>;
  /** The navigation started after this one. */
  next?: NavigationAttempt;
}

/** Options of `SibuRouter.navigate()`, including the router's own internal ones. */
interface NavigateOptions {
  replace?: boolean;
  state?: unknown;
  /** @internal The browser already moved (popstate/hashchange, initial location): write no history. */
  skipHistory?: boolean;
  /** @internal The initial location resolution. */
  initialResolution?: boolean;
  /** @internal A back/forward navigation: the destination entry's saved scroll position. */
  savedPosition?: ScrollPosition | null;
  /** @internal The browser moved to another history entry (back/forward, hashchange). */
  traversal?: boolean;
  /** @internal A memory router moving to entry `traverseTo` of its stack. */
  traverseTo?: number;
}

export type NavigationTarget =
  | string
  | { path?: string; name?: string; params?: Params; query?: NavigationQuery; hash?: string };

// ============================================================================
// UTILITY CLASSES
// ============================================================================

/**
 * LRU Cache implementation with automatic cleanup
 */
class LRUCache<K, V> {
  private cache = new Map<K, V>();
  private readonly maxSize: number;

  constructor(maxSize: number = 100) {
    this.maxSize = Math.max(1, maxSize);
  }

  get(key: K): V | undefined {
    const value = this.cache.get(key);
    if (value !== undefined) {
      // Move to end (most recently used)
      this.cache.delete(key);
      this.cache.set(key, value);
    }
    return value;
  }

  set(key: K, value: V): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= this.maxSize) {
      // Remove least recently used
      const firstKey = this.cache.keys().next().value;
      if (firstKey !== undefined) {
        this.cache.delete(firstKey);
      }
    }
    this.cache.set(key, value);
  }

  has(key: K): boolean {
    return this.cache.has(key);
  }

  delete(key: K): boolean {
    return this.cache.delete(key);
  }

  clear(): void {
    this.cache.clear();
  }

  get size(): number {
    return this.cache.size;
  }
}

/**
 * Navigation controller for handling concurrent navigation attempts
 */
class NavigationController {
  private currentController: AbortController | null = null;

  async navigate(navigationFn: (signal: AbortSignal) => Promise<void>): Promise<void> {
    // Cancel current navigation. The abort reason is left undefined here so the
    // pipeline reads it as supersession — teardown stamps its own reason.
    if (this.currentController) {
      this.currentController.abort();
    }

    this.currentController = new AbortController();
    const signal = this.currentController.signal;

    try {
      await navigationFn(signal);
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        // Navigation was cancelled, this is expected
        return;
      }
      throw error;
    } finally {
      if (this.currentController?.signal === signal) {
        this.currentController = null;
      }
    }
  }

  abort(reason?: unknown): void {
    if (this.currentController) {
      this.currentController.abort(reason);
      this.currentController = null;
    }
  }

  get isNavigating(): boolean {
    return this.currentController !== null;
  }
}

/** A parameterized route path compiled to a regex and its parameter names (shared with SSR). */
type CompiledPattern = CompiledRoutePattern;

/**
 * A pattern route in match order. `compiled` is filled on first use and lives
 * as long as the entry, which is dropped whenever the route table changes.
 */
type PatternEntry = { path: string; route: RouteDef; compiled: CompiledPattern | null };

/**
 * Enhanced route matcher with trie optimization
 */
class RouteMatcher {
  private routeTrie = new Map<string, RouteDef>();
  private parentChain = new Map<string, RouteDef[]>();
  // Each name maps to its record and the record's FULL path (parents
  // included), which is what a named navigation builds its URL from.
  private namedRoutes = new Map<string, { route: RouteDef; path: string }>();
  // Pattern routes (those with params/wildcards) ordered most-specific-first,
  // rebuilt lazily after any mutation. Static full paths are served by the
  // exact-match map and excluded here. Each entry keeps its compiled pattern:
  // a fixed-size cache smaller than the table evicted, at the start of every
  // full scan, the patterns the end of the scan needed, so a miss recompiled
  // every pattern route each time.
  private patternOrder: PatternEntry[] | null = null;

  /**
   * With `ignoreTrailingSlash` (`trailingSlash: "ignore"`) a route path's
   * trailing slash is dropped, as the incoming path's is; otherwise it is
   * kept, top level or nested, so `"profile/"` matches only `/profile/`.
   */
  constructor(
    routes: RouteDef[],
    private readonly ignoreTrailingSlash = false,
  ) {
    this.buildIndex(routes);
  }

  private getPatternOrder(): PatternEntry[] {
    if (this.patternOrder) return this.patternOrder;
    const patterns = [...this.routeTrie].filter(([p]) => isPatternRoutePath(p));
    // Stable sort: equal-specificity routes keep their registration order, so a
    // broad route can't shadow a more specific one while existing ties are
    // unaffected. The SSR router orders with the same comparator.
    patterns.sort(([a], [b]) => compareRouteSpecificity(a, b));
    this.patternOrder = patterns.map(([path, route]) => ({ path, route, compiled: null }));
    return this.patternOrder;
  }

  private buildIndex(routes: RouteDef[], parentPath = "", ancestors: RouteDef[] = []): void {
    // A nested record (and its aliases) joins its parent with ONE slash, as the
    // SSR router joins it (`joinRoutePath`): `"profile"` and `"/profile"` under
    // `/settings` are both `/settings/profile`. Plain concatenation made the
    // first `/settingsprofile`, so the browser and the server selected
    // different routes for the same URL. A top-level record keeps its path as
    // written (`*`). A trailing slash is kept under `trailingSlash: "strict"`
    // and dropped under `"ignore"`, at any depth, so the table holds what an
    // incoming path is compared as.
    const ignore = this.ignoreTrailingSlash;
    const fullPathOf = (path: string): string =>
      parentPath !== ""
        ? joinRoutePath(parentPath, path, !ignore)
        : ignore && path.length > 1
          ? trimTrailingSlashes(path) || "/"
          : path;
    for (const route of routes) {
      const fullPath = fullPathOf(route.path);
      const chain = [...ancestors, route];

      // Index by path
      this.routeTrie.set(fullPath, route);
      this.parentChain.set(fullPath, chain);

      // Index by name, with the full path a named navigation builds from
      if (route.name) {
        this.namedRoutes.set(route.name, { route, path: fullPath });
      }

      // Handle aliases
      if (route.alias) {
        const aliases = Array.isArray(route.alias) ? route.alias : [route.alias];
        for (const alias of aliases) {
          const aliasPath = fullPathOf(alias);
          this.routeTrie.set(aliasPath, route);
          this.parentChain.set(aliasPath, chain);
        }
      }

      // Index children
      if (route.children?.length) {
        this.buildIndex(route.children, fullPath, chain);
      }
    }
  }

  match(path: string): { route: RouteDef; params: Params; matched: RouteDef[] } | null {
    // Try exact match first
    const exactMatch = this.routeTrie.get(path);
    if (exactMatch) {
      return { route: exactMatch, params: {}, matched: this.parentChain.get(path) || [exactMatch] };
    }

    // Try pattern matching, most-specific-first so a broad param/wildcard
    // route can't shadow a more specific route that also matches.
    for (const entry of this.getPatternOrder()) {
      const match = this.matchPattern(path, entry);
      if (match) {
        const { route } = entry;
        return { route, params: match.params, matched: this.parentChain.get(entry.path) || [route] };
      }
    }

    return null;
  }

  findByName(name: string): RouteDef | null {
    return this.namedRoutes.get(name)?.route ?? null;
  }

  /** The full path (parents included) of the record named `name`, or `null`. */
  findPathByName(name: string): string | null {
    return this.namedRoutes.get(name)?.path ?? null;
  }

  private matchPattern(path: string, entry: PatternEntry): { params: Params } | null {
    // The matcher the SSR router uses too (wildcards, `:id`, `:id?`, the rest
    // param `:path*`, decoding), so a path matches with the same params on the
    // server and after hydration.
    const params: Params = {};
    const compiled = (): CompiledPattern => {
      entry.compiled ??= compileRoutePattern(entry.path);
      return entry.compiled;
    };
    return matchRoutePath(path, entry.path, compiled, params) ? { params } : null;
  }

  rebuild(routes: RouteDef[]): void {
    this.routeTrie.clear();
    this.parentChain.clear();
    this.namedRoutes.clear();
    this.patternOrder = null;
    this.buildIndex(routes);
  }

  addRoute(route: RouteDef, parentPath = ""): void {
    this.patternOrder = null;
    // Indexed exactly as an initial route is — path, name, aliases and
    // children. Indexing only the path and children left a runtime route's
    // aliases unmatched.
    this.buildIndex([route], parentPath, this.parentChain.get(parentPath) || []);
  }

  removeRoute(path: string): void {
    this.patternOrder = null;
    const root = this.routeTrie.get(path);
    if (!root) return;

    // Collect the route and its entire descendant subtree, then delete every
    // index entry that points at one of those routes. Keying by route identity
    // (not by `path`) also removes child fullPath entries, alias entries, and
    // named-route entries — the previous version left all of those matchable.
    const removed = new Set<RouteDef>();
    const collect = (r: RouteDef): void => {
      removed.add(r);
      if (r.children) for (const child of r.children) collect(child);
    };
    collect(root);

    for (const [key, route] of [...this.routeTrie]) {
      if (removed.has(route)) this.routeTrie.delete(key);
    }
    for (const [key, chain] of [...this.parentChain]) {
      if (chain.length > 0 && removed.has(chain[chain.length - 1])) this.parentChain.delete(key);
    }
    for (const [name, entry] of [...this.namedRoutes]) {
      if (removed.has(entry.route)) this.namedRoutes.delete(name);
    }
  }
}

/**
 * Guard manager with timeout and error handling
 */
class GuardManager {
  private beforeEachGuards: NavigationGuard[] = [];
  private beforeResolveGuards: NavigationGuard[] = [];
  private afterEachHooks: Array<(to: RouteContext, from: RouteContext) => void> = [];
  private timeout: number;

  constructor(timeout = 5000) {
    this.timeout = timeout;
  }

  async runBeforeEach(to: RouteContext, from: RouteContext, signal: AbortSignal): Promise<boolean | string> {
    // Checked before the loop too: with no guards registered the body never
    // runs, so an already-superseded navigation would otherwise sail through.
    if (signal.aborted) throw new Error("Navigation aborted");
    for (const guard of this.beforeEachGuards) {
      if (signal.aborted) throw new Error("Navigation aborted");

      const result = await this.runGuard(guard, to, from, signal);
      if (result !== true) return result;
    }
    return true;
  }

  async runBeforeResolve(to: RouteContext, from: RouteContext, signal: AbortSignal): Promise<boolean | string> {
    // See runBeforeEach — an empty guard list must not skip the abort check.
    if (signal.aborted) throw new Error("Navigation aborted");
    for (const guard of this.beforeResolveGuards) {
      if (signal.aborted) throw new Error("Navigation aborted");

      const result = await this.runGuard(guard, to, from, signal);
      if (result !== true) return result;
    }
    return true;
  }

  runAfterEach(to: RouteContext, from: RouteContext): void {
    for (const hook of this.afterEachHooks) {
      try {
        hook(to, from);
      } catch (error) {
        console.error("[Router] AfterEach hook error:", error);
      }
    }
  }

  private runGuard(
    guard: NavigationGuard,
    to: RouteContext,
    from: RouteContext,
    signal: AbortSignal,
  ): Promise<boolean | string> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("Navigation aborted"));
        return;
      }

      let resolved = false;

      const next: NavigationNext = (result) => {
        if (resolved || signal.aborted) return;
        resolved = true;
        clearTimeout(timeoutId);
        signal.removeEventListener("abort", abortHandler);

        if (result instanceof Error) {
          reject(result);
        } else if (result === false) {
          resolve(false);
        } else if (typeof result === "string") {
          resolve(result);
        } else {
          resolve(true);
        }
      };

      // Set up abort handler
      const abortHandler = () => {
        if (!resolved) {
          resolved = true;
          clearTimeout(timeoutId);
          reject(new Error("Navigation aborted"));
        }
      };

      // Set up timeout
      const timeoutId = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          signal.removeEventListener("abort", abortHandler);
          reject(new Error("Guard timeout"));
        }
      }, this.timeout);

      signal.addEventListener("abort", abortHandler);

      try {
        guard(to, from, next);
      } catch (error) {
        clearTimeout(timeoutId);
        signal.removeEventListener("abort", abortHandler);
        if (!resolved) {
          resolved = true;
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      }

      // Note: cleanup (clearTimeout + removeEventListener) happens in the
      // next() callback, the catch block, the timeout handler, or the abort
      // handler — whichever resolves the guard first.
    });
  }

  /**
   * Run one route's `beforeEnter` guard under the same rules as the global
   * guards: the wait ends when the guard answers, when the navigation is
   * replaced or its router destroyed, or when the timeout passes. The guard
   * itself cannot be stopped; what it answers after that is ignored.
   */
  runBeforeEnter(guard: Guard, to: RouteContext, from: RouteContext, signal: AbortSignal): Promise<boolean | string> {
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        done();
        reject(new NavigationFailureError("aborted", from, to, undefined, abortReasonOf(signal)));
      };
      const timeoutId = setTimeout(() => {
        done();
        reject(new Error("Guard timeout"));
      }, this.timeout);
      const done = () => {
        clearTimeout(timeoutId);
        signal.removeEventListener("abort", onAbort);
      };
      signal.addEventListener("abort", onAbort);
      const fail = (error: unknown) => {
        done();
        reject(error);
      };
      try {
        Promise.resolve(guard(to, from)).then((result) => {
          done();
          resolve(result);
        }, fail);
      } catch (error) {
        fail(error);
      }
    });
  }

  addBeforeEach(guard: NavigationGuard): () => void {
    this.beforeEachGuards.push(guard);
    return () => {
      const index = this.beforeEachGuards.indexOf(guard);
      if (index > -1) this.beforeEachGuards.splice(index, 1);
    };
  }

  addBeforeResolve(guard: NavigationGuard): () => void {
    this.beforeResolveGuards.push(guard);
    return () => {
      const index = this.beforeResolveGuards.indexOf(guard);
      if (index > -1) this.beforeResolveGuards.splice(index, 1);
    };
  }

  addAfterEach(hook: (to: RouteContext, from: RouteContext) => void): () => void {
    this.afterEachHooks.push(hook);
    return () => {
      const index = this.afterEachHooks.indexOf(hook);
      if (index > -1) this.afterEachHooks.splice(index, 1);
    };
  }

  clear(): void {
    this.beforeEachGuards = [];
    this.beforeResolveGuards = [];
    this.afterEachHooks = [];
  }
}

/**
 * Component loader with caching and error recovery
 */
/**
 * How the router will produce an instance of a route's component.
 *
 * Deliberately never holds an `Element`: an instance produced by one invocation
 * must never become a reusable factory. (LOAD-002)
 *
 * The two kinds are structural, not provisional:
 *
 * - `factory` — invoke once per instance, only when an instance is needed.
 *   Everything unbranded lands here: synchronous, `async`, and
 *   Promise-returning component factories alike.
 * - `deferred` — an **explicitly branded** `lazy()` module loader. This is the
 *   only kind preload may execute. (LOAD-004)
 */
type RoutePlan = { kind: "factory"; component: Component } | { kind: "deferred"; load: AsyncComponent | LazyComponent };

/** An import in flight, and whether a preload started it (see `resolveModuleFactory`). */
interface ModuleLoad {
  promise: Promise<unknown>;
  hint: boolean;
}

class ComponentLoader {
  private static readonly MAX_ERROR_ENTRIES = 256;
  private planCache: LRUCache<string, RoutePlan>;
  private errorCache = new Map<string, { timestamp: number; count: number }>();
  private loadingPromises = new Map<string, Promise<RoutePlan>>();
  // In-flight *module* resolutions for deferred plans, so concurrent first
  // mounts of a lazy route do not each run the loader arrow.
  private moduleLoads = new Map<string, ModuleLoad>();
  private retryDelay: number;
  // Stable per-route-definition id. Caching by the RESOLVED path (e.g.
  // /users/123) gave the cache one entry per visited URL, so parameterized
  // routes thrashed/evicted and the component was reloaded every navigation.
  // Keying by route-definition identity makes the cache effective again.
  private routeKeys = new WeakMap<RouteDef, string>();
  private keyCounter = 0;
  // Advanced by `clearCache()`. A load that started before keeps its result
  // for its own caller, but writes no cache or error state of the new epoch.
  private epoch = 0;

  constructor(cacheSize = 50, retryDelay = 1000) {
    this.planCache = new LRUCache(cacheSize);
    this.retryDelay = retryDelay;
  }

  private keyFor(route: RouteDef): string {
    let key = this.routeKeys.get(route);
    if (key === undefined) {
      key = `route#${this.keyCounter++}`;
      this.routeKeys.set(route, key);
    }
    return key;
  }

  /**
   * Resolve the route's **plan** — how to produce an instance — without ever
   * instantiating a component to inspect it.
   *
   * Loading a route component and instantiating one are separate operations.
   * The loader never invokes a user component factory merely to validate its
   * return type; validation happens on the instance that will actually be
   * mounted. (LOAD-001)
   *
   * `hint` is set for a preload, whose failure is not recorded (see `noteError`).
   */
  async loadPlan(route: RouteDef, routePath: string, hint = false): Promise<RoutePlan> {
    if (!("component" in route)) {
      throw new Error(`Route ${routePath} does not have a component`);
    }

    const comp = route.component;
    const cacheKey = this.keyFor(route);

    const cached = this.planCache.get(cacheKey);
    if (cached) return cached;

    const existingPromise = this.loadingPromises.get(cacheKey);
    if (existingPromise) return existingPromise;

    this.assertNotHot(cacheKey);

    const epoch = this.epoch;
    const loadingPromise = this.doLoadPlan(comp, routePath);
    this.loadingPromises.set(cacheKey, loadingPromise);

    try {
      const plan = await loadingPromise;
      if (epoch === this.epoch) {
        this.planCache.set(cacheKey, plan);
        this.errorCache.delete(cacheKey); // Clear error on success
      }
      return plan;
    } catch (error) {
      if (!hint && epoch === this.epoch) this.noteError(cacheKey);
      throw error;
    } finally {
      // Only its own: `clearCache()` may have made room for a newer load.
      if (this.loadingPromises.get(cacheKey) === loadingPromise) this.loadingPromises.delete(cacheKey);
    }
  }

  /** Whether rendering `route` has to import a module first. Decided by the `lazy()` brand and the cache. */
  needsModule(route: RouteDef): boolean {
    return (
      "component" in route &&
      this.isDeferredModule(route.component) &&
      this.planCache.get(this.keyFor(route))?.kind !== "factory"
    );
  }

  /** Reject early while a recent load failure for this route is still hot. */
  private assertNotHot(cacheKey: string): void {
    const errorInfo = this.errorCache.get(cacheKey);
    if (errorInfo && Date.now() - errorInfo.timestamp < this.retryDelay) {
      throw new Error(`Component loading failed recently, retry in ${this.retryDelay}ms`);
    }
  }

  /**
   * Record a load failure, which holds back the next load of the route for
   * `errorRetryDelay`. Only a load that something was waiting to render: a
   * preload is a hint, and one that failed must not decide what the navigation
   * after it shows. Keyed by route-definition id, so the map is bounded
   * by the number of route definitions; still capped defensively, evicting the
   * oldest.
   */
  private noteError(cacheKey: string): void {
    const currentError = this.errorCache.get(cacheKey) || { timestamp: 0, count: 0 };
    if (!this.errorCache.has(cacheKey) && this.errorCache.size >= ComponentLoader.MAX_ERROR_ENTRIES) {
      const oldest = this.errorCache.keys().next().value;
      if (oldest !== undefined) this.errorCache.delete(oldest);
    }
    this.errorCache.set(cacheKey, { timestamp: Date.now(), count: currentError.count + 1 });
  }

  /**
   * Classify without instantiating.
   *
   * The `lazy()` brand decides, and nothing else: a branded loader is
   * `deferred`, everything else is a `factory`. No inspection of the function's
   * type or source is involved, so an unbranded factory can never become
   * preload-executable. (LOAD-004)
   *
   * An unbranded factory that happens to resolve to a module — an un-marked
   * `async () => ({ default: Page })` — still works: that is unwrapped during
   * real instantiation, where the produced value is used rather than discarded.
   */
  private async doLoadPlan(comp: Component | AsyncComponent | LazyComponent, routePath: string): Promise<RoutePlan> {
    if (typeof comp !== "function") {
      throw new Error(`Component for route "${routePath}" must be a function, got ${typeof comp}`);
    }
    // Only a *module loader* is deferred, because only a module loader has
    // something to fetch that is separable from running the component.
    // Everything else — a synchronous factory, a direct `AsyncComponent`, a
    // plain arrow returning a promise — is a factory whose sole job is to
    // produce an instance, so there is nothing to preload without invoking user
    // code. Those become preload no-ops by construction. (LOAD-003)
    //
    // Runtime thenable detection at instantiation handles every async shape,
    // applied to the real invocation rather than to a probe. (RC-003)
    if (!this.isDeferredModule(comp)) {
      return { kind: "factory", component: comp as Component };
    }
    return { kind: "deferred", load: comp as AsyncComponent | LazyComponent };
  }

  /**
   * Create **one** real route component instance, validating what will actually
   * be mounted.
   *
   * `route` is used only to upgrade a `deferred` plan once a lazy module has
   * resolved, so the import happens once and later mounts call the module's
   * factory directly.
   */
  async instantiate(plan: RoutePlan, route: RouteDef, routePath: string, scope?: RouteScope): Promise<Element> {
    if (plan.kind === "factory") {
      return this.instantiateFactory(plan.component, route, routePath, scope);
    }

    const factory = await unlessClosed(this.resolveModuleFactory(plan, route, routePath), scope?.gate);
    return this.instantiateFactory(factory, route, routePath, scope);
  }

  /**
   * Resolve a deferred plan's module and cache the factory it exports —
   * **without invoking that factory**.
   *
   * Shared by instantiation and preloading, so a preload racing a navigation to
   * the same route imports the module once. A deferred plan is only ever a
   * module loader (see `isDeferredModule`), so a resolution that is not
   * module-shaped is a configuration error and is reported as one.
   *
   * A preload (`hint`) that fails concerns nobody but its caller: it is not
   * recorded, and an instantiation that had joined its import loads the module
   * once more, on its own, before failing.
   */
  private async resolveModuleFactory(
    plan: Extract<RoutePlan, { kind: "deferred" }>,
    route: RouteDef,
    routePath: string,
    hint = false,
    retry = false,
  ): Promise<Component> {
    const cacheKey = this.keyFor(route);

    // Someone (a preload, or an earlier mount) may already have upgraded it.
    const cached = this.planCache.get(cacheKey);
    if (cached && cached.kind === "factory") return cached.component;

    this.assertNotHot(cacheKey);

    const epoch = this.epoch;
    let load = this.moduleLoads.get(cacheKey);
    if (load === undefined || (retry && load.hint)) {
      // Reserved before the loader runs: one that calls `clearCache()` and asks
      // for the route again gets a load of the new epoch, not this one put back
      // after the clear. A preload it starts without clearing joins this one.
      let begin!: (load: unknown) => void;
      const promise = new Promise<unknown>((resolve) => {
        begin = resolve;
      });
      load = { promise, hint };
      this.moduleLoads.set(cacheKey, load);
      try {
        begin(plan.load());
      } catch (error) {
        begin(Promise.reject(error));
      }
    }

    let resolved: unknown;
    try {
      resolved = await load.promise;
    } catch (error) {
      if (!hint && !retry && load.hint) {
        this.dropLoad(cacheKey, load);
        return this.resolveModuleFactory(plan, route, routePath, false, true);
      }
      if (!hint && epoch === this.epoch) this.noteError(cacheKey);
      throw error;
    } finally {
      this.dropLoad(cacheKey, load);
    }

    const factory = this.extractFactory(resolved, routePath);
    if (epoch === this.epoch) this.planCache.set(cacheKey, { kind: "factory", component: factory });
    return factory;
  }

  /** Forget a settled import. Only that one: `clearCache()` or a retry may have made room for a newer load. */
  private dropLoad(cacheKey: string, load: ModuleLoad): void {
    if (this.moduleLoads.get(cacheKey) === load) this.moduleLoads.delete(cacheKey);
  }

  /**
   * Invoke a factory exactly once and validate the instance it produced.
   *
   * A factory may turn out to resolve to a *module* rather than an Element —
   * an un-marked `async () => ({ default: Page })` is indistinguishable from a
   * component factory until it runs. That is settled here, on the real
   * invocation, and the plan is upgraded so later mounts skip the extra hop.
   * `depth` bounds that unwrapping; a module whose default is itself a module
   * is a configuration error, not something to chase.
   */
  private async instantiateFactory(
    component: Component,
    route: RouteDef,
    routePath: string,
    scope: RouteScope | undefined,
    depth = 0,
  ): Promise<Element> {
    // Every user factory call passes the scope's gate first — a cached plan's
    // factory, one a module just resolved to, one unwrapped from a module a
    // factory returned. While the outlet's branch is paused the call waits
    // (the module stays cached) and runs once the branch resumes; if it ends,
    // or the outlet's pass was superseded meanwhile, the instantiation is
    // cancelled with an `AbortError` — never shown as a component failure.
    // With no wait, nothing is awaited: an active scope invokes synchronously.
    //
    // A resume notification is a reason to look again, not a permission: the
    // branch may pause again before this continuation runs. So the state is
    // re-read after every wait, and the factory is invoked synchronously after
    // the last check — paused, ended, superseded and current are all decided
    // in the same turn as the call.
    const epoch = this.epoch;
    const gate = scope?.gate;
    if (gate) {
      while (gate.held()) if (!(await gate.until())) throw gate.cancellation();
      if (scope?.current?.() === false) throw gate.cancellation();
    }

    // The factory runs in the instance's route scope, so everything it creates
    // reads the route this instance was committed with (see `RouteScope`), and
    // as the instance's structural owner, so a `lifecycleScope()` it captures
    // is the instance's: paused with the branch holding the outlet, ended when
    // the instance is replaced. Nothing stays installed across an `await`:
    // both are entered around this synchronous call only.
    const owner = scope?.owner;
    //
    // And as a transaction, which stays undecided until the instance is known:
    // a component that throws, rejects or produces no instance gives back what
    // it registered, because the error view takes its place. For an async one,
    // that is what it registered before its first `await`. So does one whose
    // instance is abandoned first (see `ownedTransaction`).
    let end: ((ok: boolean) => void) | undefined;
    const invoke = () => {
      const [made, finish] = ownedTransaction(() => (scope ? runWithOwnerScope(scope, component) : component()));
      end = finish;
      return made;
    };
    const build = owner ? () => owner.run(invoke) : invoke;

    let ok = false;
    try {
      const result = scope?.adopt ? inScope(scope.adopt, build) : build();
      // Runtime thenable detection on the *real* invocation — never a second,
      // speculative call made only to classify. (RC-003)
      let value: Element = result;
      if (this.isThenable(result)) {
        scope?.waiting?.();
        value = await (result as unknown as Promise<Element>);
      }
      if (this.isElement(value)) {
        ok = true;
        return value;
      }

      // A module in place of an instance. What this call registered may be
      // what the export mounts (a view it built and hands over), so the
      // instance the export produces decides for both.
      if (depth === 0 && this.isFactoryLike(value)) {
        const factory = this.extractFactory(value, routePath);
        if (epoch === this.epoch) this.planCache.set(this.keyFor(route), { kind: "factory", component: factory });
        const instance = await this.instantiateFactory(factory, route, routePath, scope, depth + 1);
        ok = true;
        return instance;
      }

      return this.notAnElement(routePath, value);
    } finally {
      end?.(ok);
    }
  }

  private notAnElement(routePath: string, value: unknown): never {
    throw new Error(`Component for route "${routePath}" must return Element, got ${typeof value}`);
  }

  /**
   * Something `extractFactory` can turn into a component factory: a bare
   * callable, or a module namespace carrying a callable `default`. Both are
   * long-supported shapes for an async loader's resolution.
   */
  private isFactoryLike(value: unknown): boolean {
    if (typeof value === "function") return true;
    return (
      typeof value === "object" && value !== null && typeof (value as { default?: unknown }).default === "function"
    );
  }

  /**
   * Pull a factory out of a resolved lazy module **without calling it**. Only
   * what can be checked without running user code is checked here: that a
   * default export exists and is callable.
   */
  private extractFactory(result: unknown, routePath: string): Component {
    if (typeof result === "function") return result as Component;
    if (
      typeof result === "object" &&
      result !== null &&
      typeof (result as { default?: unknown }).default === "function"
    ) {
      return (result as { default: Component }).default;
    }
    throw new Error(`Invalid component module for route "${routePath}"`);
  }

  /**
   * Prepare explicitly deferred route code without creating a component
   * instance or any DOM.
   *
   * Only routes explicitly branded as deferred — a loader wrapped in `lazy()` —
   * are resolved during preload. Direct component factories, whether
   * synchronous, `async`, or Promise-returning, are `factory` plans and
   * therefore require no preload work at all.
   *
   * ```text
   * factory plan   → preload no-op
   * deferred plan  → resolve module → cache factory → no component invocation
   * ```
   *
   * Deferred module resolution caches the component factory the module exports
   * **without invoking it**. (LOAD-004)
   *
   * Rejects when the module cannot be loaded, and leaves no trace of that.
   */
  async preloadPlan(route: RouteDef, routePath: string): Promise<void> {
    const plan = await this.loadPlan(route, routePath, true);
    // A directly supplied factory — synchronous, `async`, or plain
    // promise-returning — has no separately loadable code. Invoking it to
    // "warm" anything would run application code and create an instance, which
    // is precisely what preloading must not do. No-op. (LOAD-003)
    if (plan.kind === "factory") return;

    // Import the module and cache its factory *uninvoked*. Shares the in-flight
    // load with any concurrent navigation to the same route.
    await this.resolveModuleFactory(plan, route, routePath, true);
  }

  private isThenable(value: unknown): boolean {
    return (
      (typeof value === "object" || typeof value === "function") &&
      value !== null &&
      typeof (value as { then?: unknown }).then === "function"
    );
  }

  /**
   * Is this route component an **explicitly declared module loader**?
   *
   * Preload is the only place SibuJS executes a route function before the
   * router needs an instance, so permission to do that must be explicit. The
   * brand stamped by `lazy()` is the sole authority.
   *
   * Everything the loader once inferred is deliberately *not* a signal:
   *
   * - `constructor.name === "AsyncFunction"` — cannot distinguish
   *   `async () => import("./Page")` from `async () => div()`. Treating the
   *   latter as a module loader is what made preload invoke user
   *   components. (LOAD-003)
   * - `toString().includes("import(")` — source text is a representation, not
   *   semantics. An ordinary component with `"import('./x')"` in a string, a
   *   template literal, or a comment was executed during preload; and the same
   *   text can vanish under a bundler that rewrites dynamic imports into its
   *   own chunk-loader calls. Both directions are wrong, and no better regex
   *   fixes that — the defect is source inspection itself. (LOAD-004)
   *
   * A brand is metadata: it survives TypeScript, every bundler, and
   * minification, because it is part of runtime behaviour rather than syntax.
   */
  private isDeferredModule(comp: Component | AsyncComponent | LazyComponent): boolean {
    return (comp as { [LAZY_MARKER]?: boolean })[LAZY_MARKER] === true;
  }

  private isElement(value: unknown): value is Element {
    return value instanceof Element;
  }

  clearErrors(): void {
    this.errorCache.clear();
  }

  clearCache(): void {
    this.epoch++;
    this.planCache.clear();
    this.errorCache.clear();
    this.loadingPromises.clear();
    this.moduleLoads.clear();
  }
}

// ============================================================================
// MAIN ROUTER CLASS
// ============================================================================

export class SibuRouter {
  private options: Required<RouterOptions>;
  private matcher: RouteMatcher;
  private guards: GuardManager;
  private loader: ComponentLoader;
  private navigator: NavigationController;

  // State using proper getter/setter approach
  private currentRouteGetter: () => RouteContext;
  private currentRouteSetter: (value: RouteContext) => void;
  private isReadyGetter: () => boolean;
  private isReadySetter: (value: boolean) => void;

  // Event listeners cleanup
  private cleanup: Array<() => void> = [];

  // Told about every navigation that failed with an unexpected error (see
  // `routerPlugin`'s `onError`).
  private readonly errorHooks = new Set<(error: Error, to: RouteContext) => void>();

  // Set by destroy(). Lets a navigation still in flight report
  // "router-destroyed" rather than the generic "superseded".
  private destroyed = false;

  // Monotonic navigation generation. Bumped by every committed navigation that
  // can acquire DOM ownership, and by destroy(). Async work that wants to
  // commit into the DOM captures this first and re-checks before committing:
  // unlike a URL comparison it distinguishes "/b" generation 10 from "/b"
  // generation 12, so an A→B→A round trip can never restore commit permission
  // to superseded work. The router's own initial location resolution is
  // excluded — it establishes the bootstrap route rather than superseding it.
  private navEpoch = 0;

  // Created the first time a committed route needs a managed <head>.
  private headController: RouteHeadController | null = null;

  // A memory router in a server request: the route its head layer describes,
  // and the layer's withdraw function (see `updateHead`).
  private serverHeadRoute: RouteContext | null = null;
  private withdrawServerHead: (() => void) | null = null;

  // The location of a "memory" router (it has no browser location).
  private memoryLocation = "/";
  // A memory router's own history: every entry's location and the current
  // one's index. `back()`, `forward()` and `go()` move through it.
  private memoryEntries: string[] = [];
  private memoryIndex = 0;

  // `scrollBehavior`'s `savedPosition`: each history entry the router writes
  // (or lands on) carries a key in its `history.state`, and the scroll position
  // of an entry is recorded under its key when the user leaves it. A
  // back/forward navigation hands the destination's position to the hook.
  // Kept for the life of the router, so a reload starts without positions.
  private scrollEntryKey: string | null = null;
  private readonly scrollPositions = new Map<string, ScrollPosition>();
  private scrollKeySeq = 0;
  private readonly scrollKeyPrefix = Date.now().toString(36);

  // The scroll of the committed navigation, from its commit until it is applied
  // or dropped, and the outlets that have not shown that navigation's page yet,
  // by their anchors (tracked only with a `scrollBehavior`).
  private pendingScroll: PendingScroll | null = null;
  private readonly busyOutlets = new Map<Node, BusyOutlet>();
  // The path of the first page until an outlet shows it. Meanwhile the outlets
  // show nothing of their own: what is on screen is the server's markup of that
  // page, if anything.
  private openingPath: string | null = null;

  // The browser moves first on Back / Forward (and on a fragment change), and
  // the guards answer later. While `away`, it is on an entry no navigation has
  // been accepted for; one that fails then returns it to the current route's
  // entry (see `returnToEntry`).
  private away = false;
  /** The `history.state` of the last accepted entry; `null` until a navigation commits. */
  private home: { state: unknown } | null = null;
  /** Navigation API only: the entry to return to, the one left last, and the one being returned to. */
  private homeKey: string | null = null;
  private leftKey: string | null = null;
  private returningTo: string | null = null;

  /**
   * What the initial navigation did, for a server render's HTTP status: the
   * result, and the status of the first redirect hop it took (a `redirect`
   * record's `status`, 302 by default; 302 for a guard redirect).
   * @internal
   */
  initialOutcome: {
    result: NavigationResult | null;
    redirectStatus: number | null;
    /** Who redirected: a `redirect` record (the same for every visitor) or a guard (visitor-dependent). */
    redirectBy: "route" | "guard" | null;
  } = {
    result: null,
    redirectStatus: null,
    redirectBy: null,
  };

  // Settles once the initial location has been resolved (committed or failed).
  private readonly readyPromise: Promise<void>;
  private resolveReady!: () => void;
  // True once the initial navigation has settled. Unlike `isReady` (set before
  // the guards run) it means the outcome is in; destroy() resolves
  // `readyPromise` too, but never sets this.
  private initialSettled = false;
  // The latest navigation started. Each records the one started after it,
  // which is the one that superseded it if it was, so the initial outcome can
  // follow the navigation that took over the router's start.
  private latestNavigation: NavigationAttempt | null = null;
  // `readyPromise` plus the matched components loaded; created on the first
  // `routerReady()` call only, so an app that never asks pays nothing and its
  // outlets load exactly as before.
  private loadedPromise: Promise<void> | null = null;

  constructor(routes: RouteDef[], options: RouterOptions = {}) {
    this.readyPromise = new Promise<void>((resolve) => {
      this.resolveReady = resolve;
    });
    this.options = {
      mode: "history",
      linkActiveClass: "router-link-active",
      linkExactActiveClass: "router-link-exact-active",
      fallback: true,
      guardTimeout: 5000,
      cacheSize: 50,
      errorRetryDelay: 1000,
      preloadStrategy: "none",
      ...options,
      // Normalized once (see `normalizeRouterBase`): every use of the base —
      // matching incoming URLs, writing history — then agrees, and `"/"` or a
      // trailing slash can no longer double the leading slash of a path.
      base: normalizeRouterBase(options.base),
    } as Required<RouterOptions>;

    // Initialize state properly
    const [currentRouteState, setCurrentRouteState] = signal<RouteContext>(this.createInitialRoute());
    const [isReadyState, setIsReadyState] = signal(false);

    this.currentRouteGetter = currentRouteState;
    this.currentRouteSetter = setCurrentRouteState;
    this.isReadyGetter = isReadyState;
    this.isReadySetter = setIsReadyState;

    if (this.options.mode === "memory") {
      this.memoryLocation = stripBase(this.options.url || "/", this.options.base);
      this.memoryEntries = [this.memoryLocation];
    }
    this.matcher = new RouteMatcher(routes, this.options.trailingSlash === "ignore");
    this.guards = new GuardManager(this.options.guardTimeout);
    this.loader = new ComponentLoader(this.options.cacheSize, this.options.errorRetryDelay);
    this.navigator = new NavigationController();

    this.initialize();
  }

  private initialize(): void {
    // Set up event listeners. Guarded so constructing a router under SSR (e.g.
    // createMemoryRouter, advertised for testing/SSR) doesn't throw on `window`.
    if (typeof window !== "undefined" && this.options.mode !== "memory") {
      // The entry the page started on gets its scroll key now, so the first
      // Back to it can be handed its position.
      this.enterHistoryEntry(false);
      const moved = this.options.mode === "history" ? "popstate" : "hashchange";
      const moveHandler = () => this.followBrowser();
      window.addEventListener(moved, moveHandler);
      this.cleanup.push(() => window.removeEventListener(moved, moveHandler));
      const nav = navigationApi();
      if (nav) {
        // Delivered before `popstate`, whoever wrote the entry being left.
        const entryHandler = (event: EntryChange) => {
          if (event.navigationType !== "replace") this.leftKey = event.from?.key ?? null;
        };
        nav.addEventListener("currententrychange", entryHandler);
        this.cleanup.push(() => nav.removeEventListener("currententrychange", entryHandler));
      }
    }

    // Set initial route. This runs in a microtask so the caller can finish
    // wiring up (e.g. mount the tree) first. If the app already issued a
    // navigation before this fires, that navigation owns the initial route —
    // don't clobber it by re-navigating to the current location.
    queueMicrotask(() => {
      // Initial resolution: establishes the bootstrap route, so it must not
      // advance the generation and invalidate the bootstrap it is serving. An
      // app navigation already in flight owns the initial route instead. When
      // either is superseded, the initial outcome is that of its successor.
      if (!this.navigator.isNavigating) void this.handleLocationChange(true, true);
      const initial = this.followNavigation(this.latestNavigation);
      this.isReadySetter(true);
      // A pre-renderer serializes only once the initial route has committed (the
      // outlets register their own component loads); in a browser this
      // registration is a no-op.
      const settle = (): void => {
        if (!this.destroyed) this.initialSettled = true;
        this.resolveReady();
      };
      prerenderWait(initial.then(settle, settle), "router:navigation");
    });
  }

  /**
   * Settles once `owner` committed or failed, and records that as the initial
   * outcome. A supersession is not an outcome: the navigation that superseded
   * it is followed instead, and so on. One started after the outcome is in is
   * never waited for, and never changes it.
   */
  private async followNavigation(owner: NavigationAttempt | null): Promise<void> {
    while (owner) {
      const result = await owner.result;
      if (this.destroyed) return;
      if (result.success || result.reason !== "superseded" || !owner.next) {
        // The first redirect hop of the navigation that committed decides a
        // server render's status.
        const { redirectStatus = null, redirectBy = null } = result.success ? owner.options : {};
        this.initialOutcome = { result, redirectStatus, redirectBy };
        return;
      }
      owner = owner.next;
    }
  }

  /** Load the components the current route matched. */
  private preloadMatched(): Promise<void> {
    const current = untracked(() => this.currentRouteGetter());
    return preloadRecords(this, current.matched, current.path);
  }

  /** Settles once the initial navigation committed or failed (before component loads). @internal */
  whenNavigated(): Promise<void> {
    return this.readyPromise;
  }

  /** Settles after the initial navigation and its component loads; see `routerReady()`. */
  whenReady(): Promise<void> {
    this.loadedPromise ??= this.readyPromise.then(() => (this.destroyed ? undefined : this.preloadMatched()));
    return this.loadedPromise;
  }

  private createInitialRoute(): RouteContext {
    const route: RouteContext = {
      path: "/",
      params: {},
      query: {},
      queryAll: {},
      hash: "",
      meta: {},
      matched: [],
    };
    bootstrapRoutes.add(route);
    return route;
  }

  /**
   * Navigate to the browser's current location. `savedPosition` is given (a
   * position or `null`) only when the browser moved to another history entry.
   */
  private handleLocationChange(
    skipHistory = true,
    initialResolution = false,
    savedPosition?: ScrollPosition | null,
  ): Promise<unknown> {
    const path = this.getCurrentPath();
    return this.navigate(path, {
      replace: true,
      skipHistory,
      initialResolution,
      savedPosition: savedPosition ?? null,
      traversal: savedPosition !== undefined,
    }).catch((err) => {
      console.error("[Router] Error during location change navigation:", err);
    });
  }

  /** The browser moved to another history entry by itself: navigate to it. */
  private followBrowser(): void {
    const returning = this.returningTo;
    this.returningTo = null;
    if (returning !== null && navigationApi()?.currentEntry?.key === returning) {
      // Back on the current route's entry (see `returnToEntry`): nothing to
      // navigate, and the position of the refused entry is not this one's.
      this.enterHistoryEntry(false);
      this.acceptEntry();
      return;
    }
    // Moved again before the guards answered: the entry to return to stays.
    if (!this.away) this.homeKey = this.leftKey;
    this.away = true;
    void this.handleLocationChange(true, false, this.enterHistoryEntry(true));
  }

  /** The browser's entry is the current route's. */
  private acceptEntry(): void {
    this.away = false;
    this.returningTo = null;
    this.home = { state: (globalThis as { history?: History }).history?.state };
  }

  /**
   * A navigation failed and none is in flight: if the browser had already moved
   * for it, take it back to the entry of the route that stays.
   */
  private returnToEntry(): void {
    if (!this.away || this.home === null || this.returningTo !== null) return;
    if (this.destroyed || this.navigator.isNavigating) return;
    const nav = navigationApi();
    const key = this.homeKey;
    try {
      if (nav && key !== null && nav.entries().some((entry) => entry.key === key)) {
        this.returningTo = key;
        const { committed, finished } = nav.traverseTo(key);
        // Another traversal took over, or it was refused: not returning any more.
        committed.catch(() => {
          if (this.returningTo === key) this.returningTo = null;
        });
        finished.catch(() => {});
        return;
      }
      // The current viewport is not the refused entry's: nothing to save.
      this.scrollEntryKey = null;
      this.updateHistory(
        untracked(() => this.currentRouteGetter()),
        { state: this.home.state },
      );
      this.acceptEntry();
    } catch (error) {
      this.returningTo = null;
      console.error("[Router] could not restore the address bar after a refused navigation:", error);
    }
  }

  /** Whether the router records scroll positions per history entry (see `scrollEntryKey`). */
  private tracksScroll(): boolean {
    return (
      this.options.scrollBehavior != null &&
      this.options.mode !== "memory" &&
      typeof window !== "undefined" &&
      (globalThis as { history?: History }).history != null
    );
  }

  /** A fresh scroll key for a history entry. */
  private nextScrollKey(): string {
    return `${this.scrollKeyPrefix}.${(++this.scrollKeySeq).toString(36)}`;
  }

  /**
   * Record the current scroll position under the current entry's key. While that
   * entry's own scroll is pending, the viewport is not where the entry's reader
   * chose to be: it has the previous page's position, or the closest one a layout
   * allows before its inner page is there. The entry gets the position it was
   * about to scroll to or keeps what it had, unless the reader has moved.
   */
  private saveScrollPosition(): void {
    if (this.scrollEntryKey === null) return;
    const pending = this.pendingScroll;
    // Asked, not only told: the event of the last scroll may still be on its way.
    if (pending !== null && !pending.reader?.moved()) {
      if (pending.position) this.scrollPositions.set(this.scrollEntryKey, pending.position);
      return;
    }
    this.scrollPositions.set(this.scrollEntryKey, { x: window.scrollX, y: window.scrollY });
  }

  /**
   * `state` carrying the scroll key `key`, or `null` when it cannot carry one:
   * only a plain object (or no state) can, and any other value is written as
   * given, so that entry simply has no saved position.
   */
  private withScrollKey(state: unknown, key: string): Record<string, unknown> | null {
    if (state == null) return { [SCROLL_ENTRY_STATE_KEY]: key };
    if (typeof state !== "object") return null;
    const proto = Object.getPrototypeOf(state);
    if (proto !== Object.prototype && proto !== null) return null;
    return { ...(state as Record<string, unknown>), [SCROLL_ENTRY_STATE_KEY]: key };
  }

  /**
   * The browser moved to another history entry (a back/forward `popstate`, a
   * `hashchange`), or the router starts on one: record the position of the
   * entry being left, adopt the destination's key (tagging an entry that has
   * none), and return the destination's saved position.
   */
  private enterHistoryEntry(leaving: boolean): ScrollPosition | null {
    if (!this.tracksScroll()) return null;
    // At `popstate` the viewport still shows the entry being left: the browser
    // restores the destination's own scroll state after the event.
    if (leaving) this.saveScrollPosition();
    const h = (globalThis as { history: History }).history;
    const state: unknown = h.state;
    const tagged =
      state !== null && typeof state === "object"
        ? (state as Record<string, unknown>)[SCROLL_ENTRY_STATE_KEY]
        : undefined;
    if (typeof tagged === "string") {
      this.scrollEntryKey = tagged;
      return this.scrollPositions.get(tagged) ?? null;
    }
    // An entry the router did not write (the first page, a fragment link, a
    // third-party `pushState`): give it a key from now on.
    this.scrollEntryKey = null;
    const key = this.nextScrollKey();
    const next = this.withScrollKey(state, key);
    if (next !== null) {
      try {
        h.replaceState(next, "");
        this.scrollEntryKey = key;
      } catch {
        // A restricted history leaves the entry untagged: no saved position.
      }
    }
    return null;
  }

  /** A memory router's `go(delta)`: navigate to that entry of its own stack. */
  private memoryGo(delta: number): void {
    const target = this.memoryIndex + delta;
    if (this.destroyed || delta === 0 || target < 0 || target >= this.memoryEntries.length) return;
    this.navigate(this.memoryEntries[target], { replace: true, traverseTo: target }).catch((err) => {
      console.error("[Router] Error during memory history navigation:", err);
    });
  }

  /** Commit `location` into a memory router's stack: a push, a replace, or a move to entry `traverseTo`. */
  private commitMemoryEntry(location: string, options: NavigateOptions): void {
    if (options.traverseTo !== undefined) {
      this.memoryIndex = options.traverseTo;
      this.memoryEntries[this.memoryIndex] = location;
    } else if (options.replace || options.skipHistory) {
      this.memoryEntries[this.memoryIndex] = location;
    } else {
      this.memoryEntries.length = this.memoryIndex + 1;
      this.memoryEntries.push(location);
      this.memoryIndex++;
    }
  }

  private getCurrentPath(): string {
    const { mode, base } = this.options;
    if (mode === "memory") return this.memoryLocation;

    // No DOM: there is no live location to read. `initialize()` already guards
    // listener registration for this case, but its `queueMicrotask` bootstrap
    // still calls through to here — and a throw from a microtask is an
    // *uncatchable* process-level error, not something the caller can defend
    // against with try/catch. Resolve to the root path instead, matching the
    // route `createInitialRoute()` already seeded. Server-side callers that need
    // a specific path navigate explicitly. (RC-001)
    if (typeof window === "undefined") return "/";

    if (mode === "hash") {
      return window.location.hash.slice(1) || "/";
    }

    let path = window.location.pathname;
    // Only strip the base when it ends at a segment boundary, so base "/app"
    // does not corrupt an unrelated path like "/application/x".
    if (base && (path === base || path.startsWith(`${base}/`))) {
      path = path.slice(base.length);
    }

    return (path || "/") + window.location.search + window.location.hash;
  }

  private createRouteContext(fullPath: string): RouteContext {
    const split = splitRouteUrl(fullPath);
    const { query: queryString, hash } = split;
    const path =
      this.options.trailingSlash === "ignore" && split.path.length > 1
        ? trimTrailingSlashes(split.path) || "/"
        : split.path;
    const query = parseQuery(queryString);
    const queryAll = parseQueryAll(queryString);

    const match = this.matcher.match(path || "/");
    const params = match?.params || {};
    const meta = match?.route.meta || {};
    const matched = match?.matched || [];

    return {
      path: path || "/",
      params,
      query,
      queryAll,
      hash,
      meta,
      matched,
    };
  }

  /**
   * Once no navigation is in flight: if the route is still the placeholder
   * the router started with — every navigation that could have replaced it
   * was cancelled by a guard, failed, or was a duplicate — that IS the
   * outcome, and the outlets that rendered nothing for it settle (see
   * `settleEmpty`). Checked when a navigation has definitively completed,
   * never from `isReady` (set before the guards run). A navigation still
   * pending — a newer one, or a guard that never resolves — keeps them
   * pending; an outlet's enter is bounded by its own deadline then.
   */
  private settleBootstrap(): void {
    if (this.destroyed || this.navigator.isNavigating) return;
    const current = untracked(() => this.currentRouteGetter());
    if (bootstrapRoutes.has(current)) for (const wait of endBootstrap(current)) wait.retry();
  }

  // Public API
  async navigate(to: NavigationTarget, options: NavigateOptions = {}): Promise<NavigationResult> {
    // Recorded before any guard runs: a navigation a guard starts must come
    // after this one. A copy, since the redirect hops are written into it.
    const attempt = { options: { ...options } } as NavigationAttempt;
    if (this.latestNavigation) this.latestNavigation.next = attempt;
    this.latestNavigation = attempt;
    attempt.result = this.attemptNavigation(to, attempt.options);
    const result = await attempt.result;
    this.settleBootstrap();
    if (!result.success) this.returnToEntry();
    // Only a genuine fault: a guard's refusal, a supersession or a duplicate is
    // an expected outcome, not an error.
    if (!result.success && result.reason === "error" && result.failure.error && this.errorHooks.size > 0) {
      for (const hook of [...this.errorHooks]) {
        try {
          hook(result.failure.error, result.failure.to);
        } catch (error) {
          console.error("[Router] onError hook error:", error);
        }
      }
    }
    return result;
  }

  /**
   * @internal Run `hook` for every navigation that fails with an unexpected
   * error (failure reason `"error"`). Used by `routerPlugin`'s `onError`.
   */
  onNavigationError(hook: (error: Error, to: RouteContext) => void): () => void {
    this.errorHooks.add(hook);
    return () => {
      this.errorHooks.delete(hook);
    };
  }

  private async attemptNavigation(to: NavigationTarget, options: NavigateOptions): Promise<NavigationResult> {
    try {
      await this.navigator.navigate(async (signal) => {
        const targetPath = this.resolvePath(to);

        // Security: refuse anything the SPA router may not navigate — a
        // dangerous protocol (`javascript:`, `data:`, `vbscript:`, `blob:`,
        // which could end up stored in `history.state` and reflected into an
        // `<a href>` downstream) *and* an absolute or protocol-relative URL,
        // which is an open-redirect vector when derived from untrusted input.
        //
        // Validated here, before route resolution and before any history
        // mutation. A cross-origin `pushState` throwing `SecurityError` is not
        // the enforcement mechanism — it reports `error`, not `unsafe-target`,
        // and only after the navigation has already started. (NAV-001)
        if (!isRouterNavigable(targetPath)) {
          const from = this.currentRouteGetter();
          const toContext = this.createRouteContext(targetPath);
          throw new NavigationFailureError("aborted", from, toContext, undefined, "unsafe-target");
        }

        const from = this.currentRouteGetter();
        const toContext = this.createRouteContext(targetPath);

        // Check for duplicate navigation. A memory router moving to an entry
        // that holds the current location still moves to that entry, and a
        // back/forward between two browser entries with the same URL still
        // restores the destination's scroll position.
        if (this.isSameRoute(from, toContext)) {
          if (options.traverseTo !== undefined && this.options.mode === "memory") {
            this.memoryIndex = options.traverseTo;
          }
          if (options.traversal) {
            this.acceptEntry();
            this.handleScrollBehavior(toContext, from, options.savedPosition ?? null);
          }
          throw new NavigationFailureError("duplicated", from, toContext, undefined, "duplicate");
        }

        await this.performNavigation(toContext, from, options, signal);
      });

      return { success: true, route: this.currentRouteGetter() };
    } catch (error) {
      if (error instanceof NavigationFailureError) {
        const failure = error.toFailure();
        return { success: false, type: failure.type, reason: failure.reason, failure };
      }

      // Guard runners reject with a plain Error("Navigation aborted") when the
      // signal fires, so classify that as supersession rather than a genuine
      // fault. `destroyed` is checked directly: the controller has already been
      // cleared by teardown, so no signal survives to carry the reason.
      const isAbort = error instanceof Error && error.message === "Navigation aborted";
      const reason: NavigationFailureReason = isAbort ? (this.destroyed ? "router-destroyed" : "superseded") : "error";

      const failure: NavigationFailure = {
        type: "aborted",
        reason,
        from: this.currentRouteGetter(),
        to: this.createRouteContext(this.failedTargetPath(to)),
        error: error instanceof Error ? error : new Error(String(error)),
      };

      return { success: false, type: failure.type, reason, failure };
    }
  }

  private static readonly MAX_REDIRECT_DEPTH = 10;

  private async performNavigation(
    to: RouteContext,
    from: RouteContext,
    options: NavigateOptions & {
      redirectStatus?: number;
      redirectBy?: "route" | "guard";
    },
    signal: AbortSignal,
    depth = 0,
    redirectChain: string[] = [],
  ): Promise<void> {
    const chain = depth === 0 ? [to.path] : redirectChain;

    if (depth >= SibuRouter.MAX_REDIRECT_DEPTH) {
      // Bounded either way, but a bare "aborted" tells the developer nothing
      // about *why*. Print the actual hop sequence — a cycle is obvious the
      // moment you can see a path repeat.
      if (isDev()) {
        devWarn(
          `Router: redirect loop detected — navigation aborted after ${SibuRouter.MAX_REDIRECT_DEPTH} hops.\n  ${chain.map((p) => `"${p}"`).join(" -> ")}`,
        );
      }
      throw new NavigationFailureError("aborted", from, to, undefined, "redirect-loop");
    }

    // Run beforeEach guards
    const beforeEachResult = await this.guards.runBeforeEach(to, from, signal);
    if (beforeEachResult !== true) {
      if (typeof beforeEachResult === "string") {
        // Same policy as navigate(): a guard redirect is a navigation target.
        if (!isRouterNavigable(beforeEachResult)) {
          throw new NavigationFailureError("aborted", from, to, undefined, "unsafe-target");
        }
        options.redirectStatus ??= 302;
        options.redirectBy ??= "guard";
        return this.performNavigation(this.createRouteContext(beforeEachResult), from, options, signal, depth + 1, [
          ...chain,
          beforeEachResult,
        ]);
      }
      throw new NavigationFailureError("aborted", from, to, undefined, "guard");
    }

    // Handle route-specific logic
    const match = this.matcher.match(to.path);
    if (match) {
      const { route } = match;

      // Run beforeEnter guards
      for (const matchedRoute of match.matched) {
        if ("beforeEnter" in matchedRoute && matchedRoute.beforeEnter) {
          const guards = Array.isArray(matchedRoute.beforeEnter)
            ? matchedRoute.beforeEnter
            : [matchedRoute.beforeEnter];
          for (const guard of guards) {
            if (signal.aborted) throw new Error("Navigation aborted");

            const result = await this.guards.runBeforeEnter(guard, to, from, signal);
            // Aborted while the answer was on its way: a stale navigation must
            // stop here rather than fall through to redirect resolution or the
            // commit boundary.
            if (signal.aborted) {
              throw new NavigationFailureError("aborted", from, to, undefined, abortReasonOf(signal));
            }
            if (result !== true) {
              if (typeof result === "string") {
                // Same policy as navigate(): a guard redirect is a navigation target.
                if (!isRouterNavigable(result)) {
                  throw new NavigationFailureError("aborted", from, to, undefined, "unsafe-target");
                }
                options.redirectStatus ??= 302;
                options.redirectBy ??= "guard";
                return this.performNavigation(this.createRouteContext(result), from, options, signal, depth + 1, [
                  ...chain,
                  result,
                ]);
              }
              throw new NavigationFailureError("aborted", from, to, undefined, "guard");
            }
          }
        }
      }

      // Handle redirects
      if ("redirect" in route) {
        const redirectPath = typeof route.redirect === "function" ? route.redirect(to) : route.redirect;
        // Same policy as navigate(). This used to carry an extra, stricter
        // `^(https?:)?//` check that no other entrypoint had, so an absolute
        // target was refused as a route redirect but accepted by navigate()
        // and by every guard redirect. One classifier now serves all five.
        // (NAV-002)
        if (typeof redirectPath === "string" && !isRouterNavigable(redirectPath)) {
          if (classifyNavigationTarget(redirectPath) === "external" && typeof console !== "undefined") {
            console.error(
              `[SibuJS Router] Refusing absolute/protocol-relative redirect "${redirectPath}" — open-redirect risk.`,
            );
          }
          throw new NavigationFailureError("aborted", from, to, undefined, "unsafe-target");
        }
        options.redirectStatus ??= typeof route.status === "number" ? route.status : 302;
        options.redirectBy ??= "route";
        return this.performNavigation(this.createRouteContext(redirectPath), from, options, signal, depth + 1, [
          ...chain,
          redirectPath,
        ]);
      }
    }

    // Run beforeResolve guards
    const beforeResolveResult = await this.guards.runBeforeResolve(to, from, signal);
    if (beforeResolveResult !== true) {
      if (typeof beforeResolveResult === "string") {
        // Same policy as navigate(): a guard redirect is a navigation target.
        if (!isRouterNavigable(beforeResolveResult)) {
          throw new NavigationFailureError("aborted", from, to, undefined, "unsafe-target");
        }
        options.redirectStatus ??= 302;
        options.redirectBy ??= "guard";
        return this.performNavigation(this.createRouteContext(beforeResolveResult), from, options, signal, depth + 1, [
          ...chain,
          beforeResolveResult,
        ]);
      }
      throw new NavigationFailureError("aborted", from, to, undefined, "guard");
    }

    // ---- Commit boundary -------------------------------------------------
    // INVARIANT: only the currently active navigation may commit router state.
    //
    // Every `await` above is a point where a newer navigation (or router
    // teardown) can supersede this one by aborting our signal. Guard runners
    // only test `signal.aborted` *inside* their loops, so a route with no
    // guards — or a `beforeEnter` that resolves after being superseded — can
    // reach here stale. Committing then would rewrite history, clobber the
    // newer route, and fire commit-only hooks for a navigation the user has
    // already moved on from.
    //
    // Everything below this line mutates shared state, so the check belongs
    // here rather than after any single await.
    if (signal.aborted) {
      throw new NavigationFailureError("aborted", from, to, undefined, abortReasonOf(signal));
    }

    // Update browser history (a memory router keeps its own location)
    if (this.options.mode === "memory") {
      const search = serializeQuery(to.queryAll);
      this.memoryLocation = to.path + (search ? `?${search}` : "") + (to.hash ? `#${to.hash}` : "");
      this.commitMemoryEntry(this.memoryLocation, options);
    } else if (!options.skipHistory) {
      this.updateHistory(to, options);
    } else if (depth > 0) {
      // The browser is already on the URL this navigation started from (the
      // initial location, a back/forward entry, a hashchange), but a guard or
      // a `redirect` record moved it somewhere else: the address bar must show
      // the route that commits. That entry is REPLACED, never pushed, and its
      // `history.state` (the router's scroll key included) is kept as it is.
      const h = (globalThis as { history?: History }).history;
      this.updateHistory(to, { replace: true, state: h ? h.state : undefined });
    }
    this.acceptEntry();
    // Advance the navigation generation. Anything asynchronous that captured
    // the previous value has now been superseded and permanently loses the
    // right to commit into the DOM.
    if (!options.initialResolution) this.navEpoch++;

    // This navigation replaces the one whose scroll may still be pending. Before
    // the route changes: that runs the outlets, and one that has nothing to load
    // would settle the old scroll.
    this.endScroll();

    // Update current route
    this.currentRouteSetter(to);

    // Document head for the committed route (title, description, Open Graph).
    this.updateHead(to);

    // Run afterEach hooks
    this.guards.runAfterEach(to, from);

    // Every outlet this navigation concerns has started its pass by now. One
    // whose place on screen is empty (under a layout that never got its inner
    // page) replaces nothing. The server's markup of the first page counts as
    // that page.
    if (bootstrapRoutes.has(from)) this.openingPath = to.path;
    const leavesOpening = this.openingPath !== null && this.openingPath !== to.path;
    for (const outlet of this.busyOutlets.values()) outlet.replaces = outlet.shows || leavesOpening;

    // Handle scroll behavior (a back/forward navigation carries the
    // destination entry's saved position)
    this.handleScrollBehavior(to, from, options.savedPosition ?? null);
  }

  private updateHead(to: RouteContext): void {
    if (this.destroyed) return;
    // A memory router inside a server request records the head for the render
    // result instead of writing into a document shared by every request.
    // ONE layer per router, resolved when the request collects its head: a
    // later navigation in the same request replaces the route it describes
    // (keeping its position), and its getters see the settled data.
    if (this.options.mode === "memory" && getRequestStore()) {
      this.serverHeadRoute = to;
      if (this.withdrawServerHead === null && routeHasHead(to.matched, this.options.head)) {
        this.withdrawServerHead = recordServerHead(() => {
          const route = this.serverHeadRoute;
          if (route === null || !routeHasHead(route.matched, this.options.head)) return null;
          return serverHeadLayer(route, this.options.head);
        });
      }
      return;
    }
    if (typeof document === "undefined") return;
    if (this.headController === null) {
      // Lazily, so an app that never declares a head keeps full control of it.
      if (!routeHasHead(to.matched, this.options.head)) return;
      this.headController = createRouteHeadController(this.options.head);
    }
    this.headController.update(to);
  }

  /**
   * The target's path for a failure report. The failure may be `resolvePath()`
   * itself refusing the target, so that error is not thrown a second time from
   * here: the unbuilt pattern stands in.
   */
  private failedTargetPath(to: NavigationTarget): string {
    try {
      return this.resolvePath(to);
    } catch {
      if (typeof to === "string") return to;
      return to.path || (to.name ? (this.matcher.findPathByName(to.name) ?? "") : "");
    }
  }

  private resolvePath(to: NavigationTarget): string {
    if (typeof to === "string") return to;

    let path = to.path || "";

    // Handle named routes. A name stands for its record's FULL path: a nested
    // record's own `path` is relative to its parent (`profile` under
    // `/settings`), so building from it produced a URL no route matches.
    if (to.name && !path) {
      const namedPath = this.matcher.findPathByName(to.name);
      if (namedPath !== null) {
        path = namedPath;
      }
    }

    // Replace parameters. Match the whole `:name` segment token (bounded by a
    // path separator or end-of-string) so a param whose name is a prefix of
    // another (`:id` vs `:idDetail`) doesn't corrupt the longer token.
    // A rest param (`:path*`) keeps the slashes of its value, each segment
    // encoded; an optional one (`:id?`) drops its marker. Either one given an
    // empty value drops its whole segment, slash included, as when omitted.
    const hadPath = path !== "";
    if (to.params) {
      const target = to.name ? `route "${to.name}"` : `"${path}"`;
      for (const [key, value] of Object.entries(to.params)) {
        // `encodeURIComponent` leaves `.` and `..` as they are, and the URL
        // parser resolves those segments (escaped as `%2E` too): `path:
        // "../secret"` built `/files/../secret`, which is `/secret`. A value
        // that cannot survive as written is refused rather than built.
        const encodeSegment = (segment: string): string => {
          if (segment === "." || segment === "..") {
            throw new Error(
              `[SibuJS Router] cannot build a URL for ${target}: param "${key}" has the path segment "${segment}", ` +
                "which URL normalization would resolve away.",
            );
          }
          return encodeURIComponent(segment);
        };
        const token = new RegExp(`(/)?:${key.replace(/[.+*?^${}()|[\]\\]/g, "\\$&")}([?*])?(?=[/?#]|$)`, "g");
        path = path.replace(token, (_m, slash: string | undefined, modifier: string | undefined) => {
          if (modifier && (value === undefined || value === null || String(value) === "")) return "";
          const encoded =
            modifier === "*" ? String(value).split("/").map(encodeSegment).join("/") : encodeSegment(String(value));
          return (slash ?? "") + encoded;
        });
      }
    }
    // An optional or rest param left out of `params` is a segment that is not
    // there: `/users/:id?` builds `/users`, `/files/:path*` builds `/files`.
    // Leaving the token produced a URL holding the pattern itself.
    path = path.replace(/\/:[^/?#*]+[?*](?=[/?#]|$)/g, "");
    if (hadPath && path === "") path = "/";

    // Add query parameters. An array value repeats its key.
    const search = to.query ? serializeQuery(to.query) : "";
    if (search) {
      path += `?${search}`;
    }

    // Add hash
    if (to.hash) {
      path += `#${to.hash}`;
    }

    return path;
  }

  private isSameRoute(from: RouteContext, to: RouteContext): boolean {
    // The router seeds `currentRoute` with an uninitialized placeholder
    // (matched: []). Its path/params/query/hash can coincide with the first
    // real target — most obviously the root "/" — so a pure path/params/query/
    // hash comparison would treat the placeholder as a "duplicated" navigation
    // and discard the genuine match, leaving `route().matched` empty forever.
    // A placeholder that has resolved to nothing is never the same route as a
    // target that resolved to a real match.
    if (from.matched.length === 0 && to.matched.length > 0) return false;
    // Query identity is `queryIdentity()`, the same one `RouterLink` uses for
    // exact-active. `JSON.stringify(query)` was insertion-ordered, so
    // `?b=2&a=1` was not a duplicate of `?a=1&b=2` here while `RouterLink`
    // called them the same target.
    return (
      from.path === to.path &&
      paramsIdentity(from.params) === paramsIdentity(to.params) &&
      queryIdentity(from.queryAll) === queryIdentity(to.queryAll) &&
      from.hash === to.hash
    );
  }

  /**
   * The URL the browser uses for a route location: what goes in the address bar
   * and in a link's `href`. Hash mode keeps the route in the fragment; otherwise
   * the router's `base` comes first. Matching and active links never use this:
   * they compare route locations, without the base.
   */
  private browserHref(location: string): string {
    if (this.options.mode === "hash") return `#${location}`;
    return location.startsWith("/") ? this.options.base + location : location;
  }

  private updateHistory(to: RouteContext, options: { replace?: boolean; state?: unknown }): void {
    // Written from `queryAll`, not `query`: rebuilding the URL from the
    // last-value-wins record dropped every earlier value of a repeated key, so
    // `?status=a&status=b` reached the address bar as `?status=b`.
    const search = serializeQuery(to.queryAll);
    const routeUrl = to.path + (search ? `?${search}` : "") + (to.hash ? `#${to.hash}` : "");
    // Hash mode keeps the document URL and carries the whole route in the
    // fragment, mirroring `getCurrentPath()`, which reads it back from
    // `location.hash`. Writing `base + path` here put the route in the pathname,
    // so after the first navigation the address bar and the router disagreed and
    // a reload resolved the wrong path. `pushState` does not fire `hashchange`,
    // so this cannot re-enter `handleLocationChange()`.
    const loc = (globalThis as { location?: Location }).location;
    const fullPath =
      (this.options.mode === "hash" && loc ? loc.pathname + loc.search : "") + this.browserHref(routeUrl);

    // No browser history to write to. Reached whenever the router runs outside
    // a browser: bare Node, an SSR request, or a hand-wired jsdom test harness
    // running a "history" or "hash" router. (A "memory" router, which
    // `createMemoryRouter` builds, never gets here: it keeps its own entries.)
    //
    // A bare `history` reference threw `ReferenceError: history is not defined`
    // and failed the navigation. The route itself still commits; only the
    // address-bar side effect is skipped. (NODE-001)
    //
    // Checked via `globalThis` rather than a bare `typeof history` so this is
    // unambiguous about which binding is being probed.
    const h = (globalThis as { history?: History }).history;
    if (!h) return;

    // With a `scrollBehavior`, the entry being left keeps its scroll position
    // and a pushed entry gets a scroll key of its own; a replaced entry keeps
    // its key. Without one, the state is written exactly as given. Omitted
    // state is `{}`; an explicit falsy one (`null`, `false`, `0`, `""`) is
    // kept as given and, not being a plain object, carries no scroll key.
    let state: unknown = options.state === undefined ? {} : options.state;
    if (this.tracksScroll()) {
      if (!options.replace) {
        this.saveScrollPosition();
        this.scrollEntryKey = this.nextScrollKey();
      }
      const keyed =
        this.scrollEntryKey === null || state === null ? null : this.withScrollKey(state, this.scrollEntryKey);
      if (keyed !== null) state = keyed;
      else if (!options.replace) this.scrollEntryKey = null;
    }

    if (options.replace) {
      h.replaceState(state, "", fullPath);
    } else {
      h.pushState(state, "", fullPath);
    }
  }

  /**
   * Take the configured `scrollBehavior` into account, if the runtime can
   * actually scroll. It is called, and its position applied, by `settleScroll()`:
   * now if the page is on screen, else once it has replaced the outgoing one.
   * The first navigation of the router replaces nothing: it is settled at the
   * commit, whether its page is loaded or not. A reader may already be scrolling
   * the server's markup of it, or the browser restoring a reload's position.
   *
   * This runs *after* the route has been committed, so an exception here does
   * not merely skip scrolling — it propagates out of `navigateInternal` and the
   * navigation is reported as `success: false` while the route state says it
   * succeeded. In a DOM-less runtime the bare `requestAnimationFrame` did
   * exactly that: a legal `scrollBehavior` option made every navigation report
   * failure under SSR and in memory-router-style tests. (MEM-001)
   *
   * Policy A, consistent with the history write in `updateHistory()` (NODE-001):
   * the route still commits, and only the browser-only side effect is skipped.
   *
   * Both primitives are probed, not just `window` — `requestAnimationFrame` and
   * `scrollTo` can be missing independently (jsdom without a rAF polyfill, a
   * partial DOM shim). `requestAnimationFrame` is invoked as a method on the
   * global object rather than through a detached reference, since browsers
   * reject a bare call with "Illegal invocation".
   */
  private handleScrollBehavior(to: RouteContext, from: RouteContext, savedPosition: ScrollPosition | null): void {
    if (!this.options.scrollBehavior) return;

    // ── Environment guard, BEFORE the user callback ───────────────────────
    // A `scrollBehavior` implementation is browser code by definition — it may
    // read `window.scrollY`, measure an element, or inspect `document`. Running
    // it in a runtime that cannot scroll gains nothing (its result would be
    // discarded) and gives it the chance to throw on a global that is not
    // there. Guarding only the framework's own use of these primitives, as the
    // first MEM-001 fix did, left the callback itself unprotected.
    //
    // Both primitives are probed because they can be missing independently: a
    // partial DOM shim, or jsdom without `pretendToBeVisual`.
    const g = globalThis as typeof globalThis & {
      requestAnimationFrame?: (cb: () => void) => unknown;
    };
    if (typeof g.requestAnimationFrame !== "function") return;
    if (typeof window === "undefined" || typeof window.scrollTo !== "function") return;

    this.endScroll();
    const pending: PendingScroll = { to, from, savedPosition, framed: false, reader: null, position: null };
    this.pendingScroll = pending;
    if (bootstrapRoutes.has(from)) this.runScroll(pending, false, false);
    else this.settleScroll();
  }

  /** The pending scroll is over: applied, dropped or replaced. */
  private endScroll(): void {
    this.pendingScroll?.reader?.stop();
    this.pendingScroll = null;
  }

  /**
   * @internal An outlet started a pass: until it calls `outletIdle()`, its part
   * of the current route is not on screen (see `settleScroll`). `shows` tells
   * whether it has the page of an earlier pass on screen.
   */
  outletBusy(anchor: Node, gate: PauseGate, shows: boolean): void {
    if (this.options.scrollBehavior == null) return;
    // A pass repeated without a navigation still replaces the same page.
    const replaces = this.busyOutlets.get(anchor)?.replaces ?? false;
    this.busyOutlets.set(anchor, { gate, shows, replaces });
  }

  /**
   * @internal The outlet's pass reached its outcome (or the outlet is gone). The
   * scroll is looked at a microtask later: the page's own nested outlets are in
   * place by then, a `destroyRouter()` tearing the outlets down is over, and it
   * is still before the page is painted.
   */
  outletIdle(anchor: Node): void {
    if (!this.busyOutlets.delete(anchor)) return;
    this.openingPath = null;
    if (this.pendingScroll !== null) queueMicrotask(() => this.settleScroll());
  }

  /**
   * Carry out the pending scroll once the outgoing page is off the screen: when
   * no outlet that replaces it is still loading.
   *
   * An outlet inside the page they show is not waited for: a new layout would
   * stand at the old page's position, and jump when its inner page arrives. The
   * scroll is made for the layout, in the frame that first paints it (an inner
   * page that is already loaded is in by then). If it cannot be right without
   * the inner page (see `needsInnerPage`), it is made once more when that is
   * there, unless the page was scrolled in the meantime (see `watchReader`).
   *
   * An outlet that is not in the document, or whose branch is paused (playing a
   * leave), is not part of what the reader is waiting for.
   */
  private settleScroll(inFrame = false): void {
    const pending = this.pendingScroll;
    if (pending === null || pending.position !== null) return;
    // Asked here too: the browser delivers the `scroll` event with the next
    // frame, and the inner page may have scrolled as it went in.
    if (pending.reader?.moved()) {
      this.endScroll();
      return;
    }
    let innerPage = false;
    for (const [anchor, { gate, replaces }] of this.busyOutlets) {
      if (!anchor.isConnected || gate.held()) continue;
      if (replaces) return;
      innerPage = true;
    }
    if (innerPage && !inFrame) {
      if (pending.framed) return;
      pending.framed = true;
      globalThis.requestAnimationFrame(() => {
        pending.framed = false;
        if (this.pendingScroll === pending) this.settleScroll(true);
      });
      return;
    }
    const partial = innerPage && needsInnerPage(pending);
    // Made for the layout already, and what it lacks is not there yet.
    if (partial && pending.reader) return;
    this.runScroll(pending, inFrame, partial);
  }

  /**
   * Call the `scrollBehavior` hook and apply its position: now if `inFrame`, else
   * in the next frame. A `partial` scroll stays pending, to be made again.
   */
  private runScroll(pending: PendingScroll, inFrame: boolean, partial: boolean): void {
    // ── Fallible post-commit side effect ──────────────────────────────────
    // Everything below runs AFTER `currentRouteSetter(to)`. The route and
    // history are already authoritative, so an exception escaping here would
    // propagate out of `navigateInternal()` and report `success: false` for a
    // navigation that demonstrably succeeded — router state and the reported
    // result would disagree. Scrolling correctness is not navigation
    // correctness: report the failure and leave the navigation alone.
    let position: ScrollPosition | null | undefined;
    try {
      position = this.options.scrollBehavior(pending.to, pending.from, pending.savedPosition);
    } catch (error) {
      if (typeof console !== "undefined") console.error("[router] scrollBehavior failed:", error);
      partial = false;
    }
    // The hook is application code: it may have navigated or destroyed the router.
    if (this.pendingScroll !== pending) return;

    const scroll = ({ x, y }: ScrollPosition): void => {
      // Isolated separately: this may run on a frame callback, outside the
      // navigation promise entirely, so an exception here has no catcher at
      // all — it would surface as an uncaught async error.
      try {
        window.scrollTo(x, y);
      } catch (error) {
        if (typeof console !== "undefined") console.error("[router] scroll failed:", error);
      }
    };

    if (partial) {
      if (position) scroll(position);
      pending.reader = watchReader(position || { x: window.scrollX, y: window.scrollY }, () => this.endScroll());
    } else if (!position) {
      this.endScroll();
    } else if (inFrame) {
      // Another frame would paint the page at the old position first.
      this.endScroll();
      scroll(position);
    } else {
      const { x, y } = position;
      pending.position = { x, y };
      globalThis.requestAnimationFrame(() => {
        // A newer navigation committed (or the router was destroyed) meanwhile.
        if (this.pendingScroll !== pending) return;
        const moved = pending.reader?.moved();
        this.endScroll();
        if (!moved) scroll({ x, y });
      });
    }
  }

  // Component loading
  /**
   * Resolve how this route's component will be produced, without instantiating
   * anything. Pair with {@link instantiateComponent} at the commit boundary.
   */
  async loadPlan(route: RouteDef, routePath: string): Promise<RoutePlan> {
    return prerenderWait(this.loader.loadPlan(route, routePath), `router:load ${route.path}`);
  }

  /**
   * Create exactly one real instance from an already-resolved plan. With a
   * `scope`, the factory runs in it (see `RouteScope`).
   *
   * When the scope belongs to an outlet whose branch is paused (playing a
   * leave it may still be taken back from), a lazy module that resolves does
   * not run its factory yet: the promise stays pending and continues once the
   * branch resumes. If the branch ends, or the outlet's pass was superseded
   * meanwhile, it rejects with a `DOMException` named `"AbortError"`. Genuine
   * loader and component failures reject with their own error, as before.
   */
  async instantiateComponent(
    plan: RoutePlan,
    route: RouteDef,
    routePath: string,
    scope?: RouteScope,
  ): Promise<Element> {
    return prerenderWait(this.loader.instantiate(plan, route, routePath, scope), `router:render ${route.path}`);
  }

  /** @internal Whether rendering `route` has to import a module first. */
  needsModule(route: RouteDef): boolean {
    return this.loader.needsModule(route);
  }

  /** Resolve a route's module/factory without creating any component instance. */
  async preloadPlan(route: RouteDef, routePath: string): Promise<void> {
    return this.loader.preloadPlan(route, routePath);
  }

  // Guards API
  beforeEach(guard: NavigationGuard): () => void {
    return this.guards.addBeforeEach(guard);
  }

  beforeResolve(guard: NavigationGuard): () => void {
    return this.guards.addBeforeResolve(guard);
  }

  afterEach(hook: (to: RouteContext, from: RouteContext) => void): () => void {
    return this.guards.addAfterEach(hook);
  }

  // Utility methods
  push(to: NavigationTarget): Promise<NavigationResult> {
    return this.navigate(to);
  }

  replace(to: NavigationTarget): Promise<NavigationResult> {
    return this.navigate(to, { replace: true });
  }

  /**
   * Move through history by `delta` entries. A memory router moves through its
   * own entries (running the guards, as any navigation does) and never touches
   * the global `history`; the other modes call `history.go()`, and the router
   * follows the resulting `popstate`. Without a global `history` (a server)
   * it does nothing.
   */
  go(delta: number): void {
    if (this.options.mode === "memory") this.memoryGo(delta);
    else (globalThis as { history?: History }).history?.go(delta);
  }

  /** Go back one entry; see {@link SibuRouter.go}. */
  back(): void {
    if (this.options.mode === "memory") this.memoryGo(-1);
    else (globalThis as { history?: History }).history?.back();
  }

  /** Go forward one entry; see {@link SibuRouter.go}. */
  forward(): void {
    if (this.options.mode === "memory") this.memoryGo(1);
    else (globalThis as { history?: History }).history?.forward();
  }

  // State getters
  get currentRoute(): RouteContext {
    return this.currentRouteGetter();
  }

  get isReady(): boolean {
    return this.isReadyGetter();
  }

  /**
   * @internal True once the initial navigation has settled (committed or
   * failed) on a router that is still live. `isReady` turns true before the
   * initial guards run, so it cannot tell that the outcome is in.
   */
  get initialNavigationSettled(): boolean {
    return this.initialSettled && !this.destroyed;
  }

  /** @internal Navigation generation — see `navEpoch`. Not a public API. */
  get navigationEpoch(): number {
    return this.navEpoch;
  }

  get isNavigating(): boolean {
    return this.navigator.isNavigating;
  }

  // Cleanup
  destroy(): void {
    this.destroyed = true;
    // Any async work holding an older epoch can never commit after teardown.
    this.navEpoch++;
    this.navigator.abort(ABORT_ROUTER_DESTROYED);
    for (const fn of this.cleanup) fn();
    this.cleanup = [];
    this.guards.clear();
    this.loader.clearCache();
    this.isReadySetter(false);
    this.headController?.dispose();
    this.headController = null;
    this.withdrawServerHead?.();
    this.withdrawServerHead = null;
    this.serverHeadRoute = null;
    this.scrollPositions.clear();
    this.endScroll();
    this.busyOutlets.clear();
    // Nothing is left to wait for. The waiting outlets are let go, not settled:
    // a router that replaces this one runs them again.
    endBootstrap(untracked(() => this.currentRouteGetter()));
    this.resolveReady();
  }

  // Cache management
  clearCache(): void {
    this.loader.clearCache();
  }

  clearErrorCache(): void {
    this.loader.clearErrors();
  }

  // Route management
  updateRoutes(routes: RouteDef[]): void {
    this.matcher.rebuild(normalizeRoutes(routes));
    this.clearCache();
  }

  /**
   * Add a route dynamically at runtime. The `{ path, lazy }` shorthand is
   * accepted here exactly as in `createRouter()`; `parentPath` is the full
   * path of the parent record to nest it under.
   */
  addRoute(route: RouteDef, parentPath?: string): void {
    this.matcher.addRoute(normalizeRoutes([route])[0], parentPath);
    this.clearCache();
  }

  /**
   * Remove a route by path.
   */
  removeRoute(path: string): void {
    this.matcher.removeRoute(path);
    this.clearCache();
  }

  /**
   * Get the reactive route getter for tracking.
   */
  get routeGetter(): () => RouteContext {
    return this.currentRouteGetter;
  }
}

// ============================================================================
// NAVIGATION FAILURE CLASS
// ============================================================================

class NavigationFailureError extends Error {
  type: NavigationFailure["type"];
  reason?: NavigationFailureReason;
  from: RouteContext;
  to: RouteContext;
  declare cause?: Error;

  constructor(
    type: NavigationFailure["type"],
    from: RouteContext,
    to: RouteContext,
    error?: Error,
    reason?: NavigationFailureReason,
  ) {
    super(`Navigation ${type}${reason ? ` (${reason})` : ""}: from ${from.path} to ${to.path}`);
    this.name = "NavigationFailureError";
    this.type = type;
    this.reason = reason;
    this.from = from;
    this.to = to;
    if (error) {
      this.cause = error;
    }
  }

  toFailure(): NavigationFailure {
    return {
      type: this.type,
      reason: this.reason,
      from: this.from,
      to: this.to,
      error: this.cause instanceof Error ? this.cause : undefined,
    };
  }
}

/** Map an aborted signal to the reason it was aborted for. */
function abortReasonOf(signal: AbortSignal): NavigationFailureReason {
  return signal.reason === ABORT_ROUTER_DESTROYED ? "router-destroyed" : "superseded";
}

// ============================================================================
// GLOBAL ROUTER INSTANCE (for compatibility)
// ============================================================================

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
const REQUEST_ROUTER = "router";
const _routerRef = {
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
const [routerRevision, setRouterRevision] = globalSingleton(Symbol.for("sibujs.router.revision.v1"), () => signal(0));

// ─── Waiting for an outlet anchor to be attached ────────────────────────────
//
// An outlet renders its content as SIBLINGS of its comment anchor, so it can
// only commit while the anchor has a parent. Built in place (`div([Route()])`)
// the anchor gets one synchronously. Built ahead of time and attached later —
// `const page = Route()` handed to `when(() => ready(), () => page)` — it has
// none when its pass resolves, and nothing used to re-run the pass once
// something attached it: the outlet stayed empty until the next navigation.

// Anchors still detached after the first check, each with the pass to re-run.
const awaitingParent = new Map<Node, () => void>();
let parentObserver: MutationObserver | null = null;

function stopParentObserverIfIdle(): void {
  if (parentObserver && awaitingParent.size === 0) {
    parentObserver.disconnect();
    parentObserver = null;
  }
}

/**
 * Run `run` once `anchor` has a parent, checked first a microtask from now —
 * the common case, an anchor its caller attaches right after creating it —
 * and then on every document mutation, through one shared observer that exists
 * only while some anchor is waiting. An anchor attached inside a detached
 * subtree is picked up when that subtree joins the document.
 *
 * @returns A cancel function.
 */
function whenAnchorAttached(anchor: Node, run: () => void): () => void {
  let cancelled = false;
  queueMicrotask(() => {
    if (cancelled) return;
    if (anchor.parentNode) {
      cancelled = true;
      run();
      return;
    }
    if (typeof MutationObserver === "undefined" || typeof document === "undefined") return;
    awaitingParent.set(anchor, () => {
      cancelled = true;
      run();
    });
    if (!parentObserver) {
      parentObserver = new MutationObserver(() => {
        for (const [node, cb] of awaitingParent) {
          if (!node.parentNode) continue;
          awaitingParent.delete(node);
          cb();
        }
        stopParentObserverIfIdle();
      });
      parentObserver.observe(document, { childList: true, subtree: true });
    }
  });
  return () => {
    if (cancelled) return;
    cancelled = true;
    awaitingParent.delete(anchor);
    stopParentObserverIfIdle();
  };
}

/**
 * Per-outlet handle onto {@link whenAnchorAttached}. `request()` is called by a
 * pass that could not commit only because the anchor was detached, and is
 * idempotent while a wait is pending; `cancel()` belongs in the outlet's
 * teardown. Must be created synchronously in the outlet factory, so the re-run
 * carries the owner scope the outlet was created in.
 */
function attachRetry(anchor: Node, rerun: () => void): { request: () => void; cancel: () => void } {
  const run = bindOwnerScope(rerun);
  let cancelWait: (() => void) | null = null;
  return {
    request: () => {
      if (cancelWait) return;
      cancelWait = whenAnchorAttached(anchor, () => {
        cancelWait = null;
        run();
      });
    },
    cancel: () => {
      cancelWait?.();
      cancelWait = null;
    },
  };
}

/**
 * Normalize a route tree so that any `{ lazy: () => import(...) }`
 * shorthand is converted to the canonical `{ component: lazy(...) }`
 * form used by the matcher. Runs recursively over `children`.
 */
function normalizeRoutes(routes: RouteDef[]): RouteDef[] {
  return routes.map((route) => {
    // Copy children first so we can rewrite them too
    const normalizedChildren =
      route.children && route.children.length > 0 ? normalizeRoutes(route.children as RouteDef[]) : route.children;

    if ("lazy" in route && typeof (route as LazyRoute).lazy === "function") {
      // Strip `lazy` and emit an AsyncRoute with `component: lazy(importFn)`
      const { lazy: importFn, ...rest } = route as LazyRoute;
      const asyncRoute: AsyncRoute = {
        ...(rest as RouteBase),
        component: lazy(importFn),
        children: normalizedChildren,
      };
      return asyncRoute;
    }

    // Preserve existing route, but replace children with the normalized list
    if (normalizedChildren !== route.children) {
      return { ...route, children: normalizedChildren } as RouteDef;
    }
    return route;
  });
}

/**
 * Create the global router and make it the one `route()`, `navigate()` and
 * `RouterLink` talk to. Any previously created router is destroyed first.
 *
 * @param routesOrOptions Either the route table, or the options object when
 * routes are supplied later via {@link setRoutes}.
 * @param options Router options when the first argument is the route table.
 * @returns The created router instance.
 */
export function createRouter(routesOrOptions: RouteDef[] | RouterOptions, options: RouterOptions = {}): SibuRouter {
  // Handle overload: createRouter(options) without routes array
  let routes: RouteDef[];
  if (Array.isArray(routesOrOptions)) {
    routes = normalizeRoutes(routesOrOptions);
  } else {
    options = routesOrOptions;
    routes = [];
  }

  // A memory router created inside a server request is that request's alone:
  // it neither replaces nor destroys the process-wide router, and concurrent
  // requests each see their own.
  const store = getRequestStore();
  if (options.mode === "memory" && store) {
    const slots = (store.slots ??= new Map());
    (slots.get(REQUEST_ROUTER) as SibuRouter | null | undefined)?.destroy();
    const router = new SibuRouter(routes, options);
    slots.set(REQUEST_ROUTER, router);
    return router;
  }

  if (_routerRef.current) {
    _routerRef.current.destroy();
  }

  _routerRef.current = new SibuRouter(routes, options);
  ensureRouterPagehide();
  setRouterRevision((n) => n + 1);
  return _routerRef.current;
}

/**
 * Set routes on the global router (replaces existing routes).
 */
export function setRoutes(routes: RouteDef[]): void {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  _routerRef.current.updateRoutes(normalizeRoutes(routes));
}

// ============================================================================
// ROUTE-INSTANCE SCOPE
// ============================================================================

const ROUTE_SCOPE: unique symbol = Symbol.for("sibujs.routeScope.v1");

/**
 * The route one mounted route instance was committed with.
 *
 * A navigation commits the router's route first; the outlet swaps the
 * component afterwards — a microtask later for a synchronous page, a whole
 * chunk download later for a lazy one. If route instances read the
 * router-global route, the outgoing page re-runs its effects against the
 * INCOMING route's params in that window, and its teardown sees them too.
 *
 * So each instance reads its own scope instead. Outlets create one per
 * instance, run the component factory in it (an owner scope, see
 * reactivity/track-core.ts, so every computation the page creates — now or
 * later, through its directives — inherits it), and then:
 *
 * - an instance the outlet KEEPS across a navigation (same record and instance
 *   key: a query/hash-only change, or a layout whose child changed) is handed
 *   the new route — it follows the navigation, as before;
 * - an instance being REPLACED is never updated: it keeps observing its own
 *   route until it is disposed, and its teardown runs in its scope;
 * - a KeepAlive view keeps its route while cached and gets the new route when
 *   it is shown again.
 *
 * Once the instance is disposed the scope is released: a computation that
 * outlived it (an app-lifetime derived that happened to be created while the
 * page rendered) is not the page's, and falls back to the router-global route.
 */
class RouteScope {
  /** Marks a scope of any copy of this module (see `activeRouteScope`). */
  readonly [ROUTE_SCOPE] = true;
  /** Creation scope the instance is built in (adopting hydration); see `adoptScope`. */
  adopt: AdoptScope | null = null;
  /**
   * The outlet's pause gate: while the branch holding the outlet is paused (it
   * began a leave and may still be taken back), a lazy module that resolves
   * does not get its factory invoked yet; instantiation waits for the branch
   * to resume, and is cancelled if it ends.
   */
  gate: PauseGate | null = null;
  /** Whether the outlet pass this instance is for is still the current one. */
  current: (() => boolean) | null = null;
  /** Called when the component turns out to be async: its element is still to come. */
  waiting: (() => void) | null = null;
  /**
   * The instance's structural owner, nested under the outlet's: its factory
   * runs as it, so what it creates is paused with the branch holding the
   * outlet, and ends (`lifecycleScope()` work included) with the instance.
   */
  owner: StructuralBinding | null = null;
  /** Which record of `route.matched` the instance renders. */
  depth = 0;
  private readonly get: () => RouteContext | null;
  private readonly set: (route: RouteContext | null) => void;
  private released = false;

  constructor(route: RouteContext) {
    const [get, set] = signal<RouteContext | null>(route);
    this.get = get;
    this.set = set;
  }

  /** The instance's route, or `null` once released. Reactive. */
  read(): RouteContext | null {
    return this.get();
  }

  /** Hand a kept instance the route of the navigation that kept it. */
  update(route: RouteContext): void {
    if (!this.released) this.set(route);
  }

  /**
   * Called when the instance is disposed. The switch to "no scope" is
   * published a microtask later, once the whole dispose has finished: a
   * teardown the instance registered after this one (an `onMount` effect, say)
   * may still be alive at this point, and must not re-run against the
   * router-global route on its way out.
   */
  release(): void {
    if (this.released) return;
    this.released = true;
    queueMicrotask(() => this.set(null));
  }
}

/**
 * Async work an outlet does on behalf of the branch holding it, gated on that
 * branch's lifecycle (see `captureFrozen`): `until()` resolves `true` once the
 * branch is active, `false` once it ended or the outlet was torn down
 * (`close`). Driven by the runtime's resume / end notifications — no polling.
 */
interface PauseGate {
  /** The branch is paused or ended: gated work must not run now. */
  held(): boolean;
  until(): Promise<boolean>;
  /** The error an instantiation cancelled by this gate rejects with. */
  cancellation(): DOMException;
  close(): void;
  /** Run `fn` as the branch's structural owner (see `HeldCheck.run`). */
  run<T>(fn: () => T): T;
  /** The branch's lifecycle. */
  frozen: HeldCheck;
  /** Whether `close()` was called. */
  closed(): boolean;
  /** Call `fn` on `close()`, unless the returned function was called first. */
  onClose(fn: () => void): () => void;
  /**
   * Call `fn` when the outlet's current pass is superseded (`next()`) or the
   * gate closes, unless the returned function was called first.
   */
  onNext(fn: () => void): () => void;
  /** A new pass started: what waits on the previous one is abandoned. */
  next(): void;
}

const NOOP = (): void => {};

/**
 * `openDisposerTransaction` that also ends as failed when the structural owner
 * it is opened under ends first: content still pending when its outlet or
 * boundary is torn down, or its route left, gives back what it registered at
 * once, not when (or if) it settles.
 */
function ownedTransaction<T>(build: () => T): [T, (ok: boolean) => void] {
  const owner = captureFrozen();
  const [made, end] = openDisposerTransaction(build);
  // Untracked: the owner may end inside a tracked run, and the rollback runs
  // teardowns, whose reads are no dependency of that run.
  const unwatch = owner.onEnd(() => untracked(() => end(false)));
  return [
    made,
    (ok) => {
      unwatch();
      end(ok);
    },
  ];
}

// The placeholder route a router holds until its initial location resolves.
// An outlet rendering nothing for it has not reached an outcome yet: the
// initial navigation re-runs it — unless that navigation (and every one after
// it) ends leaving the placeholder in place, see `SibuRouter.settleBootstrap`.
// Shared by duplicate copies of this module: the outlet may be another copy's.
const { bootstrapRoutes, bootstrapWaiters } = globalSingleton(Symbol.for("sibujs.router.bootstrap.v1"), () => ({
  bootstrapRoutes: new WeakSet<RouteContext>(),
  /** Outlet passes that rendered nothing for a placeholder route, until the router's navigations are over. */
  bootstrapWaiters: new WeakMap<RouteContext, Set<OutletWait>>(),
}));

/**
 * An outlet pass found nothing to render for `route`: a terminal empty
 * outcome, settled now — unless `route` is the placeholder a router holds
 * until its navigation completes. That is no outcome yet: the pass settles
 * once the router has no navigation in flight and the placeholder is still in
 * place (a guard cancelled the initial navigation). Never while a navigation is
 * pending: a newer one decides.
 *
 * Nothing happens for a pass that is no longer `current`: the cleanups of the
 * old page may have disposed the outlet or run it again.
 */
function settleEmpty(route: RouteContext, wait: OutletWait, current: boolean): void {
  if (!current) return;
  if (!bootstrapRoutes.has(route)) {
    wait.retry();
    return;
  }
  let waiting = bootstrapWaiters.get(route);
  if (waiting === undefined) bootstrapWaiters.set(route, (waiting = new Set()));
  wait.join(waiting);
}

/** `route` is a placeholder no longer. Returns the outlets that waited for that, taken off its list. */
function endBootstrap(route: RouteContext): OutletWait[] {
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
interface OutletWait {
  /** What the outlet does once the wait is over. */
  retry: () => void;
  /** The list it is on while it waits. */
  list: Set<OutletWait> | null;
  join(list: Set<OutletWait>): void;
  cancel(): void;
}

function outletWait(retry: () => void): OutletWait {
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

// Errors that cancel a gated instantiation, so outlets can tell them from a
// component failure by identity.
const cancellations = new WeakSet<object>();

function pauseGate(frozen: HeldCheck): PauseGate {
  let closed = false;
  const pending = new Set<() => void>();
  const passes = new Set<() => void>();
  // Untracked: what it runs is teardown (the abandoned instance's lifecycle
  // and what it registered), and the outlet's update calls it. A signal a
  // teardown reads is no dependency of the update; tracked, its change re-ran
  // the update and restarted the page that took over.
  const next = () =>
    untracked(() => {
      const abandoned = [...passes];
      passes.clear();
      for (const fn of abandoned) fn();
    });
  return {
    held: () => closed || frozen(),
    until: () => {
      if (closed) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const settle = (active: boolean) => {
          pending.delete(cancel);
          resolve(active && !closed);
        };
        let drop: () => void = NOOP;
        const cancel = () => {
          drop();
          settle(false);
        };
        pending.add(cancel);
        // Last: a branch that has already ended answers at once.
        drop = frozen.wait(
          () => settle(true),
          () => settle(false),
        );
      });
    },
    cancellation: () => {
      const error = new DOMException("Route instantiation cancelled: its branch was released", "AbortError");
      cancellations.add(error);
      return error;
    },
    close: () => {
      closed = true;
      for (const cancel of [...pending]) cancel();
      next();
    },
    run: frozen.run,
    frozen,
    closed: () => closed,
    onClose: (fn) => {
      pending.add(fn);
      return () => {
        pending.delete(fn);
      };
    },
    onNext: (fn) => {
      passes.add(fn);
      return () => {
        passes.delete(fn);
      };
    },
    next,
  };
}

/** The promise callbacks of one `unlessClosed()`, or `null` once it is over. */
interface Waiting<T> {
  to: { resolve: (value: T) => void; reject: (error: unknown) => void } | null;
}

/**
 * `work`, or the gate's cancellation as soon as the gate closes. A lazy module
 * is shared and may never load, so it must not hold an outlet that is gone.
 */
function unlessClosed<T>(work: Promise<T>, gate: PauseGate | null | undefined): Promise<T> {
  if (!gate) return work;
  if (gate.closed()) {
    // Starting the work may be what closed the gate. If it fails, nobody is left
    // to tell, but the failure must not be reported as unhandled.
    work.catch(NOOP);
    return Promise.reject(gate.cancellation());
  }
  return new Promise<T>((resolve, reject) => {
    const cell: Waiting<T> = { to: null };
    const untrack = gate.onClose(() => {
      cell.to = null;
      reject(gate.cancellation());
    });
    cell.to = {
      resolve: (value) => {
        untrack();
        resolve(value);
      },
      reject: (error) => {
        untrack();
        reject(error);
      },
    };
    passOn(work, cell);
  });
}

/** On its own, so that all `work` keeps is `cell`. */
function passOn<T>(work: Promise<T>, cell: Waiting<T>): void {
  work.then(
    (value) => cell.to?.resolve(value),
    (error) => cell.to?.reject(error),
  );
}

/**
 * Run `fn` once the branch is active, never if it ends. Every resume
 * notification is checked again when it arrives: the branch may have paused
 * again in between, and then the wait goes on.
 */
function whenActive(gate: PauseGate, fn: () => unknown): void {
  if (!gate.held()) fn();
  else
    void gate.until().then((active) => {
      if (active) whenActive(gate, fn);
    });
}

/**
 * `commitWhenActive` (see core/rendering/heldCommit.ts) for an outlet's pass:
 * the result is inserted once the branch is active, the pass still `owned`,
 * the result caught up and the outgoing content torn down — everything
 * checked again after each step that runs application code. The gate closing
 * (the outlet torn down) discards it at any point before the insertion.
 * Resolves once it was inserted or discarded; rejects with what `insert` or
 * `discard` threw.
 *
 * A resume (or end) notification is looked at one microtask after it is
 * delivered, as every other continuation of an outlet's pass is (they await
 * `gate.until()`): work queued in the turn the branch resumed — pausing it
 * again, say — is seen by then.
 */
function commitPass(gate: PauseGate, c: Omit<HeldCommit, "held" | "owned"> & { owned: () => boolean }): Promise<void> {
  const frozen = gate.frozen;
  const held: HeldCommit["held"] = {
    state: frozen.state,
    wait: (onActive, onEnd) => {
      let live = true;
      const later = (fn: () => void) => () => {
        void Promise.resolve().then(() => {
          if (live) fn();
        });
      };
      const drop = frozen.wait(later(onActive), later(onEnd));
      return () => {
        live = false;
        drop();
      };
    },
  };
  return new Promise<void>((resolve, reject) => {
    const slot: CommitSlot = { cancel: NOOP };
    const untrack = gate.onClose(() => slot.cancel());
    const settle = (fn: () => void) => () => {
      untrack();
      try {
        fn();
        resolve();
      } catch (error) {
        reject(error);
      }
    };
    commitWhenActive(slot, {
      held,
      node: c.node,
      owned: () => !gate.closed() && c.owned(),
      teardown: c.teardown,
      insert: settle(c.insert),
      discard: settle(c.discard),
    });
  });
}

/** The route scope of whichever route instance owns the running code, if any. */
function activeRouteScope(): RouteScope | null {
  const scope = getOwnerScope();
  // By mark, not `instanceof`: a duplicate copy of this module has its own class.
  return typeof scope === "object" && scope !== null && ROUTE_SCOPE in scope ? (scope as RouteScope) : null;
}

/**
 * The route as the caller should see it: its route instance's committed route
 * when it runs inside one, otherwise the router's current route.
 */
function scopedRoute(router: SibuRouter): RouteContext {
  const scope = activeRouteScope();
  if (scope) {
    const committed = scope.read();
    if (committed !== null) return committed;
  }
  return router.currentRoute;
}

// What an outlet's level is read from (see `outletDepth`). Shared by duplicate
// copies of this module, as the router is: an outlet of one copy may sit in an
// instance that an outlet of another copy rendered, and must know its level.
const { instanceScopes, building, outletLevels } = globalSingleton(Symbol.for("sibujs.router.instances.v1"), () => ({
  /** Scope of every mounted route instance, by the instance's root node. */
  instanceScopes: new WeakMap<Node, RouteScope>(),
  /** Per router: how many instances are being built, and the outlets waiting for one of them. */
  building: new WeakMap<SibuRouter, { count: number; adopting: number; waiting: Set<OutletWait> }>(),
  /** The level of each outlet that has been placed, by its anchor. */
  outletLevels: new WeakMap<Node, number>(),
}));

/**
 * Create one route instance for `route`, inside a fresh scope, and bind the
 * scope's lifetime to the node: disposing the node releases it — after every
 * teardown the node owns has run, so the teardown still reads the instance's
 * own route.
 */
async function instantiateScoped(
  router: SibuRouter,
  plan: RoutePlan,
  routeDef: RouteDef,
  routePath: string,
  route: RouteContext,
  adopt: AdoptScope | null = null,
  gate: PauseGate | null = null,
  current: (() => boolean) | null = null,
  depth = 0,
  waiting: (() => void) | null = null,
): Promise<Element> {
  const scope = new RouteScope(route);
  scope.depth = depth;
  scope.adopt = adopt;
  scope.gate = gate;
  scope.current = current;
  scope.waiting = waiting;
  // The instance's lifecycle: created now, under the outlet's structural
  // owner (re-entered explicitly — this runs after an `await`), and ended
  // with the instance, not with whatever shell encloses the outlet.
  const owner = gate ? gate.run(() => structuralBinding(NOOP)) : structuralBinding(NOOP);
  scope.owner = owner;
  let builds = building.get(router);
  if (builds === undefined) building.set(router, (builds = { count: 0, adopting: 0, waiting: new Set() }));
  builds.count++;
  if (adopt) builds.adopting++;
  // Abandoned with the pass it is for: a newer pass or the outlet's teardown
  // ends the lifecycle of an instance still being built, and with it what the
  // instance registered so far, without waiting for it to settle.
  const abandon = gate?.onNext(() => owner.stop());
  let node: Element;
  try {
    node = await router.instantiateComponent(plan, routeDef, routePath, scope);
    if (node) {
      instanceScopes.set(node, scope);
      registerDisposer(node, () => {
        owner.stop();
        scope.release();
      });
    } else owner.stop();
  } catch (error) {
    owner.stop();
    throw error;
  } finally {
    abandon?.();
    builds.count--;
    if (adopt) builds.adopting--;
    for (const wait of [...builds.waiting]) {
      // An earlier retry may have disposed this outlet or re-run it.
      if (wait.list !== builds.waiting) continue;
      wait.cancel();
      wait.retry();
    }
  }
  return node;
}

/**
 * The first matched record an outlet may render: the one below the route
 * instance the outlet is in, or `top` when it is in none.
 *
 * An outlet built after an `await` in an async component has no owner scope, so
 * it looks for the instance around its anchor instead. While an instance is
 * still being built that may be the one the outlet is in, so the answer is
 * `null` and `wait` retries once it is done. Guessing there could render the same
 * layout inside itself without end. An outlet that is already in the document is
 * in no unfinished instance, unless that instance adopts server markup.
 */
function outletDepth(
  router: SibuRouter,
  scope: RouteScope | null,
  anchor: Node,
  top: number,
  wait: OutletWait,
): number | null {
  let level = outletLevels.get(anchor);
  if (level !== undefined) return level;
  for (let n = anchor.parentNode; scope === null && n !== null; n = n.parentNode) scope = instanceScopes.get(n) ?? null;
  if (scope === null) {
    const builds = building.get(router);
    if (builds && (anchor.isConnected ? builds.adopting : builds.count) > 0) {
      wait.join(builds.waiting);
      return null;
    }
  }
  level = scope === null ? top : scope.depth + 1;
  // Fixed once the outlet is placed: a slow page it builds itself must not make
  // its next pass wait.
  if (anchor.parentNode !== null) outletLevels.set(anchor, level);
  return level;
}

/**
 * The index of the record an outlet renders, from `depth` down, or -1. Records
 * without a component of their own (a redirect with children) are passed over.
 */
function renderedIndex(matched: readonly RouteDef[], depth: number): number {
  for (let i = depth; i < matched.length; i++) if ("component" in matched[i]) return i;
  return -1;
}

/** Forward a kept instance the route of the navigation that kept it. */
function updateInstanceRoute(node: Node | null, route: RouteContext): void {
  if (node) instanceScopes.get(node)?.update(route);
}

/**
 * `dispose()` for a node an outlet owns: a route instance is torn down in its
 * own scope, so a teardown reading `route()` sees the route it was created for.
 */
function disposeOwned(node: Node): void {
  const scope = instanceScopes.get(node);
  if (scope) runWithOwnerScope(scope, () => dispose(node));
  else dispose(node);
}

// ============================================================================
// COMPATIBILITY API (uses global router instance)
// ============================================================================

/**
 * Read the current route as a plain snapshot.
 *
 * Reading it once in a route component's setup is safe: when a navigation
 * changes that route's own params, the outlet mounts a fresh instance (see
 * `RouteBase.key`). Inside a getter — `() => route().params.id` — the read is
 * reactive, which is what a long-lived layout or a constant-`key` route needs.
 *
 * Inside a route instance (anything its component creates, and any effect,
 * derived or binding created from there) this is the route THAT INSTANCE was
 * committed with. An instance the outlet keeps across a navigation follows it;
 * an instance being replaced keeps its own route until it is disposed, so its
 * effects and teardown never observe the next page's params. Everywhere else
 * it is the router's current route.
 *
 * @returns The active {@link RouteContext} (path, params, query, hash).
 * @throws If no router has been created yet.
 */
export function route(): RouteContext {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  return scopedRoute(_routerRef.current);
}

/**
 * Handle onto the global router's navigation surface.
 *
 * @returns An object exposing the current route plus `push`, `replace`, `go`,
 * `back`, `forward` and the three guard registrars.
 * @throws If no router has been created yet.
 */
export function router() {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");

  return {
    currentRoute: scopedRoute(_routerRef.current),
    isReady: _routerRef.current.isReady,
    isNavigating: _routerRef.current.isNavigating,
    push: (to: NavigationTarget) => _routerRef.current?.push(to),
    replace: (to: NavigationTarget) => _routerRef.current?.replace(to),
    go: (delta: number) => _routerRef.current?.go(delta),
    back: () => _routerRef.current?.back(),
    forward: () => _routerRef.current?.forward(),
    beforeEach: (guard: NavigationGuard) => _routerRef.current?.beforeEach(guard),
    beforeResolve: (guard: NavigationGuard) => _routerRef.current?.beforeResolve(guard),
    afterEach: (hook: (to: RouteContext, from: RouteContext) => void) => _routerRef.current?.afterEach(hook),
  };
}

/**
 * Resolves once the router has resolved the page's initial location AND loaded
 * the components that location matched (lazy route chunks included).
 *
 * Await it before `hydrate()` on a pre-rendered page: the client tree is then
 * built with every route component already loaded, so the outlet renders in
 * the same task and the swap from pre-rendered markup shows no empty frame.
 * Also resolves if the initial navigation fails or the router is destroyed.
 *
 * @returns A promise that never rejects.
 * @throws If no router has been created yet.
 *
 * @example
 * ```ts
 * createRouter(routes, { mode: "history" });
 * await routerReady();
 * hydrate(App, document.getElementById("app")!);
 * ```
 */
export function routerReady(): Promise<void> {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  return _routerRef.current.whenReady();
}

/**
 * Navigate to a target, running every registered guard.
 *
 * @param to Path string or location descriptor.
 * @param options `replace` swaps the current history entry instead of pushing;
 * `state` is stored on the history entry.
 * @returns A promise for the {@link NavigationResult} — resolved even when a
 * guard cancels, so the outcome must be inspected rather than assumed.
 * @throws If no router has been created yet.
 */
export function navigate(
  to: NavigationTarget,
  options?: { replace?: boolean; state?: unknown },
): Promise<NavigationResult> {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  return _routerRef.current.navigate(to, options);
}

/**
 * Navigate by pushing a new history entry.
 *
 * @param to Path string or location descriptor.
 * @returns A promise for the {@link NavigationResult}.
 */
export function push(to: NavigationTarget): Promise<NavigationResult> {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  return _routerRef.current.push(to);
}

/**
 * Navigate by replacing the current history entry.
 *
 * @param to Path string or location descriptor.
 * @returns A promise for the {@link NavigationResult}.
 */
export function replace(to: NavigationTarget): Promise<NavigationResult> {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  return _routerRef.current.replace(to);
}

/**
 * Move through history by a relative offset, as `history.go` does. A memory
 * router moves through its own entries instead (with the usual guards) and
 * never touches the global `history`.
 *
 * @param delta Number of entries to move; negative goes back.
 * @returns Nothing — history moves asynchronously, so nothing is awaited here.
 */
export function go(delta: number): void {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  _routerRef.current.go(delta);
}

/** Go back one history entry. Equivalent to `go(-1)`. */
export function back(): void {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  _routerRef.current.back();
}

/** Go forward one history entry. Equivalent to `go(1)`. */
export function forward(): void {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  _routerRef.current.forward();
}

/**
 * Register a guard that runs before every navigation is confirmed.
 *
 * @param guard Called with the target and current routes; return `false` to
 * cancel, or a target to redirect.
 * @returns An unregister function.
 */
export function beforeEach(guard: NavigationGuard): () => void {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  return _routerRef.current.beforeEach(guard);
}

/**
 * Register a guard that runs after `beforeEach` and after async components have
 * resolved, but before the route commits.
 *
 * @param guard Called with the target and current routes.
 * @returns An unregister function.
 */
export function beforeResolve(guard: NavigationGuard): () => void {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  return _routerRef.current.beforeResolve(guard);
}

/**
 * Register a hook that runs after every confirmed navigation. It cannot cancel
 * or redirect — by the time it runs the route has already committed.
 *
 * @param hook Called with the new and previous routes.
 * @returns An unregister function.
 */
export function afterEach(hook: (to: RouteContext, from: RouteContext) => void): () => void {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  return _routerRef.current.afterEach(hook);
}

// ============================================================================
// ROUTE COMPONENT
// ============================================================================

// Per-record param names, derived once from the record's own path pattern.
const ownParamNamesCache = new WeakMap<RouteDef, readonly string[]>();

/**
 * The param names a route record declares in its *own* path segment (and its
 * aliases) — not those inherited from ancestors. The matcher only exposes the
 * merged params of the whole chain, so attribution per record is recovered
 * from each record's pattern, using the same `:name` / `:name?` / `:name*` /
 * `*` grammar as `compileRoutePattern`. A named rest param (`:path*`) is a
 * declared param like any other and stays in the key.
 */
function ownParamNames(record: RouteDef): readonly string[] {
  const cached = ownParamNamesCache.get(record);
  if (cached) return cached;
  const aliases = record.alias == null ? [] : Array.isArray(record.alias) ? record.alias : [record.alias];
  const names = new Set<string>();
  for (const pattern of [record.path, ...aliases]) {
    // Read with a leading slash: a nested record may be written without one
    // (`":id"` under `/users`), and it declares the param all the same.
    for (const m of `/${pattern}`.matchAll(/\/:([^/]+)/g)) {
      names.add(m[1].endsWith("?") || m[1].endsWith("*") ? m[1].slice(0, -1) : m[1]);
    }
    // A `*` tail (`pathMatch`) is deliberately NOT part of the default key. A
    // catch-all is a viewer over an open-ended path space (a docs tree, a 404
    // page), and keying on it disposed that viewer on every navigation, losing
    // its scroll and expanded state. Such routes read `pathMatch` reactively;
    // `key: (r) => r.params.pathMatch` opts into a remount per path.
  }
  const result = [...names];
  ownParamNamesCache.set(record, result);
  return result;
}

/**
 * Instance identity for the component an outlet mounts for `owner`.
 *
 * `records` are the matched records whose params belong to this outlet level
 * (the top-level record for `Route()`, every record below it for `Outlet()`).
 * A custom `owner.key` wins; otherwise the key is those records' own params,
 * so a query- or hash-only navigation never changes it. Evaluated untracked:
 * the outlet already re-runs on every committed navigation, and a key reading
 * some unrelated signal must not turn that signal into a remount trigger.
 */
function instanceKey(owner: RouteDef, records: readonly RouteDef[], route: RouteContext): string {
  const custom = owner.key;
  if (custom) return untracked(() => String(custom(route)));
  const parts: (string | null)[] = [];
  for (const record of records) {
    for (const name of ownParamNames(record)) parts.push(name, route.params[name] ?? null);
  }
  return JSON.stringify(parts);
}

/**
 * `beginLoading()` for an outlet, which also tells the router while a pass is on
 * its way to an outcome: `start()` at the beginning of each pass, `done()` once
 * its page (or what stands for it) is in place, `cancel()` when nothing will be.
 */
function outletProgress(anchor: Node, gate: PauseGate) {
  const first = beginLoading(anchor);
  let router: SibuRouter | null = null;
  const end = (): void => {
    const told = router;
    router = null;
    told?.outletIdle?.(anchor);
  };
  return {
    /** `shows`: the page of an earlier pass is on screen. */
    start: (next: SibuRouter, shows: boolean): void => {
      if (router !== next) end();
      router = next;
      // Optional, as below: the router may be of an older copy (see `_routerRef`).
      next.outletBusy?.(anchor, gate, shows);
    },
    done: (): void => {
      first.done();
      end();
    },
    cancel: (): void => {
      first.cancel();
      end();
    },
  };
}

/** Milliseconds `Route()` waits for a page before it shows a loading view. */
const LOADING_DELAY = 200;

/**
 * The default loading view. Unstyled, and in the document flow: the framework
 * ships no visual styles, and an inline `position` would win over the rules
 * applications write for these class names.
 */
function defaultLoadingView(): Element {
  const view = document.createElement("div");
  view.className = "route-loading";
  view.setAttribute("role", "status");
  view.setAttribute("aria-label", "Loading route");

  const spinner = document.createElement("div");
  spinner.className = "route-loading-spinner";
  spinner.setAttribute("aria-hidden", "true");

  const text = document.createElement("span");
  text.textContent = "Loading...";
  text.className = "route-loading-text";

  view.appendChild(spinner);
  view.appendChild(text);
  return view;
}

/** An outlet's loading view (see `RouterOptions.loading`). */
interface LoadingView {
  /** The pass waits for its page: show the view, once the delay has passed. Once per wait. */
  start(options: RouterOptions["loading"]): void;
  /** The wait is over: the view is disposed and removed, or never shown. Runs application code. */
  stop(): void;
  /** The view on screen, if any. */
  node(): Node | null;
}

function loadingView(anchor: Node, gate: PauseGate): LoadingView {
  let node: Node | null = null;
  let owner: StructuralBinding | null = null;
  // The wait in progress. Compared by identity, so a timer or a `render()` that
  // outlived its wait knows.
  let wait: { timer?: ReturnType<typeof setTimeout> } | null = null;

  // In the outlet's owner scope: a delayed view is built from a timer.
  const show = bindOwnerScope((current: object, render: () => Element): void => {
    if (wait !== current || !anchor.parentNode) return;
    // The view's own lifecycle, nested under the branch holding the outlet, as
    // the fallback of a `Suspense` is; `stop()` ends it.
    const lifecycle = gate.run(() => structuralBinding(NOOP));
    owner = lifecycle;
    let view: Element | null = null;
    try {
      // Untracked: the outlet's pass may be the caller, and what the view reads
      // is no dependency of it.
      const [built, end] = untracked(() => lifecycle.run(() => openDisposerTransaction(render)));
      const valid = (built as Node | null)?.nodeType === 1;
      end(valid);
      if (!valid) throw new TypeError("`loading.render` must return an Element");
      view = built;
    } catch (error) {
      console.error("[Route] Loading view failed:", error);
    }
    // `render()` is application code: it may have ended the wait.
    const parent = wait === current ? anchor.parentNode : null;
    if (view === null || !parent) {
      if (view) dispose(view);
      if (owner === lifecycle) owner = null;
      lifecycle.stop();
      return;
    }
    // Recorded before the insertion, as a page is.
    node = view;
    parent.insertBefore(view, anchor.nextSibling);
  });

  return {
    start: (options) => {
      // Adopting server markup: the server's rendered route stays on screen
      // while its chunk loads, instead of a loading view beside it.
      if (wait !== null || options === false || isHydrating()) return;
      const current: { timer?: ReturnType<typeof setTimeout> } = {};
      wait = current;
      const render = options?.render ?? defaultLoadingView;
      // A server render has no later: what is not there when it is serialized
      // is not in the markup.
      const delay = isServer() ? 0 : (options?.delay ?? LOADING_DELAY);
      // A branch paused when the delay ends keeps what it shows.
      if (delay > 0) current.timer = setTimeout(() => whenActive(gate, () => show(current, render)), delay);
      else show(current, render);
    },
    stop: () => {
      clearTimeout(wait?.timer);
      wait = null;
      const view = node;
      const lifecycle = owner;
      node = null;
      owner = null;
      if (view === null && lifecycle === null) return;
      untracked(() => {
        if (view) {
          dispose(view);
          view.parentNode?.removeChild(view);
        }
        lifecycle?.stop();
      });
    },
    node: () => node,
  };
}

/**
 * The route outlet: renders whichever component matches the current route, and
 * swaps it when the top-level matched record or its instance key changes. By
 * default the key is that record's own path params, so `/records/1` →
 * `/records/2` mounts a fresh instance while a query- or hash-only change keeps
 * the current one (see `RouteBase.key`).
 *
 * @returns A Comment anchor that manages the matched component. Like every
 * factory here it hands back a live node the caller can insert directly.
 *
 * TRAP — a navigation REBUILDS the outlet's subtree, so focus and selection
 * inside the outgoing route are discarded. The runtime restores focus when the
 * incoming route contains an element with the same `id`, `name` or
 * `data-focus-key`, and warns in dev when it cannot.
 */
export function Route(): Node {
  const anchor = document.createComment("route-outlet");
  const adoptScope = captureScope();
  // Captured while the outlet is created, in its structural context: whether
  // the branch holding it has since frozen (begun its leave). Every async
  // continuation re-checks it before running a component factory or
  // committing, and leaves the outgoing content as it is when it has.
  const frozen = captureFrozen();
  const gate = pauseGate(frozen);
  let currentNode: Node | null = null;
  let errorNode: Node | null = null;
  const loading = loadingView(anchor, gate);
  // Monotonic navigation sequence. Every update() invocation claims the next
  // number; after an `await`, a resolution only commits if it is still the
  // latest. This replaces the old `isUpdating` / `pendingUpdate` flags, which
  // could (a) wedge `isUpdating === true` forever if a load was superseded
  // mid-flight and (b) insert STALE route content because the
  // `route.path === currentPath` guard compared shared mutable state. With a
  // per-invocation token, superseded loads are simply dropped — "latest wins".
  let navSeq = 0;
  let currentTopRoute: RouteDef | null = null;
  // Instance key (see `RouteBase.key`) of the mounted top-level component. A
  // navigation that keeps the same record but changes this key remounts it.
  let currentKey: string | null = null;
  // Declared before `update` so an in-flight pass can consult it. A component
  // load that resolves after teardown must lose ownership permanently,
  // including the right to run user component code. (OUT-003)
  let routeTorn = false;
  // The initial content is pending until the CURRENT pass commits its page,
  // its error view or a terminal empty outcome — never when a pass merely
  // returns (superseded, detached and waiting to be attached, cancelled) — or
  // until teardown. Later navigations never make it pending again.
  const loaded = outletProgress(anchor, gate);
  // Settles a pass that has nothing to show (see `settleEmpty`).
  const empty = outletWait(() => loaded.done());

  /**
   * The parent this `seq` may still commit into, or `null` if it has lost
   * ownership — outlet torn down, superseded, or the anchor detached. Read
   * fresh at every check: a parent captured before user code ran is not
   * evidence that the outlet is still mounted now.
   */
  const commitTarget = (seq: number): (Node & ParentNode) | null =>
    routeTorn || seq !== navSeq ? null : anchor.parentNode;

  /**
   * A pass that lost its commit target ONLY because the anchor is detached —
   * still the latest, outlet still alive — re-runs once the anchor is attached.
   */
  const retryIfDetached = (seq: number) => {
    if (!routeTorn && seq === navSeq && !anchor.parentNode) attachWait.request();
  };

  /** Lifecycle-safe discard of a node this pass built but may not commit. */
  const release = (node: Node | null) => {
    if (!node) return;
    disposeOwned(node);
    node.parentNode?.removeChild(node);
  };

  /** Whether there is anything to take off the screen before a new view goes in. */
  const occupied = () => currentNode !== null || loading.node() !== null || errorNode !== null;

  const cleanupNodes = () => {
    loading.stop();
    [currentNode, errorNode].forEach((node) => {
      if (!node) return;
      // Run reactive disposers attached during route render BEFORE detaching.
      // Without dispose(), every effect/binding/listener inside the route
      // subtree leaks across navigations.
      disposeOwned(node);
      if (node.parentNode) {
        node.parentNode.removeChild(node);
      }
    });
    currentNode = null;
    errorNode = null;
  };

  /**
   * Show `seq`'s failure in place of the outgoing views. Their teardown is
   * application code: ownership is checked again after it, and the parent
   * re-read (see `commitPass`). A view that lost its parent meanwhile is
   * held for the next attach, as `fail` does.
   */
  const showError = (seq: number, error: Error, routeDef?: RouteDef) => {
    if (!anchor.parentNode) return;
    const view = errorView(error, routeDef);
    void commitPass(gate, {
      node: view,
      owned: () => !routeTorn && seq === navSeq,
      discard: () => dispose(view),
      teardown: () => {
        if (!anchor.parentNode || !occupied()) return false;
        cleanupNodes();
        return true;
      },
      insert: () => {
        const parent = anchor.parentNode;
        if (!parent) {
          dispose(view);
          unshownFailure = { seq, error, routeDef };
          attachWait.request();
          return;
        }
        // Recorded before the insertion, as a page is (see `update`).
        errorNode = view;
        try {
          parent.insertBefore(view, anchor.nextSibling);
        } catch (err) {
          if (errorNode === view) errorNode = null;
          release(view);
          throw err;
        }
        // The error view is the outcome that stands for the content.
        if (!routeTorn && seq === navSeq) loaded.done();
      },
    }).catch((err) => console.error("[Route] Error view failed:", err));
  };

  /** The error view for a failed pass. Builds DOM only: no application code runs. */
  const errorView = (error: Error, routeDef?: RouteDef): HTMLElement => {
    const errorNode = document.createElement("div");
    errorNode.className = "route-error";
    errorNode.setAttribute("role", "alert");
    errorNode.setAttribute("aria-live", "assertive");

    // Attach component source info so the app layer can display it: best-effort
    // extraction of an import path from the function's source, e.g.
    // import("./pages/Features.ts").
    //
    // A *diagnostic hint* only: reading source text here decides what an error
    // node displays and nothing else. It never grants permission to execute a
    // component, and never decides what a pass does. Preload authority
    // comes solely from the `lazy()` brand; see `isDeferredModule`. (LOAD-004)
    if (routeDef && "component" in routeDef) {
      const src = routeDef.component.toString();
      const importMatch = src.match(/import\(["']([^"']+)["']\)/);
      if (importMatch) {
        errorNode.setAttribute("data-component-source", importMatch[1]);
      }
      if (routeDef.component.name) {
        errorNode.setAttribute("data-component-name", routeDef.component.name);
      }
    }

    // Stash the original error so the app layer can access the real
    // stack trace and cause chain (DOM only carries text otherwise).
    (errorNode as HTMLElement & { __routeError?: Error }).__routeError = error;

    // SECURITY FIX: Use textContent instead of innerHTML to prevent XSS
    const title = document.createElement("h3");
    title.textContent = "Route Error";
    title.className = "route-error-title";

    const message = document.createElement("p");
    message.textContent = error.message || "Failed to load route component";
    message.className = "route-error-message";

    const retryButton = document.createElement("button");
    retryButton.textContent = "Retry";
    retryButton.className = "route-error-retry";
    retryButton.type = "button";
    const onRetryClick = () => {
      if (_routerRef.current) {
        _routerRef.current.clearErrorCache();
        update();
      }
    };
    retryButton.addEventListener("click", onRetryClick);
    // Pair the listener with a disposer so replacing the error node via
    // cleanupNodes() -> dispose() actually releases the closure capturing
    // _routerRef.current/update.
    registerDisposer(retryButton, () => retryButton.removeEventListener("click", onRetryClick));

    errorNode.appendChild(title);
    errorNode.appendChild(message);
    errorNode.appendChild(retryButton);
    return errorNode;
  };

  const update = async () => {
    // Tracked, so an outlet built before `createRouter()` renders once it runs.
    routerRevision();
    const router = _routerRef.current;
    if (routeTorn || !router) return;
    empty.cancel();

    // Claim the latest navigation slot. Any update still in flight for an
    // earlier slot becomes stale and must not mutate the DOM when it resolves.
    const seq = ++navSeq;
    // A pass still building the previous instance is abandoned now. Its
    // teardown is application code: it may tear this outlet down, start a
    // newer pass or destroy the router, and then this pass is over.
    // The loading view of the pass before this one goes too: this pass may have
    // nothing to wait for (the reader is back on the page still on screen).
    gate.next();
    loading.stop();
    if (routeTorn || seq !== navSeq || _routerRef.current !== router) return;
    loaded.start(router, occupied());
    // The route as this outlet's owner sees it: the router's route for a
    // top-level outlet, the enclosing instance's route for a nested one.
    const route = scopedRoute(_routerRef.current);

    try {
      const match = _routerRef.current["matcher"].match(route.path);

      if (!match) {
        currentTopRoute = null;
        currentKey = null;
        cleanupNodes();
        // A terminal empty outcome: nothing will render.
        settleEmpty(route, empty, !routeTorn && seq === navSeq);
        return;
      }

      // For nested routes, render the top-level parent (which uses Outlet for children).
      // For flat routes, matched[0] is the route itself.
      const routeDef = match.matched[0] || match.route;

      // Skip re-render if the same top-level instance still applies: same
      // record and same instance key. The key covers only this record's own
      // params, so a child-only param change is left to the child's Outlet and
      // a query/hash-only change never remounts.
      const key = instanceKey(routeDef, [routeDef], route);
      if (routeDef === currentTopRoute && key === currentKey && currentNode) {
        // Kept across this navigation: the instance follows it.
        updateInstanceRoute(currentNode, route);
        loaded.done();
        return;
      }

      // Handle redirect routes (should be handled by router, but safety check)
      if ("redirect" in routeDef) {
        const redirectPath = typeof routeDef.redirect === "function" ? routeDef.redirect(route) : routeDef.redirect;

        queueMicrotask(() => {
          _routerRef.current?.navigate(redirectPath).catch((err) => {
            if (typeof console !== "undefined") console.error("[router] redirect failed:", err);
          });
        });
        return;
      }

      // Handle component routes
      if ("component" in routeDef) {
        try {
          // Only for what has to be waited for: a module not imported yet, known
          // before it is asked for, or a component that returned a promise,
          // known when it does (`waiting` below). Never guessed from source text.
          const waiting = () => {
            if (commitTarget(seq)) loading.start(router["options"].loading);
          };
          if (router.needsModule?.(routeDef)) waiting();

          // Resolve *how* to build the component. This never invokes a user
          // component factory — loading and instantiating are separate
          // operations. (LOAD-001)
          const plan = await _routerRef.current.loadPlan(routeDef, route.path);

          // Its branch is paused (playing a leave): no factory runs, and the
          // current page or loading view stays. The pass resumes if the branch
          // is taken back — revalidated below, so a navigation made meanwhile
          // (whose pass re-runs on the resume) supersedes it — and ends here
          // if the branch is released. Re-checked after every notification.
          while (gate.held()) if (!(await gate.until())) return;

          // A newer navigation superseded us while loading, or the outlet was
          // disposed — drop this result. The newer update() owns the DOM and
          // will (or already did) render. Checked *before* instantiation so
          // stale work never invokes user code at all. (OUT-003)
          if (!commitTarget(seq)) {
            retryIfDetached(seq);
            return;
          }

          // Create exactly one instance. This runs arbitrary user code, which
          // may synchronously navigate, dispose this outlet's owner, or
          // otherwise invalidate the generation — and for a direct
          // AsyncComponent it also awaits, so ownership can move either way.
          const node = await instantiateScoped(
            _routerRef.current,
            plan,
            routeDef,
            route.path,
            route,
            keyedScope(adoptScope, routeDef.path),
            gate,
            () => commitTarget(seq) !== null,
            0,
            waiting,
          );

          // Ownership is checked again at every step before the insertion —
          // the node's catch-up and the outgoing page's teardown run
          // application code — and the parent re-read right before it. The
          // node already owns lifecycle resources by now, so a stale pass
          // disposes it instead of dropping the reference. (OUT-003) A paused
          // branch holds the node until it resumes, or ends (then it is
          // disposed, once).
          await commitPass(gate, {
            node,
            owned: () => !routeTorn && seq === navSeq,
            discard: () => release(node),
            // The outgoing views go first — only when there is a page to
            // show, and a parent to show it in.
            teardown: () => {
              if (!node || !anchor.parentNode || !occupied()) return false;
              cleanupNodes();
              return true;
            },
            insert: () => {
              // A view whose delay has not passed yet is not shown any more.
              loading.stop();
              const parent = commitTarget(seq);
              if (!parent) {
                release(node);
                retryIfDetached(seq);
                return;
              }
              if (node) {
                // Recorded BEFORE the insertion, which runs the node's
                // `connectedCallback` when it is a custom element: a teardown
                // from there (`routeCleanup`, a navigation's) must reach it.
                currentTopRoute = routeDef;
                currentKey = key;
                currentNode = node;
                try {
                  parent.insertBefore(node, anchor.nextSibling);
                } catch (error) {
                  // Nothing was inserted: the pass fails, its node released.
                  if (currentNode === node) {
                    currentNode = null;
                    currentTopRoute = null;
                    currentKey = null;
                  }
                  release(node);
                  throw error;
                }
              }
              // The current pass committed (or has nothing to show): settled —
              // unless the insertion ended or superseded it.
              if (!routeTorn && seq === navSeq) loaded.done();
            },
          });
        } catch (error) {
          // Cancelled with its branch: not a failure of the component.
          if (cancellations.has(error as object)) return;
          if (routeTorn || seq !== navSeq) return;
          // Reported when observed, once. Only the presentation waits: a
          // paused branch keeps its page and shows the error view if it
          // resumes (still current); an ended one never shows it.
          console.error("[Route] Component error:", error);
          while (gate.held()) if (!(await gate.until())) return;
          if (routeTorn || seq !== navSeq) return;
          loading.stop();
          if (routeTorn || seq !== navSeq) return;
          fail(seq, error, routeDef);
        }
      } else settleEmpty(route, empty, !routeTorn && seq === navSeq);
    } catch (error) {
      if (seq !== navSeq) return;
      if (routeTorn) return;
      console.error("[Route] Update failed:", error);
      fail(seq, error);
    }
  };

  // A failure that `showError()` had nowhere to render, because the anchor was
  // detached when the pass failed. Shown once the anchor is attached.
  let unshownFailure: { seq: number; error: Error; routeDef?: RouteDef } | null = null;

  /**
   * Show the latest pass's failure, or hold it while the anchor is detached.
   * Without the hold, a pass that failed detached left an outlet attached
   * later empty instead of showing the error an attached outlet shows.
   */
  const fail = (seq: number, error: unknown, routeDef?: RouteDef) => {
    const err = error instanceof Error ? error : new Error(String(error));
    if (anchor.parentNode) {
      showError(seq, err, routeDef);
      return;
    }
    unshownFailure = { seq, error: err, routeDef };
    attachWait.request();
  };

  /**
   * Once attached: show the held failure if no pass has started since, rather
   * than loading again — a reload inside `errorRetryDelay` would only report
   * "failed recently" in place of the real error. Otherwise re-run the pass.
   */
  const onAttached = (): void => {
    if (gate.held()) {
      void gate.until().then((active) => active && onAttached());
      return;
    }
    const failure = unshownFailure;
    unshownFailure = null;
    if (failure && failure.seq === navSeq) showError(failure.seq, failure.error, failure.routeDef);
    else update();
  };

  // Set up reactive tracking — track synchronously to register deps,
  // with microtask fallback if anchor isn't connected yet.
  let routeInitialized = false;
  const originalUpdate = update;
  const wrappedUpdate = async () => {
    await originalUpdate();
    routeInitialized = true;
  };
  // Before the first tracked pass, so no pass can reach it uninitialized.
  const attachWait = attachRetry(anchor, onAttached);
  // Owner-stamped with the anchor: errors on a later run are located there,
  // and a held subtree (see `holdSubtree`) holding the anchor holds this too.
  const routeTeardown = reactiveBinding(wrappedUpdate, anchor);
  if (!routeInitialized) {
    // Not inside a branch that froze (began its leave) before this ran.
    queueMicrotask(
      bindOwnerScope(() => {
        whenActive(
          gate,
          bindOwnerScope(() => {
            if (!routeInitialized && anchor.parentNode) wrappedUpdate();
          }),
        );
      }),
    );
  }

  const routeCleanup = () => {
    if (routeTorn) return;
    unregister();
    // Order matters: mark torn and invalidate the generation *first*, so every
    // pending continuation permanently loses ownership before anything else is
    // released.
    routeTorn = true;
    navSeq++;
    gate.close();
    loaded.cancel();
    routeTeardown();
    attachWait.cancel();
    empty.cancel();
    unshownFailure = null;
    cleanupNodes();
    currentTopRoute = null;
    currentKey = null;
  };
  // Tie cleanup to the anchor so removing this outlet's subtree (e.g. a parent
  // layout change) releases its tracking + nodes immediately — not only on
  // destroyRouter(). Idempotent, so the destroyRouter() drain stays safe.
  // What the outlet renders sits after its anchor; a `when` / `match` branch
  // holding this anchor takes it along (see core/rendering/range.ts).
  registerNodesRange(anchor, () => [currentNode, loading.node(), errorNode]);
  registerDisposer(anchor, routeCleanup);
  const unregister = registerOutlet(routeCleanup);

  return anchor;
}

// ============================================================================
// KEEP-ALIVE ROUTE COMPONENT
// ============================================================================

/**
 * A route outlet that caches rendered components using KeepAlive.
 * Routes are preserved in the DOM cache so signals, form state, and scroll
 * position survive navigation.
 *
 * Uses the `keepAlive` option from RouterOptions if set, or accepts
 * explicit options. `keepAlive: false` on the router caches nothing (unless
 * the outlet's `include` names routes), and `keepAlive: false` on a route
 * keeps that route out of the cache.
 *
 * ## Cache identity
 *
 * A cached view is keyed by the **full location** — path + query + hash — so
 * `/search?q=a`, `/search?q=b`, and `/docs#one` are three distinct cached views.
 * Keying on `route.path` alone would serve one query's cached DOM and state for
 * another.
 *
 * With nested routes the outlet renders the same record `Route()` (or, inside a
 * layout, `Outlet()`) would, and a cached view is that record with everything
 * nested in it. `include` names the view by any of those records, and any of
 * them opts it out with `keepAlive: false`. A layout that is not cached stays
 * mounted while only its child changes.
 *
 * ## Reuse and disposal
 *
 * | Event | Effect on a cached view |
 * |---|---|
 * | navigated away from, or no route matches | detached, kept in cache, **not** disposed |
 * | navigated back to | the same node is re-attached — no remount |
 * | evicted past `max` (LRU) | disposed and dropped |
 * | excluded by `include` or `keepAlive: false` | never cached; disposed on navigation away |
 * | outlet disposed | whole cache disposed and cleared |
 *
 * ## Inactive pages: live by default, suspended on request
 *
 * By default a cached page stays live while it is hidden: its bindings,
 * effects and async work keep running against the current state. With
 * `suspendInactive: true` a page is PAUSED when it is cached and resumed when
 * it is shown again — the same pause a leaving `when()` branch gets:
 *
 * - its DOM, local state, form values and route context are kept as they are
 *   (nothing is disposed or rebuilt);
 * - its bindings, effects created while it rendered, and `lifecycleScope()`
 *   work do not run; what changed meanwhile is caught up in ONE run when it
 *   is shown, against the current state and the route it is shown for;
 * - async work it owns (a `Suspense` result, a nested outlet's page, a core
 *   `lazy()` component) is held, not committed, until then;
 * - a page shown inside a branch that is itself paused stays paused until
 *   that branch resumes;
 * - eviction and outlet disposal end a suspended page without a catch-up run
 *   for what the page owns: its DOM bindings, `lifecycleScope()` work, and
 *   effects whose disposal is tied to the page (`scope.effect()`, an effect
 *   whose stop is registered on one of its nodes).
 *
 * A plain `effect()` created while the page rendered pauses with it, but
 * nothing disposes it: the page never returned its stop function to anyone.
 * When the page is evicted it is no longer paused, so it runs ONE catch-up
 * against the current state and stays subscribed, re-running on later
 * changes like any unowned effect (as it would have kept doing without
 * `suspendInactive`). Create such work with `scope.effect()`, or register its
 * stop on a node of the page, when eviction must end it.
 *
 * Only the framework's reactive work pauses. Timers, sockets, media and
 * requests keep going unless the page stops them: capture a
 * `lifecycleScope()` while it renders and use `scope.onPause()` /
 * `scope.onResume()` (called in the page's own route context). Pages that
 * are not cached are disposed as before.
 *
 * ## Cache identity is not async ownership
 *
 * The cache key answers *"which cached view is this?"*. It never answers *"may
 * this async completion still commit?"* — that is what the update generation is
 * for, because `same route value !== same navigation generation`. See
 * `docs/architecture/router.md`.
 *
 * @param options Optional: override the router-level keepAlive setting
 *
 * @example
 * ```ts
 * // Cache all routes (max 10)
 * createRouter(routes, { keepAlive: 10 });
 * mount(() => div([nav, KeepAliveRoute()]), root);
 *
 * // Or cache specific routes by name
 * createRouter(routes, { keepAlive: ["dashboard", "settings"] });
 * mount(() => div([nav, KeepAliveRoute()]), root);
 *
 * // Or override per-outlet
 * KeepAliveRoute({ max: 5, include: ["dashboard"] })
 * ```
 */
export function KeepAliveRoute(options?: {
  max?: number;
  include?: string[];
  /** Pause a cached page while it is hidden (see above). Default `false`. */
  suspendInactive?: boolean;
}): Node {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");

  const anchor = document.createComment("keep-alive-route");
  const parentScope = activeRouteScope();
  const cache = new Map<string, Node>();
  const lruOrder: string[] = [];
  // Captured while the outlet is created, in its structural context: whether
  // the branch holding it has since frozen (begun its leave). Every async
  // continuation re-checks it before running a component factory or
  // committing, and leaves the outgoing content as it is when it has.
  const frozen = captureFrozen();
  const gate = pauseGate(frozen);

  // Resolve options from router config or explicit args
  const routerOpts = _routerRef.current["options"];
  const keepAliveOpt = routerOpts.keepAlive;
  const maxCache = options?.max ?? (typeof keepAliveOpt === "number" ? keepAliveOpt : 20);
  const includeNames = options?.include ?? (Array.isArray(keepAliveOpt) ? keepAliveOpt : undefined);
  // `keepAlive: false` on the router caches nothing, unless the outlet's own
  // `include` names routes to cache.
  const cacheNone = keepAliveOpt === false && options?.include === undefined;

  // `suspendInactive`: the cached pages that are paused, with what pauses them
  // (the instance's own lifecycle, and a hold on its DOM for bindings created
  // outside it — by an async continuation, say).
  const suspendInactive = options?.suspendInactive === true;
  const suspended = new Map<Node, { owner: StructuralBinding | null; unhold: () => void }>();
  const suspend = (node: Node): void => {
    if (!suspendInactive || suspended.has(node)) return;
    const owner = instanceScopes.get(node)?.owner ?? null;
    owner?.freeze?.();
    suspended.set(node, { owner, unhold: holdSubtree(node) });
  };
  /** Shown again: resume it (an enclosing paused branch still holds it). */
  const activate = (node: Node): void => {
    const paused = suspended.get(node);
    if (paused === undefined) return;
    suspended.delete(node);
    paused.unhold();
    paused.owner?.thaw?.();
  };
  /** Dispose a cached page; a paused one ends without catching up. */
  const disposeCached = (node: Node): void => {
    const paused = suspended.get(node);
    suspended.delete(node);
    try {
      disposeOwned(node);
    } finally {
      // Released only after the disposal: what it skipped is dropped.
      paused?.unhold();
    }
  };

  let currentNode: Node | null = null;
  let currentKey = "";
  let currentCached = false;
  /** The record and instance key of the current page (see `instanceKey`). */
  let currentRecord: RouteDef | null = null;
  let currentInstance = "";
  /**
   * Monotonic update generation — the same temporal-ownership model `Route()`
   * uses for `navSeq`.
   *
   * An update claims a generation on entry and may commit only while it still
   * holds the newest one. Ownership is deliberately NOT inferred from route
   * values: `same route value !== same navigation generation`. Two navigations
   * that differ only in query share a pathname, and an A → B → A round trip
   * returns to identical values under a different generation — so pathname,
   * query, hash, and cache-key equality are all useless as commit permission.
   *
   * Cache identity and async ownership answer different questions:
   *   - `cacheKey`   — "which cached view is this?"
   *   - `updateSeq`  — "may this async completion still commit?"
   */
  let updateSeq = 0;
  /** Set once the outlet is disposed; no generation may commit afterwards. */
  let kaTorn = false;
  // Pending until the current pass commits (see `Route`).
  const loaded = outletProgress(anchor, gate);
  // Re-runs a pass that could not tell its level yet (see `outletDepth`).
  const built = outletWait(bindOwnerScope(() => whenActive(gate, update)));
  // Settles a pass that has nothing to show (see `settleEmpty`).
  const empty = outletWait(() => loaded.done());

  const update = async () => {
    routerRevision();
    const router = _routerRef.current;
    if (kaTorn || !router) return;
    built.cancel();
    empty.cancel();

    // Claim the latest update slot. Any update still in flight for an earlier
    // slot is now superseded and must not cache, mount, or move anything.
    const seq = ++updateSeq;
    // A pass still building the previous instance is abandoned now, by
    // application code that may end this pass (see `Route`).
    gate.next();
    if (kaTorn || seq !== updateSeq || _routerRef.current !== router) return;
    loaded.start(router, currentNode !== null);

    const route = scopedRoute(router);
    const match = router["matcher"].match(route.path);
    /** Nothing to show here: an outcome of its own, and the old page goes. */
    const showNothing = () => {
      hideCurrent();
      settleEmpty(route, empty, !kaTorn && seq === updateSeq);
    };
    if (!match) {
      showNothing();
      return;
    }

    const leaf = match.route;
    if ("redirect" in leaf) {
      const redirectPath = typeof leaf.redirect === "function" ? leaf.redirect(route) : leaf.redirect;
      queueMicrotask(() => {
        _routerRef.current?.navigate(redirectPath).catch((err) => {
          if (typeof console !== "undefined") console.error("[router] redirect failed:", err);
        });
      });
      return;
    }

    // The record this outlet renders: the top-level one, as `Route()` does, or
    // inside a layout the next one down, as `Outlet()` does.
    const { matched } = match;
    const depth = outletDepth(router, parentScope, anchor, 0, built);
    if (depth === null) return;
    const index = renderedIndex(matched, depth);
    const routeDef = matched[index];
    if (!routeDef || !("component" in routeDef)) {
      showNothing();
      return;
    }

    // Key the cached view by the full location, not just `route.path`.
    // `route.path` strips the query/hash, so "/search?q=a" and "/search?q=b"
    // would collide and KeepAlive would serve one query's cached DOM/state
    // for the other. The query part is `queryIdentity()`, so a reordered query
    // is the same cached view, as it is the same route everywhere else.
    const cacheKey = JSON.stringify([route.path, queryIdentity(route.queryAll), route.hash]);

    // Check if this route should be cached. The view is the rendered record
    // with everything nested in it, so any of those records can name it in the
    // include list, and any of them opts it out with `keepAlive: false`.
    const shown = matched.slice(index);
    const shouldCache =
      !cacheNone &&
      shown.every((record) => record.keepAlive !== false) &&
      (!includeNames || shown.some((record) => record.name != null && includeNames.includes(record.name)));

    // Same route: skip. So does an uncached layout whose child changed: it
    // stays mounted and its own outlet renders the child, as under `Route()`.
    const instance = instanceKey(routeDef, matched.slice(depth, index + 1), route);
    if (
      currentNode &&
      (cacheKey === currentKey ||
        (!currentCached &&
          !shouldCache &&
          index < matched.length - 1 &&
          routeDef === currentRecord &&
          instance === currentInstance))
    ) {
      currentKey = cacheKey;
      updateInstanceRoute(currentNode, route);
      loaded.done();
      return;
    }

    // Not mounted yet — `track()` runs this once at creation, before the caller
    // has appended the anchor. Short-circuit before loading anything and
    // re-run once the anchor is attached, whenever that is. (The post-await
    // check further down is the one that matters for ownership; this one only
    // avoids pointless work.)
    if (!anchor.parentNode) {
      attachWait.request();
      return;
    }

    // ── Resolve the view, without touching the live DOM ────────────────────
    // The currently mounted view stays put until a replacement is in hand.
    // Tearing it down first would let a generation that never earns the right
    // to commit leave the outlet permanently empty.
    let node: Node | null = null;
    let fromCache = false;

    if (shouldCache && cache.has(cacheKey)) {
      node = cache.get(cacheKey)!;
      fromCache = true;
    } else {
      try {
        // Resolving the plan never invokes the component factory. (LOAD-001)
        const plan = await router.loadPlan(routeDef, route.path);

        // A paused branch (playing a leave) builds nothing until it resumes.
        while (gate.held()) if (!(await gate.until())) return;

        // Ownership check BEFORE building anything. A superseded generation
        // must not even *create* the node: creation runs user code that
        // registers effects and listeners, and none of it would ever be owned.
        if (kaTorn || seq !== updateSeq) return;

        node = await instantiateScoped(
          router,
          plan,
          routeDef,
          route.path,
          route,
          null,
          gate,
          () => !kaTorn && seq === updateSeq,
          index,
        );
      } catch (error) {
        // Reported when observed; a cancellation is not a failure.
        if (cancellations.has(error as object) || kaTorn || seq !== updateSeq) return;
        console.error("[KeepAliveRoute] Component error:", error);
        // No error view: the failure is the current pass's terminal outcome.
        // Nothing was committed for it, so it releases the readiness without
        // content.
        // Nothing was committed for it, so it releases the readiness without
        // content.
        loaded.cancel();
        return;
      }

      if (!node) {
        if (!kaTorn && seq === updateSeq) loaded.done();
        return;
      }
    }
    // Re-checked at every step of the commit. `component()` is user code: it
    // can navigate, or collapse the layout owning this outlet, synchronously
    // — and so can the new node's catch-up and the outgoing view's teardown.
    // A new node exists and holds resources now, so losing ownership means
    // disposing it — returning would leak every disposer it registered. A
    // paused branch holds a new node until it resumes, or ends; a cached page
    // is not shown in a paused branch either.
    await commit(seq, node as Node, fromCache, cacheKey, shouldCache, route, routeDef, instance);
  };

  /**
   * Take the current page off the screen: disposed, or kept in the cache (and
   * paused, with `suspendInactive`). Returns whether there was one.
   */
  const hideCurrent = (): boolean => {
    const outgoing = currentNode;
    if (outgoing === null) return false;
    const wasCached = currentCached;
    forgetCurrent();
    // The removal runs a custom element's `disconnectedCallback`: if that tore
    // the outlet down, a cached page went with the cache: it is not suspended
    // (held) again.
    outgoing.parentNode?.removeChild(outgoing);
    if (!wasCached) disposeOwned(outgoing);
    else if (!kaTorn) suspend(outgoing);
    return true;
  };

  const forgetCurrent = () => {
    currentNode = null;
    currentKey = "";
    currentCached = false;
    currentRecord = null;
  };

  /** Commit a resolved view, once its pass may still commit (see `commitPass`). */
  const commit = (
    seq: number,
    node: Node,
    fromCache: boolean,
    cacheKey: string,
    shouldCache: boolean,
    route: RouteContext,
    record: RouteDef,
    instance: string,
  ): Promise<void> =>
    commitPass(gate, {
      node: fromCache ? null : node,
      owned: () => !kaTorn && seq === updateSeq,
      discard: () => {
        if (!fromCache) disposeOwned(node);
      },
      // The outgoing view goes first: detached, and disposed unless it is
      // cached (then paused, with `suspendInactive`). Once only: it is no
      // longer the current view afterwards.
      teardown: () => currentNode !== node && anchor.parentNode !== null && hideCurrent(),
      insert: () => {
        const parent = anchor.parentNode;
        if (!parent) {
          if (!fromCache) disposeOwned(node);
          attachWait.request();
          return;
        }
        if (fromCache) {
          // A cached view shown again follows the navigation that shows it;
          // while it was cached it kept its own route.
          updateInstanceRoute(node, route);
          // Touch LRU order.
          const idx = lruOrder.indexOf(cacheKey);
          if (idx !== -1) lruOrder.splice(idx, 1);
          lruOrder.push(cacheKey);
        } else if (shouldCache) {
          cache.set(cacheKey, node);
          lruOrder.push(cacheKey);
        }
        // Recorded (and cached) before the insertion, which runs a custom
        // element's `connectedCallback`: a teardown from there reaches it.
        currentNode = node;
        currentCached = fromCache || shouldCache;
        currentKey = cacheKey;
        currentRecord = record;
        currentInstance = instance;
        try {
          parent.insertBefore(node, anchor.nextSibling);
        } catch (error) {
          // Nothing was inserted. A cached page stays cached; a new one is
          // dropped from the cache and disposed.
          if (currentNode === node) forgetCurrent();
          if (!fromCache) {
            if (cache.get(cacheKey) === node) {
              cache.delete(cacheKey);
              const at = lruOrder.lastIndexOf(cacheKey);
              if (at !== -1) lruOrder.splice(at, 1);
            }
            disposeOwned(node);
          }
          // The pass's terminal outcome, as a throwing component's is.
          console.error("[KeepAliveRoute] Component error:", error);
          if (!kaTorn && seq === updateSeq) loaded.cancel();
          return;
        }
        // Torn down from inside the insertion: the node went with the outlet.
        if (kaTorn) return;
        if (seq === updateSeq) loaded.done();
        // Resumed only now, with the route it is shown for already in place:
        // its catch-up runs once, against the current state — after the
        // insertion, which nothing it does can undo except through this
        // outlet's own teardown. Shown, so resumed even if the insertion
        // started a newer pass: that pass tears it down when it commits.
        if (fromCache) activate(node);
        // Evict the oldest past `max`: application code too, so after the
        // view is in place. Stops if the outlet was torn down meanwhile.
        while (!kaTorn && lruOrder.length > maxCache) {
          const evictKey = lruOrder.shift()!;
          // Never evict the view just committed — disposing it would leave a
          // dead node mounted. Only reachable with a pathological `max` (< 1).
          if (evictKey === cacheKey) {
            lruOrder.push(evictKey);
            break;
          }
          const evictNode = cache.get(evictKey);
          cache.delete(evictKey);
          if (evictNode) {
            disposeCached(evictNode);
            evictNode.parentNode?.removeChild(evictNode);
          }
        }
      },
    });

  let initialized = false;
  const wrappedUpdate = async () => {
    await update();
    initialized = true;
  };
  const attachWait = attachRetry(anchor, () => whenActive(gate, update));
  // Anchored, as in `Route`.
  const kaTeardown = reactiveBinding(wrappedUpdate, anchor);
  if (!initialized) {
    // In a paused branch the first pass waits for it to resume.
    queueMicrotask(
      bindOwnerScope(() => {
        whenActive(
          gate,
          bindOwnerScope(() => {
            if (!initialized && anchor.parentNode) wrappedUpdate();
          }),
        );
      }),
    );
  }

  const kaCleanup = () => {
    if (kaTorn) return;
    unregister();
    kaTorn = true;
    gate.close();
    loaded.cancel();
    // Advance the generation as well as setting the flag. Both are checked at
    // every commit boundary, so an update parked on a lazy import is superseded
    // the moment the outlet dies — it cannot re-insert into the DOM, cannot
    // repopulate the cache we are about to clear, and cannot resurrect a view.
    updateSeq++;
    kaTeardown();
    attachWait.cancel();
    built.cancel();
    empty.cancel();
    for (const node of cache.values()) {
      disposeCached(node);
      if (node.parentNode) node.parentNode.removeChild(node);
    }
    cache.clear();
    suspended.clear();
    lruOrder.length = 0;
    if (currentNode?.parentNode) currentNode.parentNode.removeChild(currentNode);
    // An uncached current view is not in `cache`, so it would otherwise be
    // detached but never torn down.
    if (currentNode && !currentCached) disposeOwned(currentNode);
    forgetCurrent();
  };
  // The cached detached subtrees are the heaviest leak here — release them when
  // the outlet's anchor subtree is disposed, not only on destroyRouter().
  // What the outlet renders sits after its anchor; a `when` / `match` branch
  // holding this anchor takes it along (see core/rendering/range.ts).
  registerNodesRange(anchor, () => [currentNode]);
  registerDisposer(anchor, kaCleanup);
  const unregister = registerOutlet(kaCleanup);

  return anchor;
}

// ============================================================================
// ROUTER LINK COMPONENT
// ============================================================================

/**
 * A link the router navigates in place: an `<a>` whose click routes instead of
 * loading the page, and which carries the active classes.
 *
 * - `linkActiveClass` (or `activeClass`) while the current route is the
 *   target or below it; `linkExactActiveClass` (or `exactActiveClass`) while
 *   it is exactly the target, query and hash included.
 * - `aria-current="page"` while it is exactly the target, removed otherwise,
 *   so assistive technology announces the current page. An `aria-current`
 *   prop (static or a getter) replaces this behaviour.
 * - Other props become attributes, with the tag factories' rules: a getter
 *   (`title`, `data-*`, `aria-*`) is bound reactively; `href` and `on*`
 *   names are refused (listeners go through `on`).
 *
 * The classes and `aria-current` are rendered on the server too, and an
 * adopting hydration takes over the server's `<a>`.
 */
export function RouterLink(
  props: {
    to: NavigationTarget;
    replace?: boolean;
    activeClass?: string;
    exactActiveClass?: string;
    /** @deprecated Pass children positionally: `RouterLink(props, children)`. */
    nodes?: NodeChildren;
    target?: string;
    rel?: string;
    /**
     * Listeners for the anchor, as on a tag factory. A `click` listener runs
     * before the router's own click handling; `preventDefault()` in it keeps
     * the router from navigating.
     */
    on?: TagEventHandlers;
    /** Called with the anchor once it is built, as on a tag factory. */
    onElement?: (el: HTMLAnchorElement) => void;
    [key: string]: unknown;
  },
  children?: NodeChildren,
  // Returns the concrete anchor type. `RouterLink` always builds an `<a>`, so
  // declaring `HTMLElement` was needlessly lossy: reading back the very props
  // this function sets (`.href`, `.target`, `.rel`) did not type-check for
  // consumers or for the router's own tests. Widening a return type is
  // backwards-compatible. (TYPE-003)
): HTMLAnchorElement {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");

  const {
    to,
    replace = false,
    activeClass,
    exactActiveClass,
    nodes,
    target,
    rel,
    class: classAttr,
    on,
    onElement,
    ...attrs
  } = props;
  // Children pass positionally (the framework-wide convention); `nodes` is kept
  // only as a deprecated fallback for existing callers.
  const content = children !== undefined ? children : nodes;
  // A `class` prop is resolved with the SAME rules the tag factories use, so a
  // getter or a conditional map works here exactly as it does on a `div`.
  // Reading it with `typeof classAttr === "string"` meant a reactive class fell
  // through to `""` — the attribute was never written and nothing said so.
  // Resolution happens inside the active-class effect below, which is what
  // makes a getter reactive rather than merely accepted.

  const routeGetter = _routerRef.current.routeGetter;
  const rawHref = _routerRef.current["resolvePath"](to);
  // Never write an unsanitized URL into the live DOM. A `to` derived from user
  // data (a record field, a "return URL", an API value) could be
  // `javascript:…`/`data:…` — clicking the rendered link would execute it
  // (click-to-XSS). navigate() guards every other entry point; the link must
  // too. Unsafe targets collapse to "#".
  const kind = classifyNavigationTarget(rawHref);
  const href = kind === "unsafe" ? "#" : rawHref;
  // Split exactly as `createRouteContext()` does — hash first, then query — so
  // both sides of every active-state comparison are normalized the same way.
  const { path: hrefPathRaw, query: hrefQueryRaw, hash: hrefHash } = splitRouteUrl(href);
  const targetPath = normalizePathname(hrefPathRaw);
  const targetQuery = queryIdentity(hrefQueryRaw);

  // Through the adopt scope, as a tag factory's element: an adopting hydration
  // takes over the server's `<a>` instead of replacing it.
  const link = createScopedElement("a") as HTMLAnchorElement;
  // The browser's URL, not the route's: open-in-new-tab, copy-link and
  // middle-click follow the href itself, so it carries the base (or, in hash
  // mode, the fragment) that a routed click adds on its own.
  // Written as attributes, not through the `href` / `target` / `rel` properties:
  // only a browser reflects those, so on the server DOM they never reached the
  // markup and the link was a bare `<a>`.
  link.setAttribute("href", kind === "internal" ? _routerRef.current["browserHref"](href) : href);

  // Set target and rel for security
  if (target) {
    link.setAttribute("target", target);
    // Security: Add rel="noopener noreferrer" for external links
    if (target === "_blank") {
      link.setAttribute("rel", rel ? `${rel} noopener noreferrer` : "noopener noreferrer");
    } else if (rel) {
      link.setAttribute("rel", rel);
    }
  } else if (rel) {
    link.setAttribute("rel", rel);
  }

  // `aria-current` is the caller's if they passed a value for it, in any case.
  let ownsAriaCurrent = true;
  for (const key in attrs) {
    if (key.toLowerCase() === "aria-current" && attrs[key] !== undefined) ownsAriaCurrent = false;
  }

  // Reactively update active classes when route changes. A binding owned by
  // the link rather than an effect: it also runs in a server render (as a tag
  // factory's getter attribute does), so the server's markup carries the
  // classes and `aria-current` the browser computes, and a failure in a later
  // run reaches the enclosing ErrorBoundary.
  const options = _routerRef.current["options"];
  const linkBinding = reactiveBinding(() => {
    const route = routeGetter();
    const currentPath = normalizePathname(route.path);
    // Ancestor matching, on segment boundaries. Raw prefix matching made
    // `/user` active on `/users`. (LINK-001)
    // Active classes are router state, so only a target the router would
    // actually navigate can carry them. An unsafe target's href is collapsed to
    // "#", whose pathname parses as "/" — without this gate it would be
    // exact-active on every root route. (LINK-003)
    const isActive = kind === "internal" && isPathnameAncestor(targetPath, currentPath);
    // Exact-active is full normalized target identity: pathname *and* query
    // *and* hash. `/search?q=a` and `/search?q=b` are distinct navigation
    // targets, as are `/docs#one` and `/docs#two`. (LINK-002)
    const isExactActive =
      kind === "internal" &&
      currentPath === targetPath &&
      queryIdentity(route.queryAll) === targetQuery &&
      route.hash === hrefHash;

    const classes: string[] = [];
    if (isActive) {
      if (activeClass) classes.push(activeClass);
      else if (options.linkActiveClass) classes.push(options.linkActiveClass);
    }
    if (isExactActive) {
      if (exactActiveClass) classes.push(exactActiveClass);
      else if (options.linkExactActiveClass) classes.push(options.linkExactActiveClass);
    }
    const className = [resolveClassValue(classAttr as TagProps["class"]), ...classes].filter(Boolean).join(" ");
    // No empty `class=""` on a link without classes, in server markup too.
    if (className) link.className = className;
    else link.removeAttribute("class");
    // Only "page", the token the router can know; set and removed with the
    // exact-active class.
    if (ownsAriaCurrent) {
      if (isExactActive) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
  }, link);
  registerDisposer(link, linkBinding);

  // Set other attributes through the framework's ONE attribute primitive.
  //
  // This loop used to carry a private copy of the policy — its own URL check,
  // its own style branch, its own `on*` test — which is the shape every drift in
  // this codebase has started from: a rule added to `setSafeAttribute` (srcdoc,
  // the contextual element policy) never reached RouterLink. The name check is
  // case-insensitive: HTML attribute names are, so `HREF`/`ONCLICK` must be
  // treated like `href`/`onclick` — otherwise a spread prop would bypass the
  // href sanitization above or set a live event-handler attribute.
  Object.entries(attrs).forEach(([key, value]) => {
    const lkey = key.toLowerCase();
    // Skip the canonical href (already sanitized) and anything `on`-prefixed:
    // stricter than the shared `on[a-z]` guard, and kept so no name the link
    // previously refused becomes writable. Listeners come through `on`.
    if (lkey === "href" || (lkey[0] === "o" && lkey[1] === "n")) return;
    // A getter is bound reactively, through the same primitive as a tag
    // factory's getter attribute.
    if (typeof value === "function") {
      registerDisposer(link, bindAttribute(link, key, value as () => unknown));
      return;
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      // Stringified first: RouterLink has always written `download: true` as
      // the text "true", not with boolean-attribute presence semantics.
      setSafeAttribute(link, key, String(value), { syncValueProperty: false, label: "RouterLink" });
    }
  });

  // Set content with the tag factories' child rules. A hand-rolled string/Node
  // switch dropped getters silently, so `RouterLink({ to }, translated("nav.home"))`
  // or a live cart count rendered an empty link; numbers were dropped too.
  if (content !== undefined) appendChildren(link, content);

  // The caller's listeners, attached BEFORE the router's click handler so a
  // `click` listener runs first and a `preventDefault()` in it is honoured
  // (`onLinkClick` checks `defaultPrevented`). Dropping `on` left a
  // `pointerenter` preload or a click tracker silently unattached.
  if (on) {
    for (const ev in on) {
      if (!Object.hasOwn(on, ev)) continue;
      const handler: unknown = on[ev];
      if (typeof handler === "function") link.addEventListener(ev, handler as EventListener);
    }
  }

  // Handle click for internal navigation
  const onLinkClick = (e: MouseEvent) => {
    // `defaultPrevented` first: if app code (or an outer handler) already
    // cancelled this click, the router must not perform its own navigation.
    // Ignoring it meant a link the app had explicitly neutralised still routed.
    if (e.defaultPrevented || target || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
      return;
    }
    // `download` means the anchor is a file transfer, not a navigation: the
    // browser saves the resource and never leaves the page. Routing it instead
    // swallowed the download entirely and pushed a history entry for a URL that
    // was never meant to become a view.
    //
    // Presence, not truthiness — `download`, `download=""` and
    // `download="report.pdf"` all carry the same meaning, and the empty-string
    // form is the common one.
    if (link.hasAttribute("download")) return;
    // An external absolute URL is a legitimate `<a href>`, and RouterLink is
    // not an external-navigation API: leave the browser's own behaviour alone
    // rather than feeding an off-origin URL into SPA routing, where it would be
    // refused and the click would silently do nothing at all. (NAV-001)
    if (kind === "external") return;
    e.preventDefault();
    // Unsafe target: the href is already collapsed to "#". Swallow the click so
    // it neither routes nor scrolls to the top of the document.
    if (kind === "unsafe") return;
    _routerRef.current?.navigate(to, { replace }).catch((err) => {
      if (typeof console !== "undefined") console.error("[router] link navigate failed:", err);
    });
  };
  link.addEventListener("click", onLinkClick);
  registerDisposer(link, () => {
    link.removeEventListener("click", onLinkClick);
  });

  // Only what a click on this link would make the router load.
  const strategy = options.preloadStrategy;
  if ((strategy === "hover" || strategy === "visible") && kind === "internal" && !target && !isServer()) {
    registerDisposer(
      link,
      preloadOnTrigger(link, strategy, async () => {
        const router = _routerRef.current;
        if (!router || link.hasAttribute("download") || isCurrentTarget(router, href)) return false;
        return preloadPath(router, href);
      }),
    );
  }

  if (typeof onElement === "function") onElement(link);

  return link;
}

// ============================================================================
// SUSPENSE COMPONENT (for code splitting)
// ============================================================================

/**
 * Async boundary for code-split / deferred content.
 *
 * **Ownership contract.** The boundary owns every node it creates or installs.
 * A node that leaves the boundary — replaced by resolved content, or dropped on
 * teardown — is lifecycle-disposed exactly once. Native detachment alone is not
 * cleanup: a detached subtree keeps its effects, listeners and registered
 * disposers alive, firing against DOM nobody can see. (SUS-001)
 *
 * **Async completion grants no commit permission.** A resolution that arrives
 * after the boundary was torn down, or after a newer generation superseded it,
 * may never insert into the DOM. Because the promise typically resolves with an
 * *already constructed* Element — whose effects and listeners were created
 * before the boundary discovered it lost ownership — the stale result is
 * disposed rather than merely dropped. (SUS-002)
 *
 * The content is the second argument: `Suspense({ fallback }, () => content)`.
 *
 * The boundary is **single-shot**: the content factory is invoked exactly once, so
 * only one async generation is reachable in practice. The generation token is
 * kept anyway because teardown must be able to invalidate the in-flight one, and
 * because ownership is the correct primitive to express that with.
 */
export interface RouterSuspenseProps {
  /** Shown while the content is pending. An element, or a function returning one. */
  fallback?: (() => HTMLElement) | HTMLElement;
  /**
   * The content, when it is not passed as `Suspense`'s second argument. May be
   * an element, or any thenable resolving to one: `PromiseLike`, not
   * `Promise`, because a promise from another realm or a custom thenable is
   * awaited just the same.
   */
  nodes: () => HTMLElement | PromiseLike<HTMLElement>;
}

export function Suspense(
  props: Omit<RouterSuspenseProps, "nodes">,
  content: () => HTMLElement | PromiseLike<HTMLElement>,
): Node;
export function Suspense(props: RouterSuspenseProps): Node;
export function Suspense(
  input: Omit<RouterSuspenseProps, "nodes"> & { nodes?: RouterSuspenseProps["nodes"] },
  content?: RouterSuspenseProps["nodes"],
): Node {
  // The content factory is the second argument; the `nodes` prop is the
  // older spelling, used when no second argument is given.
  const props = { fallback: input.fallback, nodes: (content ?? input.nodes) as RouterSuspenseProps["nodes"] };
  devAssert(typeof props.nodes === "function", "Suspense: pass the content factory as the second argument.");
  const anchor = document.createComment("suspense-boundary");
  let currentNode: Node | null = null;
  let fallbackNode: Node | null = null;
  // Captured while the boundary is created, in its structural context: whether
  // the branch holding it has since frozen (begun its leave). Every async
  // continuation re-checks it before running a component factory or
  // committing, and leaves the outgoing content as it is when it has.
  const frozen = captureFrozen();
  // The lifecycles of what the boundary's factories build, nested under the
  // branch holding it: `nodes()` and `fallback()` run as these owners, so what
  // they create — a `lifecycleScope()` they capture included — pauses with
  // that branch, and ends with the boundary (the content) or when the
  // fallback is replaced (the fallback). Entered around the synchronous calls
  // only; nothing stays installed across the `await`.
  let contentOwner: StructuralBinding | null = structuralBinding(NOOP);
  let fallbackOwner: StructuralBinding | null = null;
  /**
   * End the content's lifecycle: the boundary is torn down, or its content was
   * permanently abandoned — `nodes()` threw or rejected, or what it returned
   * was never inserted (`nodes()` is never called again). What it registered
   * through a captured `lifecycleScope()` is disposed then, once: its effects
   * and watches stop, a registration still waiting for a paused lifecycle to
   * resume never starts, and a `pendingContent()` on it is cancelled. The
   * boundary itself, its fallback and its error view are not affected. Cleared
   * before it runs: a teardown it runs may tear the boundary down, and that
   * finds nothing left to end.
   */
  const endContent = () => {
    const owner = contentOwner;
    contentOwner = null;
    owner?.stop();
  };
  // Settled once the outcome is shown, or dropped (see `settle`, teardown).
  const loaded = beginLoading(anchor);
  let isLoading = false;
  let generation = 0;
  let tornDown = false;

  /**
   * Lifecycle-safe removal. `dispose()` runs the node's teardowns (and its
   * descendants'); the detach afterwards is what a bare `removeChild` used to
   * do on its own.
   */
  const release = (node: Node | null) => {
    if (!node) return;
    dispose(node);
    node.parentNode?.removeChild(node);
  };

  /**
   * The parent `myGeneration` may still commit into, or `null` if it has lost
   * ownership — torn down, superseded, or the anchor was detached natively.
   */
  const commitTarget = (myGeneration: number): (Node & ParentNode) | null =>
    tornDown || myGeneration !== generation ? null : anchor.parentNode;

  const cleanupNodes = () => {
    release(currentNode);
    release(fallbackNode);
    currentNode = null;
    fallbackNode = null;
    endFallback();
  };

  const endFallback = () => {
    const owner = fallbackOwner;
    fallbackOwner = null;
    owner?.stop();
  };

  /**
   * Build and mount the fallback for `myGeneration`.
   *
   * The fallback factory is arbitrary user code and may synchronously tear the
   * boundary down or supersede it. A parent read *before* the factory runs is
   * therefore not evidence that the boundary still exists after it returns, so
   * ownership is revalidated — and the parent re-read — before the returned
   * node is adopted. A fallback that loses the race is disposed, not dropped.
   * (SUS-003)
   */
  const showFallback = (myGeneration: number) => {
    if (fallbackNode || !props.fallback || tornDown) return;
    // Cheap pre-check: nothing to mount into yet, so don't run user code.
    if (!anchor.parentNode) return;

    let fallback: HTMLElement | (() => HTMLElement) | undefined;
    let end: ((ok: boolean) => void) | undefined;
    try {
      const factory = props.fallback;
      if (typeof factory === "function") {
        const owner = (fallbackOwner = frozen.run(() => structuralBinding(NOOP)));
        // A transaction, like the content below: a fallback that throws, or is
        // no element, gives back what it registered.
        [fallback, end] = owner.run(() => openDisposerTransaction(factory));
      } else fallback = factory;
    } catch (error) {
      console.error("[Suspense] Fallback error:", error);
      endFallback();
      return;
    }

    // Realm-agnostic, for the same reason the async check below is: an element
    // from an iframe or another jsdom realm fails `instanceof HTMLElement`, and
    // the fallback was then dropped in silence while the promise stayed
    // pending — a boundary showing nothing at all. `nodeType === 1` is what
    // "is an element" actually means, in any realm.
    const isElement = !!fallback && (fallback as unknown as Node).nodeType === 1;
    end?.(isElement);
    if (!isElement) {
      endFallback();
      return;
    }

    const parent = commitTarget(myGeneration);
    if (!parent) {
      release(fallback);
      endFallback();
      return;
    }

    fallbackNode = fallback;
    parent.insertBefore(fallbackNode, anchor.nextSibling);
  };

  const render = async () => {
    if (tornDown || isLoading) return;
    isLoading = true;
    const myGeneration = ++generation;
    let end: ((ok: boolean) => void) | undefined;

    try {
      const owner = contentOwner;
      // Ended before the render: the boundary is gone (see the guard above).
      if (owner === null) return;
      // A transaction, undecided until the content is known: content that
      // throws, rejects or is no node gives back what it registered, because
      // the error view takes its place.
      // Ended with the content's lifecycle too: a boundary torn down while the
      // content is pending releases what it registered at once.
      const [result, finish] = owner.run(() => ownedTransaction(props.nodes));
      end = finish;
      let element: HTMLElement;
      // Thenable by SHAPE, not `instanceof Promise`.
      //
      // `instanceof` asks which realm built the object. A promise from an
      // iframe, a `vm` context, a worker bridge or a polyfill is a perfectly
      // good promise and fails that test — it was then treated as a DOM node,
      // `insertBefore` threw, and the boundary rendered its error branch for
      // work that was about to succeed. Worse, the element the promise went on
      // to resolve to was never inserted and never disposed: live reactive
      // bindings attached to nothing.
      //
      // `await` already accepts any thenable, so shape is both the safer test
      // and the one that matches what the next line actually does.
      // A DOM node is never async work, even if it happens to expose `then`.
      // Custom elements can define one, and `nodeType` is the realm-agnostic
      // way to ask — `instanceof Node` would fail for a node from an iframe,
      // reintroducing the very cross-realm blindness this check replaced.
      const isNode = typeof (result as { nodeType?: unknown } | null)?.nodeType === "number";
      if (!isNode && result != null && typeof (result as PromiseLike<HTMLElement>).then === "function") {
        showFallback(myGeneration);
        element = await (result as PromiseLike<HTMLElement>);
      } else {
        element = result as HTMLElement;
      }
      end(typeof (element as { nodeType?: unknown } | null)?.nodeType === "number");
      settle(myGeneration, true, element);
    } catch (error) {
      end?.(false);
      console.error("[Suspense] Nodes error:", error);
      // A failed `nodes()` is final: the content's lifecycle ends now — not
      // when the error view is shown, which waits for a paused branch to
      // resume — so nothing it registered is caught up on that resume.
      endContent();
      settle(myGeneration, false, error);
    } finally {
      isLoading = false;
    }
  };

  // The commit of the settled outcome in progress, if any (see `settle`), and
  // the wait for the first render.
  const committing: CommitSlot = { cancel: NOOP };
  let dropWait: (() => void) | null = null;

  /**
   * Adopt the generation's outcome: the content (`ok`) or the error view.
   *
   * The single-shot `nodes()` is never called again. While the branch holding
   * the boundary is PAUSED, the fallback stays and the outcome waits: kept
   * detached, its bindings held so they do not react to state the outgoing
   * branch no longer owns, and adopted once the branch resumes. If the branch
   * ENDS instead, or the boundary is torn down, it is disposed, once. The
   * outcome's catch-up and the fallback's teardown run application code:
   * everything is checked again after each (see `commitWhenActive`), and the
   * parent re-read right before the insertion.
   */
  const settle = (myGeneration: number, ok: boolean, value: unknown): void => {
    let view: HTMLElement;
    if (ok) view = value as HTMLElement;
    else {
      view = document.createElement("div");
      view.className = "suspense-error";
      view.textContent = value instanceof Error ? value.message : "Failed to load";
    }
    commitWhenActive(committing, {
      held: frozen,
      node: view,
      owned: () => !tornDown && myGeneration === generation,
      // Never shown: the content (or what is left of it) is abandoned.
      discard: () => {
        release(view);
        endContent();
        loaded.cancel();
      },
      teardown: () => {
        if (!anchor.parentNode || !(currentNode || fallbackNode || fallbackOwner)) return false;
        cleanupNodes();
        return true;
      },
      insert: () => {
        const parent = commitTarget(myGeneration);
        if (!parent) {
          // Nowhere to show it: disposed, not dropped. Anything this
          // generation installed (the fallback) goes with it.
          release(view);
          cleanupNodes();
          endContent();
          loaded.cancel();
          return;
        }
        // Recorded before the insertion, which runs a custom element's
        // `connectedCallback`: the boundary's teardown from there reaches it.
        currentNode = view;
        try {
          parent.insertBefore(view, anchor.nextSibling);
        } catch (error) {
          // Nothing was inserted: released, its lifecycle ended, and the
          // outcome is the error view, as for a failing `nodes()`.
          if (currentNode === view) currentNode = null;
          release(view);
          endContent();
          console.error("[Suspense] Nodes error:", error);
          if (ok) settle(myGeneration, false, error);
          else loaded.cancel();
          return;
        }
        if (!tornDown && myGeneration === generation) loaded.done();
      },
    });
  };

  // Teardown. Invalidating the generation *before* releasing nodes is what
  // makes a late resolution permanently non-committing rather than merely
  // late: `commitTarget` fails closed from here on.
  // What the outlet renders sits after its anchor; a `when` / `match` branch
  // holding this anchor takes it along (see core/rendering/range.ts).
  registerNodesRange(anchor, () => [currentNode, fallbackNode]);
  registerDisposer(anchor, () => {
    tornDown = true;
    generation++;
    dropWait?.();
    dropWait = null;
    committing.cancel();
    cleanupNodes();
    endContent();
    loaded.cancel();
  });

  // Rendered in a microtask, in the owner scope the boundary was created in —
  // content built inside a route instance belongs to that instance's route.
  // In a branch that froze (began its leave) before this ran, the render
  // waits for it to resume, and never runs if it ends.
  const renderInScope = bindOwnerScope(() => {
    if (!tornDown) render();
  });
  queueMicrotask(
    bindOwnerScope(() => {
      dropWait = frozen.wait(renderInScope, NOOP);
    }),
  );

  return anchor;
}

// ============================================================================
// UTILITY FUNCTIONS
// ============================================================================

const LAZY_MARKER = Symbol.for("sibujs:lazy");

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
async function preloadRecords(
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
 * about each module that cannot be loaded; resolves whether all of them were.
 */
async function preloadPath(router: SibuRouter, path: string): Promise<boolean> {
  // The records a navigation to `path` would match, `trailingSlash` applied.
  const { matched } = router["createRouteContext"](path);
  if (matched.length === 0 || !("component" in matched[matched.length - 1])) return true;
  let loaded = true;
  await preloadRecords(router, matched, path, (error) => {
    loaded = false;
    console.warn("[Router] Preload failed:", error);
  });
  return loaded;
}

/** Whether `path` leads to the route that is already current. */
function isCurrentTarget(router: SibuRouter, path: string): boolean {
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

  await preloadPath(_routerRef.current, _routerRef.current["resolvePath"](to));
}

/**
 * Validates if a route exists
 */
/**
 * Current navigation generation for the active router, or `-1` when no router
 * exists (including after `destroyRouter()`).
 *
 * @internal Not part of the public API. Exists so asynchronous work that can
 * acquire DOM ownership — notably `hydrateRouter()`'s bootstrap — can prove it
 * has not been superseded. Capture before the async gap, re-check immediately
 * before committing. A URL comparison cannot serve this purpose: an A→B→A
 * navigation returns to the same URL under a *newer* generation, and stale work
 * must stay superseded.
 */
export function __getNavigationEpoch(): number {
  return _routerRef.current?.navigationEpoch ?? -1;
}

/**
 * Whether a named route is registered.
 *
 * @param name The route's `name`.
 * @returns `true` when a route with that name exists; `false` when it does not,
 * and also when no router has been created yet.
 */
export function hasRoute(name: string): boolean {
  if (!_routerRef.current) return false;
  return _routerRef.current["matcher"].findByName(name) !== null;
}

/**
 * Gets route information by name
 */
export function getRouteInfo(name: string): RouteDef | null {
  if (!_routerRef.current) return null;
  return _routerRef.current["matcher"].findByName(name);
}

/**
 * Builds a URL for a route
 */
export function buildURL(to: NavigationTarget): string {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  return _routerRef.current["resolvePath"](to);
}

// ============================================================================
// CLEANUP
// ============================================================================

export function destroyRouter(): void {
  // Clean up Route-rendered DOM nodes
  destroyOutlets();

  if (_routerRef.current) {
    _routerRef.current.destroy();
    _routerRef.current = null;
  }
}

// Cleanup on page unload.
// Use `pagehide` instead of `beforeunload` so the browser's back/forward
// cache (bfcache) is not disabled. Only actually destroy when the page is
// being discarded (persisted === false); if it may be restored from bfcache,
// keep the router intact so a user returning via Back sees a working app.
//
// Previously registered at module top-level — that contradicts the package's
// `sideEffects: false` claim and fires per-import in test/HMR loops. Now
// installed lazily on first `createRouter()` call and de-duplicated via
// the `_routerPagehideHandler` module variable.
let _routerPagehideHandler: ((event: PageTransitionEvent) => void) | null = null;

function ensureRouterPagehide(): void {
  if (_routerPagehideHandler || typeof window === "undefined") return;
  _routerPagehideHandler = (event: PageTransitionEvent) => {
    if (event.persisted === false) {
      destroyRouter();
    }
  };
  window.addEventListener("pagehide", _routerPagehideHandler);
}

/**
 * Remove the module-level `pagehide` listener. Intended for HMR and tests —
 * normal apps never need to call this (the listener is page-lifetime).
 *
 * @internal
 */
export function __removeRouterPagehideHandler(): void {
  if (_routerPagehideHandler && typeof window !== "undefined") {
    window.removeEventListener("pagehide", _routerPagehideHandler);
    _routerPagehideHandler = null;
  }
}

// ============================================================================
// OUTLET COMPONENT (for nested routes / layouts)
// ============================================================================

/**
 * Outlet renders the child route component within a layout.
 * Use inside a parent route's component to render matched children. Each
 * level renders the next one: with three nested records, `Route()` renders the
 * first, its `Outlet()` the second, and the second's `Outlet()` the third.
 *
 * The child is remounted when the matched child record changes or when its
 * instance key does: by default the params that record declares, so a
 * child-only param change remounts the child and leaves the layout in place
 * (see `RouteBase.key`).
 */
export function Outlet(): Node {
  const anchor = document.createComment("route-outlet-nested");
  const parentScope = activeRouteScope();
  const adoptScope = captureScope();
  // Captured while the outlet is created, in its structural context: whether
  // the branch holding it has since frozen (begun its leave). Every async
  // continuation re-checks it before running a component factory or
  // committing, and leaves the outgoing content as it is when it has.
  const frozen = captureFrozen();
  const gate = pauseGate(frozen);
  let currentNode: Node | null = null;
  let currentChild: RouteDef | null = null;
  // Instance key (see `RouteBase.key`) of the mounted child.
  let currentKey: string | null = null;
  // Mirror Route()'s "latest wins" guard so a superseded child load cannot
  // resurrect stale content after a newer navigation.
  let navSeq = 0;
  // Declared before `update` so the update pass can actually consult it. A
  // pending child load that resolves after teardown must lose ownership
  // permanently — including the right to run user component code. (OUT-002)
  let outletTorn = false;
  // Pending until the current pass commits (see `Route`).
  const loaded = outletProgress(anchor, gate);
  // Re-runs a pass that could not tell its level yet (see `outletDepth`).
  const built = outletWait(bindOwnerScope(() => whenActive(gate, update)));
  // Settles a pass that has nothing to show (see `settleEmpty`).
  const empty = outletWait(() => loaded.done());

  const clearCurrent = () => {
    if (currentNode) {
      // Dispose first so the child's reactive bindings/listeners are released —
      // a bare removeChild would leak them on every nested navigation.
      disposeOwned(currentNode);
      if (currentNode.parentNode) currentNode.parentNode.removeChild(currentNode);
      currentNode = null;
    }
    currentChild = null;
    currentKey = null;
  };

  /**
   * The parent `seq` may still commit into, or `null` if this pass has lost
   * ownership — outlet torn down, superseded by a newer pass, or the anchor
   * detached. Read fresh at every check: a parent captured before user code ran
   * is not evidence that the outlet is still mounted now.
   */
  const commitTarget = (seq: number): (Node & ParentNode) | null =>
    outletTorn || seq !== navSeq ? null : anchor.parentNode;

  /** As in `Route()`: a pass blocked only by a detached anchor re-runs on attach. */
  const retryIfDetached = (seq: number) => {
    if (!outletTorn && seq === navSeq && !anchor.parentNode) attachWait.request();
  };

  /** Lifecycle-safe discard of a node this pass built but may not commit. */
  const release = (node: Node | null) => {
    if (!node) return;
    disposeOwned(node);
    node.parentNode?.removeChild(node);
  };

  const update = async () => {
    routerRevision();
    const router = _routerRef.current;
    if (outletTorn || !router) return;
    built.cancel();
    empty.cancel();
    const seq = ++navSeq;
    // A pass still building the previous instance is abandoned now, by
    // application code that may end this pass (see `Route`).
    gate.next();
    if (outletTorn || seq !== navSeq || _routerRef.current !== router) return;
    loaded.start(router, currentNode !== null);
    // The enclosing layout instance's route. It changes only when the layout's
    // outlet keeps the layout across a navigation — an outgoing layout's
    // Outlet never sees the next route, so it leaves its child alone until
    // the layout itself is disposed.
    const route = scopedRoute(_routerRef.current);

    // Left the nested area (or matched a flat route): drop any stale child so
    // the layout doesn't keep rendering the previous page's content.
    const depth = outletDepth(_routerRef.current, parentScope, anchor, 1, built);
    if (depth === null) return;
    if (route.matched.length <= depth) {
      clearCurrent();
      settleEmpty(route, empty, !outletTorn && seq === navSeq);
      return;
    }

    // Render the next matched record down: a layout, whose own Outlet renders
    // the one after it, or the page itself.
    const index = renderedIndex(route.matched, depth);
    const childRoute = route.matched[index];
    if (!childRoute || !("component" in childRoute)) {
      clearCurrent();
      loaded.done();
      return;
    }

    // Same child instance still applies — nothing to do. The key covers the
    // params declared by the record this outlet renders (and any record it
    // passed over to reach it). Which outlet remounts depends on where a param is
    // declared: with `/users` → child `/:id/posts`, `/users/1/posts` →
    // `/users/2/posts` remounts only this child and the layout keeps its
    // instance; with `/users/:id` → child `/posts`, the id is the LAYOUT's own
    // param, so `Route()` remounts the layout and this outlet with it.
    const key = instanceKey(childRoute, route.matched.slice(depth, index + 1), route);
    if (childRoute === currentChild && key === currentKey && currentNode) {
      // Kept across this navigation: the child follows it.
      updateInstanceRoute(currentNode, route);
      loaded.done();
      return;
    }

    try {
      // Use a composite cache key so parent and child don't collide
      const cacheKey = `${route.path}\0${index}\0${childRoute.path}`;
      // Resolving the plan never invokes the component factory. (LOAD-001)
      const plan = await _routerRef.current.loadPlan(childRoute, cacheKey);

      // A paused branch (playing a leave) builds nothing until it resumes; the
      // checks below then revalidate the pass. Re-checked after every
      // notification.
      while (gate.held()) if (!(await gate.until())) return;

      // First ownership check: a newer navigation superseded us while loading,
      // or the outlet was disposed. Deliberately *before* instantiation so
      // stale work never invokes user code at all. (OUT-002)
      if (!commitTarget(seq)) {
        retryIfDetached(seq);
        return;
      }

      // Create exactly one instance. Arbitrary user code: it may synchronously
      // navigate, dispose this outlet's owner, or otherwise invalidate the
      // generation — an `await` is not the only way ownership moves.
      const node = await instantiateScoped(
        _routerRef.current,
        plan,
        childRoute,
        cacheKey,
        route,
        keyedScope(adoptScope, childRoute.path),
        gate,
        () => commitTarget(seq) !== null,
        index,
      );

      // Ownership is checked again at every step before the insertion (the
      // node's catch-up, the outgoing child's teardown), and the parent
      // re-read right before it. The node already exists and owns lifecycle
      // resources by now, so a stale pass disposes it instead of dropping
      // the reference. (OUT-001)
      await commitPass(gate, {
        node,
        owned: () => !outletTorn && seq === navSeq,
        discard: () => release(node),
        teardown: () => {
          if (!node || !anchor.parentNode || !currentNode) return false;
          clearCurrent();
          return true;
        },
        insert: () => {
          const parent = commitTarget(seq);
          if (!parent) {
            release(node);
            retryIfDetached(seq);
            return;
          }
          if (node) {
            // Recorded before the insertion, as in `Route`: a custom
            // element's `connectedCallback` may tear the outlet down.
            currentNode = node;
            currentChild = childRoute;
            currentKey = key;
            try {
              parent.insertBefore(node, anchor.nextSibling);
            } catch (error) {
              if (currentNode === node) {
                currentNode = null;
                currentChild = null;
                currentKey = null;
              }
              release(node);
              throw error;
            }
          }
          if (!outletTorn && seq === navSeq) loaded.done();
        },
      });
    } catch (error) {
      // Reported when observed; a cancellation is not a failure.
      if (cancellations.has(error as object) || outletTorn || seq !== navSeq) return;
      console.error("[Outlet] Failed to render child route:", error);
      // No error view: the failure is the current pass's terminal outcome.
      // Nothing was committed for it, so it releases the readiness without
      // content.
      loaded.cancel();
    }
  };

  const attachWait = attachRetry(anchor, () => whenActive(gate, update));
  // Anchored, as in `Route`.
  const outletTeardown = reactiveBinding(() => {
    void update();
  }, anchor);
  if (!anchor.parentNode) {
    // The deferred first pass must read the same route the binding does: the
    // enclosing instance's, carried by the owner scope.
    // Not inside a branch that froze (began its leave) before this ran.
    queueMicrotask(
      bindOwnerScope(() => {
        whenActive(
          gate,
          bindOwnerScope(() => {
            if (anchor.parentNode) update();
          }),
        );
      }),
    );
  }
  const outletCleanup = () => {
    if (outletTorn) return;
    unregister();
    // Order matters: mark torn and invalidate the generation *first*, so every
    // pending continuation permanently loses ownership before anything else is
    // released.
    outletTorn = true;
    navSeq++;
    gate.close();
    loaded.cancel();
    outletTeardown();
    attachWait.cancel();
    built.cancel();
    empty.cancel();
    if (currentNode) {
      disposeOwned(currentNode);
      if (currentNode.parentNode) currentNode.parentNode.removeChild(currentNode);
      currentNode = null;
    }
    currentChild = null;
    currentKey = null;
  };
  // What the outlet renders sits after its anchor; a `when` / `match` branch
  // holding this anchor takes it along (see core/rendering/range.ts).
  registerNodesRange(anchor, () => [currentNode]);
  registerDisposer(anchor, outletCleanup);
  const unregister = registerOutlet(outletCleanup);
  return anchor;
}

// ============================================================================
// DYNAMIC ROUTE MANAGEMENT
// ============================================================================

/**
 * Add a route at runtime, nested under the record whose full path is
 * `parentPath` when one is given (joined like a child in the route table).
 * Accepts the `{ path, lazy }` shorthand, as `createRouter()` does.
 */
export function addRoute(route: RouteDef, parentPath?: string): void {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  _routerRef.current.addRoute(route, parentPath);
}

/**
 * Remove a route at runtime.
 */
export function removeRoute(path: string): void {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");
  _routerRef.current.removeRoute(path);
}

// ============================================================================
// ROUTER STATE MANAGEMENT
// ============================================================================

/**
 * routerState provides centralized reactive access to router state.
 */
export function routerState(): {
  currentPath: () => string;
  params: () => Params;
  query: () => Params;
  queryAll: () => QueryValues;
  hash: () => string;
  meta: () => RouteMeta;
  isNavigating: () => boolean;
  isReady: () => boolean;
} {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");

  const router = _routerRef.current;
  // Route reads are scoped like `route()`: inside a route instance they are
  // that instance's committed route.
  return {
    currentPath: () => scopedRoute(router).path,
    params: () => scopedRoute(router).params,
    query: () => scopedRoute(router).query,
    queryAll: () => scopedRoute(router).queryAll,
    hash: () => scopedRoute(router).hash,
    meta: () => scopedRoute(router).meta,
    isNavigating: () => router.isNavigating,
    isReady: () => router.isReady,
  };
}

// ============================================================================
// ROUTER PLUGIN ECOSYSTEM
// ============================================================================

export interface RouterPlugin {
  name: string;
  /** After every committed navigation (an `afterEach` hook). */
  onNavigate?: (to: RouteContext, from: RouteContext) => void;
  /**
   * When a navigation fails with an unexpected error (failure reason
   * `"error"`). A guard's refusal, a superseded navigation and a duplicate are
   * expected outcomes and do not call it.
   */
  onError?: (error: Error, to: RouteContext) => void;
  /**
   * Once the router's initial navigation has settled (committed or failed):
   * at once if it already has. Not called for a router destroyed or replaced
   * before then, nor after the plugin was removed.
   */
  onReady?: () => void;
}

const routerPlugins: RouterPlugin[] = [];

/**
 * Register a router plugin (analytics, breadcrumbs, permissions, etc.).
 *
 * Call it after `createRouter()`: the hooks attach to the router that exists
 * when the plugin is registered.
 *
 * @returns A function that unregisters the plugin and detaches its hooks.
 */
export function routerPlugin(plugin: RouterPlugin): () => void {
  routerPlugins.push(plugin);
  const router = _routerRef.current;
  let active = true;

  if (!router) {
    devWarnLazy(() => `routerPlugin("${plugin.name}"): no router exists yet. Call createRouter() first.`);
  }

  if (router && plugin.onReady) {
    const notifyReady = (): void => {
      // Revalidated when the wait ends: destroy() releases `whenNavigated()`
      // as well, and a destroyed or replaced router is not announced.
      if (!active || !router.initialNavigationSettled) return;
      try {
        // Called on the plugin, so a method can read `this`.
        plugin.onReady?.();
      } catch (error) {
        console.error("[Router] onReady hook error:", error);
      }
    };
    // `isReady` turns true before the initial guards run, so it is not the
    // signal: wait for the initial navigation's outcome unless it is in.
    if (router.initialNavigationSettled) notifyReady();
    else void router.whenNavigated().then(notifyReady);
  }

  // The hooks call the plugin's methods on the plugin, as `onNavigate` always
  // did, so a method can read `this`.
  const removeAfterEach =
    router && plugin.onNavigate ? router.afterEach((to, from) => plugin.onNavigate?.(to, from)) : null;
  const removeOnError =
    router && plugin.onError ? router.onNavigationError((error, to) => plugin.onError?.(error, to)) : null;

  return () => {
    active = false;
    const idx = routerPlugins.indexOf(plugin);
    if (idx !== -1) routerPlugins.splice(idx, 1);
    removeAfterEach?.();
    removeOnError?.();
  };
}

// ============================================================================
// ROUTE TRANSITIONS
// ============================================================================

export interface RouteTransitionOptions {
  enterClass?: string;
  leaveClass?: string;
  duration?: number;
}

// Shared by duplicate copies of this module, as the router is.
const _routeTransition = globalSingleton(Symbol.for("sibujs.router.transition.v1"), () => ({
  options: null as RouteTransitionOptions | null,
}));

/**
 * Configure route transition animations.
 */
export function setRouteTransition(options: RouteTransitionOptions): void {
  _routeTransition.options = options;
}

/**
 * Get current route transition options.
 */
export function getRouteTransition(): RouteTransitionOptions | null {
  return _routeTransition.options;
}

// ============================================================================
// MEMORY ROUTER (for testing)
// ============================================================================

/**
 * createMemoryRouter creates a `"memory"` router starting at `initialPath`: it
 * keeps its location and its history entries itself and never reads or writes
 * `window.location` or `history` (`back()`, `forward()` and `go()` move
 * through its own entries). Useful for testing and SSR.
 */
export function createMemoryRouter(
  routes: RouteDef[],
  initialPath = "/",
): {
  router: SibuRouter;
  currentPath: () => string;
  push: (path: string) => Promise<NavigationResult>;
} {
  // A memory router: a hash-mode router here wrote `history` on every push,
  // listened to `hashchange`, and ignored `initialPath`.
  const router = createRouter(routes, { mode: "memory", url: initialPath });

  return {
    router,
    currentPath: () => router.currentRoute.path,
    push: (path: string) => router.push(path),
  };
}
