/** The public types of the router. */
import type { Component as PublicComponent } from "../../core/rendering/types";
import type { RouteHead, RouterHeadOptions } from "../routeHead";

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
  /**
   * The path. What the route has as text is written as the route has it: for
   * `/área/:id` it is `/área/42`, also when the address bar, a reload, Back or a
   * request says `/%C3%A1rea/42`. The rest (params, a wildcard's part) is as it was
   * written, so compare `params` rather than that.
   */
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

export type GuardResult = boolean | NavigationTarget | Promise<boolean | NavigationTarget>;

/**
 * A route's `beforeEnter` guard: `true` lets the navigation through, `false`
 * cancels it, a target (`"/login"`, `{ name: "login" }`) redirects to it.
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

/** `next()` or `next(true)` lets the navigation through, `false` or an `Error` ends it, a target redirects to it. */
export type NavigationNext = (result?: boolean | NavigationTarget | Error) => void;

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
  /** Other paths that show this record. Not its `children`, which are under its own path only. */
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
   * Called untracked with the committed route, and once more with its address
   * percent-encoded if it is not: the instance stays when either key does, so
   * it does not matter who wrote the address. `KeepAliveRoute()` keeps one instance
   * per full location, and goes by the key only for a layout it does not cache; it
   * calls the function all the same, so that one must not throw.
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
   *   scrolling the server's markup. If the element `to.hash` names is not there
   *   yet, it is called a second time when the page has arrived, as above.
   *   When the browser restores the position of that page (a reload, coming back
   *   from another site), or the reader has already scrolled it, what the hook
   *   returns for it is ignored. If the browser cannot, because the page comes
   *   later, the router restores it then.
   * - It is not called for a navigation that a newer one replaced before its
   *   page was shown. For the newer one, `from` is then the route the reader still
   *   has on screen, not the one that was never shown.
   * - An exception it throws is reported to the console but never retroactively fails an
   *   already-committed navigation: `NavigationResult.success` stays `true` and
   *   `currentRoute` stays authoritative.
   * - Returning a falsy value means "do not scroll" and is not an error. On a
   *   back/forward navigation the reader then gets `savedPosition`, as a browser
   *   restores it: while this option is set, the router sets
   *   `history.scrollRestoration` to `"manual"`, because the browser would scroll
   *   the outgoing page (a reload is still restored by the browser). To restore
   *   nothing, set it to `"manual"` yourself, before or right after
   *   `createRouter()`.
   * - `savedPosition` is the scroll position the destination history entry
   *   had when the user left it, on a back/forward navigation (`popstate`, or
   *   `hashchange` in hash mode) to an entry this router has seen, even one
   *   with the same URL as the entry being left (the hook still runs, though
   *   the route does not change); `null` on a
   *   push, a replace, the first navigation (a reload), and in a memory
   *   router. Positions are kept in `sessionStorage` when the page is left, so
   *   those of other entries survive a reload. To recognise its entries the router adds a key to the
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
   * trigger. A route added or replaced later counts too: `addRoute()` and
   * `updateRoutes()` try again for the `"visible"` links in view. Links the router does not navigate itself (external, `target`,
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
   * has nothing to wait for, and with the outlet; it stays when a newer
   * navigation has to wait as well. It is inserted in the document flow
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
  /** The page that failed or was refused: where the redirects had led by then. */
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

export type NavigationTarget =
  | string
  | { path?: string; name?: string; params?: Params; query?: NavigationQuery; hash?: string };
