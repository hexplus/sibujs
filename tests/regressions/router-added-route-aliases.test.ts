import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addRoute, createRouter, destroyRouter, navigate, removeRoute, route } from "../../src/plugins/router";

// `addRoute()` indexed a route's path, name and children but not its aliases,
// which `createRouter()` indexes for the initial routes: an alias of a route
// added at runtime never matched.

const component = () => () => document.createElement("div");

beforeEach(() => {
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  destroyRouter();
});

describe("aliases of a route added at runtime", () => {
  it("match a single alias", async () => {
    createRouter([{ path: "/", component: component() }]);
    const about = { path: "/about", alias: "/info", component: component() };
    addRoute(about);

    await navigate("/info");
    expect(route().path).toBe("/info");
    expect(route().matched).toEqual([about]);
  });

  it("match every alias of a list, parameterized ones included", async () => {
    createRouter([{ path: "/", component: component() }]);
    const user = { path: "/users/:id", alias: ["/u/:id", "/people/:id"], component: component() };
    addRoute(user);

    await navigate("/u/7");
    expect(route().matched).toEqual([user]);
    expect(route().params.id).toBe("7");
    await navigate("/people/8");
    expect(route().matched).toEqual([user]);
    expect(route().params.id).toBe("8");
  });

  it("match under a parent, with the parent in the matched chain", async () => {
    const parent = { path: "/settings", component: component() };
    createRouter([{ path: "/", component: component() }, parent]);
    const profile = { path: "/profile", alias: "/me", component: component() };
    addRoute(profile, "/settings");

    await navigate("/settings/me");
    expect(route().matched).toEqual([parent, profile]);
  });

  it("index the aliases of an added route's children", async () => {
    createRouter([{ path: "/", component: component() }]);
    const child = { path: "/list", alias: "/all", component: component() };
    const docs = { path: "/docs", children: [child], component: component() };
    addRoute(docs);

    await navigate("/docs/all");
    expect(route().matched).toEqual([docs, child]);
  });

  it("stop matching once the route is removed", async () => {
    createRouter([{ path: "/", component: component() }]);
    const about = { path: "/about", alias: "/info", component: component() };
    addRoute(about);
    await navigate("/info");
    expect(route().matched).toEqual([about]);

    removeRoute("/about");
    // Leave first: navigating to the current location is a duplicate.
    await navigate("/");
    await navigate("/info");
    expect(route().matched).not.toContain(about);
  });
});
