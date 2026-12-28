/**
 * A preload is a hint: one that fails must leave the next navigation exactly
 * as it would have been without it.
 *
 *  - a navigation after a failed preload starts a fresh load;
 *  - a navigation that joined the failing preload loads once on its own;
 *  - failures of real navigations keep the `errorRetryDelay` protection;
 *  - a failed preload touches no other route's error state;
 *  - a preload covers every record the target matches, layouts included.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Component,
  createRouter,
  destroyRouter,
  navigate,
  Outlet,
  preloadRoute,
  Route,
  routerReady,
} from "../src/plugins/router";

const wait = (ms = 10) => new Promise((r) => setTimeout(r, ms));

const page = (name: string): Component => {
  const Page = () => {
    const el = document.createElement("div");
    el.dataset.page = name;
    return el;
  };
  return Page as Component;
};

const layout = (name: string): Component => {
  const Layout = () => {
    const el = document.createElement("section");
    el.dataset.page = name;
    el.appendChild(Outlet());
    return el;
  };
  return Layout as Component;
};

/** An import the test settles by hand, one attempt at a time. */
function controlledImport(component: Component) {
  const attempts: Array<{ succeed: () => void; fail: () => void }> = [];
  const load = vi.fn(
    () =>
      new Promise<{ default: Component }>((resolve, reject) => {
        attempts.push({
          succeed: () => resolve({ default: component }),
          fail: () => reject(new Error(`network ${attempts.length}`)),
        });
      }),
  );
  return { load, attempts };
}

describe("preloadRoute() that fails", () => {
  let host: HTMLElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    host = document.createElement("div");
    document.body.appendChild(host);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    destroyRouter();
    host.remove();
    vi.restoreAllMocks();
  });

  const shows = (name: string) => host.querySelector(`[data-page="${name}"]`) !== null;
  const failed = () => host.querySelector(".route-error");

  it("resolves, warns, and lets the next navigation load the page", async () => {
    const late = controlledImport(page("late"));
    createRouter([
      { path: "/", component: page("home") },
      { path: "/late", lazy: late.load },
    ]);
    host.appendChild(Route());
    await wait();

    const preload = preloadRoute("/late");
    await wait();
    late.attempts[0].fail();
    await expect(preload).resolves.toBeUndefined();
    expect(console.warn).toHaveBeenCalledTimes(1);

    // Well inside `errorRetryDelay` (1000 ms).
    await navigate("/late");
    await wait();
    expect(late.load).toHaveBeenCalledTimes(2);
    late.attempts[1].succeed();
    await wait();

    expect(failed()).toBeNull();
    expect(shows("late")).toBe(true);
  });

  it("does not take down a navigation that joined it: that one loads once on its own", async () => {
    const late = controlledImport(page("late"));
    createRouter([
      { path: "/", component: page("home") },
      { path: "/late", lazy: late.load },
    ]);
    host.appendChild(Route());
    await wait();

    const preload = preloadRoute("/late");
    await navigate("/late");
    await wait();
    // Joined: one import so far.
    expect(late.load).toHaveBeenCalledTimes(1);

    late.attempts[0].fail();
    await preload;
    await wait();
    expect(failed()).toBeNull();
    expect(late.load).toHaveBeenCalledTimes(2);

    late.attempts[1].succeed();
    await wait();
    expect(shows("late")).toBe(true);
  });

  it("shows the navigation's own error when its one retry fails too, and protects it", async () => {
    const late = controlledImport(page("late"));
    createRouter([
      { path: "/", component: page("home") },
      { path: "/late", lazy: late.load },
    ]);
    host.appendChild(Route());
    await wait();

    void preloadRoute("/late");
    await navigate("/late");
    await wait();
    late.attempts[0].fail();
    await wait();
    late.attempts[1].fail();
    await wait();

    expect(late.load).toHaveBeenCalledTimes(2);
    expect(failed()?.textContent).toContain("network 2");

    // That was a real navigation's failure: the next one is held back.
    await navigate("/");
    await wait();
    await navigate("/late");
    await wait();
    expect(late.load).toHaveBeenCalledTimes(2);
    expect(failed()?.textContent).toContain("failed recently");
  });

  it("loads nothing again for a navigation the reader has left", async () => {
    const late = controlledImport(page("late"));
    createRouter([
      { path: "/", component: page("home") },
      { path: "/late", lazy: late.load },
      { path: "/other", component: page("other") },
    ]);
    host.appendChild(Route());
    await wait();
    void preloadRoute("/late");
    await wait();
    await navigate("/late");
    await wait();
    await navigate("/other");
    await wait();
    late.attempts[0].fail();
    await wait();
    expect(late.load).toHaveBeenCalledTimes(1);

    // Back within `errorRetryDelay`: nothing of it is held against the route.
    await navigate("/late");
    await wait();
    expect(late.load).toHaveBeenCalledTimes(2);
    late.attempts[1].succeed();
    await wait();
    expect(failed()).toBeNull();
    expect(shows("late")).toBe(true);
  });

  it("starts one load for several navigations that joined it", async () => {
    const late = controlledImport(page("late"));
    const router = createRouter([
      { path: "/", component: page("home") },
      { path: "/late", lazy: late.load },
    ]);
    await wait();
    const record = router["matcher"].match("/late")!.route;
    const plan = await router.loadPlan(record, "/late");

    void preloadRoute("/late");
    await wait();
    const first = router.instantiateComponent(plan, record, "/late");
    const second = router.instantiateComponent(plan, record, "/late");
    await wait();
    late.attempts[0].fail();
    await wait();
    expect(late.load).toHaveBeenCalledTimes(2);
    late.attempts[1].succeed();
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
  });

  it("keeps the protection of a real navigation's failure, also from a preload", async () => {
    const late = controlledImport(page("late"));
    createRouter([
      { path: "/", component: page("home") },
      { path: "/late", lazy: late.load },
    ]);
    host.appendChild(Route());
    await wait();

    await navigate("/late");
    await wait();
    late.attempts[0].fail();
    await wait();
    expect(failed()?.textContent).toContain("network 1");

    await navigate("/");
    await preloadRoute("/late");
    expect(late.load).toHaveBeenCalledTimes(1);
    await navigate("/late");
    await wait();
    expect(late.load).toHaveBeenCalledTimes(1);
    expect(failed()?.textContent).toContain("failed recently");
  });

  it("leaves another route's error state alone, routerReady() included", async () => {
    const broken = controlledImport(page("broken"));
    const start = controlledImport(page("start"));
    window.history.replaceState({}, "", "/start");
    const router = createRouter([
      { path: "/start", lazy: start.load },
      { path: "/broken", lazy: broken.load },
    ]);
    await wait();
    const record = router["matcher"].match("/broken")!.route;
    const plan = await router.loadPlan(record, "/broken");
    const real = router.instantiateComponent(plan, record, "/broken");
    broken.attempts[0].fail();
    await expect(real).rejects.toThrow("network 1");

    // Both hints fail: `preloadRoute()` and the load `routerReady()` starts.
    const ready = routerReady();
    const preload = preloadRoute("/start");
    await wait();
    start.attempts[0].fail();
    await Promise.all([ready, preload]);

    await expect(router.instantiateComponent(plan, record, "/broken")).rejects.toThrow("failed recently");
  });

  it("imports a module once when it succeeds, however many ask for it", async () => {
    const late = controlledImport(page("late"));
    createRouter([
      { path: "/", component: page("home") },
      { path: "/late", lazy: late.load },
    ]);
    host.appendChild(Route());
    await wait();

    const preloads = [preloadRoute("/late"), preloadRoute("/late")];
    await navigate("/late");
    await wait();
    late.attempts[0].succeed();
    await Promise.all(preloads);
    await preloadRoute("/late");
    await wait();

    expect(late.load).toHaveBeenCalledTimes(1);
    expect(shows("late")).toBe(true);
  });
});

describe("preloadRoute() of a nested route", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    destroyRouter();
    vi.restoreAllMocks();
  });

  it("loads every lazy record the target matches, at the same time", async () => {
    const outer = controlledImport(layout("outer"));
    const inner = controlledImport(layout("inner"));
    const leaf = controlledImport(page("leaf"));
    createRouter([
      { path: "/", component: page("home") },
      {
        path: "/outer",
        lazy: outer.load,
        children: [{ path: "inner", lazy: inner.load, children: [{ path: ":id", lazy: leaf.load }] }],
      },
    ]);
    await wait();

    const preload = preloadRoute("/outer/inner/7?tab=a#top");
    await wait();
    // No waterfall: none has settled yet.
    expect([outer, inner, leaf].map((m) => m.load.mock.calls.length)).toEqual([1, 1, 1]);
    for (const m of [outer, inner, leaf]) m.attempts[0].succeed();
    await preload;

    const host = document.createElement("div");
    document.body.appendChild(host);
    host.appendChild(Route());
    await navigate("/outer/inner/7");
    await wait();
    expect([outer, inner, leaf].map((m) => m.load.mock.calls.length)).toEqual([1, 1, 1]);
    expect(host.querySelector('[data-page="outer"] [data-page="inner"] [data-page="leaf"]')).not.toBeNull();
    host.remove();
  });

  it("still loads the page when a layout fails", async () => {
    const outer = controlledImport(layout("outer"));
    const leaf = controlledImport(page("leaf"));
    createRouter([
      { path: "/", component: page("home") },
      { path: "/outer", lazy: outer.load, children: [{ path: "leaf", lazy: leaf.load }] },
    ]);
    await wait();

    const preload = preloadRoute("/outer/leaf");
    await wait();
    outer.attempts[0].fail();
    leaf.attempts[0].succeed();
    await expect(preload).resolves.toBeUndefined();
    expect(console.warn).toHaveBeenCalledTimes(1);

    void preloadRoute("/outer/leaf");
    await wait();
    expect(outer.load).toHaveBeenCalledTimes(2);
    expect(leaf.load).toHaveBeenCalledTimes(1);
  });

  it("matches the target as a navigation does, trailing slash included", async () => {
    const late = controlledImport(page("late"));
    createRouter(
      [
        { path: "/", component: page("home") },
        { path: "/late", lazy: late.load },
      ],
      { trailingSlash: "ignore" },
    );
    await wait();
    void preloadRoute("/late/?a=1");
    await wait();
    expect(late.load).toHaveBeenCalledTimes(1);
  });

  it("loads nothing for a redirect record", async () => {
    const outer = controlledImport(layout("outer"));
    createRouter([
      { path: "/", component: page("home") },
      { path: "/outer", lazy: outer.load, children: [{ path: "old", redirect: "/" }] },
    ]);
    await wait();
    await preloadRoute("/outer/old");
    expect(outer.load).not.toHaveBeenCalled();
  });
});
