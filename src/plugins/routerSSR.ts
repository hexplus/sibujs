// ============================================================================
// ROUTER SSR INTEGRATION
// Server-side route resolution with client-side hydration continuity.
// ============================================================================
//
// Security notes (see WORK_LOG.md § "SSR security hardening"):
//
//  - `params` and `query` objects are created with `Object.create(null)`
//    and guarded against prototype-pollution keys (`__proto__`, `constructor`,
//    `prototype`). A route like `/:__proto__` cannot poison `Object.prototype`.
//  - `parseURL` wraps `decodeURIComponent` in try/catch so malformed
//    percent-sequences do not crash server-side rendering (DoS vector).
//  - `serializeRouteState` escapes `<`, `>`, `&`, `U+2028`, `U+2029` and
//    supports an optional `nonce` for strict-CSP compatibility.

import type { OpenRoot } from "../core/rendering/root";
import { escapeScriptJson, renderOwnedToString, type TrustedHTML } from "../platform/ssr";
import { isUnsafeKey, readOwnGlobal } from "../utils/guards";
import { serializeHeadEntry } from "../utils/headEntry";
import { sanitizeUrl } from "../utils/sanitize";
import {
  type CompiledRoutePattern,
  compareRouteSpecificity,
  compileRoutePattern,
  encodePath,
  encodeRoutePath,
  isOtherSpelling,
  isPatternRoutePath,
  joinRoutePath,
  leavesPath,
  matchRoutePath,
  matchSlashes,
  rootedPath,
  trimTrailingSlashes,
} from "./routePattern";
import type { RouteContext, RouteDef } from "./router";
import { createRouter } from "./router";
import type { SibuRouter } from "./router/sibuRouter";
import { paramsIdentity, samePath } from "./router/urls";
import { last } from "./router/utils";

// ============================================================================
// TYPES & INTERFACES
// ============================================================================

/**
 * Serializable route state that can be transferred from server to client.
 */
export interface SSRRouteState {
  path: string;
  params: Record<string, string>;
  query: Record<string, string>;
  hash: string;
  meta: Record<string, unknown>;
  name?: string;
}

/**
 * Simple route definition for SSR (subset of full RouteDef).
 */
export interface SSRRouteDef {
  path: string;
  name?: string;
  meta?: Record<string, unknown>;
  component: () => HTMLElement;
  redirect?: string;
  /** Other paths for the same route, as in the browser router. */
  alias?: string | string[];
  children?: SSRRouteDef[];
}

/**
 * How the server resolver treats a trailing slash, as the browser router's
 * option of the same name does.
 */
export interface SSRRouteOptions {
  /**
   * `"strict"` (default, as in the browser router): `/about/` and `/about` are
   * different paths, and a route declared `"about/"` matches only `/about/`.
   * `"ignore"`: a trailing slash is dropped from the URL and from route paths
   * before matching. Use the same value as the browser router the page
   * hydrates into (`hydrateRouter` passes it on).
   */
  trailingSlash?: "strict" | "ignore";
}

// ============================================================================
// INTERNAL: SECURITY HELPERS
// ============================================================================

/** Create a plain object without `Object.prototype` in its chain, for use as an untrusted-key map. */
function nullObject(): Record<string, string> {
  return Object.create(null) as Record<string, string>;
}

// ============================================================================
// INTERNAL: URL PARSING (no browser APIs)
// ============================================================================

/**
 * Parse a URL string into its constituent parts without any DOM API (the query
 * uses `URLSearchParams`, a global in every server runtime, as the browser
 * router does). Handles path, query string, and hash fragment.
 *
 * Security: resilient to malformed percent-sequences (never throws) and
 * blocks prototype-pollution keys.
 */
function parseURL(url: string): { path: string; query: Record<string, string>; hash: string } {
  let remaining = url;
  let hash = "";
  let queryString = "";

  // Extract hash
  const hashIndex = remaining.indexOf("#");
  if (hashIndex !== -1) {
    hash = remaining.slice(hashIndex + 1);
    remaining = remaining.slice(0, hashIndex);
  }

  // Extract query string
  const queryIndex = remaining.indexOf("?");
  if (queryIndex !== -1) {
    queryString = remaining.slice(queryIndex + 1);
    remaining = remaining.slice(0, queryIndex);
  }

  // The remaining part is the path
  const path = remaining || "/";

  // Parse the query exactly as the browser router does (`URLSearchParams`:
  // `+` is a space, `%XX` is decoded, a repeated key keeps its last value), so
  // `?q=hello+world` gives the server and the hydrated client the same value.
  // Decoding with `decodeURIComponent` kept the `+`, so the two disagreed.
  const query = nullObject();
  if (queryString) {
    for (const [key, value] of new URLSearchParams(queryString)) {
      if (isUnsafeKey(key)) continue;
      query[key] = value;
    }
  }

  return { path, query, hash };
}

// ============================================================================
// INTERNAL: ROUTE PATTERN MATCHING (no browser APIs)
// ============================================================================

// Routes are selected exactly as the browser router selects them (see
// ./routePattern): the table is flattened with nested and alias paths, an exact
// path wins, and pattern routes are tried most-specific-first with the shared
// matcher. Trying routes in declaration order (children before their parent)
// let `/:slug` declared before `/settings` win `/settings` here while the
// browser picked `/settings`, so hydration started from another route.

interface MatchResult {
  /** The path as the route writes it (see `matchRoutePath`). */
  path: string;
  route: SSRRouteDef;
  params: Record<string, string>;
  matched: SSRRouteDef[];
  /** The full path of the route, with its params. */
  pattern: string;
}

interface TableEntry {
  path: string;
  route: SSRRouteDef;
  chain: SSRRouteDef[];
  alias: boolean;
  compiled: CompiledRoutePattern | null;
}

/**
 * Every full path (nested and alias paths included) mapped to its route and
 * the chain of routes leading to it, indexed the way the browser router
 * indexes its table: percent-encoded, as a request's path is, and a later route
 * with the same full path replaces an earlier one.
 */
function buildRouteTable(
  routes: SSRRouteDef[],
  keepTrailingSlash: boolean,
  parentPath = "",
  ancestors: SSRRouteDef[] = [],
  table = new Map<string, TableEntry>(),
): Map<string, TableEntry> {
  for (const route of routes) {
    const fullPath = joinRoutePath(parentPath, route.path, keepTrailingSlash);
    const chain = [...ancestors, route];
    const index = (path: string, alias: boolean): void => {
      const key = encodeRoutePath(path);
      const entry = { path, route, chain, alias, compiled: null };
      const before = table.get(key);
      if (!isOtherSpelling(before, entry, keepTrailingSlash) && !leavesPath(before, entry)) table.set(key, entry);
    };
    index(fullPath, false);
    if (route.alias) {
      for (const alias of Array.isArray(route.alias) ? route.alias : [route.alias]) {
        index(joinRoutePath(parentPath, alias, keepTrailingSlash), true);
      }
    }
    if (route.children && route.children.length > 0) {
      buildRouteTable(route.children, keepTrailingSlash, fullPath, chain, table);
    }
  }
  return table;
}

/**
 * Match a path against the route table. Returns the matched route, extracted
 * params, and the chain of matched routes.
 *
 * Security: params object is prototype-free; forbidden keys are silently dropped.
 */
function matchRoute(path: string, routes: SSRRouteDef[], keepTrailingSlash: boolean): MatchResult | null {
  const table = buildRouteTable(routes, keepTrailingSlash);

  const encodedPath = encodePath(path);
  const exact = table.get(encodedPath);
  if (exact && !isPatternRoutePath(exact.path)) {
    return { path: exact.path, route: exact.route, params: nullObject(), matched: exact.chain, pattern: exact.path };
  }

  const patterns = [...table.values()].filter((entry) => isPatternRoutePath(entry.path));
  patterns.sort((a, b) => compareRouteSpecificity(a.path, b.path));
  for (const entry of patterns) {
    const routePath = entry.path;
    const params = nullObject();
    const compiled = (): CompiledRoutePattern => {
      entry.compiled ??= compileRoutePattern(routePath);
      return entry.compiled;
    };
    const written = matchRoutePath(path, encodedPath, routePath, compiled, params);
    if (written !== null) {
      return { path: written, route: entry.route, params, matched: entry.chain, pattern: routePath };
    }
  }

  return null;
}

/**
 * Normalize a path by collapsing repeated slashes; the trailing slash is removed only when `keepTrailingSlash` is false.
 */
function normalizePath(path: string, keepTrailingSlash: boolean): string {
  return trimmed(path, keepTrailingSlash).replace(/\/+/g, "/");
}

function trimmed(path: string, keepTrailingSlash: boolean): string {
  return keepTrailingSlash ? path : trimTrailingSlashes(path) || "/";
}

// ============================================================================
// ROUTE STATE SERIALIZATION KEY
// ============================================================================

const SSR_ROUTE_STATE_KEY = "__SIBU_ROUTE_STATE__";

// Maximum redirect depth to prevent infinite loops
const MAX_REDIRECT_DEPTH = 10;

// ============================================================================
// PUBLIC API
// ============================================================================

/**
 * Resolve a route on the server without any browser APIs.
 * Performs route matching, param extraction, query parsing.
 * Does NOT use window, history, or any browser globals.
 *
 * Repeated slashes are one (`//admin` is `/admin`), and `..` is a segment like any other.
 * Where something in front of the application decides by the path of the request, compare
 * that with `route.path`, or use `renderRoute()`, which redirects to the page's own address.
 */
export function resolveServerRoute(
  url: string,
  routes: SSRRouteDef[],
  options?: SSRRouteOptions,
): { route: SSRRouteState; component: (() => HTMLElement) | null; redirect?: string } {
  return resolveServerRouteInternal(url, routes, 0, options?.trailingSlash !== "ignore");
}

function resolveServerRouteInternal(
  url: string,
  routes: SSRRouteDef[],
  depth: number,
  keepTrailingSlash: boolean,
): { route: SSRRouteState; component: (() => HTMLElement) | null; redirect?: string } {
  const { path: written, query, hash } = parseURL(url);
  // A request's path is matched as it was sent, `..` and `\` included: what is in front of
  // the application (a proxy, a login check on `/admin`) has not taken `/x/../admin` for
  // `/admin`. A redirect is the application's own.
  const path = depth === 0 && written.startsWith("/") ? written : rootedPath(written);
  const normalizedPath = normalizePath(path, keepTrailingSlash);

  const match = matchSlashes(trimmed(path, keepTrailingSlash), (at) => matchRoute(at, routes, keepTrailingSlash));

  if (!match) {
    // No route matched -- return a state with the requested path and null component
    return {
      route: {
        path: normalizedPath,
        params: nullObject(),
        query,
        hash,
        meta: {},
      },
      component: null,
    };
  }

  const { route: matchedDef, params } = match;

  // Handle redirects (follow up to MAX_REDIRECT_DEPTH)
  if (matchedDef.redirect) {
    if (depth >= MAX_REDIRECT_DEPTH) {
      // Too many redirects, stop and return what we have
      return {
        route: {
          path: match.path,
          params,
          query,
          hash,
          meta: matchedDef.meta || {},
          name: matchedDef.name,
        },
        component: null,
        redirect: matchedDef.redirect,
      };
    }

    // Warn about absolute URL redirects (potential open redirect vulnerability)
    if (typeof matchedDef.redirect === "string" && /^https?:\/\/|^\/\//i.test(matchedDef.redirect)) {
      console.warn(
        `[SibuJS Router SSR] Redirect to absolute URL "${matchedDef.redirect}" detected. Use relative paths for safer redirects.`,
      );
    }
    // Follow the redirect
    return resolveServerRouteInternal(matchedDef.redirect, routes, depth + 1, keepTrailingSlash);
  }

  const routeState: SSRRouteState = {
    path: match.path,
    params,
    query,
    hash,
    meta: matchedDef.meta || {},
    name: matchedDef.name,
  };

  return {
    route: routeState,
    component: matchedDef.component || null,
    redirect: undefined,
  };
}

/**
 * Render a route's component to HTML string on the server.
 * Combines route resolution with renderToString.
 *
 * The result is the route's markup and its state only: a title, scripts and
 * links belong to the document, so pass them to {@link renderRouteToDocument}.
 *
 * @param options `trailingSlash` (see {@link SSRRouteOptions}). Its `title`,
 * `scripts` and `links` are unused, accepted only so existing calls keep
 * compiling; they never affected the output.
 */
export function renderRouteToString(
  url: string,
  routes: SSRRouteDef[],
  options?: SSRRouteOptions & {
    /** @deprecated Unused: pass it to `renderRouteToDocument()`. */
    title?: string;
    /** @deprecated Unused: pass it to `renderRouteToDocument()`. */
    scripts?: string[];
    /** @deprecated Unused: pass it to `renderRouteToDocument()`. */
    links?: Record<string, string>[];
  },
): { html: string; state: SSRRouteState } {
  const resolved = resolveServerRoute(url, routes, options);

  // The route component builds a tree for this render only: disposed after
  // serialization so its bindings do not outlive the request.
  const html = resolved.component ? renderOwnedToString(resolved.component) : "";

  return {
    html,
    state: resolved.route,
  };
}

/**
 * Generate the full HTML document for a route including serialized state.
 * Uses renderToDocument pattern with embedded route state.
 *
 * Security: meta/link attribute names are validated against
 * `SAFE_ATTR_NAME`, URL attributes are routed through `sanitizeUrl`,
 * `title` is HTML-escaped, and the embedded state script escapes
 * `U+2028` / `U+2029` plus the usual `<`/`>`/`&` trio.
 */
export function renderRouteToDocument(
  url: string,
  routes: SSRRouteDef[],
  options?: SSRRouteOptions & {
    title?: string;
    meta?: Record<string, string>[];
    links?: Record<string, string>[];
    scripts?: string[];
    headExtra?: TrustedHTML;
    nonce?: string;
  },
): string {
  const { html, state } = renderRouteToString(url, routes, { trailingSlash: options?.trailingSlash });
  const opts = options || {};

  // The SAME shared pipeline `renderToDocument` and `Head()` run: raw duplicate
  // case-insensitive names rejected first, then name filtering and value
  // sanitization, and only then the meta-refresh verdict — on the effective
  // snapshot, so what is validated is what is serialized.
  const metaTags = (opts.meta || [])
    .map((attrs) => serializeHeadEntry("meta", attrs))
    .filter(Boolean)
    .join("\n    ");

  const linkTags = (opts.links || [])
    .map((attrs) => serializeHeadEntry("link", attrs))
    .filter(Boolean)
    .join("\n    ");

  // Build script tags (external scripts) — `src` goes through the CANONICAL
  // sanitizer, not a local blocklist.
  const scriptTags = (opts.scripts || [])
    .map((src) => {
      const safe = sanitizeUrl(String(src));
      if (!safe) return "";
      return `<script src="${escapeAttrLocal(safe)}"></script>`;
    })
    .filter(Boolean)
    .join("\n    ");

  // Serialize route state for client pickup
  const stateScript = serializeRouteState(state, opts.nonce);

  return `<!DOCTYPE html>
<html>
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    ${opts.title ? `<title>${escapeHtmlLocal(opts.title)}</title>` : ""}
    ${metaTags}
    ${linkTags}
    ${opts.headExtra || ""}
  </head>
  <body>
    <div id="app">${html}</div>
    ${stateScript}
    ${scriptTags}
  </body>
</html>`;
}

/**
 * Serialize route state for embedding in HTML.
 * Uses a specific key (__SIBU_ROUTE_STATE__) distinct from the generic SSR data key.
 *
 * Security: escapes `<`/`>`/`&` and the ES line-terminator pairs
 * `U+2028` / `U+2029`. Supports an optional `nonce` attribute for
 * strict-CSP compatibility.
 */
export function serializeRouteState(state: SSRRouteState, nonce?: string): string {
  const json = escapeScriptJson(JSON.stringify(state));
  const nonceAttr = nonce ? ` nonce="${escapeAttrLocal(nonce)}"` : "";
  return `<script${nonceAttr}>window.${SSR_ROUTE_STATE_KEY}=${json}</script>`;
}

/**
 * Deserialize route state on the client from server-embedded data.
 * Reads from window.__SIBU_ROUTE_STATE__.
 */
export function deserializeRouteState(): SSRRouteState | undefined {
  // Own property only — an element with `id="__SIBU_ROUTE_STATE__"` is also
  // reachable as `window.__SIBU_ROUTE_STATE__`, and `hydrateRouter` branches on
  // this value's truthiness. See `readOwnGlobal`.
  return readOwnGlobal(SSR_ROUTE_STATE_KEY) as SSRRouteState | undefined;
}

/**
 * Initialize the client-side router from server-rendered state.
 *
 * Creates the global router with `createRouter(routes)`, which resolves the
 * live URL as its initial navigation, guards included, exactly as on a page
 * that was not server-rendered. When the page carries server route state, the
 * container (`options.container`, else `#app`) is then hydrated with the
 * component of the route the browser is actually on: the live URL wins over
 * the server's path, and a navigation committed before the hydration module
 * loads cancels it.
 *
 * Only the component of that route itself, as `renderRouteToString()` renders it on the
 * server: its layouts are not built. For nested routes use `renderRoute()`, and mount
 * `Route()` in the browser.
 *
 * @param routes The table of the browser router, whose pages may be `lazy` or `async` and have
 *   guards, or the one that `renderRouteToString()` takes.
 */
export function hydrateRouter(
  routes: RouteDef[] | SSRRouteDef[],
  options?: SSRRouteOptions & { container?: HTMLElement },
): void {
  // The browser router and the resolver below compare paths the same way.
  const trailingSlash = options?.trailingSlash;
  const routerOptions = trailingSlash ? { trailingSlash } : undefined;

  // 1. Deserialize route state from server
  const serverState = deserializeRouteState();
  if (!serverState) {
    // No server state found -- fall back to creating a normal client-side router.
    // This can happen when the page was not server-rendered.
    createRouter(routes as RouteDef[], routerOptions);
    return;
  }

  // 2. Create the client router. Its constructor resolves the initial route
  //    from `window.location`, which on hydration matches the URL the server
  //    rendered (and therefore `serverState.path`). We intentionally do NOT
  //    issue an explicit navigate() to `serverState.path` here: a real
  //    navigation would re-render and discard the server-rendered DOM, which is
  //    exactly what hydration must avoid. If the address bar and
  //    `serverState.path` ever diverge (e.g. a server-side normalization), the
  //    location-driven resolution reconciles to the live URL.
  const router = createRouter(routes as RouteDef[], routerOptions);

  // 3. Hydrate the existing DOM — for the route the BROWSER is actually on.
  //
  // The server's path and the live URL can disagree: stale cached HTML, a CDN
  // serving another route's document, a proxy rewrite, or a redirect landing
  // elsewhere. Resolving from `serverState.path` here produced the one state
  // the bootstrap invariant forbids — location and router agreeing on /b while
  // the DOM showed /a (RM-001).
  //
  // Because SibuJS uses replacement hydration, rendering the live route costs
  // nothing extra: the server subtree is discarded either way. So the live URL
  // always wins, and DOM / router / location end up describing one location.
  const container = options?.container || document.getElementById("app");
  if (!container) return;

  // The live URL selects WHICH route to render. The navigation generation
  // decides WHETHER this bootstrap is still allowed to commit. Those are two
  // different questions and must not be conflated — see RM-002.
  const bootstrapEpoch = router.navigationEpoch;
  const served = [...container.childNodes];

  import("../platform/ssr")
    .then(async ({ hydrate }) => {
      const { dispose, replaceChildrenSafely } = await import("../core/rendering/dispose");
      const { openRoot } = await import("../core/rendering/root");
      /** Takes away what the server sent, and nothing that has come into the container since. */
      const removeServed = () => {
        for (const node of served) {
          if (node.parentNode !== container) continue;
          dispose(node);
          node.remove();
        }
      };
      // Not a page that its guards may still refuse, or lead away from.
      await router.whenNavigated();
      for (;;) {
        // Final ownership check, immediately before the commit that replaces the
        // container's DOM. Any navigation committed since bootstrap began has
        // advanced the generation, so this bootstrap is permanently superseded —
        // including the A→B→A case, where the URL is identical again but the
        // generation is not. Router teardown advances it too.
        // Unless nothing has rendered into the container: a guard may lead away with a
        // navigation of its own, and the page it left must not stay on screen.
        const { currentRoute, navigationEpoch: epoch } = router;
        const { childNodes } = container;
        const untouched = childNodes.length === served.length && served.every((node, i) => node === childNodes[i]);
        if (router["destroyed"] || (epoch !== bootstrapEpoch && !untouched)) return;

        // The router's own route: a guard may have sent the reader to another address,
        // or added the route for this one.
        const { matched, path } = currentRoute;
        const page = matched[matched.length - 1];
        if (!page || !("component" in page) || typeof page.component !== "function") break;

        const parts: OpenRoot[] = [];
        const drop = () => {
          for (const part of parts) part.drop();
        };
        // The reader does not have to wait for a page that they have left, nor for it to
        // succeed: then the next one is looked at.
        let stopWaiting = () => {};
        const left = new Promise<undefined>((resolve) => {
          const stopNavigated = router.afterEach(() => resolve(undefined));
          // The page may never come, so what it has started ends here, not after a wait.
          const stopDestroyed = router.onDestroy(() => {
            drop();
            resolve(undefined);
          });
          stopWaiting = () => {
            stopNavigated();
            stopDestroyed();
          };
        });
        const isLeft = () => router.navigationEpoch !== epoch || router.currentRoute !== currentRoute;
        try {
          // As an outlet gets it: a `lazy` one is imported first.
          const component = await Promise.race([router.loadFactory(page, path), left]);
          if (isLeft()) continue;
          const open = (component: () => unknown) => {
            const part = openRoot(component);
            parts.push(part);
            return part.made;
          };
          let root = open(component as () => unknown) as HTMLElement;
          if (!root?.nodeType && typeof (root as unknown as PromiseLike<unknown>)?.then === "function") {
            const built = settledRoot(root, path, open, isLeft);
            root = (await Promise.race([built, left])) as HTMLElement;
            if (isLeft()) {
              drop();
              built.then((late) => {
                drop();
                dispose(late);
              }, drop);
              continue;
            }
          } else if (isLeft()) {
            // It has ended the router while it was built: the container may be another's by now.
            drop();
            continue;
          }
          // From here on it is the container's, not the router's.
          stopWaiting();
          for (const part of parts.splice(0)) part.keep(root);
          hydrate(() => root, container);
          return;
        } catch (error) {
          drop();
          if (isLeft()) continue;
          if (!isServedPage(router, serverState, currentRoute)) removeServed();
          throw error;
        } finally {
          stopWaiting();
        }
      }
      // A guard that failed has not refused the page: what the server sent stays.
      // It has nothing to say about an address that the reader has gone to since.
      const outcome = router.navigationEpoch === bootstrapEpoch ? router.initialOutcome?.result : undefined;
      if (outcome?.success === false && outcome.reason === "error") {
        const { failure } = outcome;
        // Unless it is of another page than the server has rendered: a redirect may have led there.
        if (!isServedPage(router, serverState, failure.to)) removeServed();
        throw failure.error ?? failure;
      }
      // No route matched the live URL, or a guard refused it. Leaving the server's
      // markup would show content for a route the user is not on, so clear it instead.
      replaceChildrenSafely(container);
    })
    .catch((err) => {
      if (typeof console !== "undefined") {
        console.error("[SibuJS routerSSR] failed to hydrate the page:", err);
      }
    });
}

/**
 * Whether the page that the server rendered is the one of `to`: then its markup is worth
 * keeping when that page fails. A query is not another page, nor is an alias of the route.
 */
function isServedPage(router: SibuRouter, { path }: SSRRouteState, to: RouteContext): boolean {
  if (samePath(path, to.path)) return true;
  const served = router["matchPath"](path);
  return (
    served !== null &&
    last(served.matched) === last(to.matched) &&
    paramsIdentity(served.params) === paramsIdentity(to.params)
  );
}

/** What an `async` component comes to: its element, or that of the module it has imported, as in an outlet. */
async function settledRoot(
  made: unknown,
  path: string,
  open: (component: () => unknown) => unknown,
  isLeft: () => boolean,
): Promise<HTMLElement> {
  let value = await made;
  const factory = typeof value === "function" ? value : (value as { default?: unknown } | null | undefined)?.default;
  // Nor is the page of that module built for a reader who has gone on.
  if (typeof factory === "function" && !isLeft()) value = await open(factory as () => unknown);
  if ((value as Node | null | undefined)?.nodeType) return value as HTMLElement;
  throw new Error(`Component for route "${path}" must return Element, got ${typeof value}`);
}

/**
 * Create a server-safe router instance that works without browser APIs.
 * For use in Node.js SSR rendering. Returns an object with resolve,
 * renderToString, and renderToDocument methods -- none of which require
 * window, history, or document.
 */
export function createSSRRouter(
  routes: SSRRouteDef[],
  options?: SSRRouteOptions,
): {
  resolve: (url: string) => { route: SSRRouteState; component: (() => HTMLElement) | null; redirect?: string };
  renderToString: (url: string) => { html: string; state: SSRRouteState };
  renderToDocument: (
    url: string,
    options?: {
      title?: string;
      meta?: Record<string, string>[];
      links?: Record<string, string>[];
      scripts?: string[];
      headExtra?: TrustedHTML;
      nonce?: string;
    },
  ) => string;
} {
  return {
    resolve(url: string) {
      return resolveServerRoute(url, routes, options);
    },

    renderToString(url: string) {
      return renderRouteToString(url, routes, options);
    },

    renderToDocument(url: string, documentOptions?) {
      return renderRouteToDocument(url, routes, { ...documentOptions, trailingSlash: options?.trailingSlash });
    },
  };
}

// ============================================================================
// INTERNAL HELPERS
//
// What remains here is HTML text escaping, and nothing else. This block used to
// hold a private copy of the whole attribute policy — a name regex, an
// event-handler test, a URL-attribute set, and a `sanitizeUrlLocal` that
// BLOCKLISTED four schemes where the canonical sanitizer ALLOWLISTS five — under
// a comment promising it stayed "in sync with the master implementations". It
// did not: router SSR emitted `file:`, `about:`, `chrome:` and every custom
// scheme that `Head()` and `renderToDocument` both refused.
//
// A comment is not a mechanism. The policy now lives in `utils/headEntry.ts` and
// this module imports it.
// ============================================================================

function escapeHtmlLocal(str: string): string {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttrLocal(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
