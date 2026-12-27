/**
 * `scrollBehavior` and pages that are not loaded yet: the hook is called, and
 * its position applied, once the outlets show the new page. Until then the
 * outgoing page stays where the reader left it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Component,
  createRouter,
  destroyRouter,
  KeepAliveRoute,
  navigate,
  Outlet,
  Route,
  type RouteDef,
  type RouterOptions,
  type ScrollPosition,
} from "../src/plugins/router";

const globals = globalThis as unknown as Record<string, unknown>;
const win = window as unknown as Record<string, unknown>;
const wait = (ms = 10) => new Promise((r) => setTimeout(r, ms));

const page = (name: string): Component =>
  (() => {
    const el = document.createElement("div");
    el.dataset.page = name;
    el.id = `anchor-${name}`;
    return el;
  }) as Component;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const chunk = () => deferred<{ default: Component }>();

describe("scrollBehavior with a page that is still loading", () => {
  let host: HTMLElement;
  /** Every `scrollTo`, with the pages on screen at that moment. */
  let scrolls: Array<{ y: number; shown: string[] }>;
  let hooks: Array<{ to: string; saved: ScrollPosition | null; shown: string[] }>;
  let frames: Array<() => void>;
  let autoFrames: boolean;
  let original: { raf: unknown; scrollTo: unknown };

  const setScroll = (y: number) => {
    Object.defineProperty(window, "scrollX", { value: 0, configurable: true });
    Object.defineProperty(window, "scrollY", { value: y, configurable: true });
  };
  const shown = () => [...host.querySelectorAll<HTMLElement>("[data-page]")].map((el) => el.dataset.page as string);

  beforeEach(() => {
    window.history.replaceState(null, "", "/");
    host = document.createElement("div");
    document.body.appendChild(host);
    scrolls = [];
    hooks = [];
    frames = [];
    autoFrames = true;
    original = { raf: globals.requestAnimationFrame, scrollTo: win.scrollTo };
    globals.requestAnimationFrame = (cb: () => void) => {
      if (autoFrames) cb();
      else frames.push(cb);
      return 1;
    };
    win.scrollTo = (_x: number, y: number) => {
      scrolls.push({ y, shown: shown() });
      setScroll(y);
    };
    setScroll(0);
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    destroyRouter();
    host.remove();
    if (original.raf === undefined) delete globals.requestAnimationFrame;
    else globals.requestAnimationFrame = original.raf;
    win.scrollTo = original.scrollTo;
    setScroll(0);
    vi.restoreAllMocks();
    window.history.replaceState(null, "", "/");
  });

  async function start(routes: RouteDef[], options: RouterOptions = {}, outlet: () => Node = Route) {
    const router = createRouter(routes, {
      scrollBehavior: (to, _from, saved) => {
        hooks.push({ to: to.path, saved, shown: shown() });
        return saved ?? { x: 0, y: 0 };
      },
      loading: false,
      ...options,
    });
    host.appendChild(outlet());
    await wait();
    scrolls.length = 0;
    hooks.length = 0;
    return router;
  }

  for (const [name, outlet] of [
    ["Route()", Route],
    ["KeepAliveRoute()", KeepAliveRoute],
  ] as const) {
    it(`${name}: waits for the new page on a push`, async () => {
      const late = chunk();
      await start(
        [
          { path: "/", component: page("home") },
          { path: "/late", lazy: () => late.promise },
        ],
        {},
        outlet,
      );
      setScroll(700);
      await expect(navigate("/late")).resolves.toMatchObject({ success: true });
      await wait();
      expect(shown()).toEqual(["home"]);
      expect(hooks).toEqual([]);
      expect(window.scrollY).toBe(700);

      late.resolve({ default: page("late") });
      await wait();
      expect(hooks).toEqual([{ to: "/late", saved: null, shown: ["late"] }]);
      expect(scrolls).toEqual([{ y: 0, shown: ["late"] }]);
    });
  }

  it("applies the saved position to the page Back returns to, not to the one being left", async () => {
    // Loaded again on the way back: its first instance is gone, and so is its plan.
    let home = chunk();
    const router = await start([
      { path: "/", lazy: () => home.promise },
      { path: "/a", component: page("a") },
    ]);
    home.resolve({ default: page("home") });
    await wait();
    setScroll(640);
    await navigate("/a");
    await wait();
    expect(window.scrollY).toBe(0);
    scrolls.length = 0;
    hooks.length = 0;
    home = chunk();
    router.clearCache();

    window.history.back();
    await wait(30);
    expect(shown()).toEqual(["a"]);
    expect(scrolls).toEqual([]);
    home.resolve({ default: page("home") });
    await wait();
    expect(hooks).toEqual([{ to: "/", saved: { x: 0, y: 640 }, shown: ["home"] }]);
    expect(scrolls).toEqual([{ y: 640, shown: ["home"] }]);
  });

  it("lets the hook measure the element a hash points at", async () => {
    const late = chunk();
    await start(
      [
        { path: "/", component: page("home") },
        { path: "/late", lazy: () => late.promise },
      ],
      {
        scrollBehavior: (to) => {
          const target = to.hash ? document.getElementById(to.hash) : null;
          return target ? { x: 0, y: 321 } : { x: 0, y: 0 };
        },
      },
    );
    await navigate("/late#anchor-late");
    await wait();
    late.resolve({ default: page("late") });
    await wait();
    expect(scrolls).toEqual([{ y: 321, shown: ["late"] }]);
  });

  it("waits for the whole nested page, whichever outlet is loading", async () => {
    const outer = chunk();
    const leaf = chunk();
    const sibling = chunk();
    const Layout = (() => {
      const el = document.createElement("section");
      el.dataset.page = "layout";
      el.appendChild(Outlet());
      return el;
    }) as Component;
    await start([
      { path: "/", component: page("home") },
      {
        path: "/outer",
        lazy: () => outer.promise,
        children: [
          { path: "leaf", lazy: () => leaf.promise },
          { path: "sibling", lazy: () => sibling.promise },
        ],
      },
    ]);
    await navigate("/outer/leaf");
    outer.resolve({ default: Layout });
    await wait();
    expect(shown()).toEqual(["layout"]);
    expect(scrolls).toEqual([]);
    leaf.resolve({ default: page("leaf") });
    await wait();
    expect(scrolls).toEqual([{ y: 0, shown: ["layout", "leaf"] }]);

    // The layout is kept: only its Outlet() is loading.
    scrolls.length = 0;
    await navigate("/outer/sibling");
    await wait();
    expect(scrolls).toEqual([]);
    sibling.resolve({ default: page("sibling") });
    await wait();
    expect(scrolls).toEqual([{ y: 0, shown: ["layout", "sibling"] }]);
  });

  it("never scrolls for a navigation that was superseded while loading", async () => {
    const late = chunk();
    const other = chunk();
    await start([
      { path: "/", component: page("home") },
      { path: "/late", lazy: () => late.promise },
      { path: "/other", lazy: () => other.promise },
    ]);
    await navigate("/late");
    await navigate("/other");
    late.resolve({ default: page("late") });
    await wait();
    expect(hooks).toEqual([]);
    other.resolve({ default: page("other") });
    await wait();
    expect(hooks.map((h) => h.to)).toEqual(["/other"]);
    expect(scrolls).toEqual([{ y: 0, shown: ["other"] }]);
  });

  it("drops the superseded scroll when the newer navigation goes back to the page on screen", async () => {
    const late = chunk();
    await start([
      { path: "/", component: page("home") },
      { path: "/late", lazy: () => late.promise },
    ]);
    await navigate("/late");
    await navigate("/?again=1");
    late.resolve({ default: page("late") });
    await wait();
    expect(hooks.map((h) => h.to)).toEqual(["/"]);
    expect(scrolls).toHaveLength(1);
  });

  it("cancels a scroll that only waits for its frame", async () => {
    await start(
      [
        { path: "/", component: page("home") },
        { path: "/a", component: page("a") },
        { path: "/b", component: page("b") },
      ],
      { scrollBehavior: (to) => (to.path === "/a" ? { x: 0, y: 50 } : null) },
    );
    autoFrames = false;
    await navigate("/a");
    await wait();
    expect(frames).toHaveLength(1);
    await navigate("/b");
    await wait();
    for (const frame of frames) frame();
    expect(scrolls).toEqual([]);
  });

  it("scrolls to the error view of a page that fails", async () => {
    const late = chunk();
    await start([
      { path: "/", component: page("home") },
      { path: "/late", lazy: () => late.promise },
    ]);
    setScroll(700);
    await navigate("/late");
    late.reject(new Error("down"));
    await wait();
    expect(host.querySelector(".route-error")).not.toBeNull();
    expect(scrolls).toEqual([{ y: 0, shown: [] }]);
  });

  it("does not record the outgoing page's position under an entry that was never shown", async () => {
    const late = chunk();
    await start([
      { path: "/", component: page("home") },
      { path: "/late", lazy: () => late.promise },
      { path: "/a", component: page("a") },
    ]);
    setScroll(700);
    await navigate("/late");
    await navigate("/a");
    await wait();
    hooks.length = 0;
    window.history.back();
    await wait(30);
    late.resolve({ default: page("late") });
    await wait();
    expect(hooks).toEqual([{ to: "/late", saved: null, shown: ["late"] }]);
  });

  it("records the position an entry was about to get when it is left within that frame", async () => {
    await start(
      ["/", "/a", "/b"].map((path) => ({ path, component: page(path) })),
      {
        scrollBehavior: (to, _from, saved) => {
          hooks.push({ to: to.path, saved, shown: shown() });
          return saved ?? { x: 0, y: to.path === "/a" ? 50 : 0 };
        },
      },
    );
    setScroll(700);
    autoFrames = false;
    await navigate("/a");
    await wait();
    await navigate("/b");
    await wait();
    hooks.length = 0;
    window.history.back();
    await wait(30);
    expect(hooks).toEqual([{ to: "/a", saved: { x: 0, y: 50 }, shown: ["/a"] }]);
  });

  it("does not wait for an outlet that is not on the page", async () => {
    const late = chunk();
    await start([
      { path: "/", component: page("home") },
      { path: "/late", lazy: () => late.promise },
    ]);
    host.remove();
    await navigate("/late");
    await wait();
    expect(hooks.map((h) => h.to)).toEqual(["/late"]);
  });

  it("does not scroll once the router is destroyed", async () => {
    const late = chunk();
    await start([
      { path: "/", component: page("home") },
      { path: "/late", lazy: () => late.promise },
    ]);
    await navigate("/late");
    destroyRouter();
    late.resolve({ default: page("late") });
    await wait();
    expect(hooks).toEqual([]);
    expect(scrolls).toEqual([]);
  });
});
