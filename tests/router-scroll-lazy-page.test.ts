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
  /** The browser reports every scroll, whoever made it. */
  const readerScrolls = (y: number) => {
    setScroll(y);
    window.dispatchEvent(new Event("scroll"));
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
      readerScrolls(300);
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

    /** Resolves a hash as an application does, with everything else at the top. */
    const toHash: RouterOptions["scrollBehavior"] = (to, _from, saved) => {
      hooks.push({ to: to.path, saved, shown: shown() });
      return saved ?? { x: 0, y: to.hash && document.getElementById(to.hash) ? 321 : 0 };
    };

    it("goes to the layout first, and to a hash target inside the inner page once it is there", async () => {
      const { showLayout, leaf } = await nested({ scrollBehavior: toHash });
      setScroll(700);
      await navigate("/outer/leaf#anchor-leaf");
      showLayout();
      await wait();
      expect(scrolls).toEqual([{ y: 0, shown: ["layout"] }]);
      leaf.resolve({ default: page("leaf") });
      await wait();
      expect(hooks.map((h) => h.shown)).toEqual([["layout"], ["layout", "leaf"]]);
      expect(scrolls.slice(1)).toEqual([{ y: 321, shown: ["layout", "leaf"] }]);
    });

    it("leaves a reader who scrolled the layout meanwhile where they are", async () => {
      const { showLayout, leaf } = await nested({ scrollBehavior: toHash });
      setScroll(700);
      await navigate("/outer/leaf#anchor-leaf");
      showLayout();
      await wait();
      readerScrolls(250);
      leaf.resolve({ default: page("leaf") });
      await wait();
      expect(hooks).toHaveLength(1);
      expect(window.scrollY).toBe(250);
    });

    // Browsers deliver the scroll event with the next frame, after the inner
    // page is in and the hook could be called again.
    describe("a scroll whose event has not been delivered yet is not undone", () => {
      async function atLayout() {
        const { showLayout, leaf } = await nested({ scrollBehavior: toHash });
        setScroll(700);
        await navigate("/outer/leaf#anchor-leaf");
        showLayout();
        await wait();
        expect(window.scrollY).toBe(0);
        return leaf;
      }

      it("when the reader scrolls right before the inner page arrives", async () => {
        const leaf = await atLayout();
        setScroll(250);
        leaf.resolve({ default: page("leaf") });
        await wait();
        expect(hooks).toHaveLength(1);
        expect(window.scrollY).toBe(250);
      });

      it("when the inner page scrolls while it is built", async () => {
        const leaf = await atLayout();
        leaf.resolve({
          default: ((props: never) => {
            setScroll(700);
            return page("leaf")(props);
          }) as Component,
        });
        await wait();
        expect(window.scrollY).toBe(700);
      });

      it("when the inner page scrolls as it is connected", async () => {
        customElements.define(
          "scrolls-on-connect",
          class extends HTMLElement {
            connectedCallback() {
              setScroll(700);
            }
          },
        );
        const leaf = await atLayout();
        leaf.resolve({
          default: (() => {
            const el = document.createElement("scrolls-on-connect");
            el.id = "anchor-leaf";
            return el;
          }) as Component,
        });
        await wait();
        expect(window.scrollY).toBe(700);
      });

      it("when the page is scrolled between the second call and its frame", async () => {
        const leaf = await atLayout();
        autoFrames = false;
        leaf.resolve({ default: page("leaf") });
        await wait();
        expect(hooks).toHaveLength(2);
        setScroll(700);
        for (const frame of frames.splice(0)) frame();
        expect(window.scrollY).toBe(700);
      });
    });

    it("does not take its own smooth scroll for the reader's", async () => {
      const { showLayout, leaf } = await nested({ scrollBehavior: toHash });
      setScroll(700);
      await navigate("/outer/leaf#anchor-leaf");
      const jump = win.scrollTo;
      win.scrollTo = () => {};
      showLayout();
      await wait();
      for (const y of [500, 200, 0]) readerScrolls(y);
      win.scrollTo = jump;
      leaf.resolve({ default: page("leaf") });
      await wait();
      expect(window.scrollY).toBe(321);
    });

    it("asks a hook again that fails while the hash target is still to come", async () => {
      const { showLayout, leaf } = await nested({
        scrollBehavior: (to) => {
          hooks.push({ to: to.path, saved: null, shown: shown() });
          return { x: 0, y: (document.getElementById(to.hash as string) as HTMLElement).offsetTop + 9 };
        },
      });
      await navigate("/outer/leaf#anchor-leaf");
      showLayout();
      await wait();
      expect(hooks).toHaveLength(1);
      leaf.resolve({ default: page("leaf") });
      await wait();
      expect(hooks).toHaveLength(2);
      expect(window.scrollY).toBe(9);
    });

    it("a hash that names no element does not hold the scroll back", async () => {
      const { showLayout } = await nested({ scrollBehavior: toHash });
      setScroll(1200);
      await navigate("/outer/leaf#tab=settings");
      showLayout();
      await wait();
      // The inner page never arrives.
      expect(scrolls).toEqual([{ y: 0, shown: ["layout"] }]);
    });

    for (const hash of ["top", "named"]) {
      it(`#${hash} needs nothing from the inner page`, async () => {
        const { outer, leaf } = await nested();
        await navigate(`/outer/leaf#${hash}`);
        outer.resolve({
          default: (() => {
            const el = document.createElement("section");
            el.dataset.page = "layout";
            el.innerHTML = '<a name="named"></a>';
            el.appendChild(Outlet());
            return el;
          }) as Component,
        });
        await wait();
        leaf.resolve({ default: page("leaf") });
        await wait();
        expect(hooks.map((h) => h.shown)).toEqual([["layout"]]);
      });
    }

    it("a link to a part of the layout works while the inner page is still loading", async () => {
      const { outer } = await nested({ scrollBehavior: toHash });
      await navigate("/outer/leaf");
      outer.resolve({
        default: (() => {
          const el = document.createElement("section");
          el.dataset.page = "layout";
          el.innerHTML = '<h2 id="intro"></h2>';
          el.appendChild(Outlet());
          return el;
        }) as Component,
      });
      await wait();
      scrolls.length = 0;
      await navigate("/outer/leaf#intro");
      await wait();
      expect(scrolls).toEqual([{ y: 321, shown: ["layout"] }]);
    });

    it("does not wait for an outlet that shows nothing yet", async () => {
      const { showLayout, sibling } = await nested();
      await navigate("/outer/leaf");
      showLayout();
      await wait();
      readerScrolls(500);
      scrolls.length = 0;
      // The leaf never arrived: under the layout there is no page to leave alone.
      await navigate("/outer/sibling");
      await wait();
      expect(scrolls).toEqual([{ y: 0, shown: ["layout"] }]);
      readerScrolls(300);
      sibling.resolve({ default: page("sibling") });
      await wait();
      expect(window.scrollY).toBe(300);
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

    describe("Back to a position the layout alone is too short for", () => {
      const root = document.documentElement as unknown as Record<string, unknown>;
      const size = (name: string, value: number) => Object.defineProperty(root, name, { value, configurable: true });
      afterEach(() => {
        delete root.scrollHeight;
        delete root.clientHeight;
      });

      /** Left `/outer/leaf` at 1500 for `/`, and is back with only the layout there, `height` tall. */
      async function back(height: number) {
        const { showLayout, leaf, router, reload } = await nested();
        await navigate("/outer/leaf");
        showLayout();
        leaf.resolve({ default: page("leaf") });
        await wait();
        readerScrolls(1500);
        await navigate("/");
        await wait();
        hooks.length = 0;
        scrolls.length = 0;
        router.clearCache();
        const again = reload("leaf");
        size("scrollHeight", height);
        size("clientHeight", 600);
        const jump = win.scrollTo as (x: number, y: number) => void;
        win.scrollTo = (x: number, y: number) =>
          jump(x, Math.min(y, (root.scrollHeight as number) - (root.clientHeight as number)));
        window.history.back();
        await wait(30);
        expect(shown()).toEqual(["layout"]);
        return {
          showLeaf: async () => {
            size("scrollHeight", 5000);
            again.resolve({ default: page("leaf") });
            await wait();
          },
        };
      }
      /** The position the hook gets on coming back to the entry just left. */
      const savedOnReturn = async () => {
        await navigate("/");
        await wait();
        hooks.length = 0;
        window.history.back();
        await wait(30);
        return hooks[0]?.saved;
      };

      it("goes as far as the layout allows, and the rest of the way with the inner page", async () => {
        const { showLeaf } = await back(1000);
        expect(scrolls.map((s) => s.y)).toEqual([400]);
        await showLeaf();
        expect(scrolls.map((s) => s.y)).toEqual([400, 1500]);
      });

      it("is one scroll when the layout is tall enough", async () => {
        const { showLeaf } = await back(5000);
        await showLeaf();
        expect(hooks).toHaveLength(1);
        expect(scrolls.map((s) => s.y)).toEqual([1500]);
      });

      it("records where the reader went when they leave before the inner page arrives", async () => {
        await back(1000);
        readerScrolls(150);
        expect(await savedOnReturn()).toEqual({ x: 0, y: 150 });
      });

      it("records it also when the scroll event has not been delivered yet", async () => {
        await back(1000);
        setScroll(150);
        expect(await savedOnReturn()).toEqual({ x: 0, y: 150 });
      });

      it("keeps the position still to be reached when the reader did not move", async () => {
        await back(1000);
        expect(await savedOnReturn()).toEqual({ x: 0, y: 1500 });
      });
    });

    describe("the URL of a page whose layout alone is there is adjusted", () => {
      const unlessSamePath: RouterOptions["scrollBehavior"] = (to, from, saved) => {
        hooks.push({ to: `${from.path} > ${to.path}`, saved, shown: shown() });
        if (to.path === from.path) return null;
        const target = to.hash ? document.getElementById(to.hash) : null;
        return saved ?? { x: 0, y: target ? 321 : 0 };
      };

      async function atLayout() {
        const { showLayout, leaf, router } = await nested({ scrollBehavior: unlessSamePath });
        setScroll(700);
        await navigate("/outer/leaf#anchor-leaf");
        showLayout();
        await wait();
        expect(window.scrollY).toBe(0);
        hooks.length = 0;
        const showLeaf = async () => {
          leaf.resolve({ default: page("leaf") });
          await wait();
        };
        return { router, showLeaf };
      }

      it("the scroll is still finished with the inner page", async () => {
        const { router, showLeaf } = await atLayout();
        await router.replace("/outer/leaf?tab=1#anchor-leaf");
        await showLeaf();
        expect(hooks.map((h) => h.to)).toContain("/ > /outer/leaf");
        expect(window.scrollY).toBe(321);
      });

      it("a reader who scrolled the layout stays where they are", async () => {
        const { router, showLeaf } = await atLayout();
        setScroll(250);
        await router.replace("/outer/leaf?tab=1#anchor-leaf");
        await showLeaf();
        expect(hooks.map((h) => h.to)).not.toContain("/ > /outer/leaf");
        expect(window.scrollY).toBe(250);
      });

      it("another page is an ordinary navigation from the layout on screen", async () => {
        const { router } = await atLayout();
        await router.push("/");
        await wait();
        expect(hooks.map((h) => h.to)).toEqual(["/outer/leaf > /"]);
      });
    });

    it("records the reader's position while a hash target is still to come", async () => {
      const { showLayout } = await nested({ scrollBehavior: toHash });
      await navigate("/outer/leaf#anchor-leaf");
      showLayout();
      await wait();
      readerScrolls(400);
      await navigate("/");
      await wait();
      hooks.length = 0;
      window.history.back();
      await wait(30);
      expect(hooks[0]?.saved).toEqual({ x: 0, y: 400 });
    });

    it("stops watching the reader once there is nothing left to wait for", async () => {
      const add = vi.spyOn(window, "addEventListener");
      const remove = vi.spyOn(window, "removeEventListener");
      const watching = () =>
        add.mock.calls.filter(([type]) => type === "scroll").length -
        remove.mock.calls.filter(([type]) => type === "scroll").length;
      const { showLayout, leaf } = await nested({ scrollBehavior: toHash });
      // The router itself listens all the time.
      const always = watching();
      await navigate("/outer/leaf#anchor-leaf");
      showLayout();
      await wait();
      expect(watching()).toBe(always + 1);
      leaf.resolve({ default: page("leaf") });
      await wait();
      expect(watching()).toBe(always);
    });

    for (const [how, leave] of [
      ["the reader scrolls", () => readerScrolls(99)],
      ["a newer navigation commits", () => navigate("/")],
      ["the router is destroyed", () => destroyRouter()],
    ] as const) {
      it(`stops watching the reader when ${how}`, async () => {
        const { showLayout } = await nested({ scrollBehavior: toHash });
        await navigate("/outer/leaf#anchor-leaf");
        showLayout();
        await wait();
        const remove = vi.spyOn(window, "removeEventListener");
        await leave();
        // The router's own listener goes only with the router.
        const listeners = how === "the router is destroyed" ? 2 : 1;
        expect(remove.mock.calls.filter(([type]) => type === "scroll")).toHaveLength(listeners);
      });
    }
  });

  describe("the first page", () => {
    /** The router starts on `/late`, whose chunk is on its way; the server's markup of it is on screen. */
    async function open(url: string) {
      window.history.replaceState(null, "", url);
      const late = chunk();
      const other = chunk();
      host.innerHTML = '<div data-page="server" id="intro"></div>';
      createRouter(
        [
          { path: "/late", lazy: () => late.promise },
          { path: "/other", lazy: () => other.promise },
        ],
        {
          loading: false,
          scrollBehavior: (to, _from, saved) => {
            hooks.push({ to: to.path, saved, shown: shown() });
            return saved ?? { x: 0, y: to.hash ? 40 : 0 };
          },
        },
      );
      host.appendChild(Route());
      await wait();
      return { late, other };
    }

    for (const url of ["/late", "/late#missing"]) {
      it(`${url}: scrolls at the commit, and never again when the chunk arrives`, async () => {
        const { late } = await open(url);
        expect(hooks).toHaveLength(1);
        readerScrolls(900);
        late.resolve({ default: page("late") });
        await wait();
        expect(shown()).toContain("late");
        expect(hooks).toHaveLength(1);
        expect(window.scrollY).toBe(900);
      });
    }

    it("a link to a part of it scrolls at once, not when the chunk arrives", async () => {
      const { late } = await open("/late");
      await navigate("/late#intro");
      await wait();
      expect(window.scrollY).toBe(40);
      readerScrolls(900);
      late.resolve({ default: page("late") });
      await wait();
      expect(window.scrollY).toBe(900);
    });

    it("stays where the reader left it while the next page loads", async () => {
      const { other } = await open("/late");
      readerScrolls(900);
      await navigate("/other");
      await wait();
      expect(window.scrollY).toBe(900);
      other.resolve({ default: page("other") });
      await wait();
      expect(window.scrollY).toBe(0);
    });

    it("records the position it is left at before its chunk arrived", async () => {
      const { late, other } = await open("/late");
      readerScrolls(900);
      await navigate("/other");
      other.resolve({ default: page("other") });
      await wait();
      hooks.length = 0;
      window.history.back();
      await wait(30);
      late.resolve({ default: page("late") });
      await wait();
      expect(hooks.map((h) => h.saved)).toEqual([{ x: 0, y: 900 }]);
    });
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

  describe("a navigation that replaces one whose page was never shown", () => {
    /** Leaves the page alone when only its query changes, as many applications do. */
    const unlessSamePath: RouterOptions["scrollBehavior"] = (to, from, saved) => {
      hooks.push({ to: `${from.path} > ${to.path}`, saved, shown: shown() });
      return to.path === from.path ? null : (saved ?? { x: 0, y: 0 });
    };

    async function pages(options: RouterOptions = { scrollBehavior: unlessSamePath }) {
      let late = chunk();
      const router = await start(
        [
          { path: "/", component: page("home") },
          { path: "/late", lazy: () => late.promise },
          { path: "/a", component: page("a") },
        ],
        options,
      );
      const show = async () => {
        late.resolve({ default: page("late") });
        await wait();
      };
      const reload = () => {
        late = chunk();
        router.clearCache();
      };
      return { router, show, reload };
    }

    it("tells the hook where the reader still is, not the page they never saw", async () => {
      const { router, show } = await pages();
      setScroll(700);
      await navigate("/late");
      await router.replace("/late?tab=1");
      await show();
      expect(hooks.map((h) => h.to)).toEqual(["/ > /late"]);
      expect(scrolls).toEqual([{ y: 0, shown: ["late"] }]);
    });

    it("through several navigations", async () => {
      const { router, show } = await pages();
      setScroll(700);
      await navigate("/late");
      await router.replace("/late?tab=1");
      await router.replace("/late?tab=2");
      await show();
      expect(hooks.map((h) => h.to)).toEqual(["/ > /late"]);
    });

    it("also when the page is there, but its scroll still waits for the frame", async () => {
      const { router } = await pages();
      setScroll(700);
      autoFrames = false;
      await navigate("/a");
      await router.replace("/a?tab=1");
      await wait();
      for (const frame of frames.splice(0)) frame();
      expect(window.scrollY).toBe(0);
    });

    it("waits for its own page when it replaces the first one", async () => {
      const late = chunk();
      createRouter(
        [
          { path: "/", component: page("home") },
          { path: "/late", lazy: () => late.promise },
        ],
        {
          scrollBehavior: (to) => {
            hooks.push({ to: to.path, saved: null, shown: shown() });
            return { x: 0, y: 0 };
          },
          loading: false,
        },
      );
      autoFrames = false;
      host.appendChild(Route());
      await wait();
      expect(frames).toHaveLength(1);
      hooks.length = 0;
      await navigate("/late");
      await wait();
      expect(hooks).toEqual([]);
      late.resolve({ default: page("late") });
      await wait();
      expect(hooks).toEqual([{ to: "/late", saved: null, shown: ["late"] }]);
    });

    it("is an ordinary one once the page was shown", async () => {
      const { router, show } = await pages();
      await navigate("/late");
      await show();
      setScroll(300);
      hooks.length = 0;
      await router.replace("/late?tab=1");
      await wait();
      expect(hooks.map((h) => h.to)).toEqual(["/late > /late"]);
      expect(window.scrollY).toBe(300);
    });

    it("keeps the saved position of an entry whose URL is adjusted on the way back", async () => {
      const { router, show, reload } = await pages();
      await navigate("/late");
      await show();
      setScroll(900);
      await navigate("/a");
      await wait();
      reload();
      window.history.back();
      await wait(30);
      await router.replace("/late?tab=1");
      await show();
      expect(window.scrollY).toBe(900);
    });

    it("does not hand that position to another page", async () => {
      const { router, show, reload } = await pages();
      await navigate("/late");
      await show();
      setScroll(900);
      await navigate("/a");
      await wait();
      reload();
      window.history.back();
      await wait(30);
      hooks.length = 0;
      await router.replace("/");
      await wait();
      expect(hooks.map((h) => h.saved)).toEqual([null]);
      expect(window.scrollY).toBe(0);
    });
  });

  it("does not carry a scroll that only waits for its frame over to the next page", async () => {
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
    // Made for `/a` as it was left, and not again on `/b`.
    expect(scrolls).toEqual([{ y: 50, shown: ["a"] }]);
    for (const frame of frames) frame();
    expect(scrolls).toHaveLength(1);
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

it("an application without outlets is not taken to the hash of the page it leaves", async () => {
  window.history.replaceState(null, "", "/docs#install");
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => cb());
  const scrollTo = vi.fn();
  vi.stubGlobal("scrollTo", scrollTo);
  const asked: string[] = [];
  createRouter(
    [
      { path: "/docs", component: page("docs") },
      { path: "/b", component: page("b") },
    ],
    {
      scrollBehavior: (to) => {
        asked.push(to.path);
        const there = document.getElementById(to.hash || "none");
        return there ? { x: 0, y: 777 } : null;
      },
    },
  );
  await wait();
  const target = document.body.appendChild(document.createElement("h2"));
  target.id = "install";
  await navigate("/b");
  await wait();
  expect(asked).toEqual(["/docs", "/b"]);
  expect(scrollTo).not.toHaveBeenCalled();
  destroyRouter();
  target.remove();
  vi.unstubAllGlobals();
});
