// @vitest-environment jsdom
// Review 5.0.1, F01: outlets rendered for a server request must not stay
// registered, or subscribed, after the request ends.
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispose } from "../../src/core/rendering/dispose";
import { div } from "../../src/core/rendering/html";
import { runInSSRContext } from "../../src/core/ssr-context";
import { renderRoute } from "../../src/platform/renderRoute";
import { destroyOutlets, outletCount, registerOutlet } from "../../src/plugins/outletRegistry";
import { createRouter, destroyRouter, KeepAliveRoute, Outlet, Route, type RouteDef } from "../../src/plugins/router";

afterEach(() => {
  destroyRouter();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const routes: RouteDef[] = [
  { path: "/", component: () => div("home") },
  {
    path: "/a",
    component: () => div(["A", Outlet()]),
    children: [{ path: "b", component: () => div("B") }],
  },
  {
    path: "/broken",
    component: () => {
      throw new Error("broken");
    },
  },
];

describe("outlets of server requests", () => {
  it("leave nothing registered for the page after any number of renders", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(outletCount()).toBe(0);
    for (let i = 0; i < 5; i++) {
      expect((await renderRoute(routes, "/")).status).toBe(200);
      expect((await renderRoute(routes, "/a/b")).html).toContain("B");
      await renderRoute(routes, "/a/b", { app: () => KeepAliveRoute() as never });
      await renderRoute(routes, "/broken").catch(() => {});
      expect(outletCount()).toBe(0);
    }
  });

  it("are released when the request times out", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let released = 0;
    const result = await renderRoute(
      [
        {
          path: "/",
          component: () => {
            registerOutlet(() => released++);
            return div("x");
          },
        },
        { path: "/slow", beforeEnter: () => new Promise<boolean>(() => {}), component: () => div() },
      ],
      "/",
    );
    expect(result.status).toBe(200);
    expect(released).toBe(1);
    const slow = await renderRoute(
      [{ path: "/", component: () => div(), beforeEnter: () => new Promise<boolean>(() => {}) }],
      "/",
      { timeout: 10 },
    );
    expect(slow.status).toBe(503);
    expect(outletCount()).toBe(0);
  });

  it("belong to their own request", async () => {
    const torn: string[] = [];
    let finishFirst!: () => void;
    const wait = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    registerOutlet(() => torn.push("page"));
    const first = runInSSRContext(async () => {
      registerOutlet(() => torn.push("first"));
      await wait;
      expect(outletCount()).toBe(1);
      destroyOutlets();
    });
    await runInSSRContext(async () => {
      registerOutlet(() => torn.push("second"));
      destroyOutlets();
    });
    expect(torn).toEqual(["second"]);
    finishFirst();
    await first;
    expect(torn).toEqual(["second", "first"]);
    destroyOutlets();
    expect(torn).toEqual(["second", "first", "page"]);
  });

  it("render and tear down normally side by side", async () => {
    const pages = await Promise.all(["/", "/a/b", "/", "/a/b"].map((url) => renderRoute(routes, url)));
    expect(pages.map((page) => page.status)).toEqual([200, 200, 200, 200]);
    expect(pages[1].html).toContain("A");
    expect(pages[3].html).toContain("B");
    expect(outletCount()).toBe(0);
  });
});

describe("outlets of the page", () => {
  it("take themselves off the list when disposed, and destroyRouter() drains the rest", async () => {
    const router = createRouter(routes, { mode: "memory", url: "/a/b" });
    const one = div([Route()]);
    const two = div([KeepAliveRoute()]);
    document.body.append(one, two);
    await router.whenReady();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(outletCount()).toBe(4);
    dispose(one);
    expect(outletCount()).toBe(2);
    destroyRouter();
    expect(outletCount()).toBe(0);
    expect(two.textContent).toBe("");
  });
});
