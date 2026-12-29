/**
 * Records that render nothing themselves, and records whose component changes
 * while it is being loaded.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispose, registerDisposer } from "../src/core/rendering/dispose";
import { renderRoute } from "../src/platform/renderRoute";
import {
  buildURL,
  type Component,
  createRouter,
  destroyRouter,
  type Guard,
  getRouteInfo,
  hasRoute,
  KeepAliveRoute,
  lazy,
  navigate,
  Outlet,
  preloadRoute,
  Route,
  type RouteDef,
  RouterLink,
  route,
} from "../src/plugins/router";

const wait = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const page = (name: string): Component =>
  (() => {
    const el = document.createElement("div");
    el.dataset.page = name;
    return el;
  }) as Component;

let host: HTMLElement;
const shown = () => [...host.querySelectorAll<HTMLElement>("[data-page]")].map((el) => el.dataset.page).join(" ");

beforeEach(() => {
  window.history.replaceState(null, "", "/");
  host = document.body.appendChild(document.createElement("div"));
});

afterEach(() => {
  dispose(host);
  host.remove();
  destroyRouter();
});

describe.each([
  ["Route()", Route],
  ["KeepAliveRoute()", KeepAliveRoute],
])("a redirect with children in %s", (_name, outlet) => {
  const layout = (() => {
    const el = page("layout")() as HTMLElement;
    el.appendChild(Outlet());
    return el;
  }) as Component;
  const routes: RouteDef[] = [
    { path: "/", component: page("home") },
    {
      path: "/g/:id",
      redirect: (to) => `/g/${to.params.id}/x`,
      children: [
        { path: "x", component: page("x") },
        { path: "y", component: page("y") },
        { path: "deep", component: layout, children: [{ path: "z", component: page("z") }] },
      ],
    },
  ];

  it("shows the child", async () => {
    const hook = vi.fn(() => null);
    createRouter(routes, { scrollBehavior: hook });
    host.appendChild(outlet());
    await wait();
    hook.mockClear();
    for (const [path, name] of [
      ["/g/1/y", "y"],
      ["/g/1/x", "x"],
      ["/g/1/deep/z", "layout z"],
    ]) {
      await navigate(path);
      await wait();
      expect(route().path).toBe(path);
      expect(shown()).toBe(name);
    }
    expect(hook).toHaveBeenCalledTimes(3);
    await navigate("/g/2");
    await wait();
    expect(route().path).toBe("/g/2/x");
    expect(shown()).toBe("x");
  });

  it("makes a new one for another param of the redirect", async () => {
    createRouter(routes);
    host.appendChild(outlet());
    await navigate("/g/1/y");
    await wait();
    const first = host.querySelector("[data-page]");
    await navigate("/g/2/y");
    await wait();
    expect(shown()).toBe("y");
    expect(host.querySelector("[data-page]")).not.toBe(first);
  });
});

describe.each(["addRoute()", "updateRoutes()"])("with %s", (by) => {
  it.each([
    ["a lazy page", (name: string) => lazy(async () => ({ default: page(name) }))],
    ["a component that returns a module", (name: string) => (async () => ({ default: page(name) })) as never],
  ])("%s that was replaced while it loaded is not kept", async (_name, component) => {
    const record = { path: "/late", component: component("old") } as RouteDef & { component: unknown };
    const home = { path: "/", component: page("home") };
    const router = createRouter([home, record]);
    host.appendChild(Route());
    const plan = await router.loadPlan(record, "/late");
    record.component = component("new");
    if (by === "addRoute()") router.addRoute(record);
    else router.updateRoutes([home, record]);
    await router.instantiateComponent(plan, record, "/late");
    await navigate("/late");
    await wait();
    expect(shown()).toBe("new");
  });
});

it("a parent that is removed takes the routes added to it along", async () => {
  const layout = (() => {
    const el = page("layout")() as HTMLElement;
    el.appendChild(Outlet());
    return el;
  }) as Component;
  const router = createRouter([
    { path: "/", component: page("home") },
    { path: "/p", component: layout, children: [{ path: "own", component: page("own") }] },
  ]);
  host.appendChild(Route());
  router.addRoute({ path: "c", name: "c", alias: "d", component: page("c") }, "/p");
  router.addRoute({ path: "e", component: page("e") }, "/p/c");
  await navigate("/p/c/e");
  expect(route().matched).toHaveLength(3);
  router.removeRoute("/p");
  for (const path of ["/p", "/p/own", "/p/c", "/p/d", "/p/c/e"]) {
    await navigate("/");
    await navigate(path);
    expect(route().matched).toEqual([]);
  }
  expect(router["matcher" as never]["namedRoutes" as never]).toHaveProperty("size", 0);
});

it("a layout with an index route is the parent, and what is removed", async () => {
  const layout = (() => {
    const el = page("layout")() as HTMLElement;
    el.appendChild(Outlet());
    return el;
  }) as Component;
  const router = createRouter([
    { path: "/", component: page("home") },
    {
      path: "/s",
      component: layout,
      children: [
        { path: "", component: layout, children: [{ path: "/", component: page("index") }] },
        { path: "p", component: page("p") },
      ],
    },
  ]);
  host.appendChild(Route());
  router.addRoute({ path: "new", component: page("new") }, "/s");
  for (const [path, name] of [
    ["/s", "layout layout index"],
    ["/s/new", "layout new"],
    ["/s/p", "layout p"],
  ]) {
    await navigate(path);
    await wait();
    expect(shown()).toBe(name);
  }
  router.addRoute({ path: "", component: page("other index") }, "/s");
  await navigate("/s");
  await wait();
  expect(shown()).toBe("layout other index");
  router.removeRoute("/s");
  await navigate("/");
  for (const path of ["/s", "/s/p", "/s/new"]) {
    await navigate(path);
    expect(route().matched).toEqual([]);
  }
});

it("a server answers 404 for / when no route has it", async () => {
  const result = await renderRoute([{ path: "/x", component: page("x") }], "/");
  expect(result).toMatchObject({ status: 404, failure: null });
});

it("a name no route has is an error, not the home page", async () => {
  const home = vi.fn(async () => ({ default: page("home") }));
  const router = createRouter([
    { path: "/", component: lazy(home) },
    { path: "/x", name: "x", component: page("x") },
  ]);
  await navigate("/x");
  await expect(navigate({ name: "typo", query: { a: "1" } })).resolves.toMatchObject({
    success: false,
    reason: "error",
    failure: { error: expect.objectContaining({ message: expect.stringContaining('"typo"') }) },
  });
  await preloadRoute({ name: "typo" });
  router.removeRoute("/x");
  await expect(router.replace({ name: "x" })).resolves.toMatchObject({ success: false });
  expect(route().path).toBe("/x");
  expect(home).not.toHaveBeenCalled();
  await expect(navigate({ name: "typo", path: "/" })).resolves.toMatchObject({ success: true });
});

it("a route that takes the path of another one is the parent from then on", async () => {
  const layout = (name: string) =>
    (() => {
      const el = page(name)() as HTMLElement;
      el.appendChild(Outlet());
      return el;
    }) as Component;
  const index = { path: "", component: page("index") };
  const router = createRouter([
    { path: "/", component: page("home") },
    { path: "/s", component: layout("old"), children: [index] },
  ]);
  host.appendChild(Route());
  router.addRoute({ path: "/s", component: layout("new"), children: [index] });
  router.addRoute({ path: "p", component: page("p") }, "/s");
  for (const [path, name] of [
    ["/s", "new index"],
    ["/s/p", "new p"],
  ]) {
    await navigate(path);
    await wait();
    expect(shown()).toBe(name);
  }
});

it("a route that was replaced leaves nothing behind when its path is removed", async () => {
  const router = createRouter([
    { path: "/", component: page("home") },
    { path: "/a", alias: "/b", component: page("a1"), children: [{ path: "x", name: "x", component: page("x") }] },
    { path: "/ab", component: page("ab") },
  ]);
  router.addRoute({ path: "/a", component: page("a2"), children: [{ path: "y", component: page("y") }] });
  router.removeRoute("/a");
  for (const path of ["/a", "/b", "/a/x", "/a/y"]) {
    await navigate("/");
    await navigate(path);
    expect(route().matched).toEqual([]);
  }
  await expect(navigate({ name: "x" })).resolves.toMatchObject({ success: false });
  await navigate("/ab");
  expect(route().matched).toHaveLength(1);
});

it("two layouts at one path are two routes, and one is removed at a time", async () => {
  const child = (name: string) => ({ path: name, component: page(name) });
  const router = createRouter([
    { path: "/", component: page("main"), children: [child("a")] },
    { path: "/", component: page("auth"), children: [child("c")] },
  ]);
  router.removeRoute("/");
  await navigate("/c");
  expect(route().matched).toEqual([]);
  await navigate("/a");
  expect(route().matched).toHaveLength(2);
});

it("a route that is added again and again does not keep the old ones", async () => {
  const router = createRouter([{ path: "/a", component: page("a"), children: [{ path: "x", component: page("x") }] }]);
  let last: RouteDef | undefined;
  for (let i = 0; i < 5; i++) {
    last = { path: "/a", component: page(`a${i}`) };
    router.addRoute(last);
  }
  const { atPath } = router["matcher" as never] as { atPath: Map<string, { route: RouteDef }[]> };
  expect(atPath.get("/a")?.map((entry) => entry.route)).toEqual([last]);
  router.removeRoute("/a");
  await navigate("/a/x");
  expect(route().matched).toEqual([]);
});

it("a trailing slash that does not count does not in the path of a parent either", async () => {
  const router = createRouter(
    [
      { path: "/", component: page("home") },
      { path: "/settings/", component: page("layout") },
    ],
    { trailingSlash: "ignore" },
  );
  router.addRoute({ path: "x", component: page("x") }, "/settings/");
  await navigate("/settings/x");
  expect(route().matched).toHaveLength(2);
  router.removeRoute("/settings/");
  await navigate("/settings");
  expect(route().matched).toEqual([]);
  router.removeRoute("/");
  await navigate("/");
  expect(route().matched).toEqual([]);
});

it("a name goes back to a route that has it too", async () => {
  const router = createRouter([
    { path: "/", component: page("home") },
    { path: "/a", name: "n", alias: "/also-a", component: page("a") },
    { path: "/b", name: "n", component: page("b") },
  ]);
  router.addRoute({ path: "/c", name: "n", component: page("c") });
  for (const path of ["/c", "/b", "/a"]) {
    await expect(navigate({ name: "n" })).resolves.toMatchObject({ success: true, route: { path } });
    router.removeRoute(path);
  }
  await expect(navigate({ name: "n" })).resolves.toMatchObject({ success: false, reason: "error" });
});

it("a route in place of an alias leaves the record that has the alias alone", async () => {
  const router = createRouter([
    { path: "/", component: page("start") },
    {
      path: "/home",
      alias: "/start",
      name: "home",
      component: page("home"),
      children: [{ path: "x", component: page("x") }],
    },
  ]);
  router.addRoute({ path: "/start", component: page("new") });
  router.removeRoute("/start");
  for (const to of [{ name: "home" }, "/home/x"]) {
    await navigate(to);
    expect(route().matched.length).toBeGreaterThan(0);
  }
});

it("a guard that gives up on its own request fails the navigation", async () => {
  const router = createRouter([
    { path: "/", component: page("home") },
    { path: "/admin", component: page("admin"), beforeEnter: () => Promise.reject(new DOMException("", "AbortError")) },
  ]);
  const failed = vi.fn();
  router.onNavigationError(failed);
  await wait();
  await expect(navigate("/admin")).resolves.toMatchObject({ success: false, reason: "error" });
  expect(failed).toHaveBeenCalledTimes(1);
  expect(route().path).toBe("/");
});

it("a name goes with the route it was replaced with, and comes back to a layout", async () => {
  const router = createRouter([
    { path: "/", component: page("home") },
    { path: "/l", name: "n", component: page("layout"), children: [{ path: "", component: page("index") }] },
  ]);
  router.addRoute({ path: "/a", name: "old", component: page("a1") });
  router.addRoute({ path: "/a", component: page("a2") });
  await expect(navigate({ name: "old" })).resolves.toMatchObject({ success: true });
  router.removeRoute("/a");
  await expect(navigate({ name: "old" })).resolves.toMatchObject({ success: false, reason: "error" });
  router.addRoute({ path: "/m", name: "n", component: page("m") });
  router.removeRoute("/m");
  await expect(navigate({ name: "n" })).resolves.toMatchObject({ success: true, route: { path: "/l" } });
});

it("a layout has its path back when its index route is removed by an alias", async () => {
  const layout = (() => {
    const el = page("layout")() as HTMLElement;
    el.appendChild(Outlet());
    return el;
  }) as Component;
  const router = createRouter([
    { path: "/", component: page("home") },
    { path: "/s", component: layout, children: [{ path: "", alias: "home", component: page("index") }] },
  ]);
  host.appendChild(Route());
  router.removeRoute("/s/home");
  router.addRoute({ path: "x", component: page("x") }, "/s");
  for (const [path, name] of [
    ["/s", "layout"],
    ["/s/x", "layout x"],
  ]) {
    await navigate(path);
    await wait();
    expect(shown()).toBe(name);
  }
});

it.each([
  ["Route()", Route],
  ["KeepAliveRoute()", KeepAliveRoute],
])("%s shows nothing for a record without a component", async (_name, outlet) => {
  createRouter([
    { path: "/", component: page("home") },
    { path: "/admin", children: [{ path: "x", component: page("x") }] } as unknown as RouteDef,
  ]);
  host.appendChild(outlet());
  await wait();
  await navigate("/admin");
  await wait();
  expect(route().path).toBe("/admin");
  expect(shown()).toBe("");
  await navigate("/");
  await wait();
  expect(shown()).toBe("home");
});

describe.each(["Route()", "Outlet()", "KeepAliveRoute()"])("a page that failed to load in %s", (outlet) => {
  const start = async (load: () => Promise<{ default: Component }>, first = "/s/a") => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const layout = (() => {
      const el = document.createElement("div");
      el.appendChild(Outlet());
      return el;
    }) as Component;
    const children = [
      { path: "a", component: page("a") },
      { path: "b", component: lazy(load) },
    ];
    const nested = [{ path: "/s", component: layout, children }];
    const flat = children.map((child) => ({ ...child, path: `/s/${child.path}` }));
    const inOutlet = outlet === "Outlet()";
    const router = createRouter(inOutlet ? nested : flat);
    host.appendChild(outlet === "KeepAliveRoute()" ? KeepAliveRoute() : Route());
    await navigate(first);
    await wait();
    return router;
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["/s/a", "/s/b"])("is tried again by a click on its link (after %s)", async (first) => {
    const load = vi.fn<() => Promise<{ default: Component }>>().mockRejectedValueOnce(new Error("offline"));
    load.mockResolvedValue({ default: page("b") });
    const router = await start(load, first);
    if (first === "/s/a") await navigate("/s/b");
    await wait();
    // `Route()` shows its error view instead.
    expect(shown()).toBe(first === "/s/a" && outlet !== "Route()" ? "a" : "");
    expect(host.querySelectorAll(".route-error")).toHaveLength(outlet === "Route()" ? 1 : 0);
    await expect(navigate("/s/b")).resolves.toMatchObject({ success: false, reason: "duplicate" });
    await wait();
    expect(shown()).toBe("b");
    expect(host.querySelector(".route-error")).toBeNull();
    // Not once more: it is there.
    await navigate("/s/b");
    await wait();
    expect(load).toHaveBeenCalledTimes(2);
    expect(router["failedOutlets" as never]).toHaveProperty("size", 0);
  });

  it("is not tried again while it is not on screen", async () => {
    if (outlet !== "Outlet()") return;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const load = vi.fn(() => Promise.reject(new Error("offline")));
    const layout = (() => {
      const el = document.createElement("div");
      el.appendChild(Outlet());
      return el;
    }) as Component;
    createRouter([
      { path: "/", component: page("home") },
      { path: "/s", component: layout, children: [{ path: "b", component: lazy(load) }] },
    ]);
    host.appendChild(KeepAliveRoute());
    await navigate("/s/b");
    await wait();
    await navigate("/");
    await wait();
    await expect(navigate("/")).resolves.toMatchObject({ reason: "duplicate" });
    await wait();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("is forgotten when the reader goes elsewhere, or the outlet goes", async () => {
    const router = await start(() => Promise.reject(new Error("offline")));
    await navigate("/s/b");
    await wait();
    expect(router["failedOutlets" as never]).toHaveProperty("size", 1);
    await navigate("/s/a");
    await wait();
    expect(router["failedOutlets" as never]).toHaveProperty("size", 0);
    await navigate("/s/b");
    await wait();
    dispose(host);
    expect(router["failedOutlets" as never]).toHaveProperty("size", 0);
  });
});

it("a path is given back by an alias that goes, and by a route in place of an alias", async () => {
  const add = (path: string, alias?: string) => router.addRoute({ path, alias, component: page(path) });
  const record = async (path: string) => {
    await navigate("/");
    await navigate(path);
    return route().matched[0]?.path;
  };
  const router = createRouter([
    { path: "/", component: page("home") },
    { path: "/x", component: page("x") },
  ]);
  add("/y", "/x");
  expect(await record("/x")).toBe("/y");
  // A newer version of the route is not another one.
  add("/y", "/x");
  router.removeRoute("/y");
  expect(await record("/x")).toBe("/x");
  add("/y", "/start");
  add("/start");
  expect(await record("/start")).toBe("/start");
  router.removeRoute("/start");
  expect(await record("/start")).toBe("/y");
  // Removing the route itself takes nothing from the one with the alias: neither
  // order leaves it behind, nor the route it is removed with.
  add("/z", "/x");
  router.removeRoute("/x");
  expect([await record("/x"), await record("/z")]).toEqual(["/z", "/z"]);
  router.removeRoute("/z");
  expect([await record("/x"), await record("/z")]).toEqual([undefined, undefined]);
  // Also when it was added again meanwhile.
  add("/x");
  add("/w", "/x");
  add("/x");
  add("/x");
  router.removeRoute("/x");
  expect(await record("/x")).toBe("/w");
  // A path that is only an alias stands for its route.
  router.removeRoute("/start");
  expect([await record("/start"), await record("/y")]).toEqual([undefined, undefined]);
});

it.each([
  ["Route()", Route],
  ["KeepAliveRoute()", KeepAliveRoute],
])("%s shows the new page of a route that was replaced, or none if it was removed", async (_name, outlet) => {
  const router = createRouter([
    { path: "/", component: page("home") },
    { path: "/a", component: page("old") },
  ]);
  host.appendChild(outlet());
  await router.navigate("/a", { state: { mine: 1 } });
  await wait();
  await expect(navigate("/a")).resolves.toMatchObject({ reason: "duplicate" });
  const { length } = window.history;
  router.addRoute({ path: "/a", component: page("new") });
  await expect(navigate("/a")).resolves.toMatchObject({ success: true });
  await wait();
  expect(shown()).toBe("new");
  router.removeRoute("/a");
  await expect(navigate("/a")).resolves.toMatchObject({ success: true });
  await wait();
  expect(shown()).toBe("");
  // The same entry, with the state the application gave it.
  expect(window.history.state).toMatchObject({ mine: 1 });
  await router.navigate("/a", { state: { mine: 2 } });
  expect(window.history.state).toMatchObject({ mine: 1 });
  router.addRoute({ path: "/a", component: page("newer") });
  await router.navigate("/a", { state: { mine: 2 } });
  expect(window.history.state).toMatchObject({ mine: 2 });
  expect(window.history.length).toBe(length);
});

it.each([
  ["Route()", Route],
  ["KeepAliveRoute()", KeepAliveRoute],
])("%s keeps the page of a route that a guard adds each time it is asked", async (_name, outlet) => {
  const built = vi.fn(page("dynamic"));
  const router = createRouter([{ path: "/", component: page("home") }]);
  const each = vi.fn((to: { path: string }) => {
    if (to.path === "/dyn") router.addRoute({ path: "/dyn", component: () => built() });
  });
  router.beforeEach((to, _from, next) => {
    each(to);
    next();
  });
  host.appendChild(outlet());
  await navigate("/dyn");
  await wait();
  const first = host.querySelector("[data-page]");
  each.mockClear();
  for (let i = 0; i < 2; i++) await expect(navigate("/dyn")).resolves.toMatchObject({ reason: "duplicate" });
  await wait();
  expect(host.querySelector("[data-page]")).toBe(first);
  expect(built).toHaveBeenCalledTimes(1);
  expect(each).not.toHaveBeenCalled();
});

it("Retry shows the page that has taken the place of the one that failed", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const broken = vi.fn((): HTMLElement => {
    throw new Error("boom");
  });
  const router = createRouter([
    { path: "/", component: page("home") },
    { path: "/x", component: broken },
  ]);
  host.appendChild(Route());
  await router.navigate("/x?a=1", { state: { mine: 1 } });
  await wait();
  const retry = async () => {
    host.querySelector<HTMLElement>(".route-error-retry")?.click();
    await wait();
  };
  await retry();
  expect(broken).toHaveBeenCalledTimes(2);
  const { length } = window.history;
  let allowed = false;
  router.addRoute({ path: "/x", component: page("fixed"), beforeEnter: () => allowed });
  await retry();
  expect(host.textContent).toContain("boom");
  expect(broken).toHaveBeenCalledTimes(2);
  allowed = true;
  // As `urlState()` does.
  window.history.replaceState(window.history.state, "", "/x?a=1&z=6#h");
  await retry();
  expect(shown()).toBe("fixed");
  expect(host.querySelector(".route-error")).toBeNull();
  const { search, hash } = window.location;
  expect([window.history.length, search + hash, window.history.state.mine]).toEqual([length, "?a=1&z=6#h", 1]);
  vi.restoreAllMocks();
});

it("a replaced route takes no entry of a Back that has no answer yet", async () => {
  const router = createRouter([
    { path: "/", component: page("home") },
    { path: "/a", component: page("old") },
    { path: "/b", component: page("b") },
  ]);
  host.appendChild(Route());
  await navigate("/b");
  await router.navigate("/a", { state: { mine: 1 } });
  await wait();
  const stop = router.beforeEach((to, _from, next) => {
    if (to.path !== "/b") next();
  });
  window.history.back();
  await wait(50);
  expect(window.location.pathname).toBe("/b");
  router.addRoute({ path: "/a", component: page("new") });
  await expect(navigate("/a")).resolves.toMatchObject({ success: true });
  await wait();
  expect([shown(), window.location.pathname]).toEqual(["new", "/a"]);
  expect(window.history.state?.mine).toBeUndefined();
  stop();
  window.history.back();
  await wait(50);
  expect([shown(), window.location.pathname]).toEqual(["b", "/b"]);
});

describe.each(["beforeEach", "beforeResolve"] as const)("an async %s guard", (hook) => {
  it.each([new Error("boom"), "boom"])("that fails with %j fails the navigation at once", async (error) => {
    const router = createRouter([{ path: "/" }, { path: "/a" }] as unknown as RouteDef[], {
      guardTimeout: Number.POSITIVE_INFINITY,
    });
    await wait();
    router[hook](async () => {
      await wait(1);
      throw error;
    });
    const result = await navigate("/a");
    expect(result).toMatchObject({ success: false, reason: "error" });
    expect(!result.success && result.failure.error?.message).toBe("boom");
    expect(route().path).toBe("/");
  });

  it.each([
    ["its answer tells the console, and nothing else changes", true, 1],
    ["`guardTimeout` does too", false, 1],
    ["another navigation took its place is ignored", false, 0],
    ["the router was destroyed is ignored", false, 0],
  ])("that fails after %s", async (after, answers, reports) => {
    const router = createRouter([{ path: "/" }, { path: "/a" }, { path: "/b" }] as unknown as RouteDef[], {
      guardTimeout: 20,
    });
    await wait();
    let fail = () => {};
    router[hook](async (to, _from, next) => {
      if (to.path === "/b" || answers) next();
      if (to.path === "/b") return;
      await new Promise<void>((resolve) => {
        fail = resolve;
      });
      throw new Error("later");
    });
    // An unhandled rejection would fail the test run.
    const reported = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = navigate("/a");
    await wait(1);
    if (after.startsWith("another")) await navigate("/b");
    if (after.startsWith("the router")) destroyRouter();
    await expect(first).resolves.toMatchObject({ success: answers });
    fail();
    await wait();
    expect(reported.mock.calls.map(([, error]) => (error as Error).message)).toEqual(Array(reports).fill("later"));
    reported.mockRestore();
  });
});

it("a guard that fails after its answer reports that, and nothing else changes", async () => {
  const router = createRouter([{ path: "/" }, { path: "/a" }] as unknown as RouteDef[]);
  await wait();
  const reported = vi.spyOn(console, "error").mockImplementation(() => {});
  const error = new Error("later");
  router.beforeEach((_to, _from, next) => {
    next();
    throw error;
  });
  await expect(navigate("/a")).resolves.toMatchObject({ success: true });
  expect(reported.mock.calls).toEqual([[expect.any(String), error]]);
  reported.mockRestore();
});

it("KeepAliveRoute() disposes the page of a replaced route, on screen or not", async () => {
  const disposed: string[] = [];
  const tracked = (name: string) => () => {
    const el = page(name)() as HTMLElement;
    registerDisposer(el, () => disposed.push(name));
    return el;
  };
  const router = createRouter([
    { path: "/", component: page("home") },
    { path: "/a", component: tracked("first") },
  ]);
  host.appendChild(KeepAliveRoute({ suspendInactive: true }));
  await navigate("/a");
  await wait();
  await navigate("/");
  await wait();
  router.addRoute({ path: "/a", component: tracked("second") });
  await navigate("/a");
  await wait();
  expect([shown(), ...disposed]).toEqual(["second", "first"]);
  let arrive = () => {};
  const late = new Promise<{ default: Component }>((resolve) => {
    arrive = () => resolve({ default: tracked("third") as Component });
  });
  router.addRoute({ path: "/a", lazy: () => late });
  await navigate("/a");
  await wait();
  // The page on screen stays as it is until the new one is there.
  expect([shown(), ...disposed]).toEqual(["second", "first"]);
  arrive();
  await wait();
  expect([shown(), ...disposed]).toEqual(["third", "first", "second"]);
  // The page that took its place is cached as any other.
  await navigate("/");
  await wait();
  await navigate("/a");
  await wait();
  expect([shown(), ...disposed]).toEqual(["third", "first", "second"]);
});

describe.each(["Route()", "Outlet()", "KeepAliveRoute()"])(
  "a route that is changed and added again in %s",
  (outlet) => {
    const inOutlet = outlet === "Outlet()";
    const path = inOutlet ? "/s/a" : "/a";
    const start = async () => {
      const record: RouteDef = { path: inOutlet ? "a" : "/a", component: page("old") };
      const layout = (() => {
        const el = document.createElement("div");
        el.appendChild(Outlet());
        return el;
      }) as Component;
      const router = createRouter([
        { path: "/", component: page("home") },
        ...(inOutlet ? [{ path: "/s", component: layout }] : []),
      ]);
      const add = () => router.addRoute(record, inOutlet ? "/s" : undefined);
      add();
      host.appendChild(outlet === "KeepAliveRoute()" ? KeepAliveRoute() : Route());
      await navigate(path);
      await wait();
      expect(shown()).toBe("old");
      const change = () => {
        Object.assign(record, { component: page("new") });
        add();
      };
      return { add, change };
    };

    it("shows the new page when the reader comes back", async () => {
      const { change } = await start();
      await navigate("/");
      await wait();
      change();
      await navigate(path);
      await wait();
      expect(shown()).toBe("new");
    });

    it("shows the new page when the reader is there and asks for it", async () => {
      const { change } = await start();
      change();
      await expect(navigate(path)).resolves.toMatchObject({ success: true });
      await wait();
      expect(shown()).toBe("new");
      await expect(navigate(path)).resolves.toMatchObject({ reason: "duplicate" });
    });

    it("keeps its page if nothing about it has changed", async () => {
      const { add } = await start();
      const before = host.querySelector("[data-page]");
      add();
      await expect(navigate(path)).resolves.toMatchObject({ reason: "duplicate" });
      await navigate(`${path}?q=1`);
      await wait();
      if (outlet !== "KeepAliveRoute()") expect(host.querySelector("[data-page]")).toBe(before);
      expect(shown()).toBe("old");
    });
  },
);

it("a route with an alias for its own path, and a layout under the alias of another, are found by their path", async () => {
  const layout = (() => {
    const el = page("layout")() as HTMLElement;
    el.appendChild(Outlet());
    return el;
  }) as Component;
  const router = createRouter([
    { path: "/", component: page("home") },
    { path: "/a", alias: "/a", component: layout },
    { path: "/x", alias: "/a", component: page("x") },
  ]);
  host.appendChild(Route());
  router.addRoute({ path: "", component: page("index") }, "/a");
  router.addRoute({ path: "kid", component: page("kid") }, "/a");
  await navigate("/a/kid");
  await wait();
  expect(shown()).toBe("layout kid");
  router.removeRoute("/a");
  for (const [path, matched] of [
    ["/a/kid", 0],
    ["/a", 1],
    ["/x", 1],
  ] as const) {
    await navigate("/");
    await navigate(path);
    expect(route().matched).toHaveLength(matched);
  }
});

it("buildURL() warns about a name no route has", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  createRouter([{ path: "/x", name: "x", component: page("x") }]);
  expect([buildURL({ name: "x" }), warn.mock.calls.length]).toEqual(["/x", 0]);
  expect(buildURL({ name: "typo" })).toBe("");
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('"typo"'));
  warn.mockRestore();
});

it("a name goes back to the route that had it, wherever that one is", async () => {
  const router = createRouter([
    { path: "/p", name: "a", component: page("p1") },
    { path: "/p", component: page("p2") },
  ]);
  const a = () => (hasRoute("a") ? buildURL({ name: "a" }) : null);
  const add = (path: string) => router.addRoute({ path, name: "a", component: page(path) });
  add("/q");
  add("/r");
  add("/q");
  expect(a()).toBe("/q");
  router.removeRoute("/q");
  expect(a()).toBe("/r");
  router.removeRoute("/r");
  expect(a()).toBe("/p");
  add("/q");
  router.removeRoute("/p");
  router.removeRoute("/q");
  // Nothing has the path any more.
  expect(a()).toBeNull();
  add("/p");
  add("/q");
  router.removeRoute("/p");
  router.addRoute({ path: "/p", component: page("p3") });
  router.removeRoute("/q");
  expect(a()).toBeNull();
  // One is kept for each path.
  for (let i = 0; i < 5; i++) add(i % 2 ? "/q" : "/r");
  const { namedRoutes } = router["matcher" as never] as { namedRoutes: Map<string, unknown[]> };
  expect(namedRoutes.get("a")).toHaveLength(2);
});

it("a route added without a parent has none, whatever the table has at an empty path", async () => {
  const router = createRouter([{ path: "", component: page("home") }]);
  host.appendChild(Route());
  router.addRoute({ path: "/new", component: page("new") });
  await navigate("/new");
  await wait();
  expect(shown()).toBe("new");
});

it("a redirect by the new route at the current address leaves the page in the history", async () => {
  const router = createRouter([
    { path: "/", component: page("home") },
    { path: "/account", component: page("account") },
    { path: "/login", component: page("login") },
  ]);
  await navigate("/account");
  const { length } = window.history;
  router.addRoute({ path: "/account", component: page("account"), beforeEnter: () => "/login" });
  await navigate("/account");
  expect(route().path).toBe("/login");
  expect(window.history.length).toBe(length + 1);
  // One that leads back here is a navigation as any other.
  router.addRoute({ path: "/again", redirect: "/login" });
  await navigate("/again");
  expect(window.history.length).toBe(length + 2);
});

it("a page that a guard adds is shown with its layout, params and meta", async () => {
  const layout = (() => {
    const el = page("layout")() as HTMLElement;
    el.appendChild(Outlet());
    return el;
  }) as Component;
  const router = createRouter([{ path: "/", component: page("home") }]);
  host.appendChild(Route());
  await wait();
  const entered = vi.fn((_to: { params: object }) => true);
  const stop = router.beforeEach((to, _from, next) => {
    if (to.matched.length === 0) {
      const child = { path: "users/:id", component: page("user"), meta: { title: "User" }, beforeEnter: entered };
      router.addRoute({ path: "/admin", component: layout, children: [child] });
    }
    next();
  });
  await navigate("/admin/users/7?tab=1#top");
  await wait();
  expect(shown()).toBe("layout user");
  expect(route()).toMatchObject({ params: { id: "7" }, meta: { title: "User" }, query: { tab: "1" }, hash: "top" });
  expect(entered.mock.calls[0][0]).toMatchObject({ params: { id: "7" } });
  stop();
  // And one that a guard removes is not.
  router.beforeEach((to, _from, next) => {
    if (to.path === "/admin") router.removeRoute("/admin");
    next();
  });
  await navigate("/admin");
  await wait();
  expect(route()).toMatchObject({ matched: [], params: {}, meta: {} });
  expect(shown()).toBe("");
});

describe.each(["beforeEach", "beforeEnter", "beforeResolve"])("a %s guard that adds the page", (kind) => {
  const start = (add: (router: ReturnType<typeof createRouter>) => void) => {
    const layout = (() => {
      const el = page("layout")() as HTMLElement;
      el.appendChild(Outlet());
      return el;
    }) as Component;
    const beforeEnter = () => {
      add(router);
      return true;
    };
    const enter = kind === "beforeEnter" ? { beforeEnter } : {};
    const router = createRouter([
      { path: "/", component: page("home") },
      { path: "/admin", component: layout, ...enter, children: [{ path: "*", component: page("missing") }] },
    ]);
    host.appendChild(Route());
    return router;
  };
  const listen = (router: ReturnType<typeof createRouter>, add: () => void) => {
    if (kind === "beforeEnter") return;
    router[kind as "beforeEach" | "beforeResolve"]((to, _from, next) => {
      if (to.path.startsWith("/admin")) add();
      next();
    });
  };

  it("leads there, once every guard has been asked about it", async () => {
    let added = false;
    const add = (router: ReturnType<typeof createRouter>) => {
      if (added) return;
      added = true;
      router.addRoute({ path: "users", component: page("users"), meta: { role: "admin" } }, "/admin");
    };
    const router = start(add);
    const seen: unknown[] = [];
    router.beforeEach((to, _from, next) => {
      seen.push(to.meta.role);
      next();
    });
    listen(router, () => add(router));
    await wait();
    seen.length = 0;
    const { length } = window.history;
    await expect(navigate("/admin/users")).resolves.toMatchObject({ success: true });
    await wait();
    expect(shown()).toBe("layout users");
    expect(seen).toEqual([undefined, "admin"]);
    expect(window.history.length).toBe(length + 1);
    // The next one has nothing new to ask about.
    await navigate("/");
    seen.length = 0;
    await navigate("/admin/users");
    expect(seen).toEqual(["admin"]);
  });

  it("may add it each time it is asked", async () => {
    const add = (router: ReturnType<typeof createRouter>) =>
      router.addRoute({ path: "users", component: page("users") }, "/admin");
    const router = start(add);
    listen(router, () => add(router));
    await expect(navigate("/admin/users")).resolves.toMatchObject({ success: true });
    await wait();
    expect(shown()).toBe("layout users");
    // The page that is shown is of the route that is current.
    expect(route().matched[1]).toMatchObject({ path: "users" });
  });

  it("is not passed by a page that is refused", async () => {
    const add = (router: ReturnType<typeof createRouter>) =>
      router.addRoute({ path: "users", component: page("users"), beforeEnter: () => false }, "/admin");
    const router = start(add);
    listen(router, () => add(router));
    await expect(navigate("/admin/users")).resolves.toMatchObject({ success: false, reason: "guard" });
  });
});

it.each(["beforeEach", "beforeEnter", "beforeResolve"])(
  "a route that a %s guard replaces is asked about, and shown",
  async (kind) => {
    const router = createRouter([
      { path: "/", component: page("home") },
      { path: "/a", redirect: "/", ...(kind === "beforeEnter" ? { beforeEnter: () => replace() } : {}) },
    ]);
    host.appendChild(Route());
    let answer = true;
    const seen: unknown[] = [];
    const replace = () => {
      const beforeEnter = () => answer;
      router.addRoute({ path: "/a", component: page("a"), meta: { v: 2 }, beforeEnter });
      return true;
    };
    router.beforeEach((to, _from, next) => {
      seen.push(to.meta.v);
      next();
    });
    if (kind === "beforeEach") router.beforeEach((to, _from, next) => next(to.path !== "/a" || replace()));
    if (kind === "beforeResolve") {
      router.addRoute({ path: "/a", component: page("old") });
      router.beforeResolve((to, _from, next) => next(to.path !== "/a" || replace()));
    }
    await wait();
    seen.length = 0;
    await expect(navigate("/a")).resolves.toMatchObject({ success: true });
    await wait();
    expect(seen).toEqual([undefined, 2]);
    expect(shown()).toBe("a");
    expect(route()).toMatchObject({ path: "/a", meta: { v: 2 }, matched: [{ meta: { v: 2 } }] });
    await navigate("/");
    answer = false;
    await expect(navigate("/a")).resolves.toMatchObject({ success: false, reason: "guard" });
  },
);

it("asks no guard again when the table is built anew from the same routes", async () => {
  const routes: RouteDef[] = [
    { path: "/", component: page("home") },
    { path: "/l", component: page("layout"), children: [{ path: ":id", component: page("a") }] },
    {
      path: "/m",
      lazy: async () => ({ default: page("m") }),
      children: [{ path: "x", lazy: async () => ({ default: page("x") }) }],
    },
  ];
  const router = createRouter(routes);
  await wait();
  const each = vi.fn();
  router.beforeEach((to, _from, next) => {
    each(to.path);
    router.updateRoutes(routes);
    next();
  });
  await expect(navigate("/l/1")).resolves.toMatchObject({ success: true });
  await expect(navigate("/m/x")).resolves.toMatchObject({ success: true });
  await expect(navigate("/none")).resolves.toMatchObject({ success: true });
  expect(each.mock.calls).toEqual([["/l/1"], ["/m/x"], ["/none"]]);
});

it("a record that was changed is another one when it is added again", async () => {
  const child: RouteDef = { path: "x", lazy: async () => ({ default: page("x") }) };
  const route0: RouteDef = { path: "/m", lazy: async () => ({ default: page("m") }), children: [child] };
  const router = createRouter([route0]);
  const matched = async () => {
    await navigate("/");
    router.updateRoutes([route0]);
    await navigate("/m/x");
    return route().matched;
  };
  const first = await matched();
  expect(await matched()).toEqual(first);
  for (const [i, record] of first.entries()) expect((await matched())[i]).toBe(record);
  Object.assign(route0, { meta: { v: 2 } });
  const second = await matched();
  expect(second[0]).not.toBe(first[0]);
  expect(second[0].meta).toEqual({ v: 2 });
  expect(second[1]).toBe(first[1]);
  Object.assign(child, { lazy: async () => ({ default: page("y") }) });
  const third = await matched();
  expect(third[0]).not.toBe(second[0]);
  expect(third[1]).not.toBe(second[1]);
  route0.children?.push({ path: "y", component: page("y") });
  expect((await matched())[0].children).toHaveLength(2);
  route0.children?.pop();
  expect((await matched())[0].children).toHaveLength(1);
});

it("a redirect from another spelling can be added any number of times", async () => {
  const router = createRouter([{ path: "/", component: page("home") }]);
  await wait();
  for (let i = 0; i < 5; i++) {
    router.addRoute({ path: "/é", component: page("é") });
    router.addRoute({ path: "/%C3%A9", redirect: "/é" });
  }
  const { atPath } = router["matcher" as never] as { atPath: Map<string, unknown[]> };
  expect(atPath.get("/%C3%A9")).toHaveLength(2);
  // Each of them can still be removed.
  router.removeRoute("/%C3%A9");
  await navigate("/%C3%A9");
  expect(route()).toMatchObject({ path: "/é", matched: [{ path: "/é" }] });
});

it("shows only what the guards were asked about, however often one replaces it", async () => {
  const router = createRouter([
    { path: "/", component: page("home") },
    { path: "/admin", component: page("open") },
  ]);
  host.appendChild(Route());
  let times = 0;
  router.beforeEach((to, _from, next) => {
    if (to.path === "/admin" && times++ === 0) router.addRoute({ path: "/admin", component: page("first") });
    next();
  });
  const guard = vi.fn(() => false);
  router.beforeResolve((to, _from, next) => {
    if (to.path === "/admin") router.addRoute({ path: "/admin", component: page("private"), beforeEnter: guard });
    next();
  });
  await navigate("/admin");
  await wait();
  expect(shown()).toBe("first");
  // It is the page that is there, until the reader comes from another one.
  await expect(navigate("/admin")).resolves.toMatchObject({ success: false, reason: "duplicate" });
  expect(guard).not.toHaveBeenCalled();
  expect(shown()).toBe("first");
  await navigate("/");
  await expect(navigate("/admin")).resolves.toMatchObject({ success: false, reason: "guard" });
  expect(guard).toHaveBeenCalled();
  await wait();
  expect(shown()).toBe("home");
});

it("asking the guards again is not a redirect: the address stays as it was opened", async () => {
  window.history.replaceState(null, "", "/reports?flag&next=a%20b&flag=2");
  const router = createRouter([{ path: "/", component: page("home") }]);
  router.beforeEach((to, _from, next) => {
    if (to.matched.length === 0) router.addRoute({ path: "/reports", component: page("reports") });
    next();
  });
  await wait();
  expect(route().matched).toHaveLength(1);
  expect(window.location.search).toBe("?flag&next=a%20b&flag=2");
  // Nor is it one for a navigation to the address the reader is at.
  const { length } = window.history;
  router.addRoute({ path: "/reports", component: page("new"), beforeEnter: () => replace() });
  const replace = () => {
    router.addRoute({ path: "/reports", component: page("newer") });
    return true;
  };
  await navigate("/reports?flag&next=a%20b&flag=2");
  expect(window.history.length).toBe(length);
});

it("a page that the guard of a redirect adds is not redirected from", async () => {
  const router = createRouter([
    { path: "/", component: page("home") },
    {
      path: "*",
      redirect: "/",
      beforeEnter: () => {
        router.addRoute({ path: "/late", component: page("late") });
        return true;
      },
    },
  ]);
  await navigate("/late");
  expect(route()).toMatchObject({ path: "/late", matched: [{ path: "/late" }] });
});

it("an older version of a route does not come back from under another one", async () => {
  const router = createRouter([{ path: "/", component: page("home") }]);
  const add = (path: string, alias?: string) => router.addRoute({ path, alias, component: page(path) });
  const depth = () => {
    const { atPath } = router["matcher" as never] as { atPath: Map<string, unknown[]> };
    return atPath.get("/b")?.length;
  };
  for (let i = 0; i < 4; i++) {
    add("/a", "/b");
    add("/b");
  }
  expect(depth()).toBe(2);
  add("/a", "/b");
  // This version has no alias any more: the old one goes with it all the same.
  add("/b");
  add("/a");
  router.removeRoute("/a");
  router.removeRoute("/b");
  await navigate("/b");
  expect(route().matched).toEqual([]);
});

describe("removing a route that shares its path with an alias", () => {
  const matched = async (path: string) => {
    await navigate("/x");
    await navigate(path);
    return route().matched.map((record) => record.path);
  };
  const x = { path: "/x", component: page("x") };

  it("an alias under a layout with an index route goes with its route", async () => {
    const router = createRouter([
      x,
      { path: "/home", alias: "/", component: page("home") },
      { path: "/", component: page("layout"), children: [{ path: "", component: page("index") }] },
    ]);
    router.removeRoute("/home");
    expect(await matched("/")).toHaveLength(2);
    router.removeRoute("/");
    expect(await matched("/")).toEqual([]);
  });

  it("the children of a route that was replaced go with it, also from under an alias", async () => {
    const router = createRouter([
      x,
      { path: "/admin", component: page("admin"), children: [{ path: "users", component: page("users") }] },
      { path: "/panel", alias: "/admin", component: page("panel") },
    ]);
    router.addRoute({ path: "/admin", component: page("admin 2") });
    router.removeRoute("/admin");
    expect(await matched("/admin/users")).toEqual([]);
    expect(await matched("/admin")).toEqual(["/panel"]);
  });

  it("a page goes alone by another spelling that a redirect has only as an alias", async () => {
    const router = createRouter([
      x,
      { path: "/é", component: page("é") },
      { path: "/old", alias: "/%C3%A9", redirect: "/é" },
      { path: "/old/more", component: page("more") },
    ]);
    router.removeRoute("/%C3%A9");
    expect(await matched("/é")).toEqual([]);
    router.addRoute({ path: "/é", component: page("é 2") });
    expect(await matched("/old")).toEqual(["/é"]);
  });

  it("an alias is back when the route added over it and a layout is gone", async () => {
    const router = createRouter([
      x,
      { path: "/home", alias: "/c", component: page("home") },
      { path: "/c", component: page("c"), children: [{ path: "", component: page("index") }] },
    ]);
    router.addRoute({ path: "/c", component: page("c 2") });
    expect(await matched("/c")).toEqual(["/c"]);
    router.removeRoute("/c");
    expect(await matched("/c")).toEqual(["/home"]);
  });
});

describe("a route added in the place of another one", () => {
  const start = () => {
    const asked: string[] = [];
    const guard = (name: string) => () => {
      asked.push(name);
      return true;
    };
    const old = page("old");
    const router = createRouter([
      { path: "/x", component: page("x") },
      {
        path: "/a",
        name: "a",
        alias: "/old",
        component: old,
        beforeEnter: guard("old"),
        children: [{ path: "own", component: page("own"), children: [{ path: "deep", component: page("deep") }] }],
      },
      { path: "/a/apart", component: page("apart") },
    ]);
    router.addRoute({ path: "added", alias: "also", component: page("added") }, "/a");
    const added: RouteDef = { path: "/a", component: page("new"), beforeEnter: guard("new") };
    const visit = async (to: string | { name: string }) => {
      await navigate("/x");
      asked.length = 0;
      const result = await navigate(to);
      return { success: result.success, asked: [...asked], matched: route().matched.map((r) => r.path) };
    };
    return { router, added, visit, guard };
  };

  it.each([
    ["its path", "/a", ["/a"]],
    ["an alias of the old one", "/old", ["/a"]],
    ["the name of the old one", { name: "a" }, ["/a"]],
  ])("is what %s leads through", async (_, to, matched) => {
    const { router, added, visit } = start();
    expect(await visit(to)).toEqual({ success: true, asked: ["old"], matched });
    router.addRoute(added);
    expect(await visit(to)).toEqual({ success: true, asked: ["new"], matched });
    expect(route().matched[0].beforeEnter).toBe(added.beforeEnter);
  });

  it.each([
    ["a child", "/a/own", ["/a", "own"]],
    ["a child of a child", "/a/own/deep", ["/a", "own", "deep"]],
    ["a child that was added", "/a/added", ["/a", "added"]],
    ["an alias of a child", "/a/also", ["/a", "added"]],
  ])("leaves %s of the old one with the layout and the guard of that", async (_, to, matched) => {
    const { router, added, visit, guard } = start();
    // With children or without: it may be another layout for other pages.
    for (const children of [undefined, [{ path: "more", component: page("more") }]]) {
      router.addRoute({ ...added, children } as RouteDef);
      expect(await visit(to)).toEqual({ success: true, asked: ["old"], matched });
    }
    expect(await visit("/a/more")).toEqual({ success: true, asked: ["new"], matched: ["/a", "more"] });
    // One that is added from then on is in the new one.
    router.addRoute({ path: "last", component: page("last"), beforeEnter: guard("last") }, "/a");
    expect(await visit("/a/last")).toEqual({ success: true, asked: ["new", "last"], matched: ["/a", "last"] });
  });

  it.each(["/", "", "/u/:id"])("does not open the pages behind a guard, nor close others, at %j", async (path) => {
    const at = path.replace(":id", "1").replace(/\/$/, "");
    const refuse = vi.fn<Guard>(() => false);
    const layout = (beforeEnter: Guard | undefined, child: string): RouteDef => ({
      path,
      component: page(child),
      beforeEnter,
      children: [{ path: child, component: page(child) }],
    });
    for (const guarded of ["first", "second"]) {
      const router = createRouter([layout(guarded === "first" ? refuse : undefined, "one")]);
      await navigate("/elsewhere");
      router.addRoute(layout(guarded === "second" ? refuse : undefined, "two"));
      await expect(navigate(`${at}/one`)).resolves.toMatchObject({ success: guarded === "second" });
      await navigate("/elsewhere");
      await expect(navigate(`${at}/two`)).resolves.toMatchObject({ success: guarded === "first" });
    }
    expect(refuse).toHaveBeenCalledTimes(2);
  });

  it("is what the name finds, and gives its meta to what leads to it", async () => {
    const { router, added, visit } = start();
    router.addRoute({ ...added, meta: { is: "new" } } as RouteDef);
    expect(getRouteInfo("a")?.beforeEnter).toBe(added.beforeEnter);
    await visit("/old");
    expect(route().meta).toEqual({ is: "new" });
    await visit("/a/own");
    expect(route().meta).toEqual({});
  });

  it("leaves a child its path, not an alias that is another spelling of it", async () => {
    const { router, added, visit } = start();
    router.addRoute({ path: "é", alias: "%C3%A9", component: page("é") }, "/a");
    await visit("/a/%C3%A9");
    const { path } = route();
    router.addRoute(added);
    await visit("/a/%C3%A9");
    expect([path, route().path]).toEqual(["/a/é", "/a/é"]);
    // Nor does the route itself take the path of such an alias of the old one.
    router.addRoute({ path: "/ü", alias: "/%C3%BC", component: page("ü") });
    router.addRoute({ path: "/ü", component: page("ü 2") });
    await visit("/ü");
    expect(route().path).toBe("/ü");
  });

  it("is not what a route beside it leads through", async () => {
    const { router, added, visit } = start();
    router.addRoute(added);
    expect(await visit("/a/apart")).toEqual({ success: true, asked: [], matched: ["/a/apart"] });
  });

  it("has its own children, and everything goes with it", async () => {
    const { router, added, visit } = start();
    router.addRoute({ ...added, children: [{ path: "own", component: page("own 2") }] } as RouteDef);
    expect(await visit("/a/own")).toEqual({ success: true, asked: ["new"], matched: ["/a", "own"] });
    expect(route().matched[1].children).toBeUndefined();
    router.removeRoute("/a");
    for (const to of ["/a", "/old", "/a/own", "/a/own/deep", "/a/added", "/a/also"]) {
      expect((await visit(to)).matched, to).toEqual([]);
    }
    expect(hasRoute("a")).toBe(false);
    expect((await visit("/a/apart")).matched).toEqual(["/a/apart"]);
  });

  it("is shown at its path, not the index route of the old one", async () => {
    const { router, added, visit } = start();
    router.addRoute({ path: "", component: page("index") }, "/a");
    expect((await visit("/a")).matched).toEqual(["/a", ""]);
    router.addRoute(added);
    expect(await visit("/a")).toEqual({ success: true, asked: ["new"], matched: ["/a"] });
    const own = { path: "", component: page("index 2") };
    router.addRoute({ ...added, children: [own] } as RouteDef);
    await visit("/a");
    expect(route().matched[1]).toBe(own);
    router.removeRoute("/a");
    expect((await visit("/a")).matched).toEqual([]);
  });

  it("is a redirect also if the old one had an index route", async () => {
    const { router, visit } = start();
    router.addRoute({ path: "", component: page("index") }, "/a");
    router.addRoute({ path: "/a", redirect: "/x" });
    expect((await visit("/a")).matched).toEqual(["/x"]);
  });

  it("may be nested itself", async () => {
    const { router, visit, guard } = start();
    router.addRoute({ path: "own", component: page("own 2"), beforeEnter: guard("own") }, "/a");
    expect(await visit("/a/own")).toEqual({ success: true, asked: ["old", "own"], matched: ["/a", "own"] });
    expect(await visit("/a/own/deep")).toEqual({ success: true, asked: ["old"], matched: ["/a", "own", "deep"] });
  });

  it("may be a redirect", async () => {
    const { router, visit } = start();
    router.addRoute({ path: "/a", redirect: "/x" });
    expect((await visit("/old")).matched).toEqual(["/x"]);
  });
});

it("tells an error of a route's guard that comes after its time", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  let fail!: (reason: Error) => void;
  const beforeEnter = () => new Promise<boolean>((_, reject) => (fail = reject));
  createRouter([{ path: "/slow", component: page("slow"), beforeEnter }], { guardTimeout: 5 });
  expect(await navigate("/slow")).toMatchObject({ failure: { error: { message: "Guard timeout" } } });
  expect(error).not.toHaveBeenCalled();
  const reason = new Error("503");
  fail(reason);
  await new Promise((r) => setTimeout(r));
  expect(error.mock.calls).toEqual([[expect.stringContaining("too late"), reason]]);
  error.mockRestore();
});

it("does not call an error of a route's guard late that is in time", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  createRouter([{ path: "/no", component: page("no"), beforeEnter: () => Promise.reject(new Error("503")) }]);
  expect(await navigate("/no")).toMatchObject({ failure: { error: { message: "503" } } });
  expect(error).not.toHaveBeenCalledWith(expect.stringContaining("too late"), expect.anything());
  error.mockRestore();
});

it("a guard that changes the page each time it is asked does not hold the navigation up", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const home = { path: "/", component: page("home") };
  const z = (children?: RouteDef[]): RouteDef[] => [home, { path: "/z", component: page("z"), children }];
  const router = createRouter(z());
  await navigate("/");
  let calls = 0;
  router.beforeEach((_to, _from, next) => {
    router.updateRoutes(z(calls++ % 2 ? undefined : [{ path: "", component: page("index") }]));
    next();
  });
  await expect(navigate("/z")).resolves.toMatchObject({ success: true });
  expect(route().path).toBe("/z");
  expect(calls).toBeLessThan(10);
  expect(warn).not.toHaveBeenCalled();
  warn.mockRestore();
});

it("a guard may add the page in more than one step", async () => {
  const router = createRouter([{ path: "/", component: page("home") }]);
  await navigate("/");
  const seen: number[] = [];
  router.beforeEach((to, _from, next) => {
    seen.push(to.matched.length);
    if (seen.length === 1) router.addRoute({ path: "/z", component: page("z") });
    if (seen.length === 2) router.addRoute({ path: "", component: page("index") }, "/z");
    next();
  });
  await expect(navigate("/z")).resolves.toMatchObject({ success: true });
  expect(route().matched).toHaveLength(2);
  expect(seen).toEqual([0, 1, 2]);
});

describe("a table that is written again with the same components", () => {
  const Page = vi.fn(() => {
    const el = document.createElement("div");
    el.className = "page";
    return el;
  });
  const Layout = vi.fn(() => {
    const el = document.createElement("section");
    el.appendChild(Outlet());
    return el;
  });
  const Kept = vi.fn(() => {
    const el = document.createElement("section");
    el.appendChild(KeepAliveRoute());
    return el;
  });

  it.each([
    ["Route()", Route, Layout],
    ["KeepAliveRoute()", KeepAliveRoute, Layout],
    ["KeepAliveRoute() without a cache", () => KeepAliveRoute({ include: [] }), Kept],
  ])("does not build what is on screen again: %s", async (_, outlet, layout) => {
    const table = (index?: RouteDef): RouteDef[] => [
      { path: "/x", component: Page },
      { path: "/l", component: layout, children: [{ path: "p", component: Page }, ...(index ? [index] : [])] },
      { path: "/l/other", component: Page },
    ];
    const host = document.body.appendChild(document.createElement("div"));
    const router = createRouter(table());
    host.appendChild(outlet());
    const settled = () => new Promise((r) => setTimeout(r, 10));
    for (const at of ["/x", "/l/p", "/l"]) {
      await navigate(at);
      await settled();
      const nodes = [...host.querySelectorAll("*")];
      expect(nodes.length).toBeGreaterThan(0);
      router.updateRoutes(table());
      await expect(navigate(at)).resolves.toMatchObject({ success: false, reason: "duplicate" });
      await navigate(`${at}?q=1`);
      await settled();
      if (outlet !== KeepAliveRoute) expect([...host.querySelectorAll("*")]).toEqual(nodes);
      await navigate(at);
      await settled();
      expect([...host.querySelectorAll("*")]).toEqual(nodes);
    }
    // An index page that comes with it is put into the layout that is there.
    const section = host.querySelector("section");
    router.updateRoutes(table({ path: "", component: Page }));
    await settled();
    expect(host.querySelector("section")).toBe(outlet === KeepAliveRoute ? host.querySelector("section") : section);
    expect(host.querySelectorAll("section .page")).toHaveLength(1);
    // The same component at another path is another page.
    await navigate("/l/p");
    await settled();
    const page1 = host.querySelector(".page");
    await navigate("/l/other");
    await settled();
    expect(host.querySelector(".page")).not.toBe(page1);
    destroyRouter();
    host.remove();
  });
});

it.each([
  ["Route()", Route],
  ["KeepAliveRoute()", () => KeepAliveRoute({ include: [] })],
])("a component that two records have is built for each of them: %s", async (_, outlet) => {
  const Page = page("shared");
  const layout = () => {
    const el = document.createElement("section");
    el.appendChild(Outlet());
    return el;
  };
  const host = document.body.appendChild(document.createElement("div"));
  const router = createRouter([
    { path: "/x", component: Page },
    { path: "/y", component: Page },
    // Groups, with no component of their own.
    { path: "/g", children: [{ path: "p", component: Page }] } as unknown as RouteDef,
    { path: "/h", children: [{ path: "p", component: Page }] } as unknown as RouteDef,
    { path: "/l", component: layout, children: [{ path: "p", component: Page }] },
  ]);
  host.appendChild(outlet());
  let before: Element | null = null;
  for (const at of ["/x", "/y", "/g/p", "/h/p"]) {
    await navigate(at);
    await new Promise((r) => setTimeout(r, 10));
    expect(host.children).toHaveLength(1);
    expect(host.children[0], at).not.toBe(before);
    before = host.children[0];
  }
  // Nor is a page the same whose address has other records with the same components.
  await navigate("/l/p");
  router.updateRoutes([{ path: "/l/p", component: layout, children: [{ path: "", component: Page }] }]);
  await expect(navigate("/l/p")).resolves.toMatchObject({ success: true });
  destroyRouter();
  host.remove();
});

it.each([
  ["Route()", Route],
  ["KeepAliveRoute()", KeepAliveRoute],
])("a layout may redirect its own path to a child: %s", async (_, outlet) => {
  const layout = () => {
    const el = document.createElement("section");
    el.appendChild(Outlet());
    return el;
  };
  const text = (name: string) => () => {
    const el = document.createElement("p");
    el.textContent = name;
    return el;
  };
  const children = [
    { path: "p", component: text("p") },
    { path: "q", component: text("q") },
  ];
  const host = document.body.appendChild(document.createElement("div"));
  createRouter([
    { path: "/x", component: text("x") },
    { path: "/s", component: layout, redirect: "/s/p", children } as RouteDef,
  ]);
  host.appendChild(outlet());
  for (const [to, name] of [
    ["/x", "x"],
    ["/s", "p"],
    ["/s/q", "q"],
    ["/x", "x"],
    ["/s/q", "q"],
    ["/s", "p"],
  ]) {
    await navigate(to);
    await vi.waitFor(() => expect(host.textContent).toBe(name));
    expect(host.querySelectorAll("section")).toHaveLength(name === "x" ? 0 : 1);
  }
  destroyRouter();
  host.remove();
});

it.each([
  ["Route()", Route],
  ["KeepAliveRoute()", () => KeepAliveRoute({ include: [] })],
])("two layouts with one path and one component are built for each: %s", async (_, outlet) => {
  const Shell = () => {
    const el = document.createElement("section");
    el.append(String(route().matched[0].meta?.title), Outlet());
    return el;
  };
  const text = (name: string) => () => {
    const el = document.createElement("p");
    el.textContent = name;
    return el;
  };
  const group = (title: string, path: string): RouteDef => ({
    path: "/",
    component: Shell,
    meta: { title },
    children: [
      { path, component: text(path) },
      { path: `${path}2`, component: text(`${path}2`) },
    ],
  });
  const host = document.body.appendChild(document.createElement("div"));
  const router = createRouter([group("Shop ", "cart"), group("Admin ", "users")]);
  host.appendChild(outlet());
  const visit = async (to: string, name: string) => {
    await navigate(to);
    await vi.waitFor(() => expect(host.textContent).toBe(name));
    return host.querySelector("section");
  };
  const shop = await visit("/cart", "Shop cart");
  expect(await visit("/cart2", "Shop cart2")).toBe(shop);
  const admin = await visit("/users", "Admin users");
  expect(await visit("/cart", "Shop cart")).not.toBe(shop);
  await visit("/users", "Admin users");
  expect(admin).not.toBeNull();
  // Written again, the layout on screen stays.
  const now = host.querySelector("section");
  router.updateRoutes([group("Shop ", "cart"), group("Admin ", "users")]);
  expect(await visit("/users2", "Admin users2")).toBe(now);
  destroyRouter();
  host.remove();
});

describe("a router that is destroyed", () => {
  it("asks nobody about the address it was created at", async () => {
    window.history.replaceState(null, "", "/");
    const guard = vi.fn<Guard>(() => true);
    createRouter([
      { path: "/", redirect: "/old" },
      { path: "/old", component: page("old"), beforeEnter: guard },
    ]);
    createRouter([{ path: "/", component: page("home") }]);
    await new Promise((r) => setTimeout(r, 10));
    expect(guard).not.toHaveBeenCalled();
    expect([route().path, window.location.pathname]).toEqual(["/", "/"]);
  });

  it("is not ready, now or later", async () => {
    const router = createRouter([{ path: "/", component: page("home") }]);
    router.destroy();
    await new Promise((r) => setTimeout(r, 10));
    expect(router.isReady).toBe(false);
  });

  it.each(["history", "memory"] as const)("does not navigate (%s mode)", async (mode) => {
    window.history.replaceState(null, "", "/");
    const guard = vi.fn<Guard>(() => true);
    const router = createRouter([{ path: "/x", component: page("x"), beforeEnter: guard }], { mode });
    await navigate("/");
    destroyRouter();
    await expect(router.navigate("/x")).resolves.toMatchObject({
      success: false,
      reason: "router-destroyed",
      failure: { to: { path: "/x" } },
    });
    expect(guard).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe("/");
  });
});

describe("guards that come and go while they are asked", () => {
  type Hook = "beforeEach" | "beforeResolve" | "afterEach";
  const start = async () => {
    window.history.replaceState(null, "", "/");
    const router = createRouter([
      { path: "/", component: page("home") },
      { path: "/a", component: page("a") },
      { path: "/b", component: page("b") },
    ]);
    await router.navigate("/");
    return router;
  };

  it.each<Hook>(["beforeEach", "beforeResolve", "afterEach"])(
    "%s: one that removes itself hides no other",
    async (on) => {
      const router = await start();
      const calls: string[] = [];
      const add = (name: string, more = () => {}) =>
        router[on](((_to: unknown, _from: unknown, next?: () => void) => {
          calls.push(name);
          more();
          next?.();
        }) as never);
      const off = add("first", () => off());
      const removed: (() => void)[] = [];
      add("second", () => {
        for (const remove of removed) remove();
        if (removed.length > 0) add("added");
        removed.length = 0;
      });
      removed.push(add("removed"));
      add("last");
      await router.navigate("/a");
      expect(calls).toEqual(["first", "second", "last", "added"]);
      calls.length = 0;
      await router.navigate("/b");
      expect(calls).toEqual(["second", "last", "added"]);
    },
  );

  it("a hook that registers another of its kind each time runs once for a navigation", async () => {
    const router = await start();
    const seen: string[] = [];
    const once = () => {
      const off = router.afterEach((to) => {
        off();
        seen.push(to.path);
        once();
      });
    };
    once();
    await router.navigate("/a");
    await router.navigate("/b");
    expect(seen).toEqual(["/a", "/b"]);
  });

  it("a guard behind one that removes itself still refuses", async () => {
    const router = await start();
    const off = router.beforeEach((_to, _from, next) => {
      off();
      next();
    });
    router.beforeEach((_to, _from, next) => next(false));
    await expect(router.navigate("/a")).resolves.toMatchObject({ success: false, reason: "guard" });
  });

  it("one that is registered twice is asked twice", async () => {
    const router = await start();
    const guard = vi.fn<Parameters<typeof router.beforeEach>[0]>((_to, _from, next) => next());
    const off = router.beforeEach(guard);
    router.beforeEach(guard);
    await router.navigate("/a");
    expect(guard).toHaveBeenCalledTimes(2);
    off();
    await router.navigate("/b");
    expect(guard).toHaveBeenCalledTimes(3);
  });

  it.each<Hook>(["beforeEach", "beforeResolve", "afterEach"])(
    "%s: one that registers itself anew each time comes to an end, and hides nothing that is added",
    async (on) => {
      const router = await start();
      const calls: string[] = [];
      const once = () => {
        const off = router[on](((_to: unknown, _from: unknown, next?: () => void) => {
          if (calls.push("once") > 50) throw new Error("no end");
          off();
          once();
          next?.();
        }) as never);
      };
      once();
      let installed = false;
      router[on](((_to: unknown, _from: unknown, next?: () => void) => {
        calls.push("installer");
        if (!installed)
          router[on](((_t: unknown, _f: unknown, go?: () => void) => {
            calls.push("installed");
            go?.();
          }) as never);
        installed = true;
        next?.();
      }) as never);
      await router.navigate("/a");
      // A guard once more: it might be another one, made by the same function. A hook refuses nothing.
      expect(calls).toEqual(
        on === "afterEach" ? ["once", "installer", "installed"] : ["once", "installer", "once", "installed"],
      );
      calls.length = 0;
      await router.navigate("/b");
      expect(calls.sort()).toEqual(["installed", "installer", ...(on === "afterEach" ? ["once"] : ["once", "once"])]);
    },
  );

  it.each([false, true])(
    "a guard added by one that removes itself refuses (made by the same function: %s)",
    async (same) => {
      const router = await start();
      type NextGuard = Parameters<typeof router.beforeEach>[0];
      const traced =
        (guard: NextGuard): NextGuard =>
        (to, from, next) =>
          guard(to, from, next);
      const login: NextGuard = (_to, _from, next) => next(false);
      const asked = vi.fn();
      const off = router.beforeEach(
        traced(async (_to, _from, next) => {
          off();
          await wait();
          router.beforeEach(same ? traced(login) : login);
          next();
        }),
      );
      router.beforeEach((_to, _from, next) => {
        asked();
        next();
      });
      await expect(router.navigate("/a")).resolves.toMatchObject({ success: false, reason: "guard" });
      expect(asked).toHaveBeenCalledTimes(1);
    },
  );

  it("warns when it cannot tell whether a guard is another one, which is asked the next time", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const router = await start();
    type NextGuard = Parameters<typeof router.beforeEach>[0];
    const once = (guard: NextGuard) => {
      const off = router.beforeEach((to, from, next) => {
        off();
        guard(to, from, next);
      });
    };
    once((_to, _from, next) => {
      once((_to2, _from2, next2) => {
        once((_to3, _from3, next3) => next3(false));
        next2();
      });
      next();
    });
    await expect(router.navigate("/a")).resolves.toMatchObject({ success: true });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/registers another with the same code/));
    warn.mockClear();
    await expect(router.navigate("/b")).resolves.toMatchObject({ success: false, reason: "guard" });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it("bound functions are told apart, and come to an end", async () => {
    const router = await start();
    type NextGuard = Parameters<typeof router.beforeEach>[0];
    const calls: string[] = [];
    const add = (name: string, then: () => void, answer?: boolean) => {
      const off = router.beforeEach(
        function (this: string, _to: unknown, _from: unknown, next: (answer?: boolean) => void) {
          calls.push(this);
          if (calls.length > 50) throw new Error("no end");
          off();
          then();
          next(answer);
        }.bind(name) as NextGuard,
      );
    };
    add("one", () => add("two", () => add("three", () => {}, false)));
    await expect(router.navigate("/a")).resolves.toMatchObject({ success: false, reason: "guard" });
    expect(calls).toEqual(["one", "two", "three"]);
    calls.length = 0;
    const again = () => add("again", again);
    again();
    await expect(router.navigate("/a")).resolves.toMatchObject({ success: true });
    expect(calls.length).toBeLessThan(20);
  });

  it("one that registers itself again is asked once for a navigation", async () => {
    const router = await start();
    let asked = 0;
    const guard: Parameters<typeof router.beforeEach>[0] = (_to, _from, next) => {
      asked++;
      off();
      off = router.beforeEach(guard);
      next();
    };
    let off = router.beforeEach(guard);
    await router.navigate("/a");
    expect(asked).toBe(1);
    await router.navigate("/b");
    expect(asked).toBe(2);
  });
});

describe("many changes of the table at a time", () => {
  it("are looked at once", async () => {
    window.history.replaceState(null, "", "/");
    const router = createRouter([{ path: "/items/:id", component: page("item") }]);
    host.appendChild(Route());
    await navigate("/items/5");
    await wait();
    const link = RouterLink({ to: { name: "last" } }, "last") as HTMLAnchorElement;
    const resolve = vi.spyOn(router as unknown as { resolvePath(): string }, "resolvePath");
    const match = vi.spyOn(router["matcher"], "match");
    for (let i = 0; i < 200; i++) router.addRoute({ path: `/p${i}/:id`, name: "last", component: page("p") });
    router.removeRoute("/p199/:id");
    expect(match.mock.calls.length).toBeLessThan(5);
    await wait();
    expect(match.mock.calls.length).toBeLessThan(5);
    expect(link.getAttribute("href")).toBe("/p198/:id");
    expect(resolve.mock.calls.length).toBeLessThan(5);
    expect(shown()).toBe("item");
    dispose(link);
  });

  it.each([
    ["Route()", Route],
    ["KeepAliveRoute()", KeepAliveRoute],
  ])("%s mounted right after one waits for the guards of the new page", async (_name, outlet) => {
    window.history.replaceState(null, "", "/");
    const router = createRouter([{ path: "/", component: page("home") }], { scrollBehavior: () => null });
    await navigate("/new");
    let answer = (_ok: boolean) => {};
    const beforeEnter = () => new Promise<boolean>((resolve) => (answer = resolve));
    router.addRoute({ path: "/new", component: page("new"), beforeEnter });
    host.appendChild(outlet());
    await wait();
    expect(shown()).toBe("");
    // The outlet has not come to an end, which the scroll of the page waits for.
    expect(router["busyOutlets"].size).toBe(1);
    answer(true);
    await wait();
    expect(shown()).toBe("new");
  });
});

describe.each([
  ["Route()", Route],
  ["KeepAliveRoute()", KeepAliveRoute],
])("%s that shows nothing since the guards refused the new page", (_name, outlet) => {
  it.each([
    ["refuse", () => false],
    [
      "fail",
      () => {
        throw new Error("no");
      },
    ],
  ])("shows the page that takes its place (they %s)", async (_what, beforeEnter) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    window.history.replaceState(null, "", "/");
    const router = createRouter([{ path: "/", component: page("first") }]);
    await navigate("/");
    await wait();
    const guard = vi.fn(beforeEnter);
    const refused = { path: "/", component: page("refused"), beforeEnter: guard };
    router.updateRoutes([refused]);
    host.appendChild(outlet());
    await wait();
    expect(shown()).toBe("");
    const asked = guard.mock.calls.length;
    // Something else: the answer is the same, and need not be asked for.
    router.addRoute({ path: "/else", component: page("else") });
    await wait();
    expect(shown()).toBe("");
    if (_what === "refuse") expect(guard).toHaveBeenCalledTimes(asked);
    router.updateRoutes([{ path: "/", component: page("second") }]);
    await wait();
    expect(shown()).toBe("second");
    vi.restoreAllMocks();
  });
});

describe("addRoute() under a parent", () => {
  it.each([
    ["/admin", "/admin/"],
    ["/admin/", "/admin"],
    ["/admin", "admin"],
  ])("finds %s when it is written %s", async (path, parent) => {
    const router = createRouter([
      { path: "/", component: page("home") },
      { path, component: page("admin"), beforeEnter: () => false },
    ]);
    router.addRoute({ path: "w", component: page("w") }, parent);
    await expect(router.navigate("/admin/w")).resolves.toMatchObject({ success: false, reason: "guard" });
  });

  it("tells when there is no such route", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const router = createRouter([{ path: "/", component: page("home") }]);
    router.addRoute({ path: "w", component: page("w") }, "/admn");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('there is no route "/admn"'));
    await expect(router.navigate("/admn/w")).resolves.toMatchObject({ success: true });
    warn.mockRestore();
  });
});

describe("a guard that answers with a target object", () => {
  type On = "beforeEach" | "beforeResolve" | "beforeEnter";
  const ways: On[] = ["beforeEach", "beforeResolve", "beforeEnter"];
  const start = async (on: On, answer: unknown) => {
    window.history.replaceState(null, "", "/");
    const guarded = (to: { path: string }) => (to.path === "/admin" ? answer : true);
    const router = createRouter([
      { path: "/", component: page("home") },
      { path: "/login/:from?", name: "login", component: page("login") },
      { path: "/admin", component: page("admin"), beforeEnter: on === "beforeEnter" ? (guarded as never) : undefined },
    ]);
    if (on !== "beforeEnter") router[on]((to, _from, next) => next(guarded(to) as never));
    await router.navigate("/");
    return router;
  };

  it.each(
    ways.flatMap((on) =>
      [
        [{ name: "login" }, "/login"],
        [{ name: "login", params: { from: "admin" }, query: { a: "1" } }, "/login/admin?a=1"],
        [{ path: "/login", hash: "x" }, "/login#x"],
        [{ query: { a: "1" } }, "/?a=1"],
      ].map(([target, at]) => [on, target, at] as const),
    ),
  )("%s: %j leads to %s", async (on, target, at) => {
    const router = await start(on, target);
    await expect(router.navigate("/admin")).resolves.toMatchObject({ success: true });
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(at);
  });

  it.each(ways.flatMap((on) => [{ name: "nobody" }, { path: "https://evil.example" }].map((to) => [on, to] as const)))(
    "%s: %j is refused, and ends the navigation",
    async (on, target) => {
      const router = await start(on, target);
      await expect(router.navigate("/admin")).resolves.toMatchObject({ success: false });
      expect(window.location.pathname).toBe("/");
    },
  );

  it.each(["beforeEach", "beforeResolve"] as const)("%s: what is no target lets it through", async (on) => {
    // `loadUser().then(next)`
    const router = await start(on, { id: 1 });
    await expect(router.navigate("/admin")).resolves.toMatchObject({ success: true, route: { path: "/admin" } });
  });
});

describe("a layout without a path is not the route `/`", () => {
  const shell = () => ({
    path: "",
    component: page("shell"),
    children: [
      { path: "/", component: page("home") },
      { path: "/about", component: page("about") },
    ],
  });
  const matched = (path: string) => navigate(path).then(() => route().matched.map((record) => record.path));

  it.each([
    ["alone", false],
    ["with a new home page", true],
  ])("removing that leaves its other pages (%s)", async (_how, isReplaced) => {
    const router = createRouter([shell()], { mode: "memory", url: "/about" });
    if (isReplaced) {
      const home = { path: "/", component: page("new") };
      router.addRoute(home);
      await navigate("/");
      expect(route().matched).toEqual([home]);
    }
    // Once more is once too often, and removes nothing else.
    for (let i = 0; i < 2; i++) {
      router.removeRoute("/");
      // As without a home page from the start.
      expect(await matched("/")).toEqual([""]);
      expect(await matched("/about")).toEqual(["", "/about"]);
    }
    router.removeRoute("");
    expect(await matched("/about")).toEqual([]);
  });

  it("nor does a route that is added under `/` go into the layout only", async () => {
    const router = createRouter([shell()], { mode: "memory", url: "/about" });
    router.addRoute({ path: "x", component: page("x") }, "/");
    expect(await matched("/x")).toEqual(["", "/", "x"]);
    router.removeRoute("/");
    expect(await matched("/x")).toEqual([]);
    expect(await matched("/about")).toEqual(["", "/about"]);
  });

  const table = (order: string, index: boolean) => {
    const home = { path: "/", name: "home", alias: "/start", component: page("home") };
    const beside = {
      path: "",
      name: "shell",
      component: page("shell"),
      children: [
        ...(index ? [{ path: "", component: page("index") }] : []),
        { path: "about", component: page("about") },
      ],
    };
    return order === "first" ? [home, beside] : [beside, home];
  };

  it.each([
    ["first", false],
    ["first", true],
    ["last", false],
    ["last", true],
  ])("removing the layout leaves the home page beside it (%s in the table, index route: %s)", async (order, index) => {
    const router = createRouter(table(order, index), { mode: "memory", url: "/about" });
    expect(await matched("/about")).toEqual(["", "about"]);
    // Once more is once too often, and removes nothing else.
    for (let i = 0; i < 2; i++) {
      router.removeRoute("");
      expect(await matched("/about")).toEqual([]);
      expect(await matched("/")).toEqual(["/"]);
      expect(await matched("/start")).toEqual(["/"]);
      await router.navigate({ name: "home" });
      expect(route().path).toBe("/");
      expect((await router.navigate({ name: "shell" })).success).toBe(false);
    }
    router.removeRoute("/");
    expect(await matched("/")).toEqual([]);
  });

  it.each(["first", "last"])("nor does removing the home page take the layout beside it (%s)", async (order) => {
    const router = createRouter(table(order, false), { mode: "memory", url: "/about" });
    router.removeRoute("/");
    expect(await matched("/about")).toEqual(["", "about"]);
    expect(await matched("/")).toEqual([""]);
    router.removeRoute("");
    expect(await matched("/about")).toEqual([]);
    expect(await matched("/")).toEqual([]);
  });

  it('is what goes with `""`, not the layout at `/` that it is in', async () => {
    const root = { path: "/", component: page("root"), children: [{ path: "x", component: page("x") }, shell()] };
    const router = createRouter([root], { mode: "memory", url: "/about" });
    expect(await matched("/about")).toEqual(["/", "", "/about"]);
    for (let i = 0; i < 2; i++) {
      router.removeRoute("");
      expect(await matched("/about")).toEqual([]);
      expect(await matched("/x")).toEqual(["/", "x"]);
    }
  });

  it('and a page that is written `""` goes with it', async () => {
    const router = createRouter([{ path: "", component: page("home") }], { mode: "memory", url: "/" });
    expect(await matched("/")).toEqual([""]);
    router.removeRoute("");
    expect(await matched("/")).toEqual([]);
  });
});
