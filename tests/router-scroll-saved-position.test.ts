/**
 * `scrollBehavior(to, from, savedPosition)`: a back/forward navigation hands
 * the hook the scroll position the destination entry had when the user left
 * it. A push (a new entry) gets `null`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRouter, destroyRouter, type ScrollPosition } from "../src/plugins/router";

const globals = globalThis as unknown as Record<string, unknown>;
const win = window as unknown as Record<string, unknown>;
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

function setScroll(x: number, y: number): void {
  Object.defineProperty(window, "scrollX", { value: x, configurable: true });
  Object.defineProperty(window, "scrollY", { value: y, configurable: true });
}

const page = () => () => document.createElement("div");

describe("scrollBehavior savedPosition", () => {
  let originalRaf: unknown;
  let originalScrollTo: unknown;

  beforeEach(() => {
    window.history.replaceState(null, "", "/");
    originalRaf = globals.requestAnimationFrame;
    originalScrollTo = win.scrollTo;
    globals.requestAnimationFrame = (cb: () => void) => {
      cb();
      return 1;
    };
    win.scrollTo = (x: number, y: number) => setScroll(x, y);
    setScroll(0, 0);
  });

  afterEach(() => {
    destroyRouter();
    if (originalRaf === undefined) delete globals.requestAnimationFrame;
    else globals.requestAnimationFrame = originalRaf;
    win.scrollTo = originalScrollTo;
    setScroll(0, 0);
    vi.restoreAllMocks();
    window.history.replaceState(null, "", "/");
  });

  for (const mode of ["history", "hash"] as const) {
    it(`${mode} mode: back and forward receive the saved positions`, async () => {
      const calls: [string, ScrollPosition | null][] = [];
      const router = createRouter(
        ["/", "/a", "/b"].map((path) => ({ path, component: page() })),
        {
          mode,
          scrollBehavior: (to, _from, saved) => {
            calls.push([to.path, saved]);
            return saved ?? { x: 0, y: 0 };
          },
        },
      );
      await settle();
      calls.length = 0;

      setScroll(0, 120);
      await router.push("/a");
      setScroll(5, 480);
      await router.push("/b");
      expect(calls).toEqual([
        ["/a", null],
        ["/b", null],
      ]);

      calls.length = 0;
      setScroll(0, 900);
      window.history.back();
      await settle();
      expect(calls).toEqual([["/a", { x: 5, y: 480 }]]);
      expect([window.scrollX, window.scrollY]).toEqual([5, 480]);

      window.history.back();
      await settle();
      expect(calls.at(-1)).toEqual(["/", { x: 0, y: 120 }]);

      window.history.forward();
      await settle();
      // `/a` was left (by the second Back) where its restore put it.
      expect(calls.at(-1)).toEqual(["/a", { x: 5, y: 480 }]);

      window.history.forward();
      await settle();
      expect(calls.at(-1)).toEqual(["/b", { x: 0, y: 900 }]);
    });
  }

  it("back between two entries with the same URL still restores the saved position", async () => {
    const calls: [string, ScrollPosition | null][] = [];
    const router = createRouter(
      ["/", "/a", "/b"].map((path) => ({ path, component: page() })),
      {
        mode: "history",
        scrollBehavior: (to, _from, saved) => {
          calls.push([to.path, saved]);
          return saved ?? { x: 0, y: 0 };
        },
      },
    );
    await settle();

    await router.push("/a");
    setScroll(0, 300);
    await router.push("/b");
    // The `/b` entry becomes a second `/a` entry.
    await router.replace("/a");
    expect(window.location.pathname).toBe("/a");

    calls.length = 0;
    setScroll(0, 50);
    window.history.back();
    await settle();
    // Same URL, so the navigation is a duplicate, but the entry changed.
    expect(calls).toEqual([["/a", { x: 0, y: 300 }]]);
    expect(window.scrollY).toBe(300);
  });

  it("keeps the application's history state and writes it unchanged without scrollBehavior", async () => {
    const router = createRouter(
      ["/", "/a"].map((path) => ({ path, component: page() })),
      { mode: "history", scrollBehavior: () => null },
    );
    await settle();
    await router.navigate("/a", { state: { app: 1 } });
    expect((window.history.state as Record<string, unknown>).app).toBe(1);
    destroyRouter();

    window.history.replaceState(null, "", "/");
    const plain = createRouter(
      ["/", "/a"].map((path) => ({ path, component: page() })),
      { mode: "history" },
    );
    await settle();
    await plain.navigate("/a", { state: { app: 2 } });
    expect(window.history.state).toEqual({ app: 2 });
  });

  for (const value of [null, false, 0, ""]) {
    it(`writes an explicit ${JSON.stringify(value)} state as given, untagged`, async () => {
      for (const scrollBehavior of [() => null, undefined]) {
        window.history.replaceState(null, "", "/");
        const router = createRouter(
          ["/", "/a", "/b"].map((path) => ({ path, component: page() })),
          { mode: "history", scrollBehavior },
        );
        await settle();
        await router.navigate("/a", { state: value });
        expect(window.history.state).toBe(value);
        await router.navigate("/b", { replace: true, state: value });
        expect(window.history.state).toBe(value);
        destroyRouter();
      }
    });
  }

  it("still writes `{}` (tagged with scrollBehavior) when state is omitted", async () => {
    const router = createRouter(
      ["/", "/a"].map((path) => ({ path, component: page() })),
      { mode: "history", scrollBehavior: () => null },
    );
    await settle();
    await router.push("/a");
    const state = window.history.state as Record<string, unknown>;
    expect(Object.keys(state)).toEqual(["__sibuRouterScrollKey"]);
  });
});
