/** The first layer of `SibuRouter`: addresses. */

import { DEV } from "../../core/dev";
import { signal } from "../../core/signals/signal";
import { untracked } from "../../reactivity/track";
import { matchSlashes, pathUnderBase, rootedPath, trimTrailingSlashes } from "../routePattern";
import { normalizeRouterBase } from "../routerBase";
import { bootstrapRoutes, placeholderRoutes } from "./bootstrap";
import type { BrowserEntry } from "./historyEntry";
import { componentOf } from "./instanceKey";
import { RouteMatcher } from "./matcher";
import type { NavigationTarget, RouteContext, RouteDef, RouterOptions } from "./types";
import {
  hasUnknownName,
  isPastPath,
  isRelativeTarget,
  paramsIdentity,
  parseQuery,
  parseQueryAll,
  queryIdentity,
  samePath,
  serializeQuery,
  splitRouteUrl,
  stripBase,
  warnMissing,
} from "./urls";

/**
 * Where the router is: the address, the route it stands for, and the URL of a target.
 */
export abstract class RouterLocation {
  constructor(routes: RouteDef[], options: RouterOptions) {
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
    [this.currentRouteGetter, this.currentRouteSetter] = signal<RouteContext>(this.createInitialRoute());
    if (this.options.mode === "memory") {
      this.memoryLocation = stripBase(rootedPath(this.options.url || "/"), this.options.base);
    }
    this.matcher = new RouteMatcher(routes, this.options.trailingSlash === "ignore");
  }

  protected options: Required<RouterOptions>;
  protected matcher: RouteMatcher;

  // State using proper getter/setter approach
  protected currentRouteGetter: () => RouteContext;
  protected currentRouteSetter: (value: RouteContext) => void;
  /** The records the route table had for the current route when it became current, and what they rendered. */
  protected shownMatch: readonly RouteDef[] = [];
  protected shownComponents: unknown[] = [];

  // Set by destroy(). Lets a navigation still in flight report
  // "router-destroyed" rather than the generic "superseded".
  protected destroyed = false;

  // The location of a "memory" router (it has no browser location).
  protected memoryLocation = "/";

  // The browser moves first on Back / Forward (and on a fragment change), and
  // the guards answer later. While `away`, it is on an entry no navigation has
  // been accepted for; one that fails then returns it to the current route's
  // entry (see `returnToEntry`).
  protected away = false;
  /** The last accepted entry, as the application left it; `null` until a navigation commits. */
  protected home: BrowserEntry | null = null;

  protected createInitialRoute(): RouteContext {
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
    placeholderRoutes.add(route);
    return route;
  }

  /**
   * The location the router is at. It is no target: several slashes in front name no host
   * there, and one without a slash (`#?q=1` in hash mode) is not for the current page.
   */
  protected getCurrentPath(): string {
    return `/${this.readLocation()}`.replace(/^\/[\\/]+/, "/");
  }

  private readLocation(): string {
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
    if (base) path = pathUnderBase(path, base) ?? path;

    return (path || "/") + window.location.search + window.location.hash;
  }

  /** What the table has for `path`: every lookup reads repeated slashes alike. */
  protected matchPath(path: string) {
    return matchSlashes(path, (at) => this.matcher.match(at));
  }

  protected createRouteContext(fullPath: string): RouteContext {
    const split = splitRouteUrl(fullPath);
    const { query: queryString, hash } = split;
    // With the slash that every path of the table has: `navigate("about")` is `/about`.
    let path = rootedPath(split.path);
    if (this.options.trailingSlash === "ignore") path = trimTrailingSlashes(path) || "/";
    const query = parseQuery(queryString);
    const queryAll = parseQueryAll(queryString);

    const match = this.matchPath(path);
    const params = match?.params || {};
    const meta = match?.route.meta || {};
    const matched = match?.matched || [];

    return {
      // Without a page it is written as the server does.
      path: match?.path || path.replace(/\/{2,}/g, "/"),
      params,
      query,
      queryAll,
      hash,
      meta,
      matched,
    };
  }

  /** Whether `to` leads to `address`. */
  protected isAddress(to: NavigationTarget, address: string): boolean {
    if (hasUnknownName(this, to)) return false;
    let path: string;
    try {
      path = this.resolvePath(to);
    } catch {
      return false; // No address can be built for it.
    }
    return this.isSameAddress(this.createRouteContext(path), this.createRouteContext(address));
  }

  /**
   * The target's path for a failure report. The failure may be `resolvePath()`
   * itself refusing the target, so that error is not thrown a second time from
   * here: the unbuilt pattern stands in.
   */
  protected failedTargetPath(to: NavigationTarget): string {
    try {
      return this.resolvePath(to);
    } catch {
      if (typeof to === "string") return to;
      return to.path || (to.name ? (this.matcher.findPathByName(to.name) ?? "") : "");
    }
  }

  /** The path, query and hash of `to`. One that has no path is for the current page, as in a browser. */
  protected resolvePath(to: NavigationTarget): string {
    const url = this.buildPath(to);
    if (!isRelativeTarget(to)) return url;
    const at = this.liveRoute();
    // A target with no query, but a hash, keeps the one of the page.
    const keepsQuery = url[0] !== "?" && (typeof to === "string" || to.query === undefined);
    return this.routeUrl({ ...at, queryAll: keepsQuery ? at.queryAll : {}, hash: "" }) + url;
  }

  /**
   * The current route as the address bar has it: the page may have written a query or a
   * hash of its own (`urlState()`), which the route has not. Before there is a route it is
   * the address, and while the browser is on another entry only the route.
   */
  protected liveRoute(): RouteContext {
    const route = untracked(() => this.currentRouteGetter());
    const address = this.createRouteContext(this.getCurrentPath());
    if (placeholderRoutes.has(route)) return address;
    // Without a browser there is no address bar.
    const isAddressed = this.options.mode === "memory" || typeof window !== "undefined";
    if (this.away || !isAddressed || !samePath(address.path, route.path)) return route;
    const { query, queryAll, hash } = address;
    return { ...route, query, queryAll, hash };
  }

  /** @internal Whether `route`, a page's own, is not the current one. */
  isLeft(route: RouteContext): boolean {
    return this.options.mode !== "memory" && route !== untracked(() => this.currentRouteGetter());
  }

  /** @internal The same once the browser is on its way to another address, whose guards have not answered. */
  isElsewhere(route: RouteContext): boolean {
    if (this.options.mode === "memory") return false;
    return this.isLeft(route) || this.getCurrentPath() !== this.home?.at;
  }

  /** The URL of `to` as it is written: `buildURL()`. */
  protected buildPath(to: NavigationTarget): string {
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

    // Replace parameters. Match the whole `:name` segment (a colon inside one is
    // literal text, as in matching, but for the query and the hash, which have no
    // segments) so a param whose name is a prefix of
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
        // Not in the query or the hash, where it is text like any other.
        const encodeSegment = (segment: string, inPath: boolean): string => {
          if (inPath && (segment === "." || segment === "..")) {
            throw new Error(
              `[SibuJS Router] cannot build a URL for ${target}: param "${key}" has the path segment "${segment}", ` +
                "which URL normalization would resolve away.",
            );
          }
          return encodeURIComponent(segment);
        };
        const token = new RegExp(`(/|):${key.replace(/[.+*?^${}()|[\]\\]/g, "\\$&")}([?*])?(?=[/?#&]|$)`, "g");
        path = path.replace(
          token,
          (written, slash: string, modifier: string | undefined, at: number, whole: string) => {
            // An `&` ends a param of the query, and is part of its name in the path.
            // But for one after the `?` that starts the query: that is no mark of `:id`.
            const isInside = !slash && at > 0;
            const ends = whole[at + written.length] !== "&";
            let rest = "";
            const inPath = !isPastPath(whole.slice(0, at + 1));
            if ((isInside || !ends) && inPath) {
              if (isInside || modifier !== "?") return written;
              modifier = undefined;
              rest = "?";
            }
            if (modifier && (value === undefined || value === null || String(value) === "")) return "";
            if (DEV && inPath && (value === undefined || value === null)) warnMissing(target, key);
            const segments = modifier === "*" ? String(value).split("/") : [String(value)];
            return slash + segments.map((segment) => encodeSegment(segment, inPath)).join("/") + rest;
          },
        );
      }
    }
    // An optional or rest param left out of `params` is a segment that is not
    // there: `/users/:id?` builds `/users`, `/files/:path*` builds `/files`.
    // Leaving the token produced a URL holding the pattern itself.
    // In the query and the hash it is text (`?next=/a/:id?`).
    path = path.replace(/\/:[^/?#*]+[?*](?=[/?#]|$)/g, (token, at: number, whole: string) =>
      isPastPath(whole.slice(0, at + 1)) ? token : "",
    );
    // As text a path may have a `:id`, but a name stands for its page.
    if (DEV && to.name && !to.path) {
      const [, missing] = /\/:([^/?#]+)/.exec(path) ?? [];
      if (missing !== undefined) warnMissing(`route "${to.name}"`, missing);
    }
    if (hadPath && path === "") path = "/";

    if (!to.query && !to.hash) return path;

    // The path may have a query and a hash already. What `query` and `hash` have goes first.
    const { path: pathname, query, hash } = splitRouteUrl(path);
    const given = to.query ?? {};
    const kept = query.split("&").filter((pair) => {
      const [key] = new URLSearchParams(pair).keys();
      return pair !== "" && !Object.hasOwn(given, key ?? "");
    });
    // An array value repeats its key.
    const search = [...kept, serializeQuery(given)].filter(Boolean).join("&");
    // `location.hash` has its `#` already.
    const fragment = to.hash?.replace(/^#/, "") || hash;
    return pathname + (search ? `?${search}` : "") + (fragment ? `#${fragment}` : "");
  }

  protected isSameRoute(from: RouteContext, to: RouteContext): boolean {
    // The router seeds `currentRoute` with an uninitialized placeholder
    // (matched: []). Its path/params/query/hash can coincide with the first
    // real target — most obviously the root "/" — so a pure path/params/query/
    // hash comparison would treat the placeholder as a "duplicated" navigation
    // and discard the genuine match, leaving `route().matched` empty forever.
    // No target is: one without a match is a page that is not there. Nor is that
    // one the same route once a record matches its path.
    if (placeholderRoutes.has(from)) return false;
    if (this.shownMatch.length !== to.matched.length) return false;
    // Nor is it the same page once the route table has another record for it, or
    // the record another component (it was changed and added again).
    if (this.shownMatch.some(({ path }, i) => path !== to.matched[i].path)) return false;
    if (to.matched.some((record, i) => componentOf(record) !== this.shownComponents[i])) return false;
    // Query identity is `queryIdentity()`, the same one `RouterLink` uses for
    // exact-active. `JSON.stringify(query)` was insertion-ordered, so
    // `?b=2&a=1` was not a duplicate of `?a=1&b=2` here while `RouterLink`
    // called them the same target.
    return (
      this.isSameAddress(from, to) &&
      // A trailing `*` captures the path as it is written.
      samePath(paramsIdentity(from.params), paramsIdentity(to.params))
    );
  }

  protected isSameAddress(from: RouteContext, to: RouteContext): boolean {
    return (
      // A route added since writes the path its own way: `/docs//intro` was the path of the
      // `*` page, and is `/docs/intro` now.
      (samePath(from.path, to.path) || samePath(this.matchPath(from.path)?.path ?? "", to.path)) &&
      queryIdentity(from.queryAll) === queryIdentity(to.queryAll) &&
      samePath(from.hash, to.hash)
    );
  }

  /**
   * The URL the browser uses for a route location: what goes in the address bar
   * and in a link's `href`. Hash mode keeps the route in the fragment; otherwise
   * the router's `base` comes first. Matching and active links never use this:
   * they compare route locations, without the base.
   *
   * A `%` of its own (a route `/100%`) is `%25` there: many servers refuse a path
   * with one that starts no escape. So is what the browser drops, and a server has as
   * `%0A`: a tab, a line break, a space at the end. The rest stays as it is written.
   */
  protected browserHref(location: string): string {
    const url = location.replace(/^[^?#]+/, (path) => path.replace(/%(?![\da-f]{2})/gi, "%25"));
    // Where the navigation leads, from any page: a target without the slash has it added.
    const rooted = rootedPath(url);
    // A loop, not `/[\0- ]+$/`: that scans a long run of spaces again from each of them.
    let end = rooted.length;
    while (end > 0 && rooted.charCodeAt(end - 1) <= 32) end--;
    return (
      (this.options.mode === "hash" ? "#" : this.options.base) +
      rooted.slice(0, end).replace(/[\t\n\r]/g, encodeURIComponent) +
      encodeURIComponent(rooted.slice(end))
    );
  }

  /** The location of `route`, as `createRouteContext()` reads it. */
  protected routeUrl({ path, queryAll, hash }: RouteContext): string {
    // Written from `queryAll`, not `query`: rebuilding the URL from the
    // last-value-wins record dropped every earlier value of a repeated key, so
    // `?status=a&status=b` reached the address bar as `?status=b`.
    const search = serializeQuery(queryAll);
    return path + (search ? `?${search}` : "") + (hash ? `#${hash}` : "");
  }
}
