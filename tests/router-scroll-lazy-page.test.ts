/**
 * `scrollBehavior` and pages that are not loaded yet: the hook is called, and
 * its position applied, once the new page has replaced the outgoing one. Until
 * then the outgoing page stays where the reader left it.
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

  describe("nested routes", () => {
    /** `/outer` is a lazy layout with a lazy `leaf` and `sibling`, and a `ready` page that is there at once. */
    async function nested(options: RouterOptions = {}) {
      const chunks = { outer: chunk(), leaf: chunk(), sibling: chunk() };
      const Layout = (() => {
        const el = document.createElement("section");
        el.dataset.page = "layout";
        el.appendChild(Outlet());
        return el;
      }) as Component;
      const router = await start(
        [
          { path: "/", component: page("home") },
          {
            path: "/outer",
            lazy: () => chunks.outer.promise,
            children: [
              { path: "leaf", lazy: () => chunks.leaf.promise },
              { path: "sibling", lazy: () => chunks.sibling.promise },
              { path: "ready", component: page("ready") },
            ],
          },
        ],
        options,
      );
      return {
        ...chunks,
        router,
        showLayout: () => chunks.outer.resolve({ default: Layout }),
        /** What the next import of a chunk returns. */
        reload: (name: keyof typeof chunks) => {
          chunks[name] = chunk();
          return chunks[name];
        },
      };
    }

    it("scrolls when a new layout replaces the page, not when its inner page arrives", async () => {
      const { showLayout, leaf } = await nested();
      setScroll(700);
      await navigate("/outer/leaf");
      await wait();
      expect(scrolls).toEqual([]);
      showLayout();
      await wait();
      expect(scrolls).toEqual([{ y: 0, shown: ["layout"] }]);

      // The reader scrolls the layout meanwhile: the inner page leaves it there.
      setScroll(300);
      leaf.resolve({ default: page("leaf") });
      await wait();
      expect(shown()).toEqual(["layout", "leaf"]);
      expect(hooks).toHaveLength(1);
      expect(scrolls).toHaveLength(1);
      expect(window.scrollY).toBe(300);
    });

    it("waits for the inner page when the layout was already on screen", async () => {
      const { showLayout, leaf, sibling } = await nested();
      await navigate("/outer/leaf");
      showLayout();
      leaf.resolve({ default: page("leaf") });
      await wait();
      scrolls.length = 0;
      await navigate("/outer/sibling");
      await wait();
      expect(scrolls).toEqual([]);
      sibling.resolve({ default: page("sibling") });
      await wait();
      expect(scrolls).toEqual([{ y: 0, shown: ["layout", "sibling"] }]);
    });

    it("lets an inner page that is already loaded in before the hook measures", async () => {
      const { showLayout } = await nested();
      await navigate("/outer/ready");
      autoFrames = false;
      showLayout();
      await wait();
      for (const frame of frames.splice(0)) frame();
      expect(hooks).toEqual([{ to: "/outer/ready", saved: null, shown: ["layout", "ready"] }]);
      expect(scrolls).toEqual([{ y: 0, shown: ["layout", "ready"] }]);
    });

    it("applies the position in the frame that shows the layout", async () => {
      const { showLayout } = await nested();
      await navigate("/outer/leaf");
      autoFrames = false;
      showLayout();
      await wait();
      expect(scrolls).toEqual([]);
      for (const frame of frames.splice(0)) frame();
      expect(scrolls).toEqual([{ y: 0, shown: ["layout"] }]);
      expect(frames).toEqual([]);
    });

    it("waits for the inner page that holds the hash target", async () => {
      const { showLayout, leaf } = await nested();
      await navigate("/outer/leaf#anchor-leaf");
      showLayout();
      await wait();
      expect(hooks).toEqual([]);
      leaf.resolve({ default: page("leaf") });
      await wait();
      expect(hooks).toEqual([{ to: "/outer/leaf", saved: null, shown: ["layout", "leaf"] }]);
      expect(scrolls).toHaveLength(1);
    });

    it("does not wait for the inner page when the layout holds the hash target", async () => {
      const { outer } = await nested();
      await navigate("/outer/leaf#in%20layout");
      outer.resolve({
        default: (() => {
          const el = document.createElement("section");
          el.dataset.page = "layout";
          el.id = "in layout";
          el.appendChild(Outlet());
          return el;
        }) as Component,
      });
      await wait();
      expect(hooks.map((h) => h.shown)).toEqual([["layout"]]);
    });

    for (const [name, height, atLayout] of [
      ["waits for the inner page while the page is too short for the saved position", 800, 0],
      ["restores the saved position at once when the layout is tall enough", 5000, 1],
    ] as const) {
      it(name, async () => {
        const root = document.documentElement;
        const { showLayout, leaf, router, reload } = await nested();
        await navigate("/outer/leaf");
        showLayout();
        leaf.resolve({ default: page("leaf") });
        await wait();
        setScroll(1500);
        await navigate("/");
        await wait();
        hooks.length = 0;
        scrolls.length = 0;

        // Back to the same entry, with the inner page still on its way.
        router.clearCache();
        const again = reload("leaf");
        Object.defineProperty(root, "scrollHeight", { value: height, configurable: true });
        Object.defineProperty(root, "clientHeight", { value: 600, configurable: true });
        try {
          window.history.back();
          await wait(30);
          expect(shown()).toEqual(["layout"]);
          expect(scrolls).toHaveLength(atLayout);
          again.resolve({ default: page("leaf") });
          await wait();
          expect(hooks).toHaveLength(1);
          expect(scrolls.map((s) => s.y)).toEqual([1500]);
        } finally {
          delete (root as unknown as Record<string, unknown>).scrollHeight;
          delete (root as unknown as Record<string, unknown>).clientHeight;
        }
      });
    }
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
