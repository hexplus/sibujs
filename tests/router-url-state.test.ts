/**
 * `urlState()` next to a router: both write the address, and each has to know what the
 * other has written. The route has the query of the last navigation, the address may have
 * another one by now.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { urlState } from "../src/browser/urlState";
import { dispose, registerDisposer } from "../src/core/rendering/dispose";
import { effect } from "../src/core/signals/effect";
import {
  addRoute,
  beforeEach as beforeEachGuard,
  createRouter,
  destroyRouter,
  KeepAliveRoute,
  lazy,
  navigate,
  Outlet,
  Route,
  RouterLink,
  type RouterOptions,
  route,
} from "../src/plugins/router";

const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const page = () => document.createElement("div");
const bar = () => location.pathname + location.search + location.hash;
const current = (link: Element) => link.getAttribute("aria-current") === "page";

let url: ReturnType<typeof urlState>;
const start = async (at = "/a", options: RouterOptions = {}) => {
  window.history.replaceState(null, "", at);
  createRouter(
    ["/a", "/b", "/c"].map((path) => ({ path, component: page })),
    options,
  );
  await wait();
};

beforeEach(() => {
  url = urlState();
});
afterEach(() => {
  url.dispose();
  destroyRouter();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

describe("what the router writes is known to urlState()", () => {
  it("for a navigation, once the route is there", async () => {
    await start();
    const seen: string[] = [];
    const stop = effect(() => {
      const query = url.params().toString();
      seen.push(`${route().path} ${query}`);
    });
    await navigate("/b?q=1#x");
    expect([url.params().get("q"), url.hash()]).toEqual(["1", "#x"]);
    // Never the address of one page with the route of another.
    expect(seen).not.toContain("/a q=1");
    await navigate("/c");
    expect([url.params().get("q"), url.hash()]).toEqual([null, ""]);
    stop();
  });

  it("for a Back that is redirected", async () => {
    await start("/a?q=1");
    await navigate("/b");
    const stop = beforeEachGuard((to, _from, next) => next(to.path === "/a" ? "/c?z=3" : undefined));
    window.history.back();
    await wait(50);
    expect([bar(), url.params().toString()]).toEqual(["/c?z=3", "z=3"]);
    stop();
  });
});

describe("the page that is being left is not told of the next address", () => {
  let ready: () => void;
  let seen: string[];
  /** Puts its tab into the address when that has none, as a list page does. */
  const list = () => {
    const el = page();
    const own = urlState();
    registerDisposer(el, () => own.dispose());
    registerDisposer(
      el,
      effect(() => {
        const tab = own.params().get("tab");
        seen.push(`${tab}`);
        if (!tab) own.setParams({ tab: "1" }, { replace: true });
      }),
    );
    return el;
  };
  const open = async (outlet: () => Node, at = "/list?tab=2") => {
    seen = [];
    window.history.replaceState(null, "", at);
    createRouter([
      { path: "/list", component: list },
      { path: "/plain", component: page },
      {
        path: "/late",
        component: lazy(() => new Promise((done) => (ready = () => done({ default: page })))),
      },
      {
        path: "/in",
        component: () => {
          const el = list();
          el.append(Outlet());
          return el;
        },
        children: [
          { path: "a", component: page },
          { path: "b", component: page },
        ],
      },
    ]);
    const host = page();
    host.append(outlet());
    document.body.append(host);
    await wait();
    return () => {
      dispose(host);
      host.remove();
    };
  };

  for (const [name, outlet] of [
    ["Route()", () => Route()],
    ["KeepAliveRoute()", () => KeepAliveRoute()],
  ] as const) {
    it(`${name}: while the next page loads, and when it is there`, async () => {
      const end = await open(outlet);
      const moved = navigate("/late");
      await wait();
      expect(bar()).toBe("/late");
      ready();
      await moved;
      await wait();
      expect([bar(), seen]).toEqual(["/late", ["2"]]);
      end();
    });

    it(`${name}: when the next page is there at once`, async () => {
      const end = await open(outlet);
      await navigate("/plain");
      await wait();
      expect([bar(), seen]).toEqual(["/plain", ["2"]]);
      end();
    });

    it(`${name}: a page that stays is told`, async () => {
      const end = await open(outlet);
      await navigate("/list?tab=3");
      await wait();
      expect(seen[seen.length - 1]).toBe("3");
      await navigate("/list");
      await wait();
      expect([bar(), seen[seen.length - 1]]).toEqual(["/list?tab=1", "1"]);
      end();
    });
  }

  it("a page from the cache is told when it is shown again", async () => {
    const end = await open(() => KeepAliveRoute());
    await navigate("/plain?tab=9");
    await wait();
    // Its own write: the address, and not the key of the cached page.
    await navigate("/list?tab=2");
    await wait();
    expect(seen).toEqual(["2"]);
    end();
  });

  it("nor is a cached page left with what it wrote on another visit", async () => {
    const end = await open(() => KeepAliveRoute(), "/list");
    expect(bar()).toBe("/list?tab=1");
    url.setParams({ tab: "7" });
    expect(seen).toEqual(["null", "1", "7"]);
    await navigate("/plain");
    await wait();
    await navigate("/list?tab=5");
    await wait();
    await navigate("/list");
    await wait();
    expect(bar()).toBe("/list?tab=1");
    end();
  });

  it("a layout is told of the address of each of its pages", async () => {
    const end = await open(() => Route(), "/in/a?tab=2");
    await navigate("/in/b?tab=3");
    await wait();
    expect([bar(), seen]).toEqual(["/in/b?tab=3", ["2", "3"]]);
    window.history.back();
    await wait(50);
    expect([bar(), seen]).toEqual(["/in/a?tab=2", ["2", "3", "2"]]);
    end();
  });

  it("nor by a Back, before the guards have answered and after", async () => {
    const end = await open(() => Route(), "/plain");
    await navigate("/list?tab=2");
    await wait();
    let answer: () => void = () => {};
    const stop = beforeEachGuard((_to, _from, next) => void (answer = () => next()));
    window.history.back();
    await wait(50);
    expect([bar(), route().path, seen]).toEqual(["/plain", "/list", ["2"]]);
    answer();
    await wait();
    expect([bar(), route().path, seen]).toEqual(["/plain", "/plain", ["2"]]);
    stop();
    end();
  });

  it("nor by a Back that is refused", async () => {
    const end = await open(() => Route(), "/plain");
    await navigate("/list?tab=2");
    await wait();
    const stop = beforeEachGuard((_to, _from, next) => next(false));
    window.history.back();
    await wait(80);
    expect([bar(), route().path, seen]).toEqual(["/list?tab=2", "/list", ["2"]]);
    stop();
    end();
  });

  it.each(["history", "hash"] as const)("nor by a Back on the page itself (%s mode)", async (mode) => {
    // In hash mode the query is the route's: `hash()` has it.
    const at = (tab: number) => (mode === "hash" ? `/#/list?tab=${tab}` : `/list?tab=${tab}`);
    window.history.replaceState(null, "", at(2));
    let own: ReturnType<typeof urlState> | undefined;
    const hrefs: string[] = [];
    createRouter(
      [
        {
          path: "/list",
          component: () => {
            const el = page();
            const state = urlState();
            own = state;
            registerDisposer(
              el,
              effect(() => void hrefs.push(`${state.params().get("tab") ?? ""}${state.hash()}`)),
            );
            return el;
          },
        },
      ],
      { mode },
    );
    const host = page();
    host.append(Route());
    document.body.append(host);
    await wait();
    const one = (tab: number) => (mode === "hash" ? `#/list?tab=${tab}` : `${tab}`);
    await navigate("/list?tab=3");
    expect(hrefs).toEqual([one(2), one(3)]);
    let answer: (is: boolean) => void = () => {};
    const stop = beforeEachGuard((_to, _from, next) => void (answer = (is) => next(is)));
    window.history.back();
    await wait(50);
    expect(hrefs).toEqual([one(2), one(3)]);
    answer(false);
    await wait(80);
    expect(hrefs).toEqual([one(2), one(3)]);
    window.history.back();
    await wait(50);
    answer(true);
    await wait();
    expect(hrefs.slice(2)).toEqual([one(2)]);
    stop();
    own?.dispose();
    dispose(host);
    host.remove();
  });

  it("in hash mode a Back over what it has written itself is known: the router has no news", async () => {
    window.history.replaceState(null, "", "/#/list");
    let own: ReturnType<typeof urlState> | undefined;
    const component = () => {
      own = urlState();
      return page();
    };
    createRouter([{ path: "/list", component }], { mode: "hash" });
    const host = page();
    host.append(Route());
    document.body.append(host);
    await wait();
    own?.setParams({ tab: "8" });
    expect(own?.params().get("tab")).toBe("8");
    window.history.back();
    await wait(50);
    expect(own?.params().get("tab")).toBe(null);
    own?.dispose();
    dispose(host);
    host.remove();
  });

  it("nor is a page off the screen told of what another one writes", async () => {
    const end = await open(() => KeepAliveRoute());
    await navigate("/plain");
    await wait();
    url.setParams({ other: "1" });
    expect([bar(), seen]).toEqual(["/plain?other=1", ["2"]]);
    end();
  });

  it("nor is one that is gone, and has left its `urlState()` behind", async () => {
    let shared: ReturnType<typeof urlState> | undefined;
    const left = vi.fn();
    window.history.replaceState(null, "", "/a");
    createRouter([
      {
        path: "/a",
        component: () => {
          const own = urlState();
          // One for the application may be made by the first page that needs it.
          shared = own;
          effect(() => {
            left(own.params().get("tab"));
            if (!own.params().get("tab")) own.setParams({ tab: "a" }, { replace: true });
          });
          return page();
        },
      },
      { path: "/b", component: page },
      { path: "/c", component: page },
    ]);
    const host = page();
    host.append(Route());
    document.body.append(host);
    await wait();
    for (const to of ["/b", "/c", "/b?x=1"]) {
      await navigate(to);
      await wait();
      expect(bar()).toBe(to);
    }
    expect(left.mock.calls).toEqual([[null], ["a"]]);
    // An event, and what another one writes, is still for all, as for one of no page.
    url.setParams({ tab: "2" });
    expect(shared?.params().get("tab")).toBe("2");
    window.history.replaceState(null, "", "/b?tab=3");
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(shared?.params().get("tab")).toBe("3");
    shared?.dispose();
    dispose(host);
    host.remove();
  });

  it("nor of a Back between two others of its path", async () => {
    const end = await open(() => KeepAliveRoute());
    for (const tab of [3, 4]) {
      await navigate(`/list?tab=${tab}`);
      await wait();
    }
    window.history.back();
    await wait(50);
    expect(seen).toEqual(["2", "3", "4"]);
    end();
  });

  it("a memory router has nothing to do with it", async () => {
    window.history.replaceState(null, "", "/x?tab=1");
    seen = [];
    createRouter(
      [
        { path: "/list", component: list },
        { path: "/other", component: page },
      ],
      { mode: "memory", url: "/list" },
    );
    const host = page();
    host.append(KeepAliveRoute());
    document.body.append(host);
    await wait();
    window.history.pushState(null, "", "/y?tab=4");
    window.dispatchEvent(new PopStateEvent("popstate"));
    url.setParams({ tab: "5" });
    expect(seen).toEqual(["1", "4", "5"]);
    // Nor has the page of another route.
    await navigate("/other");
    window.history.pushState(null, "", "/y?tab=6");
    window.dispatchEvent(new PopStateEvent("popstate"));
    url.setParams({ tab: "7" });
    expect(seen).toEqual(["1", "4", "5", "6", "7"]);
    dispose(host);
    host.remove();
  });
});

it("the router and the page may have two copies of the module", async () => {
  vi.resetModules();
  const copy = await import("../src/browser/urlState");
  expect(copy.urlState).not.toBe(urlState);
  window.history.replaceState(null, "", "/app/a?x=1");
  const seen: (string | null)[] = [];
  createRouter([
    {
      path: "/app",
      component: () => {
        const el = page();
        const own = copy.urlState();
        registerDisposer(el, () => own.dispose());
        registerDisposer(
          el,
          effect(() => void seen.push(own.params().get("x"))),
        );
        el.append(Outlet());
        return el;
      },
      children: ["a", "b"].map((path) => ({ path, component: page })),
    },
    { path: "/c", component: page },
  ]);
  const host = page();
  host.append(Route());
  document.body.append(host);
  await wait();
  await navigate("/app/b?x=2");
  await wait();
  window.history.back();
  await wait(50);
  expect([bar(), seen]).toEqual(["/app/a?x=1", ["1", "2", "1"]]);
  await navigate("/c?x=3");
  await wait();
  expect(seen).toEqual(["1", "2", "1"]);
  dispose(host);
  host.remove();
});

describe("a target is compared with what urlState() has written", () => {
  it.each([{ query: {} }, "/a", "?"])("%j takes the query away", async (to) => {
    await start();
    const push = vi.spyOn(window.history, "pushState");
    url.setParams({ page: "2" }, { replace: true });
    await expect(navigate(to)).resolves.toMatchObject({ success: true });
    expect(bar().replace(/\?$/, "")).toBe("/a");
    expect(url.params().toString()).toBe("");
    // As a link in a browser: Back leads to the other query.
    expect(push).toHaveBeenCalledTimes(1);
    window.history.back();
    await wait(50);
    expect([bar(), url.params().get("page"), route().query.page]).toEqual(["/a?page=2", "2", "2"]);
    await expect(navigate("/a?page=2")).resolves.toMatchObject({ success: false, reason: "duplicate" });
  });

  it("the address itself gives the route its query, and no other entry", async () => {
    await start();
    url.setParams({ page: "2" });
    const push = vi.spyOn(window.history, "pushState");
    await expect(navigate("?page=2")).resolves.toMatchObject({ success: true });
    expect([bar(), route().query]).toEqual(["/a?page=2", { page: "2" }]);
    expect(push).not.toHaveBeenCalled();
    await expect(navigate("?page=2")).resolves.toMatchObject({ success: false, reason: "duplicate" });
  });

  it("keeps the state of that entry", async () => {
    await start();
    url.setParams({ page: "2" }, { state: { mine: 1 } });
    await navigate("?page=2");
    expect(window.history.state).toMatchObject({ mine: 1 });
  });

  it("not in a memory router, which has an address of its own", async () => {
    await start("/x", { mode: "memory", url: "/a" } as RouterOptions);
    url.setParams({ page: "2" }, { replace: true });
    await expect(navigate("/a")).resolves.toMatchObject({ success: false, reason: "duplicate" });
    await navigate({ hash: "y" });
    expect(route()).toMatchObject({ path: "/a", query: {}, hash: "y" });
  });
});

it.each([
  ["refuses", "history", "/a?q=1"],
  ["refuses", "hash", "/#/a?q=1"],
  ["has not answered", "history", "/a?q=1"],
  ["has not started", "history", "/a?q=1"],
] as const)("the address itself is no other entry when its guard %s (%s mode)", async (how, mode, at) => {
  window.history.replaceState({ mine: 1 }, "", at);
  let allowed = how !== "refuses";
  const waiting: (() => void)[] = [];
  const beforeEnter = () =>
    how === "has not answered" && waiting.length === 0
      ? new Promise<boolean>((resolve) => waiting.push(() => resolve(true)))
      : allowed;
  createRouter(
    [
      { path: "/a", component: page, beforeEnter },
      { path: "/b", component: page },
    ],
    { mode },
  );
  if (how !== "has not started") await wait();
  const push = vi.spyOn(window.history, "pushState");
  allowed = true;
  await expect(navigate("/a?q=1")).resolves.toMatchObject({ success: true });
  expect(push).not.toHaveBeenCalled();
  expect([bar(), window.history.state]).toMatchObject([at, { mine: 1 }]);
  await navigate("/b");
  expect(push).toHaveBeenCalledTimes(1);
});

it("a link to a part of the page is current when the address is", async () => {
  await start("/a#x");
  const early = RouterLink({ to: "#x" }, "x");
  const filter = RouterLink({ to: "?page=2#x" }, "x");
  expect([current(early), current(filter)]).toEqual([true, false]);
  url.setParams({ page: "2" });
  const late = RouterLink({ to: "#x" }, "x");
  for (let i = 0; i < 2; i++) {
    for (const link of [early, late, filter])
      expect([link.getAttribute("href"), current(link)]).toEqual(["/a?page=2#x", true]);
    // Nor does another run change that.
    addRoute({ path: "/new", component: page });
    await wait();
  }
  url.setHash("y");
  expect([early.getAttribute("href"), current(early), current(filter)]).toEqual(["/a?page=2#x", false, false]);
  for (const link of [early, late, filter]) dispose(link);
});

it.each(["history", "hash", "memory"] as const)("no `history` is needed to navigate (%s mode)", async (mode) => {
  // A DOM that the application has put together itself, on Node.
  vi.stubGlobal("history", undefined);
  const failed = vi.fn((event: Event) => event.preventDefault());
  window.addEventListener("error", failed);
  try {
    const after = vi.fn();
    createRouter(
      ["/", "/a", "/b"].map((path) => ({ path, component: page })),
      { mode, scrollBehavior: () => ({ x: 0, y: 0 }) },
    ).afterEach(after);
    await wait();
    after.mockClear();
    for (const to of ["/a?q=1", "/b"]) await expect(navigate(to)).resolves.toMatchObject({ success: true });
    expect([route().path, after.mock.calls.length]).toEqual(["/b", 2]);
    window.dispatchEvent(new Event("popstate"));
    window.dispatchEvent(new Event("hashchange"));
    await wait();
    expect(failed).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener("error", failed);
    vi.unstubAllGlobals();
  }
});

it.each(
  (["Route", "Outlet", "KeepAliveRoute"] as const).flatMap((outlet) =>
    ["", "?w=1"].map((query) => [outlet, query] as const),
  ),
)(
  "a link to a page that has failed to load asks for it again, whatever the page has written (%s, to %j)",
  async (outlet, query) => {
    const load = vi.fn(async () => {
      if (load.mock.calls.length === 1) throw new Error("offline");
      return { default: () => Object.assign(page(), { id: "loaded" }) };
    });
    const late = { path: "/late", component: lazy(load) };
    const layout = () => {
      const el = page();
      el.append(Outlet());
      return el;
    };
    const inner = { path: "/in", component: layout, children: [{ ...late, path: "late" }] };
    const at = outlet === "Outlet" ? "/in/late" : "/late";
    window.history.replaceState(null, "", at);
    vi.spyOn(console, "error").mockImplementation(() => {});
    createRouter([outlet === "Outlet" ? inner : late], { errorRetryDelay: 30_000 });
    const host = page();
    host.append(outlet === "KeepAliveRoute" ? KeepAliveRoute() : Route());
    document.body.append(host);
    await wait();
    expect(load).toHaveBeenCalledTimes(1);
    url.setParams({ w: "1" }, { replace: true });
    await navigate(at + query);
    await wait();
    expect(load).toHaveBeenCalledTimes(2);
    expect(host.querySelector("#loaded")).not.toBeNull();
    dispose(host);
    host.remove();
  },
);
