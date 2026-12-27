/**
 * `RouterOptions.preloadStrategy`: when a `RouterLink` preloads its target.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispose } from "../src/core/rendering/dispose";
import { div, nav } from "../src/core/rendering/html";
import { disableSSR, enableSSR } from "../src/core/ssr-context";
import { hydrateAdopt } from "../src/platform/hydrateAdopt";
import { renderToStringAsync } from "../src/platform/ssrAsync";
import {
  type Component,
  createRouter,
  destroyRouter,
  navigate,
  Outlet,
  Route,
  type RouteDef,
  RouterLink,
  type RouterOptions,
} from "../src/plugins/router";

const wait = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const page: Component = () => document.createElement("div");
const TRIGGERS = ["pointerenter", "focus", "pointerdown"] as const;

/** Stands in for the browser's observer: the test says when a link comes into view. */
class FakeObserver {
  static all: FakeObserver[] = [];
  readonly targets = new Set<Element>();
  connected = true;
  constructor(readonly callback: IntersectionObserverCallback) {
    FakeObserver.all.push(this);
  }
  observe(el: Element) {
    this.targets.add(el);
  }
  unobserve(el: Element) {
    this.targets.delete(el);
  }
  disconnect() {
    this.targets.clear();
    this.connected = false;
  }
  takeRecords() {
    return [];
  }
  static live = () => FakeObserver.all.filter((o) => o.connected);
  static show(el: Element, isIntersecting = true) {
    for (const o of FakeObserver.live()) {
      if (o.targets.has(el)) {
        o.callback([{ target: el, isIntersecting } as unknown as IntersectionObserverEntry], o as never);
      }
    }
  }
}

function setConnection(value: unknown): void {
  Object.defineProperty(navigator, "connection", { value, configurable: true });
}

describe("preloadStrategy", () => {
  let host: HTMLElement;
  let load: ReturnType<typeof vi.fn<() => Promise<{ default: Component }>>>;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    host = document.createElement("div");
    document.body.appendChild(host);
    load = vi.fn(async () => ({ default: page }));
    FakeObserver.all = [];
    vi.stubGlobal("IntersectionObserver", FakeObserver);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    dispose(host);
    host.remove();
    destroyRouter();
    delete (navigator as unknown as Record<string, unknown>).connection;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function start(preloadStrategy: RouterOptions["preloadStrategy"], more: RouteDef[] = []) {
    const router = createRouter([{ path: "/", component: page }, { path: "/late", lazy: load }, ...more], {
      preloadStrategy,
    });
    await wait();
    return router;
  }

  function link(props: Partial<Parameters<typeof RouterLink>[0]> = {}): HTMLAnchorElement {
    const el = RouterLink({ to: "/late", ...props }, "Late");
    host.appendChild(el);
    return el;
  }

  const fire = async (el: Element, type: string) => {
    el.dispatchEvent(new Event(type));
    await wait();
  };

  /** The events `el` got a listener for, and lost it again. */
  function watchListeners() {
    const added: string[] = [];
    const removed: string[] = [];
    const { addEventListener, removeEventListener } = HTMLAnchorElement.prototype;
    vi.spyOn(HTMLAnchorElement.prototype, "addEventListener").mockImplementation(function (
      this: HTMLAnchorElement,
      ...args: unknown[]
    ) {
      added.push(args[0] as string);
      return (addEventListener as (...a: unknown[]) => void).apply(this, args);
    } as never);
    vi.spyOn(HTMLAnchorElement.prototype, "removeEventListener").mockImplementation(function (
      this: HTMLAnchorElement,
      ...args: unknown[]
    ) {
      removed.push(args[0] as string);
      return (removeEventListener as (...a: unknown[]) => void).apply(this, args);
    } as never);
    return { added, removed };
  }

  for (const strategy of ["none", undefined] as const) {
    it(`${strategy ?? "no option"}: no listeners, no observer, no load`, async () => {
      await start(strategy);
      const { added } = watchListeners();
      const el = link();
      expect(added).toEqual(["click"]);
      expect(FakeObserver.all).toHaveLength(0);
      for (const type of TRIGGERS) await fire(el, type);
      expect(load).not.toHaveBeenCalled();
    });
  }

  describe("hover", () => {
    for (const type of TRIGGERS) {
      it(`preloads on ${type}`, async () => {
        await start("hover");
        const el = link();
        await wait();
        expect(load).not.toHaveBeenCalled();
        await fire(el, type);
        expect(load).toHaveBeenCalledTimes(1);
        expect(FakeObserver.all).toHaveLength(0);
      });
    }

    it("loads once for the events of one tap, and for every link to the target", async () => {
      await start("hover");
      const first = link();
      const second = link({ to: "/late?from=footer" });
      for (const type of ["pointerenter", "pointerdown", "focus"]) first.dispatchEvent(new Event(type));
      second.dispatchEvent(new Event("pointerenter"));
      await wait();
      for (const type of TRIGGERS) await fire(first, type);
      expect(load).toHaveBeenCalledTimes(1);
    });

    it("drops its listeners once the target is loaded", async () => {
      await start("hover");
      const { removed } = watchListeners();
      await fire(link(), "pointerenter");
      expect(removed.sort()).toEqual([...TRIGGERS].sort());
    });

    it("tries again on the next trigger after a failure, warning once per attempt", async () => {
      await start("hover");
      load.mockRejectedValueOnce(new Error("offline"));
      const el = link();
      el.dispatchEvent(new Event("pointerenter"));
      el.dispatchEvent(new Event("pointerdown"));
      await wait();
      expect(load).toHaveBeenCalledTimes(1);
      expect(console.warn).toHaveBeenCalledTimes(1);
      await fire(el, "pointerenter");
      expect(load).toHaveBeenCalledTimes(2);
      await fire(el, "pointerenter");
      expect(load).toHaveBeenCalledTimes(2);
    });

    it("does not break the tap that follows a failed preload", async () => {
      await start("hover");
      host.appendChild(Route());
      load.mockRejectedValueOnce(new Error("offline"));
      const el = link();
      await fire(el, "pointerdown");
      el.click();
      await wait(20);
      expect(host.querySelector(".route-error")).toBeNull();
      expect(load).toHaveBeenCalledTimes(2);
    });

    it("still preloads with the data saver on: it is the link the reader points at", async () => {
      setConnection({ saveData: true, effectiveType: "2g" });
      await start("hover");
      await fire(link(), "pointerdown");
      expect(load).toHaveBeenCalledTimes(1);
    });

    it("keeps the link's own listeners working", async () => {
      await start("hover");
      const seen = vi.fn();
      await fire(link({ on: { pointerenter: seen } }), "pointerenter");
      expect(seen).toHaveBeenCalledTimes(1);
      expect(load).toHaveBeenCalledTimes(1);
    });
  });

  describe("visible", () => {
    it("preloads when the link comes into view, through one shared observer", async () => {
      const other = vi.fn(async () => ({ default: page }));
      await start("visible", [{ path: "/other", lazy: other }]);
      const a = link();
      const b = link({ to: "/other" });
      expect(FakeObserver.all).toHaveLength(1);
      FakeObserver.show(a, false);
      await wait();
      expect(load).not.toHaveBeenCalled();
      FakeObserver.show(a);
      await wait();
      expect(load).toHaveBeenCalledTimes(1);
      expect(other).not.toHaveBeenCalled();
      // Loaded: no longer observed. The other one still is.
      expect([...FakeObserver.live()[0].targets]).toEqual([b]);
    });

    it("tries again the next time it comes into view after a failure", async () => {
      await start("visible");
      load.mockRejectedValueOnce(new Error("offline"));
      const el = link();
      FakeObserver.show(el);
      await wait();
      FakeObserver.show(el, false);
      FakeObserver.show(el);
      await wait();
      expect(load).toHaveBeenCalledTimes(2);
      expect(FakeObserver.live()).toHaveLength(0);
    });

    for (const connection of [
      { saveData: true },
      { saveData: false, effectiveType: "2g" },
      { effectiveType: "slow-2g" },
    ]) {
      it(`loads nothing with ${JSON.stringify(connection)}, and does once that changes`, async () => {
        setConnection(connection);
        await start("visible");
        const el = link();
        FakeObserver.show(el);
        await wait();
        expect(load).not.toHaveBeenCalled();
        setConnection({ saveData: false, effectiveType: "4g" });
        FakeObserver.show(el);
        await wait();
        expect(load).toHaveBeenCalledTimes(1);
      });
    }

    it("does nothing without IntersectionObserver", async () => {
      vi.stubGlobal("IntersectionObserver", undefined);
      await start("visible");
      expect(() => link()).not.toThrow();
      await wait();
      expect(load).not.toHaveBeenCalled();
    });
  });

  describe("what is skipped", () => {
    for (const strategy of ["hover", "visible"] as const) {
      const trigger = async (el: Element) => {
        for (const type of TRIGGERS) el.dispatchEvent(new Event(type));
        FakeObserver.show(el);
        await wait();
      };

      it(`${strategy}: external and unsafe links, and links that open elsewhere`, async () => {
        await start(strategy, [{ path: "*", lazy: load }]);
        const { added } = watchListeners();
        const links = [
          link({ to: "https://example.com/late" }),
          link({ to: "javascript:alert(1)" }),
          link({ target: "_blank" }),
        ];
        expect(added).toEqual(["click", "click", "click"]);
        expect(FakeObserver.all).toHaveLength(0);
        for (const el of links) await trigger(el);
        await trigger(link({ download: "late.html" }));
        expect(load).not.toHaveBeenCalled();
      });

      it(`${strategy}: the current route, until it is left`, async () => {
        const router = await start(strategy);
        await navigate("/late");
        const el = link();
        await trigger(el);
        expect(load).not.toHaveBeenCalled();
        await router.push("/");
        await trigger(el);
        expect(load).toHaveBeenCalledTimes(1);
      });
    }
  });

  it("loads modules only: no guard, no component, layouts included", async () => {
    const ran: string[] = [];
    const layout = vi.fn(async () => ({
      default: (() => {
        ran.push("layout");
        return div([Outlet()]);
      }) as Component,
    }));
    const child = vi.fn(async () => ({
      default: (() => {
        ran.push("child");
        return div();
      }) as Component,
    }));
    const router = await start("hover", [
      {
        path: "/area",
        lazy: layout,
        beforeEnter: () => {
          ran.push("beforeEnter");
          return true;
        },
        children: [{ path: "child", lazy: child }],
      },
    ]);
    router.beforeEach(() => {
      ran.push("beforeEach");
      return true;
    });
    await fire(link({ to: "/area/child" }), "pointerenter");
    expect(layout).toHaveBeenCalledTimes(1);
    expect(child).toHaveBeenCalledTimes(1);
    expect(ran).toEqual([]);
    expect(router.currentRoute.path).toBe("/");
  });

  describe("disposal", () => {
    it("removes the listeners with the link", async () => {
      await start("hover");
      const { added, removed } = watchListeners();
      const el = link();
      dispose(el);
      expect(removed.sort()).toEqual(added.sort());
      await fire(el, "pointerenter");
      expect(load).not.toHaveBeenCalled();
    });

    it("stops observing with the link, and drops the observer with the last one", async () => {
      await start("visible");
      const a = link();
      const b = link();
      const [observer] = FakeObserver.all;
      dispose(a);
      expect([...observer.targets]).toEqual([b]);
      dispose(b);
      expect(observer.connected).toBe(false);
      // A new link starts a new one.
      link();
      expect(FakeObserver.live()).toHaveLength(1);
    });

    it("does nothing after the router is destroyed", async () => {
      await start("hover");
      const el = link();
      destroyRouter();
      await fire(el, "pointerenter");
      expect(load).not.toHaveBeenCalled();
    });
  });

  for (const strategy of ["hover", "visible"] as const) {
    it(`${strategy}: does nothing on a server`, async () => {
      await start(strategy);
      const { added } = watchListeners();
      enableSSR();
      try {
        const el = link();
        expect(added).toEqual(["click"]);
        expect(FakeObserver.all).toHaveLength(0);
        for (const type of TRIGGERS) await fire(el, type);
        expect(load).not.toHaveBeenCalled();
      } finally {
        disableSSR();
      }
    });

    it(`${strategy}: works on the server's <a> after an adopting hydration, without mismatches`, async () => {
      const routes: RouteDef[] = [
        { path: "/", component: page },
        { path: "/late", lazy: load },
      ];
      const app = () => nav([RouterLink({ to: "/late" }, "Late"), RouterLink({ to: "/" }, "Home")]);
      createRouter(routes, { mode: "memory", url: "/", preloadStrategy: strategy });
      const server = await renderToStringAsync(app, { hydration: "adopt" });
      destroyRouter();
      expect(load).not.toHaveBeenCalled();
      expect(FakeObserver.all).toHaveLength(0);

      host.innerHTML = server.html;
      const [late, home] = host.querySelectorAll("a");
      await start(strategy);
      const mismatches: unknown[] = [];
      await hydrateAdopt(app, host, { onMismatch: (m) => void mismatches.push(m) });
      expect(mismatches).toEqual([]);
      expect([...host.querySelectorAll("a")]).toEqual([late, home]);

      if (strategy === "hover") await fire(late, "pointerdown");
      else FakeObserver.show(late);
      await wait();
      expect(load).toHaveBeenCalledTimes(1);
      expect(late.outerHTML).toBe('<a href="/late">Late</a>');
    });
  }
});
