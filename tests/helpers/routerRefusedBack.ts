/**
 * Shared cases for a navigation the browser made first (Back, Forward, a
 * fragment change) that then fails: the route stays, and so must the address
 * bar. Neither jsdom nor happy-dom has the Navigation API, so these cover the
 * fallback (the current URL pushed again); `tests-browser/router-refused.spec.ts`
 * covers the engines that have it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { urlState } from "../../src/browser/urlState";
import {
  createRouter,
  destroyRouter,
  navigate,
  type RouterOptions,
  route,
  beforeEach as routerBeforeEach,
  routerReady,
} from "../../src/plugins/router";

const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};
const comp = () => document.createElement("div");
const routes = ["/", "/a", "/b", "/c"].map((path) => ({ path, component: comp }));

export function defineRefusedBackCases(env: string): void {
  describe(`a refused Back / Forward (${env})`, () => {
    afterEach(() => {
      destroyRouter();
      vi.restoreAllMocks();
      history.replaceState(null, "", "/");
    });

    async function start(options: RouterOptions = {}): Promise<void> {
      history.replaceState(null, "", "/");
      createRouter(routes, options);
      await routerReady();
    }

    for (const mode of ["history", "hash"] as const) {
      const bar = () => (mode === "hash" ? location.hash.slice(1) || "/" : location.pathname + location.search);

      it(`${mode} mode: next(false) keeps the route and its URL`, async () => {
        await start({ mode });
        await navigate("/a");
        await navigate("/b?tab=2", { state: { mine: 1 } } as never);
        const stop = routerBeforeEach((_to, from, next) => next(from.path !== "/b"));
        history.back();
        await settle();
        expect(route().path).toBe("/b");
        expect(bar()).toBe("/b?tab=2");
        // Again: the entry behind it is still the same one.
        history.back();
        await settle();
        expect(bar()).toBe("/b?tab=2");
        // Allowed now: Back goes where it would have.
        stop();
        history.back();
        await settle();
        expect(route().path).toBe("/a");
        expect(bar()).toBe("/a");
      });
    }

    it.each([
      ["history", true],
      ["history", false],
      ["hash", true],
      ["hash", false],
    ] as const)("%s mode: keeps what urlState() has written (replace: %j)", async (mode, replace) => {
      await start({ mode });
      await navigate("/a");
      await navigate("/b?tab=2");
      const url = urlState();
      url.setParams({ z: "6" }, { replace, state: { mine: 1 } });
      const { href } = location;
      expect(href).toContain("z=6");
      const stop = routerBeforeEach((_to, _from, next) => next(false));
      history.go(replace ? -1 : -2);
      await settle();
      expect(route().path).toBe("/b");
      expect(location.href).toBe(href);
      expect(history.state).toMatchObject({ mine: 1 });
      expect(url.params().get("z")).toBe("6");
      stop();
      url.dispose();
      // Not on another page.
      await navigate("/c");
      expect(location.href).toContain("/c");
      routerBeforeEach((_to, _from, next) => next(false));
      history.back();
      await settle();
      expect(location.href).toContain("/c");
    });

    it("does not take what urlState() writes on the entry that is refused", async () => {
      await start();
      await navigate("/a");
      await navigate("/b", { state: { mine: 1 } } as never);
      let refuse = () => {};
      routerBeforeEach((_to, _from, next) => {
        refuse = () => next(false);
      });
      history.back();
      await settle();
      const url = urlState();
      url.setParams({ z: "6" }, { replace: true, state: { mine: 2 } });
      url.dispose();
      refuse();
      await settle();
      expect(location.pathname + location.search).toBe("/b");
      expect(history.state).toMatchObject({ mine: 1 });
    });

    it("under a base", async () => {
      history.replaceState(null, "", "/app/a");
      createRouter(routes, { base: "/app" });
      await routerReady();
      await navigate("/b");
      routerBeforeEach((_to, _from, next) => next(false));
      history.back();
      await settle();
      expect(location.pathname).toBe("/app/b");
    });

    it("a beforeEnter guard, and a guard that throws", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      let answer: () => boolean = () => true;
      createRouter([
        { path: "/", component: comp },
        { path: "/a", component: comp, beforeEnter: () => answer() },
        routes[2],
      ]);
      await routerReady();
      await navigate("/a");
      await navigate("/b");
      answer = () => false;
      history.back();
      await settle();
      expect([route().path, location.pathname]).toEqual(["/b", "/b"]);
      answer = () => {
        throw new Error("boom");
      };
      history.back();
      await settle();
      expect([route().path, location.pathname]).toEqual(["/b", "/b"]);
    });

    it("a second Back while the first is still being decided", async () => {
      await start();
      for (const path of ["/a", "/b", "/c"]) await navigate(path);
      let decide: (ok: boolean) => void = () => {};
      const stop = routerBeforeEach((_to, _from, next) => {
        decide = next;
      });
      history.back();
      await settle();
      history.back();
      await settle();
      decide(false);
      await settle();
      expect([route().path, location.pathname]).toEqual(["/c", "/c"]);
      stop();
    });

    it("a navigation started meanwhile decides instead", async () => {
      await start();
      await navigate("/a");
      await navigate("/b");
      const stop = routerBeforeEach((to, _from, next) => {
        if (to.path !== "/a") next();
      });
      history.back();
      await settle();
      await navigate("/c");
      await settle();
      expect([route().path, location.pathname]).toEqual(["/c", "/c"]);
      stop();
    });

    it("a refused push or the page load writes nothing", async () => {
      await start();
      await navigate("/a");
      const stop = routerBeforeEach((_to, _from, next) => next(false));
      const push = vi.spyOn(history, "pushState");
      await navigate("/b");
      await settle();
      expect(push).not.toHaveBeenCalled();
      expect(location.pathname).toBe("/a");
      stop();
      destroyRouter();
      createRouter([{ path: "/a", component: comp, beforeEnter: () => false }]);
      await routerReady();
      await settle();
      expect(push).not.toHaveBeenCalled();
    });

    it("keeps history.state and the saved scroll positions", async () => {
      const saved: unknown[] = [];
      await start({
        scrollBehavior: (_to, _from, position) => {
          saved.push(position);
          return null;
        },
      });
      const scrollTo = (y: number) => Object.defineProperty(window, "scrollY", { value: y, configurable: true });
      scrollTo(10);
      await navigate("/a");
      scrollTo(20);
      await navigate("/b");
      scrollTo(30);
      const stop = routerBeforeEach((_to, _from, next) => next(false));
      history.back();
      await settle();
      stop();
      history.back();
      await settle();
      expect(route().path).toBe("/a");
      expect(saved.at(-1)).toEqual({ x: 0, y: 20 });
      scrollTo(0);
    });
  });
}
