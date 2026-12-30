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
  addRoute,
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
import { batch } from "../src/reactivity/batch";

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

    it("loads the page again when the route of its target is another one", async () => {
      const router = await start("hover");
      const el = link();
      await fire(el, "pointerenter");
      const other = vi.fn(async () => ({ default: page }));
      router.updateRoutes([
        { path: "/", component: page },
        { path: "/late", lazy: other },
      ]);
      await fire(el, "pointerenter");
      await fire(el, "pointerenter");
      expect(load).toHaveBeenCalledTimes(1);
      expect(other).toHaveBeenCalledTimes(1);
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
      // Each time it comes into view, but loaded only once.
      FakeObserver.show(a, false);
      FakeObserver.show(a);
      await wait();
      expect(load).toHaveBeenCalledTimes(1);
      FakeObserver.show(b);
      await wait();
      expect(other).toHaveBeenCalledTimes(1);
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

  describe("a target whose route is added later", () => {
    const admin = () => {
      const chunk = vi.fn(async () => ({ default: page }));
      return { chunk, record: { path: "/admin", lazy: chunk } as RouteDef };
    };

    it("hover: loads on the next trigger", async () => {
      const router = await start("hover");
      const el = link({ to: "/admin" });
      await fire(el, "pointerenter");
      const { chunk, record } = admin();
      router.addRoute(record);
      await fire(el, "pointerenter");
      await fire(el, "pointerenter");
      expect(chunk).toHaveBeenCalledTimes(1);
    });

    it("visible: loads for a link that is in view all along", async () => {
      const router = await start("visible");
      const el = link({ to: "/admin" });
      FakeObserver.show(el);
      await wait();
      const { chunk, record } = admin();
      // One after the other: the second comes while the first is being looked at.
      router.addRoute({ path: "/unrelated", component: page });
      router.addRoute(record);
      await wait();
      expect(chunk).toHaveBeenCalledTimes(1);
    });

    it("visible: does not load for a link that is out of view again", async () => {
      const router = await start("visible");
      const el = link({ to: "/admin" });
      FakeObserver.show(el);
      await wait();
      FakeObserver.show(el, false);
      const { chunk, record } = admin();
      router.addRoute(record);
      await wait();
      expect(chunk).not.toHaveBeenCalled();
      FakeObserver.show(el);
      await wait();
      expect(chunk).toHaveBeenCalledTimes(1);
    });

    for (const strategy of ["hover", "visible"] as const) {
      it(`${strategy}: loads when a catch-all route had matched before`, async () => {
        const notFound = vi.fn(async () => ({ default: page }));
        const router = await start(strategy, [{ path: "*", lazy: notFound }]);
        const el = link({ to: "/admin" });
        const trigger = async () => {
          if (strategy === "visible") FakeObserver.show(el);
          await fire(el, "pointerenter");
        };
        await trigger();
        await trigger();
        expect(notFound).toHaveBeenCalledTimes(1);
        const { chunk, record } = admin();
        router.addRoute(record);
        await trigger();
        expect(chunk).toHaveBeenCalledTimes(1);
        // Routes that change nothing for the link load nothing again.
        router.addRoute({ path: "/unrelated", component: page });
        await trigger();
        expect(chunk).toHaveBeenCalledTimes(1);
        expect(notFound).toHaveBeenCalledTimes(1);
      });
    }

    it("visible: loads when the route comes while the one it replaces is still loading", async () => {
      let arrive!: () => void;
      const notFound = () =>
        new Promise<{ default: Component }>((resolve) => {
          arrive = () => resolve({ default: page });
        });
      const router = await start("visible", [{ path: "*", lazy: notFound }]);
      const el = link({ to: "/admin" });
      FakeObserver.show(el);
      await wait();
      const { chunk, record } = admin();
      router.addRoute(record);
      await wait();
      expect(chunk).not.toHaveBeenCalled();
      arrive();
      await wait();
      expect(chunk).toHaveBeenCalledTimes(1);
    });

    it("visible: loads when updateRoutes() brings the route, but not with the data saver on", async () => {
      const router = await start("visible");
      const el = link({ to: "/admin" });
      FakeObserver.show(el);
      await wait();
      const { chunk, record } = admin();
      const connection = { saveData: true };
      Object.defineProperty(navigator, "connection", { value: connection, configurable: true });
      router.updateRoutes([{ path: "/", component: page }, record]);
      await wait();
      expect(chunk).not.toHaveBeenCalled();
      connection.saveData = false;
      router.updateRoutes([{ path: "/", component: page }, record]);
      await wait();
      expect(chunk).toHaveBeenCalledTimes(1);
    });

    it("visible: loads for a link in view that has loaded the page before", async () => {
      const router = await start("visible");
      FakeObserver.show(link());
      await wait();
      expect(load).toHaveBeenCalledTimes(1);
      const other = vi.fn(async () => ({ default: page }));
      router.updateRoutes([
        { path: "/", component: page },
        { path: "/late", lazy: other },
      ]);
      await wait();
      expect(other).toHaveBeenCalledTimes(1);
      expect(load).toHaveBeenCalledTimes(1);
    });

    it("visible: loads the new layout of a page it has loaded", async () => {
      const shared: RouteDef = { path: "late", lazy: load };
      const layout = (chunk: () => Promise<{ default: Component }>): RouteDef[] => [
        { path: "/", component: page },
        { path: "/in", lazy: chunk, children: [shared] },
      ];
      const router = await start("visible", layout(load));
      // As an application that keeps the record: `lazy` becomes `component` once.
      const first = router["matcher" as never]["match" as never] as (path: string) => { route: RouteDef };
      const record = first.call(router["matcher" as never], "/in/late").route;
      FakeObserver.show(link({ to: "/in/late" }));
      await wait();
      const other = vi.fn(async () => ({ default: page }));
      router.updateRoutes([{ path: "/in", lazy: other, children: [record] }]);
      await wait();
      expect(other).toHaveBeenCalledTimes(1);
    });

    it("tries a layout again that failed while its page was loaded", async () => {
      const layout = vi.fn(async (): Promise<{ default: Component }> => {
        if (layout.mock.calls.length === 1) throw new Error("offline");
        return { default: page };
      });
      await start("visible", [{ path: "/in", lazy: layout, children: [{ path: "late", lazy: load }] }]);
      const el = link({ to: "/in/late" });
      for (let i = 0; i < 3; i++) {
        FakeObserver.show(el);
        await wait();
        FakeObserver.show(el, false);
      }
      expect(layout).toHaveBeenCalledTimes(2);
      expect(load).toHaveBeenCalledTimes(1);
    });

    it("another route that comes or goes does not make anything load again", async () => {
      const router = await start("visible");
      FakeObserver.show(link());
      await wait();
      router.addRoute({ path: "/more", component: page });
      router.removeRoute("/more");
      await wait();
      await router.navigate("/late");
      await wait();
      expect(load).toHaveBeenCalledTimes(1);
    });

    it("a record that is changed and added again shows its new component", async () => {
      const router = await start("none");
      host.appendChild(Route());
      const named =
        (name: string): Component =>
        () =>
          Object.assign(document.createElement("b"), { id: name });
      const child: RouteDef & { component?: Component } = { path: "in", component: named("before") };
      const record: RouteDef = { path: "/x", component: () => Outlet() as never, children: [child] };
      const flat: RouteDef & { component?: Component } = { path: "/flat", component: named("before") };
      for (const name of ["before", "after"]) {
        child.component = flat.component = named(name);
        router.addRoute(record);
        router.addRoute(flat);
        await router.navigate("/flat");
        await wait();
        expect(host.querySelector("b")?.id).toBe(name);
        router.removeRoute("/x");
        router.removeRoute("/flat");
        await router.navigate("/");
        await wait();
      }
    });

    it("visible: loads the route that matches once another is removed", async () => {
      const other = vi.fn(async () => ({ default: page }));
      const router = await start("visible", [
        { path: "/late", lazy: load },
        { path: "*", lazy: other },
      ]);
      FakeObserver.show(link());
      await wait();
      expect(other).not.toHaveBeenCalled();
      router.removeRoute("/late");
      await wait();
      expect(other).toHaveBeenCalledTimes(1);
    });

    describe("a loader that changes the routes itself", () => {
      const settled = async (chunk: ReturnType<typeof vi.fn>) => {
        await wait(40);
        const calls = chunk.mock.calls.length;
        await wait(40);
        expect(chunk.mock.calls.length).toBe(calls);
        return calls;
      };

      it("is called once when it succeeds", async () => {
        const chunk = vi.fn(async () => {
          addRoute({ path: "users", component: page }, "/late");
          return { default: page };
        });
        await start("visible", [{ path: "/late", lazy: chunk }]);
        FakeObserver.show(link());
        expect(await settled(chunk)).toBe(1);
      });

      it.each(["fails", "replaces them all"])("is not called for ever when it %s", async (how) => {
        const table = (): RouteDef[] => [
          { path: "/late", lazy: chunk },
          { path: "/other", lazy: chunk },
        ];
        const chunk = vi.fn(async () => {
          if (how === "fails") {
            addRoute({ path: "users", component: page }, "/late");
            throw new Error("offline");
          }
          router.updateRoutes(table());
          return { default: page };
        });
        const router = await start("visible", table());
        const links = [link(), link({ to: "/other" })];
        for (const el of links) FakeObserver.show(el);
        const calls = await settled(chunk);
        expect(calls).toBeLessThan(12);
        // The reader can have it try again.
        FakeObserver.show(links[0], false);
        FakeObserver.show(links[0]);
        expect(await settled(chunk)).toBeGreaterThan(calls);
      });
    });

    it("visible: loads the index page a layout gets later", async () => {
      const router = await start("visible");
      FakeObserver.show(link());
      await wait();
      const { chunk } = admin();
      router.addRoute({ path: "", lazy: chunk }, "/late");
      await wait();
      expect(chunk).toHaveBeenCalledTimes(1);
    });

    it("visible: loads for a link of another copy of the module", async () => {
      await start("visible");
      vi.resetModules();
      const copy = await import("../src/plugins/router");
      expect(copy.RouterLink).not.toBe(RouterLink);
      const el = copy.RouterLink({ to: "/admin" }, "Admin");
      host.appendChild(el);
      FakeObserver.show(el);
      await wait();
      expect(FakeObserver.all).toHaveLength(1);
      const { chunk, record } = admin();
      addRoute(record);
      await wait();
      expect(chunk).toHaveBeenCalledTimes(1);
      dispose(el);
    });

    it("visible: tries again for a link that came back while its preload was failing", async () => {
      await start("visible");
      let fail!: (error: Error) => void;
      load.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)));
      const el = link();
      FakeObserver.show(el);
      await wait();
      FakeObserver.show(el, false);
      FakeObserver.show(el);
      fail(new Error("offline"));
      await wait();
      expect(load).toHaveBeenCalledTimes(2);
    });

    it("visible: does nothing for a link that was disposed", async () => {
      const router = await start("visible");
      const el = link({ to: "/admin" });
      FakeObserver.show(el);
      await wait();
      dispose(el);
      const { chunk, record } = admin();
      router.addRoute(record);
      await wait();
      expect(chunk).not.toHaveBeenCalled();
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

  it("a link to the empty path leads home", async () => {
    const home = vi.fn(async () => ({ default: page }));
    const router = await start("hover");
    await router.push("/late");
    router.updateRoutes([{ path: "/", lazy: home }]);
    const el = link({ to: "" });
    await fire(el, "pointerenter");
    expect(home).toHaveBeenCalledTimes(1);
    el.click();
    await wait();
    expect(router.currentRoute.path).toBe("/");
  });

  describe("a link to a named route", () => {
    const named = (path: string, lazy = load): RouteDef => ({ path, name: "target", lazy });
    const strategies = ["hover", "visible"] as const;

    it.each(strategies)("follows the name to another path (%s)", async (strategy) => {
      const router = await start(strategy, [named("/old")]);
      const el = link({ to: { name: "target" }, activeClass: "active" });
      expect(el.getAttribute("href")).toBe("/old");
      const stale = vi.fn(async () => ({ default: page }));
      router.updateRoutes([{ path: "/", component: page }, { path: "/old", lazy: stale }, named("/new")]);
      await wait();
      expect(el.getAttribute("href")).toBe("/new");
      if (strategy === "visible") FakeObserver.show(el);
      await fire(el, "pointerenter");
      expect(stale).not.toHaveBeenCalled();
      expect(load).toHaveBeenCalledTimes(1);
      el.click();
      await wait();
      expect(router.currentRoute.path).toBe("/new");
      expect(el.classList).toContain("active");
      expect(el.getAttribute("aria-current")).toBe("page");
    });

    it("gets its target when the route is added after it", async () => {
      await start("visible");
      const el = link({ to: { name: "target", query: { q: "1" } } });
      FakeObserver.show(el);
      await wait();
      expect(load).not.toHaveBeenCalled();
      addRoute(named("/new"));
      await wait();
      expect(el.getAttribute("href")).toBe("/new?q=1");
      expect(load).toHaveBeenCalledTimes(1);
    });

    it("preloads what a click opens in a batch too", async () => {
      const router = await start("visible", [named("/old")]);
      router.push("/old");
      await wait();
      const el = link({ to: { name: "target" } });
      FakeObserver.show(el);
      await wait();
      const next = vi.fn(async () => ({ default: page }));
      batch(() => router.updateRoutes([{ path: "/", component: page }, named("/new", next)]));
      await wait();
      expect(next).toHaveBeenCalledTimes(1);
      expect(el.getAttribute("href")).toBe("/new");
    });

    it("stays usable when its params do not fit the route it gets", async () => {
      const router = await start("visible");
      const el = RouterLink({
        to: { name: "target", params: { path: "../x" } },
        class: () => router.currentRoute.path,
      });
      host.appendChild(el);
      FakeObserver.show(el);
      expect(() => addRoute({ path: "/files/:path*", name: "target", lazy: load })).not.toThrow();
      expect(el.hasAttribute("href")).toBe(false);
      await router.push("/late");
      expect(el.className).toBe("/late");
      el.click();
      await wait();
      expect(router.currentRoute.path).toBe("/late");
      router.removeRoute("/files/:path*");
      addRoute(named("/new"));
      await wait();
      expect(el.getAttribute("href")).toBe("/new");
    });

    it("keeps its target when the name is gone, and is never the home page", async () => {
      const router = await start(undefined, [named("/old")]);
      const el = link({ to: { name: "target" }, activeClass: "active" });
      const unknown = link({ to: { name: "typo" }, activeClass: "active" });
      router.removeRoute("/old");
      expect(el.getAttribute("href")).toBe("/old");
      expect(router.currentRoute.path).toBe("/");
      for (const one of [el, unknown]) {
        expect(one.className).toBe("");
        expect(one.hasAttribute("aria-current")).toBe(false);
      }
      await router.push("/late");
      unknown.click();
      await wait();
      expect(router.currentRoute.path).toBe("/late");
      el.click();
      await wait();
      expect(router.currentRoute.path).toBe("/old");
      addRoute(named("/new"));
      await wait();
      expect(el.getAttribute("href")).toBe("/new");
    });

    it("does not preload the home page for a name that is gone", async () => {
      const home = vi.fn(async () => ({ default: page }));
      const router = await start("hover", [named("/old", home)]);
      const el = link({ to: { name: "target" } });
      const unknown = link({ to: { name: "typo" } });
      await router.push("/late");
      router.updateRoutes([{ path: "/", lazy: home }]);
      await fire(el, "pointerenter");
      await fire(unknown, "pointerenter");
      expect(home).not.toHaveBeenCalled();
    });

    it("is not bound to the table once it is disposed", async () => {
      const router = await start(undefined, [named("/old")]);
      const el = link({ to: { name: "target" } });
      dispose(el);
      router.updateRoutes([named("/new")]);
      expect(el.getAttribute("href")).toBe("/old");
    });
  });
});
