/** A refused Back / Forward leaves the address bar on the route that stays; see the helper. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beforeEach as beforeEachGuard, createRouter, destroyRouter, navigate, route } from "../src/plugins/router";
import { defineRefusedBackCases } from "./helpers/routerRefusedBack";

defineRefusedBackCases("jsdom");

/**
 * With the Navigation API the browser goes back to the route's own entry, and takes a
 * moment for it. `tests-browser/router-refused.spec.ts` has the engines; here is what they
 * may do with that way back.
 */
describe("a navigation made while the browser is on its way back", () => {
  const page = () => document.createElement("div");
  const settled = async () => {
    for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0);
  };
  let back: { committed: () => void; refused: () => void; arrive: () => void };
  let stop: () => void;

  beforeEach(async () => {
    vi.useFakeTimers();
    let listener: (event: unknown) => void = () => {};
    const nav = {
      currentEntry: { key: "a" } as { key: string },
      entries: () => [{ key: "a" }, { key: "b" }],
      addEventListener: (_type: string, added: (event: unknown) => void) => (listener = added),
      removeEventListener: () => {},
      traverseTo: (key: string) => {
        const committed = new Promise<void>((resolve, reject) => {
          back = {
            committed: resolve,
            refused: () => reject(new DOMException("", "AbortError")),
            arrive: () => {
              nav.currentEntry = { key };
              window.history.replaceState(null, "", "/b");
              window.dispatchEvent(new PopStateEvent("popstate"));
            },
          };
        });
        return { committed, finished: new Promise(() => {}) };
      },
    };
    vi.stubGlobal("navigation", nav);
    window.history.replaceState(null, "", "/a");
    createRouter(["/a", "/b", "/c", "/d"].map((path) => ({ path, component: page })));
    await settled();
    await navigate("/b");
    // Back, as a browser does it.
    stop = beforeEachGuard((_to, _from, next) => next(false));
    window.history.replaceState(null, "", "/a");
    nav.currentEntry = { key: "a" };
    listener({ navigationType: "traverse", from: { key: "b" } });
    window.dispatchEvent(new PopStateEvent("popstate"));
    await settled();
    stop();
  });
  afterEach(() => {
    destroyRouter();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    window.history.replaceState(null, "", "/");
  });
  const now = () => [route().path, window.location.pathname];

  it("is made once the browser is there", async () => {
    const moved = navigate("/c");
    await settled();
    back.committed();
    await settled();
    expect(now()).toEqual(["/b", "/a"]);
    back.arrive();
    await settled();
    await expect(moved).resolves.toMatchObject({ success: true });
    expect(now()).toEqual(["/c", "/c"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("is made when the browser gives up", async () => {
    const moved = navigate("/c");
    await settled();
    back.refused();
    await settled();
    await expect(moved).resolves.toMatchObject({ success: true });
    expect(now()).toEqual(["/c", "/c"]);
  });

  it("is made when the browser says nothing", async () => {
    const moved = navigate("/c");
    await vi.advanceTimersByTimeAsync(900);
    expect(now()).toEqual(["/b", "/a"]);
    await vi.advanceTimersByTimeAsync(200);
    await expect(moved).resolves.toMatchObject({ success: true });
    expect(now()).toEqual(["/c", "/c"]);
  });

  it("is not made once there is a newer one", async () => {
    const first = navigate("/c");
    await settled();
    const second = navigate("/d");
    await settled();
    back.arrive();
    await settled();
    await expect(first).resolves.toMatchObject({ success: false });
    await expect(second).resolves.toMatchObject({ success: true });
    expect(now()).toEqual(["/d", "/d"]);
  });

  it("ends with the router", async () => {
    const moved = navigate("/c");
    await settled();
    destroyRouter();
    await settled();
    await expect(moved).resolves.toMatchObject({ success: false });
    expect(window.location.pathname).toBe("/a");
    expect(vi.getTimerCount()).toBe(0);
  });
});
