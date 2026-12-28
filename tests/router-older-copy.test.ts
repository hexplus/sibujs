/**
 * Two copies of the router on one page share the router either of them created
 * (see tests/regressions/review-501-router-copies.test.ts), and the copies may
 * be of different versions, from 5.0.2 on. So the outlets, links and helpers of
 * this version may be handed a router that lacks the methods added since.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispose } from "../src/core/rendering/dispose";
import { div } from "../src/core/rendering/html";
import * as current from "../src/plugins/router";

vi.resetModules();
const older = await import("../src/plugins/router");

/** What `SibuRouter` gained after 5.4.0 and code outside the class may call. */
const ADDED = ["outletBusy", "outletIdle", "needsModule", "buildPath", "loadFactory"];

const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const page = (name: string) => () => div(name);

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  for (const el of [...document.body.children]) dispose(el);
  current.destroyRouter();
  document.body.replaceChildren();
  await settle();
  vi.restoreAllMocks();
});

/** A router as an older copy creates it. */
function createOlder(routes: current.RouteDef[], options: current.RouterOptions = {}) {
  const router = older.createRouter(routes, { mode: "memory", url: "/", ...options });
  const proto = Object.getPrototypeOf(router) as Record<string, unknown>;
  // It builds the path of a target in one method, not in two.
  if (proto.buildPath) proto.resolvePath = proto.buildPath;
  for (const name of ADDED) delete proto[name];
  return router;
}

describe("a router created by an older copy", () => {
  for (const [name, outlet] of [
    ["Route()", current.Route],
    ["KeepAliveRoute()", current.KeepAliveRoute],
  ] as const) {
    it(`${name} renders, follows navigations and shows lazy and nested pages`, async () => {
      const router = createOlder([
        { path: "/", component: page("home") },
        { path: "/lazy", lazy: async () => ({ default: page("lazy") }) },
        {
          path: "/outer",
          component: () => div(["outer:", current.Outlet()]),
          children: [{ path: "leaf", component: page("leaf") }],
        },
      ]);
      await router.whenNavigated();
      document.body.append(div([outlet()]));
      await settle();
      expect(document.body.textContent).toBe("home");
      await router.navigate("/lazy");
      await settle();
      expect(document.body.textContent).toBe("lazy");
      await router.navigate("/outer/leaf");
      await settle();
      expect(document.body.textContent).toBe("outer:leaf");
      expect(console.error).not.toHaveBeenCalled();
    });
  }

  it("buildURL() builds the URL, and a link has it", async () => {
    const router = createOlder([
      { path: "/", component: page("home") },
      { path: "/user/:id", name: "user", component: page("user") },
    ]);
    await router.whenNavigated();
    const to = { name: "user", params: { id: "7" }, hash: "x" };
    expect(current.buildURL(to)).toBe("/user/7#x");
    expect(current.buildURL("/user/8")).toBe("/user/8");
    expect(current.RouterLink({ to }, "x").getAttribute("href")).toBe("/user/7#x");
  });

  it("preloadRoute() loads the page and its layouts, and never rejects", async () => {
    const loaded: string[] = [];
    const chunk = (name: string) => async () => {
      loaded.push(name);
      return { default: page(name) };
    };
    createOlder([
      { path: "/", component: page("home") },
      { path: "/outer", lazy: chunk("outer"), children: [{ path: "leaf", lazy: chunk("leaf") }] },
      { path: "/down", lazy: () => Promise.reject(new Error("down")) },
    ]);
    await current.preloadRoute("/outer/leaf");
    expect(loaded.sort()).toEqual(["leaf", "outer"]);
    await expect(current.preloadRoute("/down")).resolves.toBeUndefined();
    expect(console.warn).toHaveBeenCalledWith("[Router] Preload failed:", expect.any(Error));
  });

  it("RouterLink preloads on hover, once, and not for the current route", async () => {
    const load = vi.fn(async () => ({ default: page("lazy") }));
    const router = createOlder(
      [
        { path: "/", component: page("home") },
        { path: "/lazy", lazy: load },
      ],
      { preloadStrategy: "hover" },
    );
    await router.whenNavigated();
    const link = current.RouterLink({ to: "/lazy" }, "Lazy") as HTMLElement;
    document.body.append(link);
    link.dispatchEvent(new Event("pointerenter"));
    link.dispatchEvent(new Event("pointerenter"));
    await settle();
    link.dispatchEvent(new Event("pointerenter"));
    await settle();
    expect(load).toHaveBeenCalledTimes(1);
  });
});
