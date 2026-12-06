import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRouter,
  destroyRouter,
  navigate,
  beforeEach as routerBeforeEach,
  routerPlugin,
} from "../../src/plugins/router";

const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const page = (label: string) => () => {
  const el = document.createElement("div");
  el.textContent = label;
  return el;
};

const originalError = console.error;

beforeEach(() => {
  window.history.replaceState({}, "", "/");
  console.error = vi.fn();
});

afterEach(() => {
  console.error = originalError;
  try {
    destroyRouter();
  } catch {}
});

describe("routerPlugin hooks", () => {
  it("calls onReady for a plugin registered right after createRouter()", async () => {
    createRouter([{ path: "/", component: page("Home") }]);
    const onReady = vi.fn();
    // Same task: the router's initial navigation has not run yet.
    routerPlugin({ name: "early", onReady });
    expect(onReady).not.toHaveBeenCalled();
    await wait();
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it("calls onReady at once when the router is already ready", async () => {
    createRouter([{ path: "/", component: page("Home") }]);
    await wait();
    const onReady = vi.fn();
    routerPlugin({ name: "late", onReady });
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it("does not call onReady once the plugin was removed", async () => {
    createRouter([{ path: "/", component: page("Home") }]);
    const onReady = vi.fn();
    const off = routerPlugin({ name: "removed", onReady });
    off();
    await wait();
    expect(onReady).not.toHaveBeenCalled();
  });

  it("calls onError for a navigation that fails with an error", async () => {
    createRouter([
      { path: "/", component: page("Home") },
      { path: "/broken", component: page("Broken") },
    ]);
    await wait();
    routerBeforeEach((to, _from, next) => {
      if (to.path === "/broken") throw new Error("guard exploded");
      next();
    });
    const onError = vi.fn();
    const off = routerPlugin({ name: "errors", onError });

    const result = await navigate("/broken");
    expect(result.success).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toBeInstanceOf(Error);
    expect((onError.mock.calls[0][0] as Error).message).toBe("guard exploded");
    expect(onError.mock.calls[0][1].path).toBe("/broken");

    off();
    await navigate("/broken");
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("does not call onError for a guard refusal or a duplicate", async () => {
    createRouter([
      { path: "/", component: page("Home") },
      { path: "/closed", component: page("Closed") },
    ]);
    await wait();
    routerBeforeEach((to, _from, next) => next(to.path !== "/closed"));
    const onError = vi.fn();
    routerPlugin({ name: "quiet", onError });

    expect((await navigate("/closed")).success).toBe(false);
    expect((await navigate("/")).success).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it("keeps notifying the other hooks when one onError throws", async () => {
    createRouter([
      { path: "/", component: page("Home") },
      { path: "/broken", component: page("Broken") },
    ]);
    await wait();
    routerBeforeEach((to, _from, next) => {
      if (to.path === "/broken") throw new Error("boom");
      next();
    });
    const second = vi.fn();
    routerPlugin({
      name: "throws",
      onError: () => {
        throw new Error("hook failed");
      },
    });
    routerPlugin({ name: "second", onError: second });
    await navigate("/broken");
    expect(second).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalled();
  });
});
