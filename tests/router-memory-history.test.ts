/**
 * A memory router keeps its own history stack. `back()`, `forward()` and
 * `go(n)` move through it with the same guards as any navigation and never
 * call the global `history` (which, outside a browser, does not exist).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  back,
  createMemoryRouter,
  createRouter,
  destroyRouter,
  forward,
  go,
  type RouteDef,
  routerReady,
} from "../src/plugins/router";

const comp = () => () => document.createElement("div");
const routes = (): RouteDef[] => ["/", "/a", "/b", "/c"].map((path) => ({ path, component: comp() }));
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

afterEach(() => {
  vi.restoreAllMocks();
  destroyRouter();
});

describe("memory router history stack", () => {
  it("back(), forward() and go(n) move through the router's own entries", async () => {
    const router = createRouter(routes(), { mode: "memory", url: "/" });
    await routerReady();
    await router.push("/a");
    await router.push("/b");
    await router.push("/c");

    back();
    await settle();
    expect(router.currentRoute.path).toBe("/b");

    go(-2);
    await settle();
    expect(router.currentRoute.path).toBe("/");

    forward();
    await settle();
    expect(router.currentRoute.path).toBe("/a");

    go(2);
    await settle();
    expect(router.currentRoute.path).toBe("/c");
  });

  it("never calls the global history", async () => {
    const spies = [
      vi.spyOn(window.history, "back"),
      vi.spyOn(window.history, "forward"),
      vi.spyOn(window.history, "go"),
      vi.spyOn(window.history, "pushState"),
      vi.spyOn(window.history, "replaceState"),
    ];
    const router = createRouter(routes(), { mode: "memory", url: "/" });
    await routerReady();
    await router.push("/a");
    router.back();
    await settle();
    router.forward();
    await settle();
    router.go(-1);
    await settle();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(router.currentRoute.path).toBe("/");
  });

  it("a push after going back drops the forward entries", async () => {
    const router = createRouter(routes(), { mode: "memory", url: "/" });
    await routerReady();
    await router.push("/a");
    await router.push("/b");
    router.back();
    await settle();
    await router.push("/c");
    router.forward();
    await settle();
    expect(router.currentRoute.path).toBe("/c");
    router.back();
    await settle();
    expect(router.currentRoute.path).toBe("/a");
  });

  it("replace() rewrites the current entry", async () => {
    const router = createRouter(routes(), { mode: "memory", url: "/" });
    await routerReady();
    await router.push("/a");
    await router.replace("/b");
    router.back();
    await settle();
    expect(router.currentRoute.path).toBe("/");
    router.forward();
    await settle();
    expect(router.currentRoute.path).toBe("/b");
  });

  it("moving past either end of the stack does nothing", async () => {
    const router = createRouter(routes(), { mode: "memory", url: "/" });
    await routerReady();
    await router.push("/a");
    router.go(5);
    await settle();
    expect(router.currentRoute.path).toBe("/a");
    router.go(-5);
    await settle();
    expect(router.currentRoute.path).toBe("/a");
  });

  it("runs guards, and a cancelled move leaves the position unchanged", async () => {
    const router = createRouter(routes(), { mode: "memory", url: "/" });
    await routerReady();
    await router.push("/a");
    await router.push("/b");
    let block = true;
    const seen: string[] = [];
    router.beforeEach((to, _from, next) => {
      seen.push(to.path);
      next(!block);
    });

    router.back();
    await settle();
    expect(seen).toEqual(["/a"]);
    expect(router.currentRoute.path).toBe("/b");

    block = false;
    router.back();
    await settle();
    expect(router.currentRoute.path).toBe("/a");
    router.forward();
    await settle();
    expect(router.currentRoute.path).toBe("/b");
  });

  it("createMemoryRouter starts at its initial path and keeps the browser location", async () => {
    const pushState = vi.spyOn(window.history, "pushState");
    const before = window.location.href;
    const mem = createMemoryRouter(routes(), "/b");
    await routerReady();
    expect(mem.currentPath()).toBe("/b");
    await mem.push("/c");
    mem.router.back();
    await settle();
    expect(mem.currentPath()).toBe("/b");
    expect(pushState).not.toHaveBeenCalled();
    expect(window.location.href).toBe(before);
  });
});
