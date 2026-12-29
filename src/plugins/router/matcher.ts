/** The route table: every record by its path, its aliases and its name. */

import { DEV, devWarn } from "../../core/dev";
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
  trimTrailingSlashes,
} from "../routePattern";
import type { Params, RouteDef } from "./types";
import { isRedirect, last } from "./utils";

/** A parameterized route path compiled to a regex and its parameter names (shared with SSR). */
type CompiledPattern = CompiledRoutePattern;

/**
 * A pattern route in match order. `compiled` is filled on first use and lives
 * as long as the entry, which is dropped whenever the route table changes.
 */
type PatternEntry = { path: string; route: RouteDef; chain: RouteDef[]; compiled: CompiledPattern | null };

/**
 * A route of the application: a record, and the versions of it that were added in its
 * place. Two records with one path in the same table are two (layouts, say).
 */
interface RoutePlace {
  /** Its full path, as a key of the table. */
  key: string;
  /** A layout without a path of its own (`""` with children), which only has the address of what is around it. */
  pathless: boolean;
}

/** One path a record has: its own (the full one, parents included) or an alias. */
interface IndexedRoute {
  path: string;
  route: RouteDef;
  /** The records from the top level down to `route`. */
  chain: RouteDef[];
  /** The place of each of them. */
  places: RoutePlace[];
  /** `path` is an alias of the record. */
  alias: boolean;
}

/**
 * Enhanced route matcher with trie optimization
 */
export class RouteMatcher {
  /**
   * Every record by its full path, written as a browser writes it: two ways to
   * write one path are one entry, and the later record has it (see `winnerOf`).
   * `path` is as the application wrote it.
   */
  private routeTrie = new Map<string, IndexedRoute>();
  /**
   * All that have the path, in the order they came, also those that another one hides:
   * an index route its layout, a page the alias of another. What is in `routeTrie`
   * always follows from these, so a path goes back to who had it when a route goes.
   */
  private atPath = new Map<string, IndexedRoute[]>();
  // Each name maps to the records that have it, each with its FULL path (parents
  // included), which is what a named navigation builds its URL from: the last one's.
  private namedRoutes = new Map<string, IndexedRoute[]>();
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
    const patterns = [...this.routeTrie.values()].filter(({ path }) => isPatternRoutePath(path));
    // Stable sort: equal-specificity routes keep their registration order, so a
    // broad route can't shadow a more specific one while existing ties are
    // unaffected. The SSR router orders with the same comparator.
    patterns.sort((a, b) => compareRouteSpecificity(a.path, b.path));
    this.patternOrder = patterns.map((entry) => ({ ...entry, compiled: null }));
    return this.patternOrder;
  }

  /** The path the table has for `path` under the record at `parentPath` (`""`: at the top level). */
  private fullPathOf(parentPath: string, path: string): string {
    // Joined as the SSR router joins it, at the top level too: with one slash, and one
    // in front (`*` is `/*`). Else the browser and the server select different routes
    // for the same URL. A trailing slash is kept under `trailingSlash: "strict"` and
    // dropped under `"ignore"`, at any depth, so the table holds what an incoming path
    // is compared as.
    return joinRoutePath(parentPath, path, !this.ignoreTrailingSlash);
  }

  /** `fresh`: the places of the records that came with this one, which it is no version of. */
  private buildIndex(routes: RouteDef[], parent?: IndexedRoute, fresh = new Set<RoutePlace>()): void {
    for (const route of routes) {
      const above = parent?.path ?? "";
      const path = this.fullPathOf(above, route.path);
      const chain = [...(parent?.chain ?? []), route];
      const own: IndexedRoute = { path, route, chain, places: parent?.places ?? [], alias: false };
      const taken = this.placeOf(own, fresh);
      const pathless = route.path === "" && !!route.children?.length;
      const place = taken ?? { key: encodeRoutePath(path), pathless };
      own.places = [...own.places, place];
      fresh.add(place);
      if (taken) this.replace(own);

      // An older version of the same record gives way, or a route that is added again
      // and again would keep them all.
      const add = (table: Map<string, IndexedRoute[]>, key: string, entry: IndexedRoute) => {
        const { places, alias } = entry;
        const isOlder = (other: IndexedRoute) =>
          other.alias === alias &&
          other.places.length === places.length &&
          other.places.every((one, i) => one === places[i]);
        table.set(key, [...(table.get(key) ?? []).filter((other) => !isOlder(other)), entry]);
      };
      const index = (entry: IndexedRoute): void => {
        const key = encodeRoutePath(entry.path);
        add(this.atPath, key, entry);
        this.settle(key);
      };
      index(own);
      if (route.name) add(this.namedRoutes, route.name, own);
      const page = this.routeTrie.get(place.key);
      if (DEV && isRedirect(route) && typeof route.redirect === "function" && page?.route !== route) {
        devWarn(
          `Router: the redirect of "${path}" is ignored: a browser has the same address for it and for the page "${page?.path}". Remove it, or give it another path.`,
        );
      }

      // Handle aliases
      if (route.alias) {
        for (const alias of Array.isArray(route.alias) ? route.alias : [route.alias]) {
          index({ ...own, path: this.fullPathOf(above, alias), alias: true });
        }
      }

      // Index children
      if (route.children?.length) this.buildIndex(route.children, own, fresh);
    }
  }

  /**
   * `own` is a new version of a record: the aliases and the name of the old one lead to
   * this one. They would show the old page otherwise, and ask its guards. What is nested
   * in the old one keeps it: moved to this one, its pages would lose the guards that they
   * were declared with.
   */
  private replace(own: IndexedRoute): void {
    const { route, places } = own;
    // Not that of `own`: another spelling among them is no alias of it (see `isOtherSpelling()`).
    const chain = [...own.chain];
    const update = (entry: IndexedRoute): IndexedRoute =>
      entry.places.length === places.length && places.every((place, i) => entry.places[i] === place)
        ? { ...entry, route, chain }
        : entry;
    for (const [key, entries] of this.atPath) {
      this.atPath.set(key, entries.map(update));
      this.settle(key);
    }
    for (const [name, entries] of this.namedRoutes) this.namedRoutes.set(name, entries.map(update));
  }

  /**
   * The place that `entry` takes over: that of the route at its path. A layout, not its
   * index route, and none of the records `entry` is in. Nor is a page a version of a
   * redirect that leads to it from another spelling of the path, or the other way round.
   */
  private placeOf(entry: IndexedRoute, fresh: Set<RoutePlace>): RoutePlace | undefined {
    const key = encodeRoutePath(entry.path);
    const spells = (a: IndexedRoute, b: IndexedRoute) => isOtherSpelling(a, b, !this.ignoreTrailingSlash);
    const isPathless = entry.route.path === "" && !!entry.route.children?.length;
    return (this.atPath.get(key) ?? [])
      .filter((other) => !other.alias && spells(other, entry) === spells(entry, other))
      .filter((other) => !leavesPath(other, entry) && !leavesPath(entry, other))
      .map(({ places }) =>
        // The page in a layout without a path, not the layout.
        places.find((one) => one.key === key && !entry.places.includes(one) && (!one.pathless || isPathless)),
      )
      .filter((place) => place && !fresh.has(place))
      .pop();
  }

  /** The one that a path leads to: the last, but for those that leave it to another (see `isOtherSpelling()`, `leavesPath()`). */
  private winnerOf(entries: IndexedRoute[]): IndexedRoute | undefined {
    let winner: IndexedRoute | undefined;
    for (const entry of entries) {
      if (!isOtherSpelling(winner, entry, !this.ignoreTrailingSlash) && !leavesPath(winner, entry)) winner = entry;
    }
    return winner;
  }

  private settle(key: string): void {
    const winner = this.winnerOf(this.atPath.get(key) ?? []);
    if (winner) this.routeTrie.set(key, winner);
    else this.routeTrie.delete(key);
  }

  match(path: string): { route: RouteDef; path: string; params: Params; matched: RouteDef[]; pattern: string } | null {
    // Try exact match first
    const encodedPath = encodePath(path);
    const exact = this.routeTrie.get(encodedPath);
    // Not a pattern: at `/users/:id` the param is ":id", as at any other address of it.
    if (exact && !isPatternRoutePath(exact.path)) {
      return { route: exact.route, path: exact.path, params: {}, matched: exact.chain, pattern: exact.path };
    }

    // Try pattern matching, most-specific-first so a broad param/wildcard
    // route can't shadow a more specific route that also matches.
    for (const entry of this.getPatternOrder()) {
      const match = this.matchPattern(path, encodedPath, entry);
      if (match) {
        const { route, chain } = entry;
        return { route, path: match.path, params: match.params, matched: chain, pattern: entry.path };
      }
    }

    return null;
  }

  findByName(name: string): RouteDef | null {
    return last(this.namedRoutes.get(name))?.route ?? null;
  }

  /** The full path (parents included) of the record named `name`, or `null`. */
  findPathByName(name: string): string | null {
    return last(this.namedRoutes.get(name))?.path ?? null;
  }

  private matchPattern(
    path: string,
    encodedPath: string,
    entry: PatternEntry,
  ): { path: string; params: Params } | null {
    // The matcher the SSR router uses too (wildcards, `:id`, `:id?`, the rest
    // param `:path*`, decoding), so a path matches with the same params on the
    // server and after hydration.
    const params: Params = {};
    const compiled = (): CompiledPattern => {
      entry.compiled ??= compileRoutePattern(entry.path);
      return entry.compiled;
    };
    const written = matchRoutePath(path, encodedPath, entry.path, compiled, params);
    return written === null ? null : { path: written, params };
  }

  rebuild(routes: RouteDef[]): void {
    this.routeTrie.clear();
    this.atPath.clear();
    this.namedRoutes.clear();
    this.patternOrder = null;
    this.buildIndex(routes);
  }

  addRoute(route: RouteDef, parentPath = ""): void {
    this.patternOrder = null;
    // Indexed exactly as an initial route is — path, name, aliases and
    // children. Indexing only the path and children left a runtime route's
    // aliases unmatched.
    // Without one it is a top-level route, also if there is a record at `""`.
    // One written with a slash too many, or without the one it has, is meant all the same.
    const other = parentPath.endsWith("/") ? trimTrailingSlashes(parentPath) : `${parentPath}/`;
    const parent = parentPath === "" ? undefined : (this.outermost(parentPath) ?? this.outermost(other));
    if (DEV && parentPath !== "" && !parent) {
      devWarn(
        `Router: addRoute(): there is no route "${parentPath}". The new one has no layout and no guards of a parent.`,
      );
    }
    // A parent that is not there still gives the route its path.
    const nowhere = { path: parentPath, chain: [], places: [] } as unknown as IndexedRoute;
    this.buildIndex([route], parentPath === "" ? undefined : (parent ?? nowhere));
  }

  /**
   * The record `path` stands for: a layout, not its index route, and not one that has
   * the path as an alias, unless there is no other.
   */
  private outermost(path: string): IndexedRoute | undefined {
    const key = encodeRoutePath(this.fullPathOf("", path));
    const entries = this.atPath.get(key) ?? [];
    const owns = entries.filter(({ alias }) => !alias);
    // `""` is the layout without a path, if there is one, also when a page beside it has the address.
    const isMeant = (place: RoutePlace) => place.key === key && place.pathless === (path === "");
    const shells = path === "" ? owns.filter(({ places }) => places.some(isMeant)) : [];
    const from = shells.length > 0 ? shells : owns;
    const own = this.winnerOf(from) ?? last(from);
    if (!own) return this.routeTrie.get(key);
    const at = own.places.findIndex(isMeant);
    const depth = at === -1 ? own.places.findIndex((place) => place.key === key) : at;
    const isOuter = ({ alias, places }: IndexedRoute) =>
      !alias && places.length === depth + 1 && places[depth] === own.places[depth];
    return last(entries.filter(isOuter));
  }

  has(record: RouteDef): boolean {
    return [...this.atPath.values()].some((entries) => entries.some(({ chain }) => chain.includes(record)));
  }

  removeRoute(path: string): void {
    this.patternOrder = null;
    const written = this.fullPathOf("", path);
    const key = encodeRoutePath(written);
    const found = this.outermost(path);
    if (!found) return;
    // A layout without a path is not what has the address: it goes with `""`, not with `/`.
    if (path !== "" && last(found.places)?.pathless) return;
    // Nor does a page or a layout at `/` go with `""`: only what is written so.
    if (path === "" && found.route.path !== "") return;
    // A redirect that only leads to the page goes alone, if it is the one with this path.
    const spells = (entry: IndexedRoute | undefined, other: IndexedRoute) =>
      isOtherSpelling(entry, other, !this.ignoreTrailingSlash);
    const isBridge = (entry: IndexedRoute) => !entry.alias && entry.path === written && spells(found, entry);
    const bridge = found.path !== written && this.atPath.get(key)?.find(isBridge);
    // Everything the route is part of goes with it: its aliases, its names and its
    // descendants, also those of a route it was added in place of. By place, not by
    // `children`: a route added to a parent later is not in those.
    const place = last((bridge || found).places) as RoutePlace;
    const goes = ({ places }: IndexedRoute): boolean => places.includes(place);
    // Another record of the same table with the path loses it too, and keeps its children.
    // Not a layout without a path, which has the address again now, nor the page beside one that goes.
    const isOther = (entry: IndexedRoute, at: string) =>
      at === key && !bridge && !place.pathless && !entry.alias && !last(entry.places)?.pathless;

    for (const [at, entries] of [...this.atPath]) {
      if (at !== key && !entries.some(goes)) continue;
      const winner = this.winnerOf(entries);
      const left = entries.filter(
        (entry) =>
          !goes(entry) &&
          !isOther(entry, at) &&
          // Without the page a redirect from another spelling of it leads to itself.
          !(winner && goes(winner) && spells(winner, entry)),
      );
      this.atPath.set(at, left);
      if (left.length === 0) this.atPath.delete(at);
      if (left.length < entries.length) this.settle(at);
    }
    for (const [name, entries] of [...this.namedRoutes]) {
      // A name of a path that nothing has any more leads nowhere.
      const left = entries.filter((entry) => !goes(entry) && this.atPath.has(encodeRoutePath(entry.path)));
      if (left.length > 0) this.namedRoutes.set(name, left);
      else this.namedRoutes.delete(name);
    }
  }
}
