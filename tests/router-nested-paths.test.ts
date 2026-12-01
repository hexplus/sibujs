/**
 * Nested route paths, named nested routes and runtime routes.
 *
 * - A child path joins its parent with one slash, exactly as the SSR router
 *   joins it: `"profile"` and `"/profile"` under `/settings` are both
 *   `/settings/profile` (plain concatenation made the first `/settingsprofile`).
 * - A route name resolves to the record's FULL path, so a nested named route
 *   builds `/settings/profile`, not its relative `profile`.
 * - `addRoute()` accepts the `lazy` shorthand like `createRouter()` does.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  addRoute,
  buildURL,
  createRouter,
  destroyRouter,
  navigate,
  Route,
  type RouteDef,
  RouterLink,
  route,
  routerReady,
} from "../src/plugins/router";
import { resolveServerRoute, type SSRRouteDef } from "../src/plugins/routerSSR";

const comp = (label: string) => () => {
  const el = document.createElement("div");
  el.textContent = label;
  return el;
};

const flush = () => new Promise((r) => setTimeout(r, 0));

function memoryRouter(routes: RouteDef[], url = "/") {
  const router = createRouter(routes, { mode: "memory", url });
  return router;
}

afterEach(() => {
  destroyRouter();
});

describe("child route paths join their parent with one slash", () => {
  const Settings = comp("settings");
  const Profile = comp("profile");

  it.each(["profile", "/profile"])("child %j under /settings matches /settings/profile", async (childPath) => {
    const child: RouteDef = { path: childPath, component: Profile };
    memoryRouter([{ path: "/settings", component: Settings, children: [child] }], "/settings/profile");
    await routerReady();
    expect(route().matched.map((r) => r.path)).toEqual(["/settings", childPath]);
  });

  it("a relative child no longer matches the concatenated path", async () => {
    const child: RouteDef = { path: "profile", component: Profile };
    memoryRouter([{ path: "/settings", component: Settings, children: [child] }], "/settingsprofile");
    await routerReady();
    expect(route().matched).toEqual([]);
  });

  it("children of the root route join without a double slash", async () => {
    const About = comp("about");
    memoryRouter([{ path: "/", component: comp("root"), children: [{ path: "/about", component: About }] }], "/about");
    await routerReady();
    expect(route().matched.at(-1)?.path).toBe("/about");
  });

  it('an empty child path and a "/" child path are the parent\'s index route', async () => {
    for (const indexPath of ["", "/"]) {
      const Index = comp("index");
      const index: RouteDef = { path: indexPath, component: Index };
      memoryRouter([{ path: "/settings", component: Settings, children: [index] }], "/settings");
      await routerReady();
      expect(route().matched.at(-1)).toBe(index);
      destroyRouter();
    }
  });

  it("a child alias joins its parent the same way", async () => {
    const child: RouteDef = { path: "profile", alias: "me", component: Profile };
    memoryRouter([{ path: "/settings", component: Settings, children: [child] }], "/settings/me");
    await routerReady();
    expect(route().matched.at(-1)).toBe(child);
  });

  it("a param child without a leading slash matches and keys on its param", async () => {
    const child: RouteDef = { path: ":id", component: Profile };
    memoryRouter([{ path: "/users", component: Settings, children: [child] }], "/users/42");
    await routerReady();
    expect(route().matched.at(-1)).toBe(child);
    expect(route().params).toEqual({ id: "42" });
  });

  it("the browser and SSR routers select the same nested route", async () => {
    const tree = (children: string[]) =>
      [
        {
          path: "/settings",
          component: comp("settings"),
          children: children.map((path) => ({ path, name: path || "index", component: comp(path) })),
        },
      ] as const;
    const childPaths = ["", "profile", "/security", "*"];
    for (const url of ["/settings", "/settings/profile", "/settings/security", "/settings/other/x"]) {
      const server = resolveServerRoute(url, tree(childPaths) as unknown as SSRRouteDef[]);
      memoryRouter(tree(childPaths) as unknown as RouteDef[], url);
      await routerReady();
      expect(route().matched.at(-1)?.name, url).toBe(server.route.name);
      destroyRouter();
    }
  });
});

describe("a route name resolves to the record's full path", () => {
  const routes = (): RouteDef[] => [
    { path: "/", component: comp("home") },
    {
      path: "/settings",
      component: comp("settings"),
      children: [
        { path: "profile", name: "profile", component: comp("profile") },
        { path: "/users/:id", name: "user", component: comp("user") },
      ],
    },
  ];

  it("navigate({ name }) reaches a nested named route", async () => {
    memoryRouter(routes());
    await routerReady();
    const result = await navigate({ name: "profile" });
    expect(result.success).toBe(true);
    expect(route().path).toBe("/settings/profile");
  });

  it("buildURL fills params into the full path", async () => {
    memoryRouter(routes());
    await routerReady();
    expect(buildURL({ name: "user", params: { id: "7" }, query: { tab: "a" } })).toBe("/settings/users/7?tab=a");
  });

  it("RouterLink to: { name } renders the full path", async () => {
    memoryRouter(routes());
    await routerReady();
    const link = RouterLink({ to: { name: "profile" } }, "Profile");
    expect(link.getAttribute("href")).toBe("/settings/profile");
  });

  it("a named route added under a parent at runtime resolves to its full path", async () => {
    memoryRouter(routes());
    await routerReady();
    addRoute({ path: "billing", name: "billing", component: comp("billing") }, "/settings");
    expect(buildURL({ name: "billing" })).toBe("/settings/billing");
  });
});

describe("addRoute() accepts the lazy shorthand", () => {
  it("normalizes { path, lazy } like createRouter does", async () => {
    memoryRouter([{ path: "/", component: comp("home") }]);
    const container = document.createElement("div");
    document.body.appendChild(container);
    container.appendChild(Route());
    await routerReady();
    addRoute({ path: "/lazy", lazy: () => Promise.resolve({ default: comp("lazy page") }) });

    const result = await navigate("/lazy");
    expect(result.success).toBe(true);
    await routerReady();
    for (let i = 0; i < 5; i++) await flush();
    expect(container.textContent).toBe("lazy page");
    container.remove();
  });
});
