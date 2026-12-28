/**
 * What holds for any route table, checked on random ones (the same in every run):
 * routes that share a path, as pages, layouts, aliases, index routes, patterns or
 * two spellings of one path, combine in more ways than examples can list.
 */
import { afterEach, expect, it } from "vitest";
import { encodeRoutePath, joinRoutePath } from "../src/plugins/routePattern";
import { createRouter, destroyRouter, type RouteDef } from "../src/plugins/router";
import { resolveServerRoute } from "../src/plugins/routerSSR";

type Match = { route: RouteDef; path: string; params: Record<string, string>; matched: RouteDef[] } | null;
type Table = {
  match(path: string): Match;
  findPathByName(name: string): string | null;
  atPath: Map<string, { alias: boolean }[]>;
};

const TABLES = 1500;
/** Matching on the server indexes the table each time. */
const SERVER_TABLES = 300;
const PLAIN = ["/", "/a", "/b", "/c", "/:id", "/é", "/%C3%A9"];
/** Also as an application may write them: without the slash, and wildcards. */
const PATHS = [...PLAIN, "", "a", "*", "/a/*", "/b/", "//c", "/:lang?", "/:rest*"];
const SEGMENTS = ["", "a", "b", ":x", "/a", "*", "b/"];
const NAMES = ["n0", "n1", "n2"];
const ADDRESSES = PLAIN.flatMap((path) =>
  ["", "/", "/a", "/b", "/zz", "/a/b", "/b/a", "/b/"].map((rest) => (path === "/" ? "" : path) + rest || "/"),
);

let seed = 0;
const random = (below: number): number => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return (seed >> 8) % below;
};
const pick = <T>(list: T[]): T => list[random(list.length)];

function record(path = pick(PATHS), depth = 0): RouteDef {
  const route: Record<string, unknown> = {
    path,
    component: () => document.createElement("div"),
  };
  if (random(3) === 0) route.name = pick(NAMES);
  if (random(3) === 0) route.alias = depth ? pick(["a", "b"]) : pick(PATHS);
  if (depth < 2 && random(2)) {
    route.children = Array.from({ length: 1 + random(2) }, () => record(pick(SEGMENTS), depth + 1));
  }
  return route as unknown as RouteDef;
}

/** A random table; the seed is the message of a failure. */
function start(index: number) {
  seed = index * 7919 + 1;
  for (let i = 0; i < 5; i++) random(2);
  const routes = Array.from({ length: 1 + random(4) }, () => record());
  const options = { trailingSlash: index % 2 ? "ignore" : "strict" } as const;
  const router = createRouter(routes, options);
  return { options, routes, router, table: router["matcher" as never] as unknown as Table };
}

afterEach(() => destroyRouter());

it("a route that is added at a path of its own and removed leaves the table as it was", () => {
  for (let index = 0; index < TABLES; index++) {
    const { options, router, table } = start(index);
    for (let i = random(4); i > 0; i--) {
      if (random(3)) router.addRoute(record());
      else router.removeRoute(pick(PATHS));
    }
    const route = record();
    const key = encodeRoutePath(joinRoutePath("", route.path, options.trailingSlash === "strict"));
    const taken = table.atPath.get(key) ?? [];
    if (taken.every(({ alias }) => alias)) {
      const all = () => [...ADDRESSES.map((path) => table.match(path)), ...NAMES.map((n) => table.findPathByName(n))];
      const before = all();
      router.addRoute(route);
      router.removeRoute(route.path);
      const after = all();
      // By identity first: comparing the records in depth is slow.
      const same = (a: Match | string, b: Match | string) =>
        typeof a === "string" || typeof b === "string" || !a || !b
          ? a === b
          : a.path === b.path && a.matched.length === b.matched.length && a.matched.every((r, i) => r === b.matched[i]);
      const changed = before.findIndex((one, i) => !same(one as Match, after[i] as Match));
      expect(changed, `table ${index}, ${[...ADDRESSES, ...NAMES][changed]}`).toBe(-1);
    }
    destroyRouter();
  }
});

it("the server finds what the browser finds", () => {
  for (let index = 0; index < SERVER_TABLES; index++) {
    const { options, router, routes, table } = start(index);
    for (const address of ADDRESSES) {
      const found = table.match(router["createRouteContext"](address).path);
      const { route, component } = resolveServerRoute(address, routes as never, options);
      const same =
        component === ((found?.route as { component?: unknown })?.component ?? null) &&
        (!found || (route.path === found.path && JSON.stringify(route.params) === JSON.stringify({ ...found.params })));
      expect(same, `table ${index}, ${address}`).toBe(true);
    }
    destroyRouter();
  }
});
