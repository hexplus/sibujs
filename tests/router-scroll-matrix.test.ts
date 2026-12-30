/**
 * Every state a pending scroll can be in, against every kind of navigation that
 * can come next. The navigation commits first and the page arrives later, so
 * anything can happen in between; what holds in all of it:
 *
 * - the page on screen does not move until another one has replaced it;
 * - the hook is told where the reader is, never a page they have not seen;
 * - the page that ends up on screen is at its own position, or where the reader
 *   took it;
 * - nothing is left pending, and no listener either;
 * - going back afterwards finds each entry where it was left.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { urlState } from "../src/browser/urlState";
import { dispose } from "../src/core/rendering/dispose";
import { effect } from "../src/core/signals/effect";
import {
  type Component,
  createRouter,
  destroyRouter,
  KeepAliveRoute,
  navigate,
  Outlet,
  Route,
  RouterLink,
  type RouterOptions,
  route,
  type ScrollBehavior,
  type SibuRouter,
} from "../src/plugins/router";

const wait = (ms = 10) => new Promise((r) => setTimeout(r, ms));

describe.each(["history", "hash"] as const)("a navigation while a scroll is pending (%s mode)", (mode) => {
  let host: HTMLElement;
  let router: SibuRouter;
  let hooks: Array<{ from: string; to: string }>;
  let scrolls: Array<{ y: number; shown: string }>;
  let frames: Array<() => void>;
  let holdFrames: boolean;
  let held: Array<() => void>;
  let watching: number;
  /** The entries of the tab before the test. A browser keeps 50, and `history.length` stays there. */
  let older: number;

  const page = (name: string): Component =>
    (() => {
      const el = document.createElement("div");
      el.dataset.page = name;
      el.id = name;
      return el;
    }) as Component;
  const lazy = (name: string) => () =>
    new Promise<{ default: Component }>((resolve) => {
      held.push(() => resolve({ default: page(name) }));
    });
  const shown = () => [...host.querySelectorAll<HTMLElement>("[data-page]")].map((el) => el.dataset.page).join(" ");
  const setScroll = (y: number) => Object.defineProperty(window, "scrollY", { value: y, configurable: true });
  /** As a browser does: the event comes with the next frame. */
  const readerScrolls = async (y: number) => {
    setScroll(y);
    window.dispatchEvent(new Event("scroll"));
    await wait();
  };
  const back = async () => {
    window.history.back();
    await wait(30);
  };
  /** Every page and frame that was held arrives. */
  const settle = async () => {
    holdFrames = false;
    for (let i = 0; i < 3; i++) {
      for (const release of held.splice(0)) release();
      for (const frame of frames.splice(0)) frame();
      await wait();
    }
  };

  beforeEach(async () => {
    window.history.replaceState(null, "", "/");
    // One tab for each test.
    const length = Object.getOwnPropertyDescriptor(History.prototype, "length")?.get as () => number;
    const before = length.call(window.history) - 1;
    older = 0;
    Object.defineProperty(window.history, "length", {
      configurable: true,
      get: () => Math.min(50, length.call(window.history) - before + older),
    });
    sessionStorage.clear();
    host = document.body.appendChild(document.createElement("div"));
    hooks = [];
    scrolls = [];
    frames = [];
    held = [];
    holdFrames = false;
    watching = 0;
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
      if (holdFrames) frames.push(cb);
      else cb();
      return 1;
    });
    vi.stubGlobal("scrollTo", (_x: number, y: number) => {
      scrolls.push({ y, shown: shown() });
      setScroll(y);
    });
    const add = window.addEventListener.bind(window);
    const remove = window.removeEventListener.bind(window);
    vi.spyOn(window, "addEventListener").mockImplementation((...args: Parameters<typeof add>) => {
      if (args[0] === "scroll") watching++;
      add(...args);
    });
    vi.spyOn(window, "removeEventListener").mockImplementation((...args: Parameters<typeof remove>) => {
      if (args[0] === "scroll") watching--;
      remove(...args);
    });
    const layout = (() => {
      const el = document.createElement("div");
      el.dataset.page = "layout";
      el.appendChild(Outlet());
      return el;
    }) as Component;
    router = createRouter(
      [
        { path: "/", component: page("home") },
        { path: "/ready", component: page("ready") },
        { path: "/other", component: page("other") },
        { path: "/broken", lazy: () => Promise.reject(new Error("no such chunk")) },
        { path: "/late", lazy: lazy("late") },
        { path: "/later", lazy: lazy("later") },
        {
          path: "/outer",
          component: layout,
          children: [
            { path: "leaf", lazy: lazy("leaf") },
            { path: "inner", component: page("inner") },
            { path: "broken", lazy: () => Promise.reject(new Error("no such chunk")) },
          ],
        },
      ],
      {
        mode,
        loading: false,
        scrollBehavior: (to, from, saved) => {
          hooks.push({ from: from.path, to: to.path });
          if (saved) return saved;
          if (to.path === from.path) return null;
          return { x: 0, y: to.hash && document.getElementById(to.hash) ? 321 : 0 };
        },
      },
    );
    host.appendChild(Route());
    await wait();
    // What the router listens to all the time.
    watching = 0;
    setScroll(700);
    hooks.length = 0;
    scrolls.length = 0;
  });

  afterEach(() => {
    destroyRouter();
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    setScroll(0);
    delete (window.history as unknown as Record<string, unknown>).length;
    window.history.replaceState(null, "", "/");
  });

  /** `url` is the pending navigation's, `y` where the viewport is then, `home` whether the old page is on screen. */
  const states = {
    "the page is loading": { url: "/late", home: true, y: 700, enter: () => navigate("/late") },
    "the page is loading and the reader scrolls the old one": {
      url: "/late",
      home: true,
      y: 300,
      enter: async () => {
        await navigate("/late");
        setScroll(300);
      },
    },
    "the page is there and its frame is not": {
      url: "/ready",
      home: false,
      y: 700,
      enter: async () => {
        holdFrames = true;
        await navigate("/ready");
        await wait();
      },
    },
    "the layout is there and its page is not": {
      url: "/outer/leaf#leaf",
      home: false,
      y: 0,
      enter: () => navigate("/outer/leaf#leaf"),
    },
    "the layout is there and the reader scrolls it": {
      url: "/outer/leaf#leaf",
      home: false,
      y: 250,
      enter: async () => {
        await navigate("/outer/leaf#leaf");
        await wait();
        setScroll(250);
      },
    },
  };
  const withQuery = (url: string) => url.replace(/(?=#|$)/, "?tab=1");

  for (const [name, state] of Object.entries(states)) {
    const pathname = state.url.split("#")[0];
    const layoutShown = pathname === "/outer/leaf";
    /** What the hook is told a navigation to another page comes from: the page on screen. */
    const onScreen = state.home ? "/" : pathname;
    const readerInLayout = layoutShown && state.y === 250;
    /** Where the page of `state.url` ends up. */
    const own = readerInLayout ? 250 : layoutShown ? 321 : 0;

    describe(`when ${name}`, () => {
      beforeEach(async () => {
        await state.enter();
        await wait();
        expect(window.scrollY).toBe(state.y);
        hooks.length = 0;
        scrolls.length = 0;
      });

      const finished = () => {
        expect(router["pendingScroll" as never]).toBeNull();
        expect(watching).toBe(0);
        // The page that was on screen never moved.
        if (state.home) expect(scrolls.filter((s) => s.shown === "home" && s.y !== state.y)).toEqual([]);
      };

      it("nothing else happens", async () => {
        await settle();
        expect(window.scrollY).toBe(own);
        finished();
      });

      for (const how of ["replace", "push"] as const) {
        it(`the same page with another query (${how})`, async () => {
          await router[how](withQuery(state.url));
          await wait();
          if (state.home) expect(window.scrollY).toBe(state.y);
          await settle();
          expect(window.scrollY).toBe(own);
          const froms = new Set(hooks.map((h) => h.from));
          expect(froms).toEqual(new Set(readerInLayout || pathname === "/ready" ? [pathname] : ["/"]));
          finished();
        });

        it(`a loaded page (${how})`, async () => {
          await router[how]("/other");
          await settle();
          expect(shown()).toBe("other");
          expect(window.scrollY).toBe(0);
          expect(hooks).toEqual([{ from: onScreen, to: "/other" }]);
          finished();
        });

        it(`a page that loads too (${how})`, async () => {
          await router[how]("/later");
          await wait();
          // A page on screen whose frame had not come yet is not left at the old position.
          expect(window.scrollY).toBe(pathname === "/ready" ? 0 : state.y);
          await settle();
          expect(shown()).toBe("later");
          expect(window.scrollY).toBe(0);
          expect(hooks).toEqual([{ from: onScreen, to: "/later" }]);
          finished();
        });
      }

      it("one that a guard refuses", async () => {
        const off = router.beforeEach((to, _from, next) => next(to.path !== "/other"));
        await expect(navigate("/other")).resolves.toMatchObject({ reason: "guard" });
        off();
        await settle();
        expect(window.scrollY).toBe(own);
        finished();
      });

      it("Back", async () => {
        await back();
        await settle();
        expect(shown()).toBe("home");
        // On screen all along: it stays where the reader has it.
        expect(window.scrollY).toBe(state.home ? state.y : 700);
        finished();
      });

      it("Back after the same page got another query", async () => {
        await router.replace(withQuery(state.url));
        await back();
        await settle();
        expect(shown()).toBe("home");
        expect(window.scrollY).toBe(state.home ? state.y : 700);
        finished();
      });

      it("another page, and Back twice", async () => {
        await navigate("/other");
        await settle();
        setScroll(40);
        await back();
        await settle();
        expect(window.scrollY).toBe(own);
        await back();
        await settle();
        expect(shown()).toBe("home");
        expect(window.scrollY).toBe(state.home ? state.y : 700);
        finished();
      });

      it("Back, and Forward", async () => {
        await back();
        window.history.forward();
        await wait(30);
        await settle();
        expect(router.currentRoute.path).toBe(pathname);
        expect(window.scrollY).toBe(own);
        finished();
      });
    });
  }

  describe("the entry of the page on screen", () => {
    it("keeps its position when a layout that replaced it is left before its frame", async () => {
      holdFrames = true;
      await navigate("/outer/leaf#leaf");
      await wait();
      expect(shown()).toBe("layout");
      // The layout is short: the browser cuts the position.
      setScroll(12);
      await navigate("/later");
      await back();
      await back();
      await settle();
      expect(shown()).toBe("home");
      expect(window.scrollY).toBe(700);
    });

    for (const how of ["a guard", "a redirect record"]) {
      it(`gets what the reader scrolled while Back is redirected by ${how}`, async () => {
        const redirecting = { on: false };
        router.addRoute({
          path: "/moved",
          redirect: () => "/later",
        });
        router.beforeEach((to, _from, next) =>
          next(redirecting.on && to.path === "/" ? (how === "a guard" ? "/later" : "/moved") : true),
        );
        await navigate("/other");
        await wait();
        setScroll(300);
        redirecting.on = true;
        await back();
        expect(shown()).toBe("other");
        setScroll(900);
        window.history.forward();
        await wait(30);
        await settle();
        expect(shown()).toBe("other");
        expect(window.scrollY).toBe(900);
      });
    }

    it("is found once on Back from an entry with a hash the application pushed", async () => {
      await router.push("/other");
      await wait();
      await readerScrolls(500);
      hooks.length = 0;
      const guards = vi.fn((_to, _from, next) => next());
      router.beforeEach(guards);
      window.history.pushState(null, "", "#its-own");
      await back();
      expect(shown()).toBe("other");
      expect(hooks).toEqual([{ from: "/other", to: "/other" }]);
      expect(window.scrollY).toBe(500);
      expect(guards.mock.calls.length).toBeLessThan(2);
    });

    if (mode === "hash") {
      it("does not get what is scrolled on an entry with another hash", async () => {
        await router.push("/other");
        await wait();
        await readerScrolls(200);
        window.history.pushState({}, "", "#/other?modal=1");
        await readerScrolls(1500);
        await back();
        expect(window.scrollY).toBe(200);
        // Back on its own entry, it is recorded again.
        await readerScrolls(260);
        await router.push("/ready");
        await wait();
        await back();
        expect(window.scrollY).toBe(260);
      });

      it("nor does an entry replaced there share its key", async () => {
        await router.push("/other");
        await wait();
        await readerScrolls(200);
        const { __sibuRouterScrollKey: key } = window.history.state;
        window.history.pushState({}, "", "#/other?modal=1");
        await readerScrolls(1500);
        await router.replace("/ready");
        await wait();
        expect(window.history.state.__sibuRouterScrollKey).not.toBe(key);
        await readerScrolls(700);
        await back();
        expect(window.scrollY).toBe(200);
        window.history.forward();
        await wait(30);
        expect(window.scrollY).toBe(700);
      });
    }

    it("is not the entry the browser is on while a guard decides", async () => {
      await navigate("/other");
      await wait();
      setScroll(40);
      await navigate("/ready");
      await wait();
      setScroll(55);
      let answer!: (ok: boolean) => void;
      const off = router.beforeEach((_to, _from, next) => {
        answer = next;
      });
      await back();
      const first = answer;
      setScroll(66);
      // Again, from an entry that was never shown.
      await back();
      first(true);
      answer(true);
      off();
      await wait();
      await settle();
      expect(shown()).toBe("home");
      window.history.forward();
      await wait(30);
      expect(window.scrollY).toBe(40);
      window.history.forward();
      await wait(30);
      expect(window.scrollY).toBe(66);
    });

    it("hands no position over to another page that takes the entry", async () => {
      await navigate("/other");
      await wait();
      setScroll(40);
      await back();
      window.history.forward();
      await wait(30);
      expect(window.scrollY).toBe(40);
      await router.replace("/late");
      await navigate("/ready");
      await settle();
      await back();
      await settle();
      expect(shown()).toBe("late");
      expect(window.scrollY).toBe(0);
    });

    it("keeps its position when a link that redirects is clicked before it is shown again", async () => {
      await navigate("/other");
      await wait();
      setScroll(800);
      await navigate("/ready");
      await wait();
      router.addRoute({ path: "/old", redirect: () => "/later" });
      let waits = true;
      router.beforeEach((_to, _from, next) => {
        if (!waits) next();
      });
      // The guard has not answered: `/ready` is on screen, the browser on `/other`.
      await back();
      waits = false;
      await navigate("/old");
      await settle();
      expect(shown()).toBe("later");
      await back();
      await settle();
      expect(shown()).toBe("other");
      expect(window.scrollY).toBe(800);
    });

    describe("an entry the application pushed itself", () => {
      const pushFilter = () => window.history.pushState({ app: 1 }, "", `?filter=1${window.location.hash}`);
      const filtered = () => window.location.href.includes("filter=1");
      beforeEach(async () => {
        await navigate("/other");
        await wait();
        await readerScrolls(500);
        pushFilter();
      });

      it("does not leave its position to the one before", async () => {
        await readerScrolls(900);
        await back();
        expect(window.scrollY).toBe(500);
        window.history.forward();
        await wait(30);
        expect(window.scrollY).toBe(900);
      });

      it("keeps the application's state", async () => {
        await readerScrolls(900);
        expect(window.history.state).toMatchObject({ app: 1 });
      });

      it("keeps a state of `null` as it is", async () => {
        window.history.pushState(null, "", `?filter=2${window.location.hash}`);
        await readerScrolls(900);
        expect(window.history.state).toBeNull();
        await back();
        await back();
        expect(filtered()).toBe(false);
        expect(window.scrollY).toBe(500);
      });

      it("nor when its last scroll has not been reported yet", async () => {
        setScroll(900);
        await back();
        expect(window.scrollY).toBe(500);
      });

      it("and is found with its own state after a Back that was refused", async () => {
        await router.push("/other");
        await router.navigate("/ready", { state: { step: 1 } });
        await wait();
        window.history.pushState({ step: 2 }, "", window.location.href);
        await readerScrolls(300);
        router.beforeEach((_to, _from, next) => next(false));
        window.history.go(-2);
        await wait(30);
        expect(shown()).toBe("ready");
        expect(window.history.state).toMatchObject({ step: 2 });
      });

      it("nor when it was not scrolled", async () => {
        await back();
        expect(window.scrollY).toBe(500);
      });

      for (const scrolled of [true, false]) {
        it(`is found again after the next page (${scrolled ? "scrolled" : "not scrolled"})`, async () => {
          if (scrolled) await readerScrolls(900);
          await navigate("/ready");
          await wait();
          await back();
          expect(filtered()).toBe(true);
          expect(window.scrollY).toBe(scrolled ? 900 : 500);
          await back();
          expect(filtered()).toBe(false);
          expect(window.scrollY).toBe(500);
        });
      }
    });

    it("keeps its position when its URL is adjusted, however its path is written", async () => {
      router.addRoute({ path: "/drinks/:name", lazy: lazy("coffee") });
      await navigate("/drinks/café au lait");
      await settle();
      setScroll(800);
      await navigate("/other");
      await wait();
      router.clearCache();
      await back();
      expect(shown()).toBe("other");
      await router.replace("/drinks/café au lait?tab=1");
      await settle();
      expect(shown()).toBe("coffee");
      expect(window.scrollY).toBe(800);
      expect(hooks.at(-1)?.from).toBe("/other");
    });

    it("does not give its position to a page a plain link opens during a scroll", async () => {
      await readerScrolls(900);
      if (mode === "hash") {
        // `hashchange` comes in a later task than the change itself.
        window.location.hash = "#/other";
        window.dispatchEvent(new Event("scroll"));
      } else await navigate("/other");
      await wait(30);
      expect(shown()).toBe("other");
      expect(window.scrollY).toBe(0);
      await back();
      expect(shown()).toBe("home");
      expect(window.scrollY).toBe(900);
    });

    it("is written with a state of `null` when that is asked for", async () => {
      for (const replace of [false, true]) {
        await router.navigate(`/other?replace=${replace}`, { replace, state: null });
        await wait();
        await readerScrolls(300);
        expect(window.history.state).toBeNull();
      }
    });

    it("gets a key again when the entry is replaced after that", async () => {
      window.history.pushState(null, "", `?tab=2${window.location.hash}`);
      await readerScrolls(100);
      await router.replace("/ready");
      await wait();
      expect(window.history.state).not.toBeNull();
      await readerScrolls(900);
      await router.push("/other");
      await wait();
      await back();
      expect(shown()).toBe("ready");
      expect(window.scrollY).toBe(900);
    });

    it("nor when a guard redirects the way back to it", async () => {
      const off = router.beforeEach((to, _from, next) => next(to.path === "/" ? "/ready" : true));
      await navigate("/other");
      await wait();
      setScroll(40);
      await back();
      await settle();
      off();
      expect(shown()).toBe("ready");
      expect(window.scrollY).toBe(0);
    });
  });

  describe("the browser's own scroll restoration", () => {
    let restoration: string;
    beforeEach(() => {
      destroyRouter();
      sessionStorage.clear();
      host.replaceChildren();
      window.history.replaceState(null, "", "/");
      restoration = "auto";
      Object.defineProperty(window.history, "scrollRestoration", {
        configurable: true,
        get: () => restoration,
        set: (value) => {
          restoration = value;
        },
      });
    });
    afterEach(() => {
      destroyRouter();
      delete (window.history as unknown as Record<string, unknown>).scrollRestoration;
    });
    const start = (scrollBehavior?: ScrollBehavior) => {
      router = createRouter(
        [
          { path: "/", component: page("home") },
          { path: "/other", component: page("other") },
          { path: "/late", lazy: lazy("late") },
        ],
        scrollBehavior ? { mode, scrollBehavior } : { mode },
      );
    };

    it("is off while the router does it, and back for the next reload and afterwards", async () => {
      start(() => null);
      await wait();
      expect(restoration).toBe("manual");
      window.dispatchEvent(new Event("pagehide"));
      expect(restoration).toBe("auto");
      window.dispatchEvent(new Event("pageshow"));
      await wait();
      expect(restoration).toBe("manual");
      destroyRouter();
      expect(restoration).toBe("auto");
      window.dispatchEvent(new Event("pageshow"));
      await wait();
      expect(restoration).toBe("auto");
    });

    it("is on again at an entry the router has left behind, which gets its position", async () => {
      const comeBack = async () => {
        window.history.back();
        // The mode is the entry's.
        restoration = "manual";
        await wait(30);
      };
      start(() => null);
      await wait();
      await readerScrolls(300);
      await router.push("/other");
      await wait();
      await router.push("/other?s=1");
      await wait();
      destroyRouter();
      setScroll(900);
      window.history.back();
      await wait(30);
      // The browser's already.
      expect(window.scrollY).toBe(900);
      await comeBack();
      expect([restoration, window.scrollY]).toEqual(["auto", 300]);
      // Not while there is a router again.
      window.history.forward();
      await wait(30);
      start(() => null);
      await wait();
      scrolls.length = 0;
      hooks.length = 0;
      restoration = "manual";
      window.history.replaceState(null, "");
      window.dispatchEvent(new Event("popstate"));
      expect(scrolls).toEqual([]);
    });

    it("is not given back while a router of another copy of the module is there", async () => {
      start(() => null);
      await wait();
      await readerScrolls(300);
      await router.push("/other");
      await wait();
      vi.resetModules();
      const copy = await import("../src/plugins/router");
      expect(copy.createRouter).not.toBe(createRouter);
      const second = copy.createRouter(
        [
          { path: "/", component: page("home") },
          { path: "/other", component: page("other") },
        ],
        {
          mode,
          scrollBehavior: () => null,
        },
      );
      await wait();
      second.beforeEach(() => new Promise(() => {}) as never);
      restoration = "manual";
      scrolls.length = 0;
      await back();
      expect(scrolls).toEqual([]);
      copy.destroyRouter();
    });

    it("is the application's if it switches it off after a router is gone", async () => {
      const saved: unknown[] = [];
      start(() => null);
      await wait();
      await readerScrolls(300);
      await router.push("/other");
      await wait();
      destroyRouter();
      restoration = "manual";
      start((_to, _from, position) => {
        saved.push(position);
        return null;
      });
      await wait();
      await readerScrolls(900);
      await back();
      expect(saved.at(-1)).toEqual({ x: 0, y: 300 });
      expect([restoration, window.scrollY]).toEqual(["manual", 900]);
      // Taken over, and given back, it is the router's again.
      destroyRouter();
      restoration = "auto";
      start(() => null);
      await wait();
      await router.push("/other");
      expect(restoration).toBe("manual");
    });

    it.each(["text", 7, [1], null, { step: 1 }])(
      "is the application's on an entry with the state %j",
      async (state) => {
        window.history.replaceState(state, "", mode === "hash" ? "/#/" : "/");
        start(() => null);
        // As the documentation of `scrollBehavior` tells.
        window.history.scrollRestoration = "manual";
        await wait();
        expect(restoration).toBe("manual");
        await router.push("/other");
        await wait();
        await back();
        expect(restoration).toBe("manual");
        destroyRouter();
        expect(restoration).toBe("manual");
      },
    );

    it("is the browser's again on an entry without a key that was switched off before", async () => {
      start(() => null);
      await wait();
      await router.push("/other");
      await wait();
      window.history.replaceState("text", "");
      // The router is on it, and has no key for it.
      await readerScrolls(100);
      window.dispatchEvent(new Event("pagehide"));
      restoration = "manual";
      window.dispatchEvent(new Event(mode === "hash" ? "hashchange" : "popstate"));
      window.dispatchEvent(new Event("pageshow"));
      await wait();
      expect(restoration).toBe("auto");
    });

    it("is left alone until the document has loaded, unless a navigation comes first", async () => {
      const state = vi.spyOn(document, "readyState", "get").mockReturnValue("interactive");
      start(() => null);
      await wait();
      expect(restoration).toBe("auto");
      window.dispatchEvent(new Event("pageshow"));
      await wait();
      expect(restoration).toBe("manual");
      destroyRouter();
      expect(restoration).toBe("auto");
      start(() => null);
      await wait();
      await router.push("/?a=1");
      expect(restoration).toBe("manual");
      state.mockRestore();
    });

    it("stays on for an entry that cannot carry the router's key", async () => {
      start(() => null);
      await wait();
      await router.navigate("/?a=1", { state: null });
      expect(restoration).toBe("auto");
      await router.push("/?a=2");
      expect(restoration).toBe("manual");
      await router.navigate("/?a=3", { replace: true, state: null });
      expect(restoration).toBe("auto");
    });

    it("is on for an entry the application pushed when the reader leaves it", async () => {
      start(() => null);
      await wait();
      await router.push("/?a=1");
      await wait();
      expect(restoration).toBe("manual");
      // A new entry takes the mode of the one before.
      window.history.pushState(null, "", "?b=1#its-own");
      const left: string[] = [];
      const push = vi.spyOn(window.history, "pushState").mockImplementation(() => void left.push(restoration));
      await router.push("/?a=2");
      push.mockRestore();
      expect(left).toEqual(["auto"]);
    });

    it("and that is still known when it has pushed many entries", async () => {
      restoration = "manual";
      start(() => null);
      await wait();
      // Base 36: some end in every letter there is.
      for (let i = 0; i < 40; i++) {
        await router.push(`/?a=${i}`);
        destroyRouter();
        start(() => null);
        await wait();
        window.dispatchEvent(new Event("pagehide"));
        expect(restoration).toBe("manual");
      }
      for (let i = 0; i < 40; i++) await router.push(`/?b=${i}`);
      const last = window.history.state;
      for (const letter of "0123456789abcdefghijklmnopqrstuvwxyz") {
        destroyRouter();
        window.history.replaceState({ ...last, __sibuRouterScrollKey: `my5gi5tt0cjxl.${letter}` }, "");
        start(() => null);
        expect(restoration).toBe("manual");
      }
    });

    it("is left to an application that turned it off before, and so is a hook that returns nothing", async () => {
      restoration = "manual";
      start(() => null);
      await wait();
      window.dispatchEvent(new Event("pagehide"));
      expect(restoration).toBe("manual");
      window.dispatchEvent(new Event("pageshow"));
      await wait();
      setScroll(500);
      await router.push("/?a=1");
      await wait();
      setScroll(900);
      scrolls.length = 0;
      await back();
      expect(scrolls).toEqual([]);
      destroyRouter();
      expect(restoration).toBe("manual");
    });

    it("gets the reader the saved position when the hook returns nothing on Back", async () => {
      start(() => null);
      await wait();
      setScroll(500);
      await router.push("/?a=1");
      await wait();
      expect(scrolls).toEqual([]);
      setScroll(900);
      await back();
      expect(window.scrollY).toBe(500);
    });

    it("which is also known for a page that was never scrolled", async () => {
      setScroll(0);
      start(() => null);
      await wait();
      window.history.pushState(null, "", "?filter=1");
      await readerScrolls(900);
      await back();
      expect(window.scrollY).toBe(0);
    });

    it("is given back on an entry an earlier document left without it", async () => {
      start(() => null);
      await wait();
      expect(restoration).toBe("manual");
      // Another document is opened from a later entry; this one keeps its mode.
      const left = window.history.state;
      destroyRouter();
      window.history.replaceState(left, "");
      restoration = "manual";
      const shared = (globalThis as never as Record<symbol, { begun: boolean }>)[
        Symbol.for("sibujs.router.abandoned.v1")
      ];
      shared.begun = false;
      // One that finds it switched off elsewhere restores nothing, here neither.
      window.history.replaceState(null, "");
      start(() => null);
      await wait();
      expect(restoration).toBe("manual");
      destroyRouter();
      window.history.replaceState(left, "");
      start(() => null);
      await wait();
      expect(restoration).toBe("manual");
      window.dispatchEvent(new Event("pagehide"));
      expect(restoration).toBe("auto");
    });

    it("is not taken over after the page was left", async () => {
      start(() => null);
      window.dispatchEvent(new Event("pagehide"));
      await wait();
      expect(restoration).toBe("auto");
    });

    it("and so is one the reader goes back to before the document has loaded", async () => {
      start(() => null);
      await wait();
      await router.push("/?a=1");
      destroyRouter();
      vi.spyOn(document, "readyState", "get").mockReturnValue("interactive");
      // Every entry has a mode of its own, and the browser changes to it first.
      window.addEventListener("popstate", () => (restoration = "manual"), { once: true });
      start(() => null);
      await wait();
      expect(restoration).toBe("auto");
      await back();
      expect(restoration).toBe("manual");
      window.dispatchEvent(new Event("pagehide"));
      expect(restoration).toBe("auto");
    });

    it.each(["complete", "interactive"] as const)(
      "is left to an application that turns it off right after createRouter() (document %s)",
      async (state) => {
        vi.spyOn(document, "readyState", "get").mockReturnValue(state);
        start(() => null);
        window.history.scrollRestoration = "manual";
        await wait();
        window.dispatchEvent(new Event("pageshow"));
        await wait();
        await readerScrolls(500);
        await router.push("/other");
        await wait();
        await readerScrolls(900);
        scrolls.length = 0;
        await back();
        expect(scrolls).toEqual([]);
        window.dispatchEvent(new Event("pagehide"));
        expect(restoration).toBe("manual");
      },
    );

    it("is off for an entry the router comes to know on Back", async () => {
      start(() => null);
      await wait();
      // Links the router does not handle.
      for (const path of ["/other", "/"]) {
        window.history.pushState(null, "", mode === "hash" ? `#${path}` : path);
      }
      restoration = "auto";
      await back();
      expect(shown()).toBe("");
      expect(router.currentRoute.path).toBe("/other");
      expect(window.history.state).not.toBeNull();
      expect(restoration).toBe("manual");
    });

    describe("of an entry from before a reload", () => {
      const leave = (persisted: boolean) => {
        window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted }));
      };
      const reload = async () => {
        leave(true);
        destroyRouter();
        start(() => null);
        await wait();
      };

      it("is made by the router", async () => {
        start(() => null);
        await wait();
        await readerScrolls(500);
        await router.push("/other");
        await readerScrolls(900);
        await reload();
        await reload();
        await back();
        expect(window.scrollY).toBe(500);
        window.history.forward();
        await wait(30);
        expect(window.scrollY).toBe(900);
      });

      it("also when the router was replaced in between", async () => {
        start(() => null);
        await wait();
        await readerScrolls(500);
        await router.push("/other");
        await readerScrolls(900);
        // As after a login: no event tells that this one goes.
        start(() => null);
        await wait();
        leave(false);
        expect(sessionStorage.getItem("sibujs.router.scroll")).toContain("500");
        start(() => null);
        await wait();
        await back();
        expect(window.scrollY).toBe(500);
      });

      it("is among the last ones when the reader keeps coming back to it", async () => {
        start(() => null);
        await wait();
        await readerScrolls(500);
        await router.push("/other");
        await readerScrolls(900);
        await back();
        await readerScrolls(600);
        leave(true);
        const stored = JSON.parse(sessionStorage.getItem("sibujs.router.scroll") as string);
        expect(stored.map(([, , y]: unknown[]) => y)).toEqual([900, 600]);
      });

      it("is not made for another page that took the entry", async () => {
        start(() => null);
        await wait();
        await readerScrolls(500);
        const { __sibuRouterScrollKey: key } = window.history.state;
        await reload();
        host.replaceChildren(Route());
        await wait();
        const stored = () => sessionStorage.getItem("sibujs.router.scroll");
        expect(stored()).toContain(key);
        // Left before that page was shown.
        await router.replace("/late");
        leave(true);
        expect(stored()).not.toContain(key);
        await router.push("/other");
        await wait();
        scrolls.length = 0;
        // Of before, as it is while the page is open: nothing was left in between.
        sessionStorage.setItem("sibujs.router.scroll", JSON.stringify([[key, 0, 500]]));
        await back();
        for (const release of held.splice(0)) release();
        await wait();
        expect(shown()).toBe("late");
        expect(scrolls).toEqual([]);
      });

      it("is kept next to those of a frame of the same origin", async () => {
        start(() => null);
        await wait();
        await readerScrolls(500);
        sessionStorage.setItem("sibujs.router.scroll", '[["frame.1.m",0,70]]');
        await reload();
        const stored = JSON.parse(sessionStorage.getItem("sibujs.router.scroll") as string);
        expect(stored).toEqual([
          ["frame.1.m", 0, 70],
          [expect.any(String), 0, 500],
        ]);
      });

      it("does not undo what such a frame records later", async () => {
        sessionStorage.setItem("sibujs.router.scroll", '[["frame.1",0,100]]');
        start(() => null);
        await wait();
        sessionStorage.setItem("sibujs.router.scroll", '[["frame.1",0,900]]');
        leave(true);
        expect(sessionStorage.getItem("sibujs.router.scroll")).toContain('["frame.1",0,900]');
      });

      it("does without a storage that is blocked or holds something else", async () => {
        for (const stored of ["{}", "[null]", '[["a","1",2]]', "nonsense"]) {
          sessionStorage.setItem("sibujs.router.scroll", stored);
          start(() => null);
          await wait();
          expect(router.currentRoute.path).toBe("/");
          destroyRouter();
        }
        vi.spyOn(window, "sessionStorage", "get").mockImplementation(() => {
          throw new DOMException("blocked", "SecurityError");
        });
        start(() => null);
        await reload();
        expect(router.currentRoute.path).toBe("/");
      });
    });

    it("is left alone without a scrollBehavior", async () => {
      start();
      await router.push("/?a=1");
      expect(restoration).toBe("auto");
    });
  });

  describe.each([
    ["Outlet()", "/outer/inner", "/outer/broken", "inner"],
    ["KeepAliveRoute()", "/ready", "/broken", "ready"],
  ])("a page that fails to load in %s", (outlet, path, broken, name) => {
    beforeEach(async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      if (outlet === "KeepAliveRoute()") {
        host.replaceChildren(KeepAliveRoute());
        await wait();
      }
      await router.push(path);
      await wait();
      await readerScrolls(500);
      hooks.length = 0;
      scrolls.length = 0;
      await router.push(broken);
      await wait();
    });

    it("leaves the page on screen where it is", async () => {
      expect(shown()).toContain(name);
      expect(hooks).toEqual([]);
      expect(scrolls).toEqual([]);
    });

    it("and leaves it its entry", async () => {
      await readerScrolls(650);
      await router.push("/other");
      await wait();
      expect(hooks).toEqual([{ from: path, to: "/other" }]);
      await back();
      await back();
      expect(shown()).toContain(name);
      expect(window.scrollY).toBe(650);
    });
  });

  describe("a link to a fragment, which the browser follows before a guard has answered", () => {
    let answer: (allowed?: false) => void;
    beforeEach(async () => {
      await router.push("/other");
      await wait();
      await readerScrolls(700);
      router.beforeEach((_to, _from, next) => {
        answer = next;
      });
      if (mode === "hash") return;
      window.history.pushState(null, "", "#sec");
      window.dispatchEvent(new Event("popstate"));
      await readerScrolls(2500);
    });

    it("takes the reader back when it is refused", async () => {
      if (mode === "hash") return;
      answer(false);
      await wait();
      expect(window.location.hash).toBe("");
      expect(window.scrollY).toBe(700);
    });

    it("has its position when another navigation came first", async () => {
      if (mode === "hash") return;
      void router.push("/");
      await wait();
      answer();
      await wait();
      expect(shown()).toBe("home");
      window.history.back();
      await wait(30);
      answer();
      await wait();
      expect(window.location.hash).toBe("#sec");
      expect(window.scrollY).toBe(2500);
      window.history.back();
      await wait(30);
      answer();
      await wait();
      expect(window.scrollY).toBe(700);
    });
  });

  it("an entry pushed with a copy of the state has a position of its own, also where the browser does not tell", async () => {
    await router.push("/other");
    await wait();
    await readerScrolls(800);
    const before = window.history.state;
    window.history.pushState(before, "", mode === "hash" ? "#/other?s=1" : "/other?s=1");
    await readerScrolls(2500);
    // Once, not with every scroll.
    const { state } = window.history;
    expect(state).not.toEqual(before);
    await readerScrolls(2600);
    expect(window.history.state).toEqual(state);
    await back();
    expect(shown()).toBe("other");
    expect(window.scrollY).toBe(800);
  });

  describe("an entry whose state the application replaces", () => {
    let restoration: string;
    const current = () => window.history.state as Record<string, unknown>;
    const { replaceState, pushState } = window.history;
    let listeners: Set<(event: unknown) => void>;

    beforeEach(async () => {
      restoration = "auto";
      Object.defineProperty(window.history, "scrollRestoration", {
        configurable: true,
        get: () => restoration,
        set: (value) => {
          restoration = value;
        },
      });
      listeners = new Set();
      vi.stubGlobal("navigation", {
        currentEntry: null,
        entries: () => [],
        traverseTo: () => {},
        addEventListener: (_type: string, listener: (event: unknown) => void) => listeners.add(listener),
        removeEventListener: (_type: string, listener: (event: unknown) => void) => listeners.delete(listener),
      });
      window.history.replaceState = (...args) => {
        replaceState.apply(window.history, args);
        for (const listener of [...listeners]) listener({ navigationType: "replace", from: null });
      };
      window.history.pushState = (...args) => {
        pushState.apply(window.history, args);
        for (const listener of [...listeners]) listener({ navigationType: "push", from: null });
      };
      const { options } = router as unknown as { options: RouterOptions };
      destroyRouter();
      host.replaceChildren();
      router = createRouter(
        [
          { path: "/", component: page("home") },
          { path: "/other", component: page("other") },
        ],
        { mode, scrollBehavior: options.scrollBehavior },
      );
      host.appendChild(Route());
      await wait();
      await router.push("/other");
      await wait();
      await readerScrolls(800);
    });

    afterEach(() => {
      destroyRouter();
      delete (window.history as unknown as Record<string, unknown>).scrollRestoration;
      delete (window.history as unknown as Record<string, unknown>).replaceState;
      delete (window.history as unknown as Record<string, unknown>).pushState;
    });

    /** The page has an element for the hash, and the window is at it. */
    const showTarget = (id: string, y: number) => {
      vi.spyOn(document.documentElement, "scrollHeight", "get").mockReturnValue(5000);
      vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(600);
      const target = document.getElementById(id) ?? host.appendChild(document.createElement("p"));
      target.id = id;
      setScroll(y);
    };

    // WebKit keeps the state for `location.replace("#hash")`, the others clear it.
    it.each([
      ["with", "cleared"],
      ["without", "cleared"],
      ["with", "kept"],
      ["without", "kept"],
    ])(
      "keeps the address when a guard refuses another hash in its place, %s the Navigation API (state %s)",
      async (api, state) => {
        if (mode === "hash") return;
        if (api === "without") {
          vi.stubGlobal("navigation", undefined);
          listeners.clear();
        }
        const refuse = router.beforeEach((to, _from, next) => next(to.hash !== "secret"));
        const locationReplace = async (hash: string) => {
          window.history.replaceState(state === "kept" ? current() : null, "", hash);
          // WebKit has scrolled by now.
          if (state === "kept") showTarget(hash.slice(1), 3000);
          window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }));
          // Where the browser has scrolled to.
          await readerScrolls(3000);
        };
        await locationReplace("#secret");
        expect(window.location.pathname + window.location.hash).toBe("/other");
        expect(route().hash).toBe("");
        expect(window.scrollY).toBe(800);
        await router.push("/");
        await wait();
        await back();
        expect(window.scrollY).toBe(800);
        // One that the application wrote itself is the address to come back to.
        window.history.replaceState(current(), "", "/other#own");
        window.history.replaceState(current(), "", "/other?q=1#own");
        window.dispatchEvent(new Event("scroll"));
        await locationReplace("#secret");
        expect(window.location.pathname + window.location.search + window.location.hash).toBe("/other?q=1#own");
        refuse();
        await locationReplace("#open");
        expect([route().hash, window.location.hash]).toEqual(["open", "#open"]);
      },
    );

    it.each(["with", "without"])(
      "comes back to the address the application wrote last when a guard refuses Back, %s the Navigation API",
      async (api) => {
        if (mode === "hash") return;
        if (api === "without") {
          vi.stubGlobal("navigation", undefined);
          listeners.clear();
        }
        // One without a key and one with: another hash each, and neither is a navigation.
        window.history.replaceState({ step: 1 }, "", "/other#one");
        await readerScrolls(900);
        window.history.replaceState(current(), "", "/other?q=1#two");
        await readerScrolls(950);
        router.beforeEach((_to, _from, next) => next(false));
        // As a browser does, before `popstate`.
        const tell = () => {
          for (const listener of [...listeners]) listener({ navigationType: "traverse", from: null });
        };
        window.addEventListener("popstate", tell, { capture: true, once: true });
        await back();
        await wait();
        expect(window.location.pathname + window.location.search + window.location.hash).toBe("/other?q=1#two");
        expect(shown()).toBe("other");
      },
    );

    it.each([
      ["with", "cleared"],
      ["without", "cleared"],
      ["with", "kept"],
      ["without", "kept"],
    ])("is another one after `location.replace()`, %s the Navigation API (state %s)", async (api, state) => {
      if (api === "without") {
        vi.stubGlobal("navigation", undefined);
        listeners.clear();
      }
      const before = current();
      const saved: unknown[] = [];
      const { options } = router as unknown as { options: { scrollBehavior: ScrollBehavior } };
      options.scrollBehavior = (_to, _from, position) => {
        saved.push(position);
        return null;
      };
      window.history.replaceState(state === "kept" ? before : null, "", mode === "hash" ? "#/" : "/other#part");
      if (state === "kept" && mode === "history") showTarget("part", 3000);
      window.dispatchEvent(mode === "hash" ? new Event("hashchange") : new PopStateEvent("popstate"));
      await wait();
      expect(shown()).toBe(mode === "hash" ? "home" : "other");
      // Not where the reader was on the page before.
      expect(saved).toEqual([null]);
      expect(current()).not.toEqual(before);
    });

    describe("without the Navigation API", () => {
      beforeEach(() => {
        vi.stubGlobal("navigation", undefined);
        listeners.clear();
      });
      const at = (search: string) => (mode === "hash" ? `/${search}${window.location.hash}` : `/other${search}`);
      const fill = async () => {
        older = 100;
        await router.replace("/other?full=1");
        await wait();
        await readerScrolls(800);
      };

      it.each(["with room", "full"])("keeps its position when it changed its own hash (history %s)", async (room) => {
        if (mode === "hash") return;
        const url = urlState();
        if (room === "full") await fill();
        const leaveAndReturn = async () => {
          url.setParams({ p: "2" });
          await wait();
          // The page is another one there, and the event has not come yet.
          setScroll(50);
          await back();
          expect(shown()).toBe("other");
          expect(window.scrollY).toBe(800);
        };
        // One that a table of contents marks as the reader gets there.
        showTarget("part", 800);
        window.history.replaceState(current(), "", "#part");
        if (room === "full") await readerScrolls(800);
        await leaveAndReturn();
        expect(window.location.hash).toBe("#part");
        showTarget("tab2", 800);
        url.setHash("tab2", { replace: true });
        await leaveAndReturn();
        expect(window.location.hash).toBe("#tab2");
        window.history.replaceState(current(), "", "#tab3");
        // The browser tells with the length alone, or with a scroll.
        if (room === "full") await readerScrolls(800);
        await leaveAndReturn();
        expect(window.location.hash).toBe("#tab3");
        url.dispose();
      });

      it("entries the application pushed keep their positions when the history is full", async () => {
        await fill();
        window.history.pushState({ app: 1 }, "", at("?p=1"));
        await readerScrolls(100);
        window.history.pushState({ app: 2 }, "", at("?p=2"));
        await readerScrolls(200);
        window.history.pushState(current(), "", at("?p=3"));
        await readerScrolls(300);
        for (const y of [200, 100, 800]) {
          await back();
          expect(window.scrollY).toBe(y);
        }
      });

      it("keeps its position when an entry that was ahead makes room for another one", async () => {
        await router.push("/");
        await wait();
        await back();
        // It loses its key, and the next one leaves the history as long as it was.
        window.history.replaceState({ app: 1 }, "", at("?p=1"));
        await readerScrolls(810);
        const { length } = window.history;
        window.history.pushState({ app: 2 }, "", at("?p=2"));
        expect(window.history.length).toBe(length);
        await readerScrolls(100);
        await back();
        expect(window.scrollY).toBe(810);
      });
    });

    it.each(["at once", "after Back and other pages"])(
      "leaves the positions of other pages when its address is written as the reader scrolls, without the Navigation API (%s)",
      async (when) => {
        vi.stubGlobal("navigation", undefined);
        listeners.clear();
        if (when !== "at once") {
          await back();
          for (const to of ["/", "/?again=1", "/other"]) await router.push(to);
          await wait();
        }
        const write = vi.fn(window.history.replaceState);
        window.history.replaceState = write;
        const kept = () => (router["scrollPositions" as never] as Map<string, unknown>).size;
        const before = kept();
        for (let i = 0; i < 20; i++) {
          window.history.replaceState(current(), "", mode === "hash" ? `#/other?at=${i}` : `/other?at=${i}`);
          await readerScrolls(900 + i);
        }
        // One more for the entry it is taken for, the first time.
        expect(kept()).toBeLessThanOrEqual(before + 2);
        expect(write.mock.calls.length).toBeLessThanOrEqual(24);
        await router.push("/");
        await wait();
        await back();
        expect(shown()).toBe("other");
        expect(window.scrollY).toBe(919);
        expect(window.location.href).toContain("at=19");
      },
    );

    it("comes back in its own entry when a guard refuses what took its place", async () => {
      const traverseTo = vi.fn(() => ({ committed: Promise.resolve(), finished: Promise.resolve() }));
      const push = window.history.pushState;
      // The entry the router came from is there, as it is in a browser.
      Object.assign((window as unknown as { navigation: object }).navigation, {
        entries: () => [{ key: "first" }],
        traverseTo,
      });
      for (const listener of listeners) listener({ navigationType: "push", from: { key: "first" } });
      router.beforeEach((_to, _from, next) => next(false));
      window.history.pushState = vi.fn(push);
      window.history.replaceState(null, "", mode === "hash" ? "#/" : "/");
      window.dispatchEvent(new Event(mode === "hash" ? "hashchange" : "popstate"));
      await wait();
      expect(traverseTo).not.toHaveBeenCalled();
      expect(window.history.pushState).not.toHaveBeenCalled();
      expect(window.location.href).toContain("/other");
      expect(window.scrollY).toBe(800);
    });

    it.each([null, { step: 1 }])("is not the one the application pushed (%j) and gave another state", async (state) => {
      const before = current();
      window.history.pushState(state, "", mode === "hash" ? "?s=1#/other" : "/other?s=1");
      window.history.replaceState({ step: 2 }, "");
      const pushed = current();
      expect(pushed.step).toBe(2);
      await readerScrolls(2500);
      // The entry has its own key by now, and keeps it.
      window.history.replaceState({ step: 3 }, "");
      expect({ ...current(), step: 2 }).toEqual(pushed);
      await back();
      expect(current()).toEqual(before);
      expect(window.scrollY).toBe(800);
    });

    it("is left alone when the reader went on from the one that took its place, and both were refused", async () => {
      const held: Array<() => void> = [];
      router.beforeEach((_to, _from, next) => {
        held.push(() => next(false));
      });
      const push = vi.fn(window.history.pushState);
      window.history.pushState = push;
      const { hash } = window.location;
      window.history.replaceState(null, "", mode === "hash" ? "#/?admin" : "/?admin");
      window.dispatchEvent(new Event(mode === "hash" ? "hashchange" : "popstate"));
      for (const listener of listeners) listener({ navigationType: "traverse", from: null });
      await back();
      for (const refuse of held) refuse();
      await wait();
      // The entry the reader went to is still there, before the one of the page.
      expect(push).toHaveBeenCalledTimes(1);
      expect(window.location.hash).toBe(hash);
      expect(shown()).toBe("other");
    });

    it("is not given the position of the page before it when an effect pushes another one", async () => {
      const other = mode === "hash" ? "#/other?tab=1" : "/other?tab=1";
      await router.push("/");
      await wait();
      await readerScrolls(700);
      let pushed = false;
      const stop = effect(() => {
        if (router.currentRoute.path !== "/other" || pushed) return;
        pushed = true;
        window.history.pushState({ tab: 1 }, "", other);
      });
      await router.push("/other");
      await wait();
      expect(pushed).toBe(true);
      hooks.length = 0;
      await readerScrolls(300);
      await back();
      expect(window.scrollY).not.toBe(700);
      await back();
      expect(shown()).toBe("home");
      expect(window.scrollY).toBe(700);
      stop();
    });

    it("keeps its key after another entry was pushed over it, or before it", async () => {
      const other = mode === "hash" ? "#/other?s=1" : "/other?s=1";
      const key = () => ({ ...current(), step: 0 });
      const first = key();
      window.history.pushState(null, "", other);
      await back();
      window.history.replaceState({ step: 1 }, "");
      expect(key()).toEqual(first);
      window.history.pushState(null, "", other);
      await router.push("/");
      const last = key();
      window.history.replaceState({ step: 2 }, "");
      expect(key()).toEqual(last);
    });

    it("is the same entry when its address is replaced along with a copy of the state", async () => {
      const { state } = window.history;
      window.history.replaceState(state, "", mode === "hash" ? "?s=1#/other" : "/other?s=1");
      await readerScrolls(900);
      expect(window.history.state).toEqual(state);
    });

    it("comes back to its position when a fragment the browser went to is refused", async () => {
      if (mode === "hash") return;
      const nav = { currentEntry: { key: "second" }, entries: () => [{ key: "page" }] };
      const traverseTo = vi.fn(() => {
        nav.currentEntry = { key: "page" };
        window.history.back();
        return { committed: Promise.resolve(), finished: Promise.resolve() };
      });
      Object.assign((window as unknown as { navigation: object }).navigation, nav, { traverseTo });
      Object.defineProperty((window as unknown as { navigation: object }).navigation, "currentEntry", {
        get: () => nav.currentEntry,
      });
      router.beforeEach((_to, _from, next) => next(false));
      pushState.call(window.history, null, "", "#sec");
      for (const listener of listeners) listener({ navigationType: "push", from: { key: "page" } });
      window.dispatchEvent(new Event("popstate"));
      setScroll(2500);
      await wait(30);
      expect(traverseTo).toHaveBeenCalledTimes(1);
      expect(window.location.hash).toBe("");
      expect(window.scrollY).toBe(800);
    });

    it("keeps its position, without another scroll", async () => {
      window.history.replaceState({ filter: 1 }, "");
      expect(current().filter).toBe(1);
      await back();
      window.history.forward();
      await wait(30);
      expect(current().filter).toBe(1);
      expect(shown()).toBe("other");
      expect(window.scrollY).toBe(800);
    });

    it.each([null, "text"])("is the browser's when it is %j", async (state) => {
      window.history.replaceState(state, "");
      expect(window.history.state).toBe(state);
      expect(restoration).toBe("auto");
      await router.push("/");
      expect(restoration).toBe("manual");
    });

    it.each([{ filter: 2 }, null])("is not the route's while a guard decides (%j)", async (state) => {
      await router.push("/");
      await wait();
      await readerScrolls(300);
      window.history.replaceState({ mine: 1 }, "");
      let refuse = () => {};
      router.beforeEach((_to, _from, next) => {
        refuse = () => next(false);
      });
      await back();
      window.history.replaceState(state, "");
      refuse();
      await wait(30);
      // Back on the entry of the page on screen, with its own state.
      expect(shown()).toBe("home");
      expect(current().mine).toBe(1);
      expect(current().filter).toBeUndefined();
      expect(window.scrollY).toBe(300);
      await readerScrolls(350);
      expect(shown()).toBe("home");
    });

    it("gives a link to its own fragment no position to go back to", async () => {
      const told: unknown[] = [];
      const { options } = router as unknown as { options: { scrollBehavior: ScrollBehavior } };
      options.scrollBehavior = (_to, _from, saved) => {
        told.push(saved);
        return null;
      };
      // As a browser does for a link to the address it is at.
      window.history.replaceState(current(), "");
      window.dispatchEvent(new PopStateEvent("popstate", { state: current() }));
      await wait();
      expect(told.filter(Boolean)).toEqual([]);
      expect(window.scrollY).toBe(800);
    });

    it("keeps the reader's place after a link to its own hash", async () => {
      window.history.replaceState(null, "");
      window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
      await wait();
      await router.push("/");
      await wait();
      sessionStorage.clear();
      await back();
      expect(window.scrollY).toBe(800);
    });

    it("has a position again after a link to its own hash", async () => {
      // What a browser does then: the state is gone.
      window.history.replaceState(null, "");
      window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
      await wait();
      await readerScrolls(900);
      await router.push("/");
      await wait();
      await back();
      expect(shown()).toBe("other");
      expect(window.scrollY).toBe(900);
      expect(restoration).toBe("manual");
    });

    it("keeps it also while a guard decides about the link", async () => {
      let allow = () => {};
      router.beforeEach((_to, _from, next) => {
        allow = () => next();
      });
      window.history.pushState(null, "", mode === "hash" ? "#/other?s=1" : "#sec");
      window.dispatchEvent(new Event(mode === "hash" ? "hashchange" : "popstate"));
      await readerScrolls(2500);
      allow();
      await wait();
      await readerScrolls(2600);
      window.history.back();
      await wait(30);
      allow();
      await wait();
      // Only a fragment is a place the browser goes to: with another hash it was the reader.
      expect(window.scrollY).toBe(mode === "hash" ? 2500 : 800);
    });

    it("comes back when a guard refuses what took its place", async () => {
      const { length } = window.history;
      router.beforeEach((_to, _from, next) => next(false));
      window.history.replaceState(null, "", mode === "hash" ? "#/" : "/");
      window.dispatchEvent(new Event(mode === "hash" ? "hashchange" : "popstate"));
      await wait();
      expect(shown()).toBe("other");
      expect(window.location.href).toContain("/other");
      expect(window.history.length).toBe(length);
      expect(window.scrollY).toBe(800);
    });

    it("keeps the position it was left at by a link that has scrolled already", async () => {
      window.history.pushState(null, "", mode === "hash" ? "#/other?s=1" : "#sec");
      setScroll(2500);
      window.dispatchEvent(new Event(mode === "hash" ? "hashchange" : "popstate"));
      await wait();
      await back();
      expect(window.scrollY).toBe(800);
    });

    it("shares its key with no entry pushed with a copy of its state", async () => {
      const key = current().__sibuRouterScrollKey;
      window.history.pushState({ ...current(), modal: 1 }, "");
      expect(current().modal).toBe(1);
      expect(current().__sibuRouterScrollKey).not.toBe(key);
      await readerScrolls(1200);
      await back();
      expect(current().__sibuRouterScrollKey).toBe(key);
      expect(window.scrollY).toBe(800);
      window.history.forward();
      await wait(30);
      expect(window.scrollY).toBe(1200);
      if (mode === "history") return;
      // On an entry the route is not on, there is nothing to have a key for.
      window.history.pushState({ ...current(), modal: 2 }, "", "#/elsewhere");
      expect(current().modal).toBe(2);
      expect(current().__sibuRouterScrollKey).toBeUndefined();
    });

    it.each([
      ["replaceState", "with"],
      ["replaceState", "without"],
      ["pushState", "with"],
      ["pushState", "without"],
    ] as const)(
      "keeps its position after a %s() with another query of its page, %s the Navigation API",
      async (write, api) => {
        if (api === "without") {
          vi.stubGlobal("navigation", undefined);
          listeners.clear();
        }
        window.history[write](current(), "", mode === "hash" ? "#/other?tab=2" : "/other?tab=2");
        await readerScrolls(1200);
        await router.push("/");
        await wait();
        await back();
        expect(shown()).toBe("other");
        expect(window.scrollY).toBe(1200);
        expect(window.location.href).toContain("/other?tab=2");
        if (write === "replaceState") return;
        await back();
        expect(window.scrollY).toBe(800);
      },
    );

    it("leaves no position behind for each state written while the reader scrolls", async () => {
      vi.stubGlobal("navigation", undefined);
      listeners.clear();
      const { scrollPositions } = router as unknown as { scrollPositions: Map<string, unknown> };
      const { size } = scrollPositions;
      for (let y = 801; y < 820; y++) {
        window.history.replaceState({ y }, "");
        setScroll(y);
        window.dispatchEvent(new Event("scroll"));
      }
      expect(scrollPositions.size).toBeLessThan(size + 3);
      await router.push("/");
      await wait();
      await back();
      expect(window.scrollY).toBe(819);
      // An entry that is pushed is another one, and leaves the position of this one.
      for (const modal of [1, 2]) {
        window.history.pushState({ modal }, "");
        await readerScrolls(1200 + modal);
        await back();
        expect(window.scrollY).toBe(819);
      }
    });

    it("keeps the position of each entry when the browser has as many as it takes", async () => {
      vi.spyOn(window.history, "length", "get").mockReturnValue(50);
      for (const modal of [1, 2, 3]) {
        window.history.pushState({ modal }, "");
        await readerScrolls(1000 + modal);
      }
      for (const y of [1002, 1001, 800]) {
        await back();
        expect(window.scrollY).toBe(y);
      }
    });

    it("is left alone by a router that was destroyed", () => {
      destroyRouter();
      window.history.replaceState({ filter: 3 }, "");
      expect(window.history.state).toEqual({ filter: 3 });
    });
  });

  it("Back keeps its position when the layout changes the query before the frame", async () => {
    // A layout that is tall enough by itself.
    vi.spyOn(document.documentElement, "scrollHeight", "get").mockReturnValue(5000);
    vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(600);
    const { options } = router as unknown as { options: { scrollBehavior: ScrollBehavior } };
    options.scrollBehavior = (_to, _from, saved) => saved ?? { x: 0, y: 0 };
    await router.push("/outer/leaf");
    await wait();
    await settle();
    await readerScrolls(500);
    await router.push("/ready");
    await wait();
    router.clearCache();
    holdFrames = true;
    await back();
    expect(shown()).toBe("layout");
    await router.replace("/outer/leaf?tab=1");
    await settle();
    expect(shown()).toBe("layout leaf");
    expect(window.scrollY).toBe(500);
  });

  it("does nothing for a router that was destroyed as its route changed", async () => {
    const stop = effect(() => {
      if (router.currentRoute.path === "/ready") destroyRouter();
    });
    await router.push("/ready");
    await wait();
    stop();
    expect(hooks).toEqual([]);
    expect(scrolls).toEqual([]);
  });

  it("does without `document.anchors`", async () => {
    vi.spyOn(document, "anchors", "get").mockReturnValue(undefined as never);
    await expect(router.push("/outer/leaf#nowhere")).resolves.toMatchObject({ success: true });
    await wait();
    await settle();
    expect(shown()).toBe("layout leaf");
    expect(window.scrollY).toBe(0);
    destroyRouter();
    window.history.replaceState(null, "", mode === "hash" ? "/#/#nowhere" : "/#nowhere");
    router = createRouter([{ path: "/", component: page("home") }], { mode, scrollBehavior: () => ({ x: 0, y: 5 }) });
    await router.whenNavigated();
    expect(router.initialOutcome?.result).toMatchObject({ success: true });
  });

  it.each([
    ["Route()", "/late", "late"],
    ["Outlet()", "/outer/leaf", "layout leaf"],
  ])("%s shows the page that arrived while it was out of the document", async (_outlet, path, name) => {
    await router.push("/outer/inner");
    await wait();
    const push = router.push(path);
    await push;
    await wait();
    const from = path === "/late" ? host : (host.querySelector('[data-page="layout"]') as HTMLElement);
    const nodes = [...from.childNodes];
    from.replaceChildren();
    await settle();
    from.append(...nodes);
    await wait();
    await settle();
    expect(shown()).toBe(name);
  });

  it.each([
    ["Route()", "/late", "late"],
    ["Outlet()", "/outer/leaf", "layout leaf"],
  ])("%s does too when it is back a moment later", async (_outlet, path, name) => {
    // However many steps after the module the cancellation arrives.
    for (let steps = 0; steps < 12; steps++) {
      await router.push("/outer/inner");
      await wait();
      router.clearCache();
      await router.push(path);
      await wait();
      const from = path === "/late" ? host : (host.querySelector('[data-page="layout"]') as HTMLElement);
      const nodes = [...from.childNodes];
      from.replaceChildren();
      for (const release of held.splice(0)) release();
      for (let i = 0; i < steps; i++) await Promise.resolve();
      from.append(...nodes);
      await wait();
      // The module may have to be asked for again.
      for (const release of held.splice(0)) release();
      await wait();
      expect(shown()).toBe(name);
    }
  });

  describe("the page the document was opened with", () => {
    const start = async (path = "/", newDocument = true) => {
      destroyRouter();
      host.replaceChildren();
      window.history.replaceState(null, "", mode === "hash" ? `/#${path}` : path);
      const opened = Symbol.for("sibujs.router.opened.v1");
      (globalThis as unknown as Record<symbol, { done: boolean }>)[opened].done = !newDocument;
      router = createRouter(
        [
          { path: "/", component: page("home") },
          { path: "/away", redirect: "/other" },
          { path: "/other", component: page("other") },
        ],
        { mode, scrollBehavior: (_to, _from, saved) => saved ?? { x: 0, y: 0 } },
      );
      host.appendChild(Route());
      await wait();
    };

    it("stays where the reader scrolled the server's markup of it to", async () => {
      await start();
      expect(shown()).toBe("home");
      expect(scrolls).toEqual([]);
    });

    it.each(["the frame", "a navigation"])("also when they do before %s", async (next) => {
      setScroll(0);
      holdFrames = true;
      await start();
      await readerScrolls(600);
      if (next === "the frame") await settle();
      else {
        await router.push("/other");
        await settle();
        await back();
      }
      expect(window.scrollY).toBe(600);
    });

    it("also when a guard refuses it at first", async () => {
      const opening = start();
      let allowed = false;
      router.beforeEach((_to, _from, next) => next(allowed ? undefined : false));
      await opening;
      expect(shown()).toBe("");
      allowed = true;
      await router.replace("/");
      await wait();
      expect(shown()).toBe("home");
      expect(scrolls).toEqual([]);
    });

    it("also with a hash that names nothing, which no browser scrolls to", async () => {
      await start("/#nowhere");
      expect(scrolls).toEqual([]);
    });

    // Firefox does that when it comes back to a document that had several entries.
    describe("when the browser restores the position of another entry", () => {
      type Guard = Parameters<SibuRouter["beforeEach"]>[0];
      type Opening = { lands?: number; path?: string; manual?: boolean; guard?: Guard };

      beforeEach(() => {
        Object.defineProperty(window.history, "scrollRestoration", {
          value: "auto",
          writable: true,
          configurable: true,
        });
      });

      afterEach(() => {
        destroyRouter();
        delete (window.history as unknown as Record<string, unknown>).scrollRestoration;
      });

      const open = async (then: () => unknown, { lands = 800, path = "/", manual = false, guard }: Opening = {}) => {
        const [mine, other] = ["mine.1", "other.2"];
        window.history.replaceState({ __sibuRouterScrollKey: mine }, "", mode === "hash" ? `/#${path}` : path);
        const stored = [
          [mine, 0, 1500],
          [other, 0, 800],
          ["third.3", 0, 0],
        ];
        sessionStorage.setItem("sibujs.router.scroll", JSON.stringify(stored));
        vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ type: "back_forward" } as never]);
        vi.spyOn(document.documentElement, "scrollHeight", "get").mockReturnValue(5000);
        vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(600);
        destroyRouter();
        host.replaceChildren();
        setScroll(0);
        const opened = Symbol.for("sibujs.router.opened.v1");
        (globalThis as unknown as Record<symbol, { done: boolean }>)[opened].done = false;
        router = createRouter(
          [
            { path: "/", component: page("home") },
            { path: "/away", redirect: "/other" },
            { path: "/other", component: page("other") },
          ],
          { mode, scrollBehavior: (_to, _from, saved) => saved ?? { x: 0, y: 0 } },
        );
        host.appendChild(Route());
        if (guard) router.beforeEach(guard);
        if (manual) window.history.scrollRestoration = "manual";
        const landed = () => {
          setScroll(lands);
          window.dispatchEvent(new Event("scroll"));
        };
        landed();
        scrolls.length = 0;
        await then();
        await wait();
        window.dispatchEvent(new Event("scroll"));
      };

      it("the router corrects it, and keeps the right one", async () => {
        await open(() => {});
        expect(scrolls.map((scroll) => scroll.y)).toEqual([1500]);
        await router.push("/other");
        await wait();
        await back();
        expect(window.scrollY).toBe(1500);
      });

      it("once: a reader who goes there later stays there", async () => {
        await open(() => {});
        window.dispatchEvent(new Event("pageshow"));
        setScroll(800);
        await wait();
        expect(window.scrollY).toBe(800);
      });

      it.each(["wheel", "keydown", "pointerdown", "mousedown", "touchstart"])("not after a %s", async (type) => {
        await open(() => window.dispatchEvent(new Event(type)));
        expect(scrolls).toEqual([]);
        expect(window.scrollY).toBe(800);
      });

      it("nor any other position: something else scrolled", async () => {
        await open(() => {}, { lands: 900 });
        expect(scrolls).toEqual([]);
      });

      it("nor the top, where an application may have started the page", async () => {
        await open(() => {}, { lands: 0 });
        expect(scrolls).toEqual([]);
        expect(window.scrollY).toBe(0);
      });

      it("nor for an application that restores positions itself", async () => {
        await open(() => {}, { manual: true });
        expect(scrolls.map((scroll) => scroll.y)).not.toContain(1500);
      });

      it("nor is it taken for the reader's before the page is there", async () => {
        await open(
          () => {
            window.dispatchEvent(new Event("pagehide"));
            expect(sessionStorage.getItem("sibujs.router.scroll")).toContain('["mine.1",0,1500]');
          },
          { guard: () => {} },
        );
      });

      it("nor on another entry, or the page of a redirect", async () => {
        await open(async () => {
          await router.push("/?a=1");
          setScroll(800);
        });
        expect(scrolls.map((scroll) => scroll.y)).not.toContain(1500);
        await open(() => router.push("/other"));
        expect(scrolls.map((scroll) => scroll.y)).not.toContain(1500);
        await open(() => {}, { path: "/away" });
        expect(shown()).toBe("other");
        expect(scrolls.map((scroll) => scroll.y)).not.toContain(1500);
      });
    });

    describe("after a reload, when the browser could not restore the position yet", () => {
      let height: number;
      const reload = async (
        left: number | null,
        path = "/late",
        guard?: Parameters<SibuRouter["beforeEach"]>[0],
        outlet = true,
      ) => {
        const key = "before.1";
        window.history.replaceState({ __sibuRouterScrollKey: key }, "", mode === "hash" ? `/#${path}` : path);
        const state = window.history.state;
        vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ type: "reload" } as never]);
        height = 600;
        vi.spyOn(document.documentElement, "scrollHeight", "get").mockImplementation(() => height);
        vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(600);
        destroyRouter();
        // Not beside what the router before has just written.
        if (left !== null) sessionStorage.setItem("sibujs.router.scroll", JSON.stringify([[key, 0, left]]));
        host.replaceChildren();
        setScroll(0);
        const opened = Symbol.for("sibujs.router.opened.v1");
        (globalThis as unknown as Record<symbol, { done: boolean }>)[opened].done = false;
        router = createRouter(
          [
            { path: "/late", lazy: lazy("late") },
            { path: "/other", component: page("other") },
          ],
          {
            mode,
            loading: false,
            scrollBehavior: (to, _from, saved) => {
              hooks.push({ from: "", to: `${to.path} ${saved?.y}` });
              return { x: 0, y: to.hash && document.getElementById(to.hash) ? 321 : 0 };
            },
          },
        );
        if (guard) router.beforeEach(guard);
        // While a guard decides, say: nothing of this is the reader's.
        window.dispatchEvent(new Event("scroll"));
        if (outlet) host.appendChild(Route());
        hooks.length = 0;
        scrolls.length = 0;
        await wait();
        return state;
      };
      const arrive = async () => {
        height = 5000;
        await settle();
      };

      it("the router does it once the page is there", async () => {
        await reload(3000);
        expect(scrolls).toEqual([]);
        await arrive();
        expect(window.scrollY).toBe(3000);
        expect(scrolls).toEqual([{ y: 3000, shown: "late" }]);
        expect(hooks).toEqual([{ from: "", to: "/late undefined" }]);
      });

      describe("while the document is still loading", () => {
        beforeEach(() => {
          vi.spyOn(document, "readyState", "get").mockReturnValue("loading");
          Object.defineProperty(window.history, "scrollRestoration", {
            value: "auto",
            writable: true,
            configurable: true,
          });
        });

        afterEach(() => {
          destroyRouter();
          delete (window.history as unknown as Record<string, unknown>).scrollRestoration;
        });

        const loaded = async () => {
          window.dispatchEvent(new Event("pageshow"));
          await wait();
        };

        it("leaves it to the browser, and does it after that", async () => {
          await reload(3000);
          await arrive();
          expect(shown()).toBe("late");
          expect(scrolls).toEqual([]);
          await loaded();
          expect(window.scrollY).toBe(3000);
        });

        // The document is through by then, and too short.
        it.each([
          ["the outlet", "/late", 3000],
          ["the route", "/added", 3000],
          ["the outlet", "/late#late", 3000],
          ["the route", "/added#late", 3000],
          ["the outlet", "/late#late", null],
          ["the route", "/added#late", null],
        ] as const)("also when %s comes later (%s, left at %s)", async (what, path, left) => {
          await reload(left, path, undefined, what === "the route");
          await loaded();
          await settle();
          expect(scrolls.map((scroll) => scroll.y)).not.toContain(3000);
          window.dispatchEvent(new Event("pagehide"));
          if (left) expect(sessionStorage.getItem("sibujs.router.scroll")).toContain("3000");
          await loaded();
          // An outlet that has nothing to show, or is gone before it has, is not the page.
          if (what === "the route") router.addRoute({ path: "/more", component: page("more") });
          else {
            const other = host.appendChild(document.createElement("div"));
            other.appendChild(Route());
            await wait();
            dispose(other);
            other.remove();
            held.length = 0;
            router.clearCache();
          }
          await wait();
          expect(scrolls.map((scroll) => scroll.y)).not.toContain(3000);
          if (what === "the route") router.addRoute({ path: "/added", lazy: lazy("late") });
          else host.appendChild(Route());
          await wait();
          await arrive();
          expect(shown()).toBe("late");
          // Without a position the hook is asked, and finds the element of the hash.
          expect(window.scrollY).toBe(left ?? 321);
          expect(watching).toBeLessThanOrEqual(0);
        });

        it("does it for an application that renders without an outlet", async () => {
          await reload(3000, "/late", undefined, false);
          height = 5000;
          await loaded();
          expect(window.scrollY).toBe(3000);
        });

        it("not when the application scrolled away from where the browser had gone", async () => {
          await reload(3000);
          await arrive();
          setScroll(3000);
          window.dispatchEvent(new Event("pageshow"));
          setScroll(0); // Before the `scroll` event of either.
          await wait();
          expect(scrolls).toEqual([]);
          expect(window.scrollY).toBe(0);
        });

        it("not when the reader has scrolled, or the application restores positions itself", async () => {
          await reload(3000);
          await arrive();
          await readerScrolls(450);
          await loaded();
          expect(scrolls).toEqual([]);
          await reload(3000);
          await arrive();
          window.history.scrollRestoration = "manual";
          await loaded();
          expect(scrolls).toEqual([]);
          await readerScrolls(20);
          expect(watching).toBeLessThanOrEqual(0);
        });
      });

      it("a page left before that keeps it", async () => {
        await reload(3000);
        window.dispatchEvent(new Event("pagehide"));
        expect(sessionStorage.getItem("sibujs.router.scroll")).toContain("3000");
      });

      it("a reader who scrolls meanwhile stays", async () => {
        await reload(3000);
        height = 1500;
        setScroll(900); // the browser, as far as it goes
        window.dispatchEvent(new Event("scroll"));
        await readerScrolls(100);
        await arrive();
        expect(window.scrollY).toBe(100);
      });

      it("also one who comes closer to that position, before or after the commit", async () => {
        await reload(3000);
        height = 1200;
        await readerScrolls(300);
        await arrive();
        expect(window.scrollY).toBe(300);

        let answer!: () => void;
        await reload(3000, "/late", (_to, _from, next) => (answer = next));
        height = 1200;
        await readerScrolls(300);
        window.dispatchEvent(new Event("pagehide"));
        expect(sessionStorage.getItem("sibujs.router.scroll")).toContain('["before.1",0,300]');
        answer();
        await wait();
        await arrive();
        expect(window.scrollY).toBe(300);
        window.dispatchEvent(new Event("pagehide"));
        expect(sessionStorage.getItem("sibujs.router.scroll")).toContain('["before.1",0,300]');
      });

      it("the browser going there step by step is not taken for the reader", async () => {
        await reload(3000);
        for (const [tall, y] of [
          [1500, 900],
          [2500, 900],
          [2500, 1900],
        ]) {
          height = tall;
          await readerScrolls(y);
        }
        await arrive();
        expect(window.scrollY).toBe(3000);
      });

      it("also when guards refuse the page at first", async () => {
        let allowed = false;
        await reload(3000, "/late", (_to, _from, next) => next(allowed ? undefined : false));
        allowed = true;
        await router.replace("/late");
        await wait();
        await arrive();
        expect(window.scrollY).toBe(3000);
        await readerScrolls(700);
        await router.push("/other");
        await wait();
        await back();
        await settle();
        expect(shown()).toBe("late");
        // This hook does not use the saved position: it is asked with it.
        expect(hooks.at(-1)?.to).toBe("/late 700");
      });

      it.each(["Back", "a push"])("not for another entry of the same path (%s)", async (how) => {
        window.history.replaceState(
          { __sibuRouterScrollKey: "older.1" },
          "",
          mode === "hash" ? "/#/late?a=1" : "/late?a=1",
        );
        window.history.pushState(null, "", "/");
        const answers: Array<() => void> = [];
        await reload(3000, "/late?a=2", (_to, _from, next) => answers.push(next));
        if (how === "Back") await back();
        else void router.push("/late?a=3");
        await wait();
        for (const answer of answers) answer();
        await wait();
        await arrive();
        expect(shown()).toBe("late");
        expect(hooks).toHaveLength(1);
        expect(window.scrollY).toBe(0);
      });

      it("goes to the element of the hash if no position is known", async () => {
        await reload(null, "/late#late");
        await arrive();
        expect(window.scrollY).toBe(321);
      });
    });

    it.each([
      ["another page a redirect led to", "/away", true],
      ["one of a later router", "/", false],
    ])("but %s starts at the top", async (_name, path, newDocument) => {
      await start(path, newDocument);
      expect(window.scrollY).toBe(0);
    });
  });

  describe("the first page, opened with a hash", () => {
    const SECTIONS = { inner: page("sec") };
    type Page = { component?: Component; lazy?: () => Promise<{ default: Component }>; redirect?: string };
    const open = async (route: Page, newDocument = true) => {
      destroyRouter();
      const opened = Symbol.for("sibujs.router.opened.v1");
      (globalThis as unknown as Record<symbol, { done: boolean }>)[opened].done = !newDocument;
      host.replaceChildren();
      setScroll(0);
      window.history.replaceState(null, "", mode === "hash" ? "/#/p#sec" : "/p#sec");
      router = createRouter([{ path: "/p", ...route } as never, { path: "/login", component: page("login") }], {
        mode,
        loading: false,
        scrollBehavior: (to, from) => {
          hooks.push({ from: from.path, to: to.path });
          return { x: 0, y: document.getElementById(to.hash) ? 321 : 0 };
        },
      });
      host.appendChild(Route());
      await wait();
    };

    it("is scrolled to the element once the page is there", async () => {
      await open({ component: SECTIONS.inner });
      expect(window.scrollY).toBe(321);
    });

    it("also when it loads, unless the reader has scrolled", async () => {
      await open({ lazy: lazy("sec") });
      expect(window.scrollY).toBe(0);
      await settle();
      expect(window.scrollY).toBe(321);
      await open({ lazy: lazy("sec") });
      await readerScrolls(80);
      await settle();
      expect(window.scrollY).toBe(80);
    });

    it.each(["reload", "back_forward"])("is left to the browser after a %s", async (type) => {
      vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ type } as never]);
      hooks.length = 0;
      scrolls.length = 0;
      await open({ lazy: lazy("sec") });
      // The hook has returned the top.
      expect(hooks).toHaveLength(1);
      expect(scrolls).toEqual([]);
      setScroll(150);
      await settle();
      expect(hooks).toHaveLength(1);
      expect(scrolls).toEqual([]);
    });

    describe("with the router in charge of restoration by the time it commits", () => {
      let restoration: string;
      let answer: () => void;
      const reloaded = async (options: { target?: string; optOut?: boolean; push?: boolean } = {}) => {
        restoration = "auto";
        Object.defineProperty(window.history, "scrollRestoration", {
          configurable: true,
          get: () => restoration,
          set: (value) => (restoration = value),
        });
        vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ type: "reload" } as never]);
        const opening = open({ component: page("p") });
        if (options.optOut) window.history.scrollRestoration = "manual";
        let asked = false;
        router.beforeEach((_to, _from, next) => {
          if (asked) return next();
          asked = true;
          answer = () => next(options.target);
        });
        if (options.push) void router.push("/p");
        await opening;
        setScroll(900);
        scrolls.length = 0;
        // Long after `pageshow`.
        await wait(30);
        answer();
        await wait();
      };
      afterEach(() => {
        destroyRouter();
        delete (window.history as unknown as Record<string, unknown>).scrollRestoration;
      });

      it("leaves the reader where the browser took them", async () => {
        await reloaded();
        expect(restoration).toBe("manual");
        expect(shown()).toBe("p");
        expect(scrolls).toEqual([]);
      });

      it("also when a guard redirects to the same page", async () => {
        await reloaded({ target: "/p?checked=1" });
        expect(shown()).toBe("p");
        expect(scrolls).toEqual([]);
      });

      it.each([
        ["a redirect elsewhere", { target: "/login" }],
        ["an application that restores by itself", { optOut: true }],
        ["a new entry for the same page", { push: true }],
      ])("but not for %s", async (_name, options) => {
        await reloaded(options);
        expect(scrolls).not.toEqual([]);
      });
    });

    it("does not switch the browser off before it has restored a page that redirects to itself", async () => {
      const modes: string[] = [];
      Object.defineProperty(window.history, "scrollRestoration", {
        configurable: true,
        get: () => modes.at(-1) ?? "auto",
        set: (value) => modes.push(value),
      });
      vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ type: "reload" } as never]);
      vi.spyOn(document, "readyState", "get").mockReturnValue("interactive");
      const opening = open({ component: page("p") });
      router.beforeEach((to, _from, next) => next(to.query.checked ? undefined : "/p?checked=1"));
      await opening;
      expect(router.currentRoute.query.checked).toBe("1");
      expect(modes).not.toContain("manual");
      window.dispatchEvent(new Event("pageshow"));
      await wait();
      expect(modes.at(-1)).toBe("manual");
      destroyRouter();
      delete (window.history as unknown as Record<string, unknown>).scrollRestoration;
    });

    it("but only the page that was reloaded, and once", async () => {
      vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ type: "reload" } as never]);
      scrolls.length = 0;
      await open({ redirect: "/login" });
      expect(shown()).toBe("login");
      expect(scrolls.map(({ y }) => y)).toEqual([0]);
      await open({ component: SECTIONS.inner }, false);
      expect(window.scrollY).toBe(321);
    });

    it("is scrolled to after a reload where the application keeps the browser from it", async () => {
      vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ type: "reload" } as never]);
      Object.defineProperty(window.history, "scrollRestoration", { value: "manual", configurable: true });
      await open({ component: SECTIONS.inner });
      delete (window.history as unknown as Record<string, unknown>).scrollRestoration;
      expect(window.scrollY).toBe(321);
    });

    it("is asked for once where the element is there already", async () => {
      const markup = document.body.appendChild(document.createElement("div"));
      markup.id = "sec";
      hooks.length = 0;
      const opening = open({ component: SECTIONS.inner });
      // The browser went there by itself; the hook leaves room for a header, say.
      setScroll(400);
      await opening;
      markup.remove();
      expect(hooks).toHaveLength(1);
      expect(window.scrollY).toBe(321);
    });
  });

  it("does not take the height of a loading view for a scroll", async () => {
    // A browser that keeps the content in view in place: the view above moves
    // the window by its height, 60, and the page stays where it was in it.
    const home = host.querySelector('[data-page="home"]') as HTMLElement;
    let view = 0;
    home.getBoundingClientRect = () => ({ top: view - window.scrollY }) as DOMRect;
    await navigate("/late");
    const loading = document.createElement("div");
    host.insertBefore(loading, home);
    view = 60;
    setScroll(760);
    await navigate("/other");
    await wait();
    await back();
    await back();
    await settle();
    expect(shown()).toBe("home");
    expect(window.scrollY).toBe(700);
  });

  it("does not take the height of a loading view for a part of one", async () => {
    const home = host.querySelector('[data-page="home"]') as HTMLElement;
    let view = 0;
    home.getBoundingClientRect = () => ({ top: view - window.scrollY }) as DOMRect;
    await navigate("/late");
    host.insertBefore(document.createElement("div"), home);
    view = 60;
    setScroll(760 + 200);
    await back();
    await settle();
    expect(window.scrollY).toBe(900);
  });

  it("a page that navigates on as it is mounted gets its own scroll first", async () => {
    holdFrames = true;
    await navigate("/ready");
    await wait();
    await navigate("/later");
    await wait();
    expect(shown()).toBe("ready");
    expect(window.scrollY).toBe(0);
    expect(hooks).toEqual([{ from: "/", to: "/ready" }]);
    await settle();
    expect(hooks).toEqual([
      { from: "/", to: "/ready" },
      { from: "/ready", to: "/later" },
    ]);
  });

  it("a replace over the page on screen records nothing for another entry", async () => {
    await navigate("/other");
    await wait();
    setScroll(40);
    await router.replace("/late");
    setScroll(90);
    await navigate("/ready");
    await settle();
    await back();
    await settle();
    expect(shown()).toBe("late");
    expect(window.scrollY).toBe(0);
    await back();
    await settle();
    expect(shown()).toBe("home");
    expect(window.scrollY).toBe(700);
  });
});

it.each(["history", "hash"] as const)("a link to a part of the page leads there each time (%s mode)", async (mode) => {
  window.history.replaceState(null, "", "/");
  const scrollBehavior = vi.fn<ScrollBehavior>((to) => (to.hash ? { x: 0, y: 500 } : null));
  const scrollTo = vi.fn();
  vi.stubGlobal("scrollTo", scrollTo);
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => {
    cb();
    return 1;
  });
  createRouter([{ path: "/", component: () => document.createElement("div") }], { mode, scrollBehavior });
  await wait();
  const link = RouterLink({ to: "#sec" }, "x") as HTMLAnchorElement;
  const push = vi.spyOn(window.history, "pushState");
  for (let times = 1; times <= 3; times++) {
    scrollBehavior.mockClear();
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await wait();
    expect([scrollBehavior.mock.calls.length, scrollTo.mock.calls.length]).toEqual([1, times]);
    expect(push).toHaveBeenCalledTimes(1);
  }
  // Not for the page itself.
  await navigate("/");
  scrollBehavior.mockClear();
  await expect(navigate("/")).resolves.toMatchObject({ success: false, reason: "duplicate" });
  expect(scrollBehavior).not.toHaveBeenCalled();
  destroyRouter();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
