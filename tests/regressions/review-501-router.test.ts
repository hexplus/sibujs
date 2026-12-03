// @vitest-environment jsdom
// Review 5.0.1: nested outlets (F07), cached outlets (F08, F13), links under a
// base (F09) and route guards that never answer (F10).
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispose, registerDisposer } from "../../src/core/rendering/dispose";
import { div, span } from "../../src/core/rendering/html";
import {
  createRouter,
  destroyRouter,
  KeepAliveRoute,
  lazy,
  Outlet,
  Route,
  type RouteDef,
  RouterLink,
  type RouterOptions,
  route,
} from "../../src/plugins/router";

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 30));

let host: HTMLElement;
afterEach(() => {
  if (host) dispose(host);
  destroyRouter();
  document.body.replaceChildren();
  history.replaceState({}, "", "/");
  vi.restoreAllMocks();
});

async function show(routes: RouteDef[], url: string, outlet: () => Node = Route, options: RouterOptions = {}) {
  const router = createRouter(routes, { mode: "memory", url, ...options });
  host = div([outlet()]);
  document.body.append(host);
  await router.whenNavigated();
  await settle();
  const go = async (to: string) => {
    const result = await router.push(to);
    await settle();
    return result;
  };
  return { router, go, text: () => host.textContent };
}

/** A layout that counts how many times it was built and torn down. */
function counted(name: string) {
  const counts = { built: 0, disposed: 0 };
  const component = () => {
    counts.built++;
    const el = div([`${name}(`, Outlet(), ")"]);
    registerDisposer(el, () => counts.disposed++);
    return el;
  };
  return { counts, component };
}

describe("Outlet() renders one level at a time", () => {
  it("renders three and four nested records", async () => {
    const { text, go } = await show(
      [
        {
          path: "/a",
          component: () => div(["A", Outlet()]),
          children: [
            {
              path: "b",
              component: () => div(["B", Outlet()]),
              children: [
                { path: "c", component: () => span("C") },
                {
                  path: "d",
                  component: () => div(["D", Outlet()]),
                  children: [{ path: "e", component: () => span("E") }],
                },
              ],
            },
          ],
        },
      ],
      "/a/b/c",
    );
    expect(text()).toBe("ABC");
    await go("/a/b/d/e");
    expect(text()).toBe("ABDE");
    await go("/a/b");
    expect(text()).toBe("AB");
    await go("/a");
    expect(text()).toBe("A");
    await go("/a/b/c");
    expect(text()).toBe("ABC");
  });

  it("keeps the layouts that did not change", async () => {
    const top = counted("top");
    const mid = counted("mid");
    const { text, go } = await show(
      [
        {
          path: "/t",
          component: top.component,
          children: [
            {
              path: "m/:id",
              component: mid.component,
              children: [
                { path: "x", component: () => span("x") },
                { path: "p/:page", component: () => span(() => `p${route().params.page}`) },
              ],
            },
          ],
        },
      ],
      "/t/m/1/x",
    );
    expect(text()).toBe("top(mid(x))");
    await go("/t/m/1/p/7");
    expect(text()).toBe("top(mid(p7))");
    await go("/t/m/1/p/8");
    expect(text()).toBe("top(mid(p8))");
    expect(top.counts).toEqual({ built: 1, disposed: 0 });
    expect(mid.counts).toEqual({ built: 1, disposed: 0 });
    // The middle layout's own param changed: it alone is rebuilt.
    await go("/t/m/2/x");
    expect(text()).toBe("top(mid(x))");
    expect(top.counts).toEqual({ built: 1, disposed: 0 });
    expect(mid.counts).toEqual({ built: 2, disposed: 1 });
    dispose(host);
    expect(top.counts.disposed).toBe(1);
    expect(mid.counts.disposed).toBe(2);
  });

  it("works with a lazy layout, an async layout and records that share a path", async () => {
    const { text } = await show(
      [
        {
          path: "/a",
          component: lazy(async () => ({ default: () => div(["A", Outlet()]) })),
          children: [
            {
              path: "a",
              // The outlet is built after an `await`, outside the layout's own call.
              component: async () => {
                await Promise.resolve();
                return div(["B", Outlet()]);
              },
              children: [{ path: "a", component: () => span("C") }],
            },
          ],
        },
      ],
      "/a/a/a",
    );
    expect(text()).toBe("ABC");
  });

  it("keeps the outer layout when a middle one fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { text } = await show(
      [
        {
          path: "/a",
          component: () => div(["A", Outlet()]),
          children: [
            {
              path: "b",
              component: () => {
                throw new Error("middle");
              },
              children: [{ path: "c", component: () => span("C") }],
            },
          ],
        },
      ],
      "/a/b/c",
    );
    expect(text()).toBe("A");
  });
});

describe("KeepAliveRoute() with nested routes", () => {
  const nested = (top: ReturnType<typeof counted>, extra: Partial<RouteDef> = {}): RouteDef[] => [
    {
      path: "/a",
      name: "layout",
      ...extra,
      component: top.component,
      children: [
        { path: "b", name: "b", component: () => span("B") },
        { path: "c", name: "c", component: () => span("C") },
      ],
    } as RouteDef,
    { path: "/z", component: () => span("Z") },
  ];

  it("renders the layout around the child, as Route() does", async () => {
    const top = counted("A");
    const { text, go } = await show(nested(top), "/a/b", () => KeepAliveRoute());
    expect(text()).toBe("A(B)");
    await go("/a/c");
    expect(text()).toBe("A(C)");
  });

  it("shows the same nodes again on a cache hit, and disposes evicted ones", async () => {
    const top = counted("A");
    const { text, go } = await show(nested(top), "/a/b", () => KeepAliveRoute({ max: 2 }));
    const first = host.querySelector("div");
    await go("/z");
    expect(text()).toBe("Z");
    expect(top.counts).toEqual({ built: 1, disposed: 0 });
    await go("/a/b");
    expect(host.querySelector("div")).toBe(first);
    expect(text()).toBe("A(B)");
    await go("/a/c");
    await go("/z");
    expect(top.counts).toEqual({ built: 2, disposed: 1 });
  });

  it("suspends and resumes the whole view", async () => {
    const top = counted("A");
    const { text, go } = await show(nested(top), "/a/b", () => KeepAliveRoute({ suspendInactive: true }));
    await go("/z");
    await go("/a/b");
    expect(text()).toBe("A(B)");
    expect(top.counts).toEqual({ built: 1, disposed: 0 });
  });

  it("follows include by the name of any record in the view", async () => {
    const byLeaf = counted("A");
    const first = await show(nested(byLeaf), "/a/b", () => KeepAliveRoute({ include: ["b"] }));
    await first.go("/z");
    expect(byLeaf.counts.disposed).toBe(0);
    await first.go("/a/c");
    await first.go("/z");
    expect(byLeaf.counts.disposed).toBe(1);
    dispose(host);
    destroyRouter();

    const byLayout = counted("A");
    const second = await show(nested(byLayout), "/a/b", () => KeepAliveRoute({ include: ["layout"] }));
    await second.go("/z");
    expect(byLayout.counts.disposed).toBe(0);
  });

  it("keeps an uncached layout mounted while only its child changes", async () => {
    const top = counted("A");
    const { text, go } = await show(nested(top, { keepAlive: false }), "/a/b", () => KeepAliveRoute());
    await go("/a/c");
    expect(text()).toBe("A(C)");
    expect(top.counts).toEqual({ built: 1, disposed: 0 });
    await go("/z");
    expect(top.counts).toEqual({ built: 1, disposed: 1 });
  });

  it("caches the pages of a layout when used inside it", async () => {
    let built = 0;
    const { text, go } = await show(
      [
        {
          path: "/a",
          component: () => div(["A", KeepAliveRoute()]),
          children: [
            {
              path: "b",
              component: () => {
                built++;
                return span("B");
              },
            },
            { path: "c", component: () => span("C") },
          ],
        },
      ],
      "/a/b",
    );
    expect(text()).toBe("AB");
    await go("/a/c");
    expect(text()).toBe("AC");
    await go("/a/b");
    expect(text()).toBe("AB");
    expect(built).toBe(1);
  });
});

describe("KeepAliveRoute() when no route matches", () => {
  for (const suspendInactive of [false, true]) {
    it(`hides the page and shows it again (suspendInactive: ${suspendInactive})`, async () => {
      let disposed = 0;
      const { text, go } = await show(
        [
          {
            path: "/a",
            component: () => {
              const el = div(["A", span(() => route().path)]);
              registerDisposer(el, () => disposed++);
              return el;
            },
          },
        ],
        "/a",
        () => KeepAliveRoute({ suspendInactive }),
      );
      const page = host.querySelector("div");
      expect(text()).toBe("A/a");
      expect((await go("/missing")).success).toBe(true);
      expect(text()).toBe("");
      expect(host.children).toHaveLength(0);
      expect(disposed).toBe(0);
      await go("/a");
      expect(host.querySelector("div")).toBe(page);
      expect(text()).toBe("A/a");
      await go("/missing");
      dispose(host);
      expect(disposed).toBe(1);
    });
  }

  it("disposes a page that is not cached", async () => {
    let disposed = 0;
    const { text, go } = await show(
      [
        {
          path: "/a",
          keepAlive: false,
          component: () => {
            const el = div("A");
            registerDisposer(el, () => disposed++);
            return el;
          },
        },
      ],
      "/a",
      () => KeepAliveRoute(),
    );
    await go("/missing");
    expect(text()).toBe("");
    expect(disposed).toBe(1);
    await go("/a");
    expect(text()).toBe("A");
  });
});

describe("RouterLink() href", () => {
  const routes: RouteDef[] = [
    { path: "/", component: () => div() },
    { path: "/x", component: () => div() },
    { path: "/u/:id", name: "user", component: () => div() },
  ];
  const href = (props: Parameters<typeof RouterLink>[0]) => {
    const link = RouterLink(props);
    const value = link.getAttribute("href");
    dispose(link);
    return value;
  };

  for (const base of ["/app", "/app/"]) {
    it(`carries the base "${base}"`, async () => {
      history.replaceState({}, "", "/app/x");
      const router = createRouter(routes, { mode: "history", base });
      await router.whenNavigated();
      expect(href({ to: "/x" })).toBe("/app/x");
      expect(href({ to: "/" })).toBe("/app/");
      expect(href({ to: "/x?q=1#top" })).toBe("/app/x?q=1#top");
      expect(href({ to: { name: "user", params: { id: "7" } } })).toBe("/app/u/7");
      expect(href({ to: "/x", target: "_blank" })).toBe("/app/x");
      expect(href({ to: "https://example.com/x" })).toBe("https://example.com/x");
      expect(href({ to: "javascript:alert(1)" })).toBe("#");
      // Active links compare route paths, without the base.
      const link = RouterLink({ to: "/x", exactActiveClass: "here" });
      expect(link.classList.contains("here")).toBe(true);
      expect(link.href).toBe(`${location.origin}/app/x`);
      dispose(link);
    });
  }

  it("matches the address bar after a routed click", async () => {
    history.replaceState({}, "", "/app/");
    const router = createRouter(routes, { mode: "history", base: "/app" });
    await router.whenNavigated();
    const link = RouterLink({ to: "/u/3?q=1" });
    document.body.append(link);
    link.click();
    await settle();
    expect(location.pathname + location.search).toBe(link.getAttribute("href"));
    dispose(link);
  });

  it("is unchanged without a base, and stays in the fragment in hash mode", async () => {
    createRouter(routes, { mode: "history" });
    expect(href({ to: "/x" })).toBe("/x");
    destroyRouter();
    createRouter(routes, { mode: "hash", base: "/app" });
    expect(href({ to: "/x?q=1" })).toBe("#/x?q=1");
    destroyRouter();
    // A server render uses a memory router; its links need the base too.
    createRouter(routes, { mode: "memory", url: "/app/x", base: "/app" });
    expect(href({ to: "/x" })).toBe("/app/x");
  });
});

describe("beforeEnter guards that do not answer", () => {
  const never = () => new Promise<boolean>(() => {});
  const make = (guard: RouteDef["beforeEnter"], guardTimeout = 10_000) =>
    createRouter(
      [
        { path: "/", component: () => div() },
        { path: "/blocked", component: () => div(), beforeEnter: guard },
        { path: "/ok", component: () => div() },
      ],
      { mode: "memory", url: "/", guardTimeout },
    );

  it("releases the caller when a newer navigation replaces it", async () => {
    const router = make(never);
    await router.whenNavigated();
    const blocked = router.push("/blocked");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await router.push("/ok")).success).toBe(true);
    expect(await blocked).toMatchObject({ success: false, type: "aborted", reason: "superseded" });
    expect(router.currentRoute.path).toBe("/ok");
  });

  it("releases the caller when the router is destroyed", async () => {
    const router = make(never);
    await router.whenNavigated();
    const blocked = router.push("/blocked");
    await new Promise((resolve) => setTimeout(resolve, 0));
    destroyRouter();
    expect(await blocked).toMatchObject({ success: false, reason: "router-destroyed" });
  });

  it("gives up after guardTimeout", async () => {
    const router = make(never, 10);
    await router.whenNavigated();
    const result = await router.push("/blocked");
    expect(result).toMatchObject({ success: false, reason: "error" });
    expect(result.success === false && result.failure?.error?.message).toBe("Guard timeout");
    expect(router.currentRoute.path).toBe("/");
  });

  it("ignores an answer, or a rejection, that comes too late", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      let reject!: (error: Error) => void;
      const router = make(() => new Promise<boolean>((_, fail) => (reject = fail)));
      await router.whenNavigated();
      const blocked = router.push("/blocked");
      await new Promise((resolve) => setTimeout(resolve, 0));
      await router.push("/ok");
      await blocked;
      reject(new Error("late"));
      await settle();
      expect(unhandled).not.toHaveBeenCalled();
      expect(router.currentRoute.path).toBe("/ok");
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("still handles plain answers, rejections, redirects and lists of guards", async () => {
    const order: string[] = [];
    const router = createRouter(
      [
        { path: "/", component: () => div() },
        { path: "/no", component: () => div(), beforeEnter: () => false },
        { path: "/to-ok", component: () => div(), beforeEnter: async () => "/ok" },
        {
          path: "/broken",
          component: () => div(),
          beforeEnter: () => {
            throw new Error("sync");
          },
        },
        { path: "/rejects", component: () => div(), beforeEnter: () => Promise.reject(new Error("async")) },
        {
          path: "/list",
          component: () => div(),
          beforeEnter: [
            () => {
              order.push("one");
              return true;
            },
            async () => {
              order.push("two");
              return true;
            },
          ],
        },
        { path: "/ok", component: () => div() },
      ],
      { mode: "memory", url: "/" },
    );
    await router.whenNavigated();
    expect(await router.push("/no")).toMatchObject({ success: false, reason: "guard" });
    const broken = await router.push("/broken");
    expect(broken.success === false && broken.failure?.error?.message).toBe("sync");
    const rejects = await router.push("/rejects");
    expect(rejects.success === false && rejects.failure?.error?.message).toBe("async");
    expect((await router.push("/list")).success).toBe(true);
    expect(order).toEqual(["one", "two"]);
    expect((await router.push("/to-ok")).success).toBe(true);
    expect(router.currentRoute.path).toBe("/ok");
  });
});
