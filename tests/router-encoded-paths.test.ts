/**
 * Route paths with characters a URL cannot hold as they are. Applications write
 * `/café`; the browser, and a request, say `/caf%C3%A9`. Both are one page, in
 * the browser's router and in the server's.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { urlState } from "../src/browser/urlState";
import { dispose } from "../src/core/rendering/dispose";
import { renderRoute } from "../src/platform/renderRoute";
import { encodePath, encodeRoutePath } from "../src/plugins/routePattern";
import {
  buildURL,
  type Component,
  createMemoryRouter,
  createRouter,
  destroyRouter,
  hasRoute,
  KeepAliveRoute,
  navigate,
  Outlet,
  Route,
  type RouteContext,
  type RouteDef,
  RouterLink,
  route,
} from "../src/plugins/router";
import { resolveServerRoute, type SSRRouteDef } from "../src/plugins/routerSSR";

const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
let built = 0;
const page = (name: string): Component =>
  (() => {
    built++;
    const el = document.createElement("div");
    el.dataset.page = name;
    return el;
  }) as Component;
const layout = (() => {
  const el = document.createElement("section");
  el.appendChild(Outlet());
  return el;
}) as Component;

const ROUTES: RouteDef[] = [
  { path: "/", component: page("home") },
  { path: "/café", component: page("static"), alias: "/bar à vin" },
  { path: "/%E8%8C%B6", component: page("written encoded") },
  { path: "/menú/:plato", component: page("pattern") },
  { path: "/niños", component: layout, children: [{ path: "año nuevo", component: page("nested") }] },
  { path: "/:slug", component: page("catch") },
];
/** Path as an application writes it, and the page it leads to. */
const PATHS = [
  ["/café", "static"],
  ["/bar à vin", "static"],
  ["/茶", "written encoded"],
  ["/menú/jamón", "pattern"],
  ["/niños/año nuevo", "nested"],
  ["/otra-página", "catch"],
] as const;

describe("paths a browser writes percent-encoded", () => {
  let host: HTMLElement;
  const shown = () => host.querySelector<HTMLElement>("[data-page]")?.dataset.page;

  beforeEach(() => {
    window.history.replaceState(null, "", "/");
    host = document.body.appendChild(document.createElement("div"));
    built = 0;
  });
  afterEach(() => {
    destroyRouter();
    host.remove();
    window.history.replaceState(null, "", "/");
  });

  for (const mode of ["history", "hash"] as const) {
    for (const [path, name] of PATHS) {
      it(`${mode} mode: ${path} is found on a push, on Back and on a reload`, async () => {
        const start = async () => {
          createRouter(ROUTES, { mode });
          host.replaceChildren(Route());
          await wait();
        };
        await start();
        await navigate(path);
        await vi.waitFor(() => expect(shown()).toBe(name));
        const params = route().params;
        await navigate("/");
        await vi.waitFor(() => expect(shown()).toBe("home"));
        window.history.back();
        await vi.waitFor(() => expect(shown()).toBe(name));
        expect(route().params).toEqual(params);
        destroyRouter();
        await start();
        await vi.waitFor(() => expect(shown()).toBe(name));
        expect(route().params).toEqual(params);
      });
    }
  }

  for (const [path, name] of PATHS) {
    it(`the server finds ${path} in a request`, async () => {
      const { route: found, component } = resolveServerRoute(encodeURI(path), ROUTES as never);
      expect(component).not.toBeNull();
      expect(found.params).toEqual(resolveServerRoute(path, ROUTES as never).route.params);
      // The memory router a server render uses.
      createMemoryRouter(ROUTES, encodeURI(path));
      host.appendChild(Route());
      await wait();
      expect(shown()).toBe(name);
    });
  }

  it("decodes params once", async () => {
    createRouter(ROUTES);
    host.appendChild(Route());
    await wait();
    await navigate("/100%25%20caf%C3%A9");
    await wait();
    expect(route().params.slug).toBe("100% café");
    window.history.pushState(null, "", "/men%C3%BA/100%25");
    window.dispatchEvent(new PopStateEvent("popstate"));
    await wait();
    expect(route().params.plato).toBe("100%");
  });

  it("a link to the page is active, and a click on it no new entry", async () => {
    window.history.replaceState(null, "", "/caf%C3%A9");
    createRouter(ROUTES);
    host.appendChild(Route());
    const link = RouterLink({ to: "/café", activeClass: "on" }, "Café") as HTMLAnchorElement;
    host.appendChild(link);
    await wait();
    expect(link.classList.contains("on")).toBe(true);
    await expect(navigate("/café")).resolves.toMatchObject({ success: false, reason: "duplicate" });
  });

  it("so are the two forms of a hash", async () => {
    window.history.replaceState(null, "", "/#instalaci%C3%B3n");
    createRouter(ROUTES);
    host.appendChild(KeepAliveRoute());
    const link = RouterLink({ to: "/#instalación", exactActiveClass: "on" }, "Install") as HTMLAnchorElement;
    host.appendChild(link);
    await wait();
    expect(link.classList.contains("on")).toBe(true);
    await expect(navigate("/#instalación")).resolves.toMatchObject({ success: false, reason: "duplicate" });
    const kept = shown() && host.querySelector("[data-page]");
    await navigate("/#other");
    await navigate("/#instalación");
    await wait();
    expect(host.querySelector("[data-page]")).toBe(kept);
  });

  it("KeepAliveRoute() finds the page it kept", async () => {
    createRouter(ROUTES);
    host.appendChild(KeepAliveRoute());
    await wait();
    await navigate("/café");
    await wait();
    const kept = host.querySelector('[data-page="static"]');
    await navigate("/");
    await wait();
    const before = built;
    window.history.back();
    await wait();
    expect(host.querySelector('[data-page="static"]')).toBe(kept);
    expect(built).toBe(before);
  });

  it("works under a base, and for a route that is removed", async () => {
    const router = createRouter(ROUTES, { base: "/tienda única" });
    host.appendChild(Route());
    await wait();
    await navigate("/café");
    await navigate("/");
    window.history.back();
    await wait();
    expect(route().path).toBe("/café");
    expect(shown()).toBe("static");
    router.removeRoute("/caf%C3%A9");
    router.removeRoute("/café");
    await navigate("/caf%C3%A9?x=1");
    await wait();
    expect(shown()).toBe("catch");
  });

  it("is one page under a trailing wildcard too", async () => {
    window.history.replaceState(null, "", "/docs/caf%C3%A9");
    createRouter([{ path: "/docs/*", component: page("docs") }]);
    host.appendChild(Route());
    await wait();
    await expect(navigate("/docs/café")).resolves.toMatchObject({ success: false, reason: "duplicate" });
    await expect(navigate("/docs/cafe")).resolves.toMatchObject({ success: true });
  });

  it("is the parent of a route that is added to it, however it is written", async () => {
    const router = createRouter(ROUTES);
    host.appendChild(Route());
    router.addRoute({ path: "a", component: page("raw") }, "/niños");
    router.addRoute({ path: "b", component: page("encoded") }, encodeURI("/niños"));
    router.addRoute({ path: "c", component: page("orphan") }, "/ningún/:año");
    for (const [path, name] of [
      ["/niños/a", "raw"],
      ["/niños/b", "encoded"],
    ]) {
      await navigate(path);
      await wait();
      expect(route().matched).toHaveLength(2);
      expect(host.querySelector(`section [data-page="${name}"]`)).not.toBeNull();
    }
    await navigate("/ningún/2026/c");
    expect(route().matched).toHaveLength(1);
    expect(route().params).toEqual({ año: "2026" });
  });

  it("is one route: the last one written has it, in the browser and on the server", async () => {
    const text = { path: "/café", component: page("text") };
    const encoded = { path: "/caf%C3%A9", component: page("encoded") };
    const router = createRouter([{ path: "/", component: page("home") }, encoded, text]);
    host.appendChild(Route());
    for (const [added, name] of [
      [null, "text"],
      [encoded, "encoded"],
      [text, "text"],
    ] as const) {
      if (added) router.addRoute(added);
      for (const path of ["/café", "/caf%C3%A9"]) {
        await navigate("/");
        await navigate(path);
        await wait();
        expect(shown()).toBe(name);
      }
    }
    const server = [encoded, text] as unknown as SSRRouteDef[];
    expect(resolveServerRoute("/caf%C3%A9", server).component).toBe(text.component);
    expect(resolveServerRoute("/caf%C3%A9", [...server].reverse()).component).toBe(encoded.component);
    router.removeRoute("/caf%C3%A9");
    await expect(navigate("/")).resolves.toMatchObject({ success: true });
    await navigate("/café");
    expect(route().matched).toEqual([]);
  });

  it.each([
    ["params.pathMatch", (r: RouteContext) => r.params.pathMatch],
    ["path", (r: RouteContext) => r.path],
    ["hash", (r: RouteContext) => r.hash],
  ])("keeps the page of a `key` made of `%s` on Back", async (_name, key) => {
    createRouter([
      { path: "/", component: page("home") },
      { path: "/docs/*", component: page("docs"), key },
    ]);
    host.appendChild(Route());
    await navigate("/docs/café?x=1#é");
    await wait();
    const before = host.querySelector("[data-page]");
    expect(shown()).toBe("docs");
    await navigate("/docs/café?x=2#é");
    window.history.back();
    await wait(50);
    expect(route().query.x).toBe("1");
    expect(host.querySelector("[data-page]")).toBe(before);
  });

  it("follows a route table that is replaced", async () => {
    const router = createRouter(ROUTES);
    host.appendChild(Route());
    await wait();
    router.updateRoutes([
      { path: "/", component: page("home") },
      { path: "/caf%C3%A9", component: page("new") },
    ]);
    await navigate("/café");
    await wait();
    expect(shown()).toBe("new");
  });

  it.each([
    ["history", "", "/100%25"],
    ["history", "/app", "/app/100%25"],
    ["hash", "", "#/100%25"],
  ] as const)("writes a `%%` of its own as an escape: %s mode, base %j", async (mode, base, url) => {
    window.history.replaceState(null, "", `${base}/`);
    const routes: RouteDef[] = [
      { path: "/", component: page("home") },
      { path: "/100%", component: page("target"), name: "all" },
      { path: "/p/:id", component: page("param") },
    ];
    const at = () => (mode === "hash" ? window.location.hash : window.location.pathname);
    createRouter(routes, { mode, base });
    host.appendChild(Route());
    const link = host.appendChild(RouterLink({ to: { name: "all" } }));
    expect(link.getAttribute("href")).toBe(url);
    for (const to of ["/100%", "/100%25", { name: "all" }]) {
      await navigate("/");
      await navigate(to);
      await wait();
      expect([at(), shown()]).toEqual([url, "target"]);
    }
    expect(link.classList.contains("active") || link.getAttribute("aria-current")).toBeTruthy();
    // The escapes that are there stay as they are, and so does the query.
    await navigate("/p/50%-%2F%c3%a9?q=5%25");
    expect(at()).toBe(url.replace("100%25", mode === "hash" ? "p/50%25-%2F%c3%a9?q=5%25" : "p/50%25-%2F%c3%a9"));
    expect(route().params.id).toBe("50%-/é");
    // As a reload finds it.
    await navigate("/100%");
    destroyRouter();
    createRouter(routes, { mode, base });
    await wait();
    expect(route().path).toBe("/100%");
  });

  it.each([
    ["/users/:id", "/users/:id", "user", { id: ":id" }],
    ["/files/*", "/files/*", "files", { pathMatch: "/*" }],
    ["/docs/:path*", "/docs/:path*", "docs", { path: ":path*" }],
    // Literal text, in a table with routes that would take it as a param.
    ["/a:b", "/a:b", "colon", {}],
    ["/a*b", "/a*b", "star", {}],
    ["/a*b/7", "/a*b/:id", "star id", { id: "7" }],
    ["/a:c", "/:slug", "catch", { slug: "a:c" }],
  ])("reads the address %s with the route %s", async (address, path, name, params) => {
    const routes: RouteDef[] = [
      { path: "/:slug", component: page("catch") },
      { path: "/:slug/:id", component: page("catch 2") },
      { path: "/users/:id", component: page("user") },
      { path: "/files/*", component: page("files") },
      { path: "/docs/:path*", component: page("docs") },
      { path: "/a:b", component: page("colon") },
      { path: "/a*b", component: page("star") },
      { path: "/a*b/:id", component: page("star id") },
    ];
    createRouter(routes);
    host.appendChild(Route());
    await navigate(address);
    await wait();
    expect(shown()).toBe(name);
    expect(route().matched.map((record) => record.path)).toEqual([path]);
    expect({ ...route().params }).toEqual(params);
    const server = resolveServerRoute(address, routes as SSRRouteDef[]);
    expect(server.component?.().dataset.page).toBe(name);
    expect({ ...server.route.params }).toEqual(params);
  });

  it.each(["/notes[1]", "/100%", "/a%b[é]"])("finds %s as a server's redirect writes it", async (path) => {
    const routes: RouteDef[] = [
      { path: "/", component: page("home") },
      { path: "/old", redirect: path },
      { path, component: page("target") },
    ];
    const { location } = await renderRoute(routes, "/old");
    expect(location).not.toBe(path);
    expect((await renderRoute(routes, location as string)).status).toBe(200);
    createRouter(routes);
    host.appendChild(Route());
    await navigate(location as string);
    await wait();
    expect(shown()).toBe("target");
    await expect(navigate(path)).resolves.toMatchObject({ reason: "duplicate" });
  });

  it.each(["/caf%C3%A9/%5Bx%5D/", "/caf%C3%A9/100%", "/café/é/%C3%A9", "/caf%C3%A9", "/caf%C3%A9/", "/caf%C3%A9//a"])(
    "gives `pathMatch` as %s has it, in the browser and on the server",
    async (path) => {
      const routes: RouteDef[] = [{ path: "/café/*", component: page("docs") }];
      const expected = path.replace(/^\/caf[^/]+/, "");
      createRouter(routes);
      await navigate(path);
      expect(route().params.pathMatch).toBe(expected);
      const options = { trailingSlash: "strict" } as const;
      const server = resolveServerRoute(path, routes as unknown as SSRRouteDef[], options);
      expect(server.route.params.pathMatch).toBe(expected);
    },
  );

  it.each([
    ["/área", "/área", "/%C3%A1rea"],
    ["/área/:id", "/área/%C3%A9", "/%C3%A1rea/%C3%A9"],
    ["/:lang/área", "/es/área", "/es/%C3%A1rea"],
    ["/área/:id?/más", "/área/más", "/%C3%A1rea/m%C3%A1s"],
    ["/:lang?/área", "/es/área", "/es/%C3%A1rea"],
    ["/:rest*/área/:id", "/a/%C3%A9/área/1", "/a/%C3%A9/%C3%A1rea/1"],
    ["/*/área", "/a/b/área", "/a/b/%C3%A1rea"],
    ["/área/*", "/área/%C3%A9", "/%C3%A1rea/%C3%A9"],
    ["/%C3%A1rea", "/%C3%A1rea", "/área"],
    ["/a[b]", "/a[b]", "/a%5Bb%5D"],
    ["/:any", "/%C3%A1rea", "/%C3%A1rea"],
  ])("tells a guard of %s the path %s for %s", async (path, expected, opened) => {
    window.history.replaceState(null, "", opened);
    const routes: RouteDef[] = [{ path, component: page("private") }];
    const router = createRouter(routes);
    const seen: string[] = [];
    router.beforeEach((to, _from, next) => {
      seen.push(to.path);
      next(false);
    });
    host.appendChild(Route());
    await wait();
    // jsdom's address is encoded; one the application writes may not be.
    await navigate(opened);
    expect(new Set(seen)).toEqual(new Set([expected, ...(opened === "/área" ? ["/%C3%A1rea"] : [])]));
    expect(shown()).toBeUndefined();
    expect(resolveServerRoute(opened, routes as unknown as SSRRouteDef[]).route.path).toBe(expected);
  });

  it.each([
    ["an alias for its other spelling", [{ path: "/café", alias: "/caf%C3%A9", component: page("cafe") }]],
    [
      "a redirect from its other spelling",
      [
        { path: "/café", component: page("cafe") },
        { path: "/caf%C3%A9", redirect: "/café" },
      ],
    ],
    [
      "a redirect from its other spelling before it",
      [
        { path: "/caf%C3%A9", redirect: "/café" },
        { path: "/café", component: page("cafe") },
      ],
    ],
    [
      "a redirect with an alias for it",
      [
        { path: "/café", component: page("cafe") },
        { path: "/old", alias: "/caf%C3%A9", redirect: "/café?from=old#top" },
      ],
    ],
  ] as [string, RouteDef[]][])("keeps a page that has %s", async (_what, routes) => {
    const router = createRouter([{ path: "/", component: page("home") }, ...routes]);
    host.appendChild(Route());
    for (const opened of ["/café", "/caf%C3%A9"]) {
      await navigate("/");
      await expect(router.push(opened)).resolves.toMatchObject({ success: true });
      expect(route().path).toBe("/café");
      await wait();
      expect(shown()).toBe("cafe");
      const server = resolveServerRoute(opened, routes as unknown as SSRRouteDef[]);
      expect([server.route.path, server.component]).toEqual(["/café", expect.any(Function)]);
    }
  });

  it("a redirect to the page may have a trailing slash that does not count", async () => {
    const routes: RouteDef[] = [
      { path: "/café", component: page("cafe") },
      { path: "/caf%C3%A9", redirect: "/café/" },
    ];
    createRouter(routes, { trailingSlash: "ignore" });
    await navigate("/caf%C3%A9/");
    expect(route().matched).toEqual([routes[0]]);
    const options = { trailingSlash: "ignore" } as const;
    expect(resolveServerRoute("/café", routes as unknown as SSRRouteDef[], options).component).not.toBeNull();
  });

  it("a redirect from the other spelling may be a function, to pass the params on", async () => {
    const routes: RouteDef[] = [
      { path: "/café/:id", component: page("cafe") },
      { path: "/caf%C3%A9/:id", redirect: (to) => `/café/${to.params.id}` },
    ];
    createRouter(routes);
    for (const opened of ["/café/42", "/caf%C3%A9/43"]) {
      await expect(navigate(opened)).resolves.toMatchObject({ success: true });
      expect(route().matched).toEqual([routes[0]]);
      expect((await renderRoute(routes, opened)).status).toBe(200);
    }
  });

  it("asks a `key` about the path as a guard sees it", async () => {
    const key = (to: { path: string }) => (to.path.startsWith("/área/") ? "area" : to.path);
    createRouter([{ path: "/área/:id", component: page("area"), key }]);
    host.appendChild(Route());
    await navigate("/área/1");
    await wait();
    const before = host.querySelector("[data-page]");
    await navigate("/%C3%A1rea/2");
    await wait();
    expect(host.querySelector("[data-page]")).toBe(before);
  });

  it.each(["caf%e9", "%E0%A4%A", "100% %c3%a9"])("gives a param with %s the same value on Back", async (written) => {
    createRouter([
      { path: "/", component: page("home") },
      { path: "/café/:s", component: page("cafe") },
    ]);
    await navigate(`/café/${written}`);
    const { s } = route().params;
    await navigate(`/caf%C3%A9/${written}`);
    expect(route().params.s).toBe(s);
    const server = resolveServerRoute(`/caf%C3%A9/${written}`, [{ path: "/café/:s" }] as unknown as SSRRouteDef[]);
    expect(server.route.params.s).toBe(s);
  });

  it("does not take two values for one because one looks like the other encoded", async () => {
    createRouter([{ path: "/p/:id", component: page("p"), key: (to) => to.params.id }]);
    host.appendChild(Route());
    await navigate("/p/50%25");
    await wait();
    const before = host.querySelector("[data-page]");
    await navigate("/p/50%2525");
    await wait();
    expect(route().params.id).toBe("50%25");
    expect(host.querySelector("[data-page]")).not.toBe(before);
  });

  it.each(["after it", "before it", "later"])(
    "a redirect from the other spelling, declared %s, is removed without its page",
    async (order) => {
      const cafe: RouteDef = {
        path: "/café",
        component: page("cafe"),
        children: [{ path: "x", component: page("x") }],
      };
      const old: RouteDef = { path: "/caf%C3%A9", name: "old", redirect: "/café" };
      const router = createRouter(order === "before it" ? [old, cafe] : order === "later" ? [cafe] : [cafe, old]);
      if (order === "later") router.addRoute(old);
      expect(hasRoute("old")).toBe(true);
      await navigate("/caf%C3%A9/x");
      expect(route().matched[1]?.path).toBe("x");
      router.removeRoute("/caf%C3%A9");
      expect(hasRoute("old")).toBe(false);
      await navigate("/café");
      expect(route().matched[0]?.path).toBe("/café");
      // Now it is a way to write the path of the page.
      router.removeRoute("/caf%C3%A9");
      await navigate("/");
      await navigate("/café");
      expect(route().matched).toEqual([]);
    },
  );

  it("a page takes the place of such a redirect, and goes with it", async () => {
    const router = createRouter([
      { path: "/café", component: page("a") },
      { path: "/caf%C3%A9", redirect: "/café" },
    ]);
    router.addRoute({ path: "/caf%C3%A9", component: page("b") });
    host.appendChild(Route());
    await navigate("/café");
    await wait();
    expect(shown()).toBe("b");
    router.removeRoute("/caf%C3%A9");
    for (const path of ["/café", "/caf%C3%A9"]) {
      await expect(navigate(path)).resolves.toMatchObject({ success: path === "/café" });
      expect(route().matched).toEqual([]);
    }
  });

  it("a page that is removed by an alias leaves no redirect to itself", async () => {
    const router = createRouter([
      { path: "/caf%C3%A9", redirect: "/café" },
      { path: "/café", alias: "/menu", component: page("a") },
    ]);
    router.addRoute({ path: "p", component: page("p") }, "/caf%C3%A9");
    await navigate("/café/p");
    expect(route().matched).toHaveLength(2);
    router.removeRoute("/menu");
    await expect(navigate("/café")).resolves.toMatchObject({ success: true });
    expect(route().matched).toEqual([]);
  });

  it("a redirect that leads elsewhere takes the place of the page, however its path is written", async () => {
    const routes: RouteDef[] = [
      { path: "/café", component: page("cafe") },
      { path: "/caf%C3%A9", redirect: "/new" },
      { path: "/new", component: page("new") },
    ];
    createRouter(routes);
    for (const opened of ["/café", "/caf%C3%A9"]) {
      await navigate(opened);
      expect(route().path).toBe("/new");
      expect((await renderRoute(routes, opened)).location).toBe("/new");
    }
  });

  it("does not take an escape that is not needed for the character", async () => {
    createRouter([{ path: "/admin-panel", component: page("admin") }]);
    for (const path of ["/%61dmin-panel", "/admin%2Dpanel"]) {
      await navigate(path);
      expect(route().matched).toEqual([]);
    }
  });

  it("leaves what is encoded or plain as it is", () => {
    expect(encodePath("/a-b_c.d~e/f:g@h/%2F?")).toBe("/a-b_c.d~e/f:g@h/%2F?");
    expect(encodePath("/%c3%a9")).toBe("/%C3%A9");
    expect(encodePath("/100%/%2525%zz")).toBe("/100%25/%2525%25zz");
    expect(encodePath(encodePath("/100% é"))).toBe("/100%25%20%C3%A9");
    expect(encodePath("/\ud800")).toBe("/\ud800");
    expect(encodePath("/😀 x")).toBe("/%F0%9F%98%80%20x");
    expect(encodeRoutePath("/é/:año/*")).toBe("/%C3%A9/:año/*");
  });
});

it("a page written with `redirect: undefined` is a page, on the server and in the browser", async () => {
  const table = [
    { path: "/café", component: page("static"), redirect: undefined },
    { path: "/caf%C3%A9", redirect: "/café" },
  ] as never;
  expect(resolveServerRoute("/caf%C3%A9", table)).toMatchObject({ route: { path: "/café" }, redirect: undefined });
  expect(resolveServerRoute("/caf%C3%A9", table).component).not.toBeNull();
  const host = document.createElement("div");
  for (const outlet of [Route, KeepAliveRoute]) {
    const router = createMemoryRouter(table, "/caf%C3%A9").router;
    host.replaceChildren(outlet());
    await wait();
    expect(router.currentRoute.path).toBe("/café");
    expect(host.querySelector<HTMLElement>("[data-page]")?.dataset.page).toBe("static");
    destroyRouter();
  }
});

describe("a redirect to the address it is at", () => {
  const bridge = { path: "/caf%C3%A9", redirect: "/café" };
  const visit = async (to: string) => {
    const { success } = await navigate(to);
    return [
      success,
      route().path,
      route()
        .matched.map(({ path }) => path)
        .join(),
    ];
  };

  it.each([
    ["/:slug", "/café"],
    ["*", "/café"],
  ])("leaves the page to a pattern: %s", async (path, at) => {
    const table = [{ path, component: page("pattern") }, bridge];
    for (const routes of [table, [...table].reverse()]) {
      createRouter(routes);
      expect((await visit("/café"))[2]).toBe(path);
      await navigate("/elsewhere");
      const [success, , matched] = await visit("/caf%C3%A9");
      expect([success, matched]).toEqual([true, path]);
      for (const address of ["/café", "/caf%C3%A9"]) {
        const { component, redirect } = resolveServerRoute(address, routes as never);
        expect([component === null, redirect]).toEqual([false, undefined]);
      }
      expect(decodeURI(route().path)).toBe(at);
      destroyRouter();
    }
  });

  it.each(["café", "café?a=1", "/café/"])("leaves the page to its record if it is written %j", async (redirect) => {
    const table = [
      { path: "/café", component: page("static") },
      { ...bridge, redirect },
    ];
    createRouter(table, { trailingSlash: "ignore" });
    for (const address of ["/café", "/caf%C3%A9"]) {
      await navigate("/elsewhere");
      expect(await visit(address)).toEqual([true, "/café", "/café"]);
      expect(resolveServerRoute(address, table as never, { trailingSlash: "ignore" }).component).not.toBeNull();
    }
  });

  it("is nothing by itself, and goes when it is removed", async () => {
    const router = createRouter([
      { ...bridge, name: "b" },
      { path: "/x", component: page("x") },
    ]);
    expect((await visit("/café"))[2]).toBe("");
    expect(hasRoute("b")).toBe(true);
    router.removeRoute(bridge.path);
    expect(hasRoute("b")).toBe(false);
  });

  it("does not take the address from a redirect to somewhere else", async () => {
    createRouter([{ path: "/x", component: page("x") }, { path: "/café", redirect: "/x" }, bridge]);
    expect(await visit("/caf%C3%A9")).toEqual([true, "/x", "/x"]);
  });

  it("is a loop if it is written like the address", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    createRouter([
      { path: "*", component: page("pattern") },
      { path: "/x", redirect: "/x" },
    ]);
    await expect(navigate("/x")).resolves.toMatchObject({ success: false, reason: "redirect-loop" });
    vi.restoreAllMocks();
  });

  it("is what the table has if it is a function that comes after a redirect, or after its own path", async () => {
    const x = { path: "/x", component: page("x") };
    const redirect = () => "/x";
    createRouter([x, { path: "/café", redirect: "/nowhere" }, { path: "/caf%C3%A9", redirect }]);
    expect(await visit("/café")).toEqual([true, "/x", "/x"]);
    createRouter([x, { path: "/old", component: page("old") }, { path: "/old", redirect }]);
    expect(await visit("/old")).toEqual([true, "/x", "/x"]);
  });

  it("is told if it is a function, which could lead to somewhere else", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const redirect = () => "/x";
    createRouter([
      { path: "/x", component: page("x") },
      { path: "/other", redirect },
      { path: "/café", component: page("static") },
      bridge,
    ]);
    expect(warn).not.toHaveBeenCalled();
    createRouter([
      { path: "/café", component: page("static") },
      { path: "/caf%C3%A9", redirect },
    ]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/"\/caf%C3%A9" is ignored.*"\/café"/));
    warn.mockRestore();
  });
});

it("a colon inside a segment is literal text in a URL that is built, as in matching", async () => {
  createRouter([
    { path: "/a:b", name: "literal", component: page("literal") },
    { path: "/a:b/:b", name: "both", component: page("both") },
  ]);
  expect(buildURL({ name: "literal", params: { b: "1" } })).toBe("/a:b");
  expect(buildURL({ name: "both", params: { b: "1" } })).toBe("/a:b/1");
  expect(buildURL({ path: ":b/c", params: { b: "1" } })).toBe("1/c");
  await navigate({ name: "literal", params: { b: "1" } });
  expect(route()).toMatchObject({ path: "/a:b", matched: [{ name: "literal" }] });
  destroyRouter();
});

describe.each(["with", "without"])("an address written without the slash in front, routes %s it", (slash) => {
  const at = (path: string) => (slash === "with" ? `/${path}` : path);
  const table = [
    { path: "/", component: page("home") },
    { path: at("about"), name: "about", component: page("about") },
    { path: at("go"), redirect: "about?q=1#h" },
    { path: at("guarded"), component: page("guarded"), beforeEnter: () => "about" },
    { path: at("users/:id"), component: page("user") },
    { path: "*", component: page("none") },
  ] as RouteDef[];
  let host: HTMLElement;
  const shown = () => host.querySelector<HTMLElement>("[data-page]")?.dataset.page;

  beforeEach(() => {
    window.history.replaceState(null, "", "/users/7");
    host = document.body.appendChild(document.createElement("div"));
  });
  afterEach(() => {
    destroyRouter();
    host.remove();
    window.history.replaceState(null, "", "/");
  });

  it.each([
    ["about", "about", "/about"],
    ["go", "about", "/about?q=1#h"],
    ["guarded", "about", "/about"],
    ["users/8?q=1", "user", "/users/8?q=1"],
    ["nothing", "none", "/nothing"],
  ])("navigate(%j) and a link to it", async (to, name, address) => {
    for (const base of ["", "/app"]) {
      window.history.replaceState(null, "", `${base}/users/7`);
      createRouter(table, { base });
      host.replaceChildren(Route());
      await navigate(to);
      await vi.waitFor(() => expect(shown()).toBe(name));
      const { pathname, search, hash } = window.location;
      expect(pathname + search + hash).toBe(base + address);
      expect(route().path).toBe(address.replace(/[?#].*/, ""));
      const link = RouterLink({ to, class: "a", activeClass: "is-active" }, "x");
      expect(link.getAttribute("href")).toBe(`${base}/${to}`);
      expect(link.className.includes("is-active")).toBe(!["go", "guarded"].includes(to));
      dispose(link);
    }
  });

  it("the address the router is opened with", async () => {
    window.history.replaceState(null, "", "/#about");
    createRouter(table, { mode: "hash" });
    host.replaceChildren(Route());
    await vi.waitFor(() => expect(shown()).toBe("about"));
    expect(RouterLink({ to: "about" }, "x").getAttribute("href")).toBe("#/about");
    createMemoryRouter(table, "about");
    host.replaceChildren(Route());
    await vi.waitFor(() => expect(shown()).toBe("about"));
    expect(resolveServerRoute("about", table as never).route.path).toBe("/about");
    await expect(renderRoute(table, "about")).resolves.toMatchObject({ status: 200 });
    await expect(renderRoute(table, "go")).resolves.toMatchObject({ status: 302 });
  });
});

describe.each(["ignore", "strict"] as const)(
  "a redirect at the address of a page (trailingSlash: %s)",
  (trailingSlash) => {
    const about = page("about");
    let host: HTMLElement;
    beforeEach(() => {
      host = document.body.appendChild(document.createElement("div"));
    });
    afterEach(() => {
      destroyRouter();
      host.remove();
      vi.restoreAllMocks();
    });
    // `onServer`: not with a redirect that is a function, which its resolver does not take.
    const both = async (table: RouteDef[], address: string, onServer = true) => {
      window.history.replaceState(null, "", "/");
      createRouter([{ path: "/", component: page("home") }, ...table], { trailingSlash });
      host.replaceChildren(Route());
      const { success } = await navigate(address);
      await wait();
      const { route: found, component } = resolveServerRoute(address, (onServer ? table : []) as never, {
        trailingSlash,
      });
      const browser = success ? [route().path, host.querySelector<HTMLElement>("[data-page]")?.dataset.page] : null;
      return { browser, server: component ? [found.path, (component() as HTMLElement).dataset.page] : null };
    };

    it.each<[string, RouteDef[]]>([
      [
        "after the page",
        [
          { path: "/about", component: about },
          { path: "/about/", redirect: "/about" },
        ],
      ],
      [
        "before the page",
        [
          { path: "/about/", redirect: "/about" },
          { path: "/about", component: about },
        ],
      ],
      [
        "without slashes",
        [
          { path: "about", component: about },
          { path: "about/", redirect: "about" },
        ],
      ],
      [
        "with a query",
        [
          { path: "/about", component: about },
          { path: "/about/", redirect: "/about?from=old" },
        ],
      ],
      [
        "as an alias",
        [
          { path: "/about", component: about },
          { path: "/old", alias: "/about/", redirect: "/about" },
        ],
      ],
    ])("only writes it with a slash: %s", async (_name, table) => {
      for (const address of ["/about", "/about/"]) {
        const { browser, server } = await both(table, address);
        expect(browser).toEqual(["/about", "about"]);
        expect(server).toEqual(["/about", "about"]);
      }
    });

    it("is a function, which only a slash tells from the page", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const table = [
        { path: "/about", component: about },
        { path: "/about/", redirect: () => "/about" },
      ];
      for (const address of ["/about", "/about/"]) {
        expect((await both(table, address, false)).browser).toEqual(["/about", "about"]);
      }
      expect(warn.mock.calls.flat().some((text) => String(text).includes("is ignored"))).toBe(
        trailingSlash === "ignore",
      );
    });

    it.each(["", "/"])("is the index route %j of a layout, and leads on", async (path) => {
      for (const redirect of ["/a/b", () => "/a/b"]) {
        const table = [
          {
            path: "/a",
            component: layout,
            children: [
              { path, redirect },
              { path: "b", component: about },
            ],
          },
        ];
        expect((await both(table as RouteDef[], "/a", false)).browser).toEqual(["/a/b", "about"]);
      }
    });

    it("is removed with the page, or alone", () => {
      const table = [
        { path: "/about", name: "page", component: about },
        { path: "/about/", name: "bridge", redirect: "/about" },
      ];
      const router = createRouter(table, { trailingSlash });
      router.removeRoute("/about/");
      expect([hasRoute("page"), hasRoute("bridge")]).toEqual([trailingSlash === "strict", false]);
      router.updateRoutes(table);
      router.removeRoute("/about");
      expect([hasRoute("page"), hasRoute("bridge")]).toEqual([false, trailingSlash === "strict"]);
    });

    it("is a loop when it leads to itself as it is written", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const own = trailingSlash === "strict" ? "/own/" : "/own";
      const table: RouteDef[] = [
        { path: "/loop", redirect: "/loop" },
        { path: own, redirect: own },
        { path: "/a", component: layout, children: [{ path: "", redirect: "/a" }] },
      ];
      createRouter(table, { trailingSlash });
      for (const to of ["/loop", own, "/a"]) {
        expect(await navigate(to)).toMatchObject({ success: false, reason: "redirect-loop" });
      }
    });

    it("takes the place of the page if it is a function written the same way", async () => {
      for (const path of ["/about", "/about/"]) {
        const table = [
          { path, component: about },
          { path, redirect: () => "/" },
        ];
        expect((await both(table, path, false)).browser).toEqual(["/", "home"]);
      }
    });
  },
);

// A browser reads `\` as `/`, skips tabs and newlines, and drops spaces in front.
describe.each(["history", "hash"] as const)(
  "a target that starts with what a browser takes for a slash (%s mode)",
  (mode) => {
    const table = [
      { path: "/", component: page("home") },
      { path: "/evil.com", component: page("local") },
      { path: "*", component: page("none") },
    ];
    it.each(["", "/app"])("never leads to another site (base %j)", async (base) => {
      for (const start of ["\\", "\t/", "\n\\", " \\", "\t\\", "\u0001/", " ", "\t"]) {
        window.history.replaceState(null, "", `${base}/`);
        const router = createRouter(table, { mode, base });
        const to = `${start}evil.com`;
        const link = RouterLink({ to }, "x") as HTMLAnchorElement;
        const inside = `${mode === "hash" ? "/#" : base}/evil.com`;
        expect(new URL(link.getAttribute("href") ?? "", "http://localhost:3000/deep/page").href).toBe(
          mode === "hash" ? "http://localhost:3000/deep/page#/evil.com" : `http://localhost:3000${inside}`,
        );
        expect(await navigate(to)).toMatchObject({ success: true, route: { path: "/evil.com" } });
        expect(window.location.origin).toBe("http://localhost:3000");
        expect(window.location.href).toContain("/evil.com");
        expect(link.classList.contains("exact-active") || link.getAttribute("aria-current") === "page").toBe(true);
        expect(resolveServerRoute(to, table as never).route.path).toBe("/evil.com");
        expect(await renderRoute(table, to)).toMatchObject({ status: 200, route: { path: "/evil.com" } });
        dispose(link);
        router.destroy();
        destroyRouter();
      }
    });

    it.each([
      "//evil.com",
      "\\\\evil.com",
      "/\\evil.com",
      "\\/evil.com",
      "/\t/evil.com",
      " //evil.com",
      "\\\t\\evil.com",
    ])("is refused where it names one: %j", async (to) => {
      window.history.replaceState(null, "", "/");
      createRouter(table, { mode });
      expect(RouterLink({ to }, "x").getAttribute("href")).toBe("#");
      expect(await navigate(to)).toMatchObject({ success: false, reason: "unsafe-target" });
    });
  },
);

describe("an address with several slashes in a row", () => {
  const table = [
    { path: "/docs/intro", component: page("intro") },
    { path: "/docs/:id", component: page("doc") },
    { path: "/proxy/:url*", component: page("proxy") },
    { path: "/any/*", component: page("any") },
    { path: "*", component: page("none") },
  ];
  afterEach(() => destroyRouter());

  it.each([
    ["/docs//intro", "/docs/intro", {}],
    ["//docs///intro", "/docs/intro", {}],
    ["/docs//7", "/docs/7", { id: "7" }],
    ["/proxy/https%3A//host/x", "/proxy/https%3A//host/x", { url: "https://host/x" }],
    ["//proxy/a//b", "/proxy/a//b", { url: "a//b" }],
    ["/any/a//b", "/any/a//b", { pathMatch: "/a//b" }],
  ])("%s is %s, in the browser and on the server", async (address, path, params) => {
    window.history.replaceState(null, "", `http://localhost:3000${address}`);
    for (const routes of [table, table.slice(0, -1)]) {
      const router = createRouter(routes);
      const guard = vi.fn((_to: unknown, _from: unknown, next: () => void) => next());
      router.beforeEach(guard);
      await wait();
      expect(route()).toMatchObject({ path, params });
      // The reader's address, as they have it.
      expect(window.location.pathname).toBe(address);
      expect(resolveServerRoute(address, routes as never).route).toMatchObject({ path, params });
      expect(RouterLink({ to: address.replace(/^\/+/, "/") }, "x").getAttribute("aria-current")).toBe("page");
      destroyRouter();
    }
  });

  it("has a host in none of them, for a request and in a fragment", async () => {
    window.history.replaceState(null, "", "/#//docs/intro");
    createRouter(table, { mode: "hash" });
    await wait();
    expect(route().path).toBe("/docs/intro");
    // A target is refused, as ever.
    expect(await navigate("//docs/intro")).toMatchObject({ success: false, reason: "unsafe-target" });
  });

  it.each([
    // Two addresses for a param that takes several segments, and for a wildcard.
    ["/proxy/a/b", "/proxy/a//b", null],
    ["/proxy/a//b", "/proxy/a/b", null],
    ["/proxy/a//b", "/proxy/a//b", "page"],
    ["/any/a/b", "/any/a//b", null],
    ["/any/a//b", "/any/a//b", "page"],
    // One for the others.
    ["/docs/7", "/docs//7", "page"],
    ["/docs//7", "/docs/7", "page"],
    ["/docs/intro", "/docs//intro", "page"],
  ])("at %s, whether a link to %s is one to the current page: %s", async (address, to, current) => {
    const router = createRouter(table, { mode: "memory" });
    const link = RouterLink({ to, activeClass: "on", exactActiveClass: "here" }, "x");
    await navigate(address);
    const seen = () => [link.getAttribute("aria-current"), link.className];
    expect(seen()).toEqual([current, current ? "on here" : ""]);
    // As a click on it sees it.
    expect((await navigate(to)).success).toBe(current === null);
    expect(seen()).toEqual(["page", "on here"]);
    // The link follows the table: without the page, `*` has the address as it is.
    router.updateRoutes([{ path: "*", component: page("none") }]);
    await navigate("/");
    await navigate(to);
    expect(seen()).toEqual(["page", "on here"]);
  });

  it("is below another one with the same slashes only", async () => {
    createRouter(table, { mode: "memory" });
    await navigate("/proxy/a//b/c");
    const classOf = (to: string) => RouterLink({ to, activeClass: "on" }, "x").className;
    expect(["/proxy/a//b", "/proxy/a/b", "/proxy/a", "/proxy//a"].map(classOf)).toEqual(["on", "", "on", ""]);
  });

  it("is the page that has no other where it leads to none", async () => {
    createRouter(table, { mode: "memory" });
    await navigate("/x//y");
    expect(route()).toMatchObject({ path: "/x//y", params: { pathMatch: "/x//y" } });
    expect(resolveServerRoute("/x//y", table as never).route.path).toBe("/x//y");
    expect(resolveServerRoute("/x//y", []).route.path).toBe("/x/y");
    createRouter([]);
    await navigate("/x//y");
    expect(route().path).toBe("/x/y");
  });
});

describe("a request whose path is another way to write that of a page", () => {
  const table = [
    { path: "/", component: page("home") },
    { path: "/admin", component: page("admin") },
    { path: "/café/:id", component: page("café") },
    { path: "/old", redirect: "/x/../admin" },
    { path: "/proxy/:url*", component: page("proxy") },
    { path: "/locked", component: page("locked"), beforeEnter: () => false },
    { path: "/gone", component: page("gone"), status: 404 },
    { path: "*", component: page("none") },
  ];

  // What is in front of the application has not seen `/admin` in it.
  it.each([
    ["/x/../admin?a=1&b=2#c", "/admin?a=1&b=2#c"],
    ["/x/%2e%2E/admin", "/admin"],
    ["/x\\..\\admin", "/admin"],
    ["/\\admin", "/admin"],
    ["/./admin", "/admin"],
    ["//admin", "/admin"],
    ["//admin//", "/admin/"],
    ["/caf%C3%A9//7", "/caf%C3%A9/7"],
    ["/admin/..", "/"],
  ])("%s is answered with a redirect to %s", async (url, location) => {
    for (const [base, trailingSlash] of [
      ["", "ignore"],
      ["/app", "strict"],
    ] as const) {
      const routes = trailingSlash === "strict" ? [...table, { path: "/admin/", component: page("admin") }] : table;
      const expected = trailingSlash === "strict" ? location : location.replace(/(.)\/$/, "$1");
      expect(await renderRoute(routes, url, { router: { base, trailingSlash } })).toMatchObject({
        status: 308,
        location: base + expected,
        redirectBy: "address",
        html: "",
      });
    }
  });

  it("but not with several slashes at the end, where one is an address of its own", async () => {
    const routes = [...table, { path: "/admin/", component: page("admin/") }];
    for (const base of ["", "/app"]) {
      for (const [url, location] of [
        ["/admin/", null],
        ["/admin//", "/admin/"],
        ["/admin///", "/admin/"],
        ["/proxy/a//", null],
      ]) {
        const { status, location: to } = await renderRoute(routes, base + url, { router: { base } });
        expect([status, to]).toEqual(location ? [308, base + location] : [200, null]);
      }
    }
  });

  it.each([
    ["/admin", 200],
    ["/admin/", 200],
    ["/admin//", 200],
    ["/admin?next=/x/../y//z", 200],
    ["/caf%C3%A9/7", 200],
    ["/café/7", 200],
    ["/proxy/https%3A//host/x", 200],
    ["/proxy//a//b", 200],
    ["/x//y", 404],
    ["/x/../y", 404],
    ["/x/../locked", 403],
    ["/x/../old", 302],
    ["/x/../gone", 404],
  ])("%s is answered with %i", async (url, status) => {
    const result = await renderRoute(table, url, { router: { trailingSlash: "ignore" } });
    expect([result.status, result.location]).toEqual([status, status === 302 ? "/admin" : null]);
  });

  it("has one address with a base too, and no redirect leads to itself", async () => {
    const paths = [
      "/proxy/https%3A//host",
      "/proxy//a//b/",
      "/caf%C3%A9//7",
      "//admin",
      "/x/../proxy/a//b",
      "/%5Cx/..//proxy/a%5C//b",
    ];
    for (const base of ["", "/app", "/a/b/", "/café", "/caf%C3%A9"])
      for (const trailingSlash of ["ignore", "strict"] as const)
        for (const path of paths) {
          const start = encodeURI(decodeURI(base)).replace(/\/$/, "");
          const ask = (url: string) => renderRoute(table, url, { router: { base, trailingSlash } });
          const first = await ask(start + path);
          const isPlain = path.startsWith("/proxy/");
          expect([start + path, first.status]).toEqual([start + path, isPlain ? 200 : 308]);
          if (isPlain) continue;
          expect(first.location?.startsWith(`${start}/`)).toBe(true);
          expect([first.location, (await ask(first.location as string)).status]).toEqual([first.location, 200]);
        }
  });

  it("has its base read as the rest of it", async () => {
    const routes = [...table, { path: "/docs", component: page("docs") }];
    const catchAll = [
      { path: "/docs", component: page("docs") },
      { path: "/:rest*", component: page("rest") },
    ];
    for (const [url, base] of [
      ["/x/../app/docs", "/app"],
      ["//app/docs", "/app"],
      ["/app//docs", "/app"],
      ["/app\\docs", "/app"],
      ["/app/x/../docs", "/app"],
      ["//a//b///docs", "/a/b"],
      ["/caf%C3%A9//docs", "/café"],
      ["/x/..//café/docs", "/caf%C3%A9"],
    ])
      for (const list of [routes, catchAll]) {
        const location = `${encodeURI(decodeURI(base))}/docs`;
        const result = await renderRoute(list, url, { router: { base } });
        expect([url, result.status, result.location]).toEqual([url, 308, location]);
        expect(await renderRoute(list, location, { router: { base } })).toMatchObject({ status: 200 });
      }
    // `/application` is not under `/app`.
    expect(await renderRoute(catchAll, "/application//docs", { router: { base: "/app" } })).toMatchObject({
      status: 200,
      route: { path: "/application//docs" },
    });
    window.history.replaceState(null, "", "http://localhost:3000//app//docs");
    createRouter(routes, { base: "/app" });
    await wait();
    expect(route().path).toBe("/docs");
    destroyRouter();
  });

  it("is answered with a redirect for a page that takes all others too", async () => {
    const nested = [
      { path: "/docs", component: page("docs"), children: [{ path: "*", status: 200, component: page("cms") }] },
    ];
    const top = [{ path: "*", status: 200, component: page("cms") }];
    for (const routes of [nested, top])
      for (const url of ["/x/../docs/private", "//docs/private", "/x/..\\docs/private"])
        expect(await renderRoute(routes, url)).toMatchObject({ status: 308, location: "/docs/private", html: "" });
    expect(await renderRoute(nested, "/docs/private")).toMatchObject({ status: 200 });
    expect(await renderRoute(top, "/docs//private")).toMatchObject({ status: 200, route: { path: "/docs//private" } });
  });

  it("is answered with 404 when there is no page at all", async () => {
    for (const url of ["/x//y", "/x/../y"])
      expect(await renderRoute(table.slice(0, -1), url)).toMatchObject({ status: 404, location: null });
  });

  it("is none of `resolveServerRoute()`, but for a redirect of the table", () => {
    for (const url of ["/x/../admin", "/x\\..\\admin", "/%2e/admin", "/\\admin"])
      expect(resolveServerRoute(url, table as never).route).toMatchObject({ path: url, params: { pathMatch: url } });
    expect(resolveServerRoute("/old", table as never).route.path).toBe("/admin");
    expect(resolveServerRoute("admin", table as never).route.path).toBe("/admin");
  });
});

describe.each(["history", "hash", "memory"] as const)("a target with dot segments (%s mode)", (mode) => {
  afterEach(() => destroyRouter());

  it.each([
    ["./docs", "/docs"],
    ["../docs", "/docs"],
    ["/x/../docs", "/docs"],
    ["/x/./../docs?next=/a/../b#/c/../d", "/docs?next=/a/../b#/c/../d"],
    ["/docs/.", "/docs/"],
    ["/docs/x/..", "/docs/"],
    ["/%2e%2E/docs", "/docs"],
    ["/x/.%2e/docs", "/docs"],
    ["..", "/"],
    ["/x/..//evil.com", "/evil.com"],
    ["/./\\\\evil.com", "/evil.com"],
    ["/x/../\t/evil.com", "/evil.com"],
    ["/x/..\\docs", "/docs"],
    ["/x\\..\\docs", "/docs"],
    ["/x\\../docs?a=\\", "/docs?a=\\"],
    ["/x\\docs", "/x/docs"],
    ["/..\\\\evil.com", "/evil.com"],
    ["/.\\/evil.com", "/evil.com"],
    ["/.hidden/..a/a..", "/.hidden/..a/a.."],
    ["/docs?a=/../b", "/docs?a=/../b"],
  ])("%s is %s, as in a browser", async (to, expected) => {
    window.history.replaceState(null, "", "/");
    createRouter(
      [
        { path: "/docs", component: page("docs") },
        { path: "*", component: page("none") },
      ],
      { mode },
    );
    const [path] = expected.split(/[?#]/, 1);
    const link = RouterLink({ to }, "x") as HTMLAnchorElement;
    const written = link.getAttribute("href") as string;
    expect(new URL(written, "http://localhost:3000/").origin).toBe("http://localhost:3000");
    expect(written).toBe(mode === "hash" ? `#${expected}` : expected);
    expect(await navigate(to)).toMatchObject({ success: true, route: { path } });
    if (mode === "history") expect(window.location.pathname).toBe(path);
    expect(link.getAttribute("aria-current")).toBe("page");
    const redirect = [{ path: "/from", redirect: to }] as never;
    expect(resolveServerRoute("/from", redirect, { trailingSlash: "strict" }).route.path).toBe(path);
    dispose(link);
  });
});

describe.each(["history", "hash", "memory"] as const)("a target without a path (%s mode)", (mode) => {
  const table = [
    { path: "/", component: page("home") },
    { path: "/docs/:id", name: "doc", component: page("doc") },
    { path: "/other", component: page("other") },
  ] as RouteDef[];
  const base = mode === "memory" ? "" : "/app";
  const start = async () => {
    window.history.replaceState(null, "", mode === "hash" ? "/app/#/docs/é?a=1" : "/app/docs/é?a=1");
    createRouter(table, mode === "memory" ? { mode, url: "/docs/é?a=1" } : { mode, base });
  };
  const inPage = (url: string) => (mode === "hash" ? `#${url}` : base + url);
  afterEach(() => {
    destroyRouter();
    window.history.replaceState(null, "", "/");
  });

  it.each([
    ["#install", "/docs/é?a=1#install"],
    ["?page=2", "/docs/é?page=2"],
    ["?page=2#top", "/docs/é?page=2#top"],
    [{ hash: "install" }, "/docs/é?a=1#install"],
    [{ query: { page: 2 } }, "/docs/é?page=2"],
    [{ query: { page: 2 }, hash: "top" }, "/docs/é?page=2#top"],
    [{ query: {}, hash: "top" }, "/docs/é#top"],
    [{ query: {} }, "/docs/é"],
    [{ query: { a: [] } }, "/docs/é"],
    ["?", "/docs/é"],
    [{ hash: "" }, "/docs/é?a=1"],
    [{ path: "?page=2" }, "/docs/é?page=2"],
    [{ path: "#install" }, "/docs/é?a=1#install"],
    [{ path: "?b=1", query: { page: "2" } }, "/docs/é?b=1&page=2"],
  ] as [string | object, string][])("%j is for the page the reader is on", async (to, url) => {
    await start();
    // Before the first page is there as well: it is where the browser is.
    const early = RouterLink({ to: to as string }, "x") as HTMLAnchorElement;
    expect(decodeURI(early.getAttribute("href") as string).replace(/\?$/, "")).toBe(inPage(url));
    await wait();
    const late = RouterLink({ to: to as string }, "x") as HTMLAnchorElement;
    for (const link of [early, late]) {
      expect(decodeURI(link.getAttribute("href") as string).replace(/\?$/, "")).toBe(inPage(url));
      expect(link.getAttribute("aria-current")).toBe(url === "/docs/é?a=1" ? "page" : null);
    }
    early.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await wait();
    const [, query = "", hash = ""] = /^[^?#]+(?:\?([^#]*))?(?:#(.*))?$/.exec(url) as RegExpExecArray;
    const now = route();
    expect([decodeURI(now.path), new URLSearchParams(now.query as never).toString(), now.hash]).toEqual([
      "/docs/é",
      query,
      hash,
    ]);
    expect(late.getAttribute("aria-current")).toBe("page");
    // The link goes with the reader.
    await navigate("/other");
    expect(late.getAttribute("href")?.startsWith(inPage("/other"))).toBe(true);
    expect(late.getAttribute("aria-current")).toBe(/^[^?#]+(\?a=1)?$/.test(url) ? "page" : null);
    await navigate(to as string);
    expect(route()).toMatchObject({ path: "/other", hash });
    for (const link of [early, late]) dispose(link);
  });
});

it("builds one query from the path's and the target's, with the target's values", () => {
  createRouter([{ path: "/s/:id?", name: "s", component: page("s") }], { mode: "memory" });
  for (const [to, url] of [
    [{ path: "/s?a=1", query: { b: "2" } }, "/s?a=1&b=2"],
    [{ path: "/s?a=1&c=3&a=4", query: { a: "2" } }, "/s?c=3&a=2"],
    [{ path: "/s?a%20b=1&c", query: { "a b": "2" } }, "/s?c&a%20b=2"],
    [{ path: "/s?a=1", query: { a: [] } }, "/s"],
    [{ path: "/s#x", query: { b: "2" } }, "/s?b=2#x"],
    [{ path: "/s?a=1#x", hash: "y" }, "/s?a=1#y"],
    [{ path: "/s?a=1#x", query: { b: "2" }, hash: "y" }, "/s?a=1&b=2#y"],
    // As `location.hash` has it.
    [{ path: "/s", hash: "#y" }, "/s#y"],
    [{ path: "/s#x", hash: "##y" }, "/s##y"],
    [{ path: "/s#x", hash: "#" }, "/s#x"],
    [{ path: "/s?a=1&&b#x" }, "/s?a=1&&b#x"],
    // Text like a param is text in the query and the hash.
    [{ path: "/s?next=/a/:id?" }, "/s?next=/a/:id?"],
    [{ path: "/s/:id?/:tab?#/a/:id*" }, "/s#/a/:id*"],
    [{ path: "/s/:id?/:rest*?next=/a/:b?" }, "/s?next=/a/:b?"],
    [{ path: "/s/:id?&a=:id", params: { id: "7" }, query: { b: "2" } }, "/s/7?a=7&b=2"],
    [{ name: "s", query: { b: "2" } }, "/s?b=2"],
  ] as const)
    expect(buildURL(to as never).replaceAll("+", "%20")).toBe(url);
  destroyRouter();
});

it("refuses a dot segment in the path only", async () => {
  window.history.replaceState(null, "", "/");
  createRouter([{ path: "/s", component: page("s") }]);
  for (const q of [".", "..", "a/.."]) {
    const to = { path: "/s?q=:q&p=1#:q", params: { q } };
    expect(buildURL(to)).toBe(`/s?q=${encodeURIComponent(q)}&p=1#${encodeURIComponent(q)}`);
    expect(buildURL({ path: "/s?q=/:q*", params: { q } })).toBe(`/s?q=/${q}`);
    await expect(navigate(to)).resolves.toMatchObject({ success: true, route: { query: { q, p: "1" } } });
    expect(() => buildURL({ path: "/s/:q*", params: { q } })).toThrow(/would resolve away/);
  }
  destroyRouter();
});

it("refuses a dot segment behind an optional param, whichever comes first", () => {
  createRouter(
    [
      { path: "/users/:id?/:tab", name: "u", component: page("u") },
      { path: "/files/:dir?/:path*", name: "f", component: page("f") },
      { path: "/x/:a?/:b?/:c", name: "x", component: page("x") },
    ],
    { mode: "memory" },
  );
  for (const [name, params] of [
    ["u", { tab: ".." }],
    ["u", { tab: "..", id: "1" }],
    ["u", { id: "1", tab: ".." }],
    ["u", { id: "..", tab: "1" }],
    ["f", { path: "../../secret" }],
    ["f", { path: "a/../..", dir: "1" }],
    ["f", { dir: ".", path: "a" }],
    ["x", { c: ".." }],
    ["x", { c: "..", b: "1" }],
    ["x", { b: "..", c: "1" }],
  ] as const)
    expect(() => buildURL({ name, params }), JSON.stringify(params)).toThrow(/would resolve away/);
  expect(buildURL({ name: "u", params: { tab: "a" } })).toBe("/users/a");
  expect(buildURL({ name: "f", params: { path: "a/b" } })).toBe("/files/a/b");
  // Behind the query it is text: `?` starts one here.
  expect(buildURL({ path: "/s/:id?q=:q", params: { id: "7", q: ".." } })).toBe("/s/7?q=..");
  expect(buildURL({ path: "/s/:id?:q", params: { id: "7", q: ".." } })).toBe("/s/7?..");
  destroyRouter();
});

it.each(["#?q=1", "##x", "#?q=1#x", "#"])(
  "the address %s of a hash router is for `/`, also when the reader goes there",
  async (hash) => {
    window.history.replaceState(null, "", "/#/about?a=1");
    const table = [
      { path: "/", component: page("home") },
      { path: "/about", component: page("about") },
    ];
    createRouter(table, { mode: "hash" });
    await wait();
    expect(route().path).toBe("/about");
    window.location.hash = hash;
    await wait(50);
    const { path, query, hash: at } = route();
    expect(path).toBe("/");
    destroyRouter();
    // As a reload reads it.
    createRouter(table, { mode: "hash" });
    await wait();
    expect(route()).toMatchObject({ path, query, hash: at });
    destroyRouter();
    window.history.replaceState(null, "", "/");
  },
);

it("buildURL() leaves a target without a path as it is written", async () => {
  window.history.replaceState(null, "", "/");
  createRouter([{ path: "/docs", component: page("docs") }], { mode: "memory", url: "/docs?a=1" });
  await wait();
  expect(["#x", { hash: "x" }, { query: { b: "2" } }].map((to) => buildURL(to))).toEqual(["#x", "#x", "?b=2"]);
  // An empty target is `/`, as ever.
  await navigate({});
  expect(route().path).toBe("/");
  destroyRouter();
});

it.each(["/docs?b=1", "/other?b=1"])(
  "a target without a path is for the page on screen while a Back to %s waits",
  async (first) => {
    window.history.replaceState(null, "", first);
    const router = createRouter([
      { path: "/docs", component: page("docs") },
      { path: "/other", component: page("other") },
    ]);
    await wait();
    await navigate("/docs?a=1");
    let answer = () => {};
    router.beforeEach((_to, _from, next) => {
      answer = next;
    });
    window.history.back();
    await wait(50);
    expect(window.location.search).toBe("?b=1");
    const link = RouterLink({ to: "#install" }, "x") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("/docs?a=1#install");
    answer();
    await wait();
    expect(link.getAttribute("href")).toBe(`${first}#install`);
    dispose(link);
    destroyRouter();
  },
);

it("a target without a path keeps the query that the page has written", async () => {
  window.history.replaceState(null, "", "/docs?a=1");
  createRouter([
    { path: "/docs", component: page("docs") },
    { path: "/other", component: page("other") },
  ]);
  await wait();
  const link = RouterLink({ to: "#install" }, "x") as HTMLAnchorElement;
  const plain = RouterLink({ to: "/docs#install" }, "x") as HTMLAnchorElement;
  const url = urlState();
  // Back to the entry of the route, which has nothing new then.
  url.setParams({ tab: "a" });
  expect(link.getAttribute("href")).toBe("/docs?tab=a#install");
  window.history.back();
  await wait(50);
  expect([window.location.search, link.getAttribute("href")]).toEqual(["?a=1", "/docs?a=1#install"]);
  url.setParams({ tab: "b" }, { replace: true });
  expect([link, plain].map((el) => el.getAttribute("href"))).toEqual(["/docs?tab=b#install", "/docs#install"]);
  // Back to an entry of the same route, which the page has written too.
  url.setParams({ tab: "c" });
  expect(link.getAttribute("href")).toBe("/docs?tab=c#install");
  window.history.back();
  await wait(50);
  expect([window.location.search, link.getAttribute("href")]).toEqual(["?tab=b", "/docs?tab=b#install"]);
  await navigate({ hash: "install" });
  expect(window.location.search + window.location.hash).toBe("?tab=b#install");
  await navigate("/other?c=1");
  expect(link.getAttribute("href")).toBe("/other?c=1#install");
  dispose(link);
  url.setParams({ tab: "c" });
  expect(link.getAttribute("href")).toBe("/other?c=1#install");
  url.dispose();
  dispose(plain);
  destroyRouter();
});

it("fills in the params of the query and the hash, and leaves a colon inside a segment", () => {
  createRouter([{ path: "/", component: page("home") }], { mode: "memory" });
  const build = (path: string) => buildURL({ path, params: { id: "5", b: "6" } });
  expect(build("/s?user=:id#:id")).toBe("/s?user=5#5");
  expect(build("/s?user=:id&tab=:b&x=1")).toBe("/s?user=5&tab=6&x=1");
  expect(build("/:id&x?b=:b&c=1")).toBe("/:id&x?b=6&c=1");
  expect(build("/p/:id?&t=:b&u=:id")).toBe("/p/5?&t=6&u=5");
  expect(build(":id?&t=:b")).toBe("5?&t=6");
  expect(buildURL({ path: "/p/:id?&t=1", params: { id: "" } })).toBe("/p/?&t=1");
  expect(build("/p/x:id?&t=1")).toBe("/p/x:id?&t=1");
  expect(build("/p/:id*&t")).toBe("/p/:id*&t");
  expect(build("/s?next=/u/:id")).toBe("/s?next=/u/5");
  expect(build("/s#part-:id")).toBe("/s#part-5");
  expect(build("/s/:id?tab=:b")).toBe("/s/5?tab=6");
  expect(build("/s/:id?/x:b")).toBe("/s/5/x:b");
  expect(build("/:left?/a:b")).toBe("/a:b");
  expect(build("/a:b/:b?t=:b")).toBe("/a:b/6?t=6");
  expect(build(":id/x")).toBe("5/x");
});

it.each([
  ["/:lang?", { lang: "es" }, {}],
  ["/:a?/:b?", { a: "es" }, {}],
  ["/:path*", { path: "es" }, { path: "" }],
])("%s is the page of / too", async (path, given, left) => {
  const table = [
    { path, name: "home", component: page("home") },
    { path: "*", component: page("none") },
  ];
  for (const trailingSlash of ["strict", "ignore"] as const) {
    createRouter(table, { mode: "memory", trailingSlash });
    for (const [to, params] of [
      ["/", left],
      ["/es", given],
      ["/", left],
    ] as const) {
      await navigate(to);
      expect(route()).toMatchObject({ path: to, matched: [{ name: "home" }] });
      expect({ ...route().params }).toEqual(params);
      const { route: found } = resolveServerRoute(to, table as never, { trailingSlash });
      expect([found.name, { ...found.params }]).toEqual(["home", params]);
    }
    expect(buildURL({ name: "home" })).toBe("/");
    destroyRouter();
  }
});

it.each(["history", "hash"] as const)("keeps a space at the end of a target in the address (%s mode)", async (mode) => {
  window.history.replaceState(null, "", "/");
  createRouter([{ path: "/a/:name", component: page("a") }], { mode });
  const at = `http://localhost:3000${mode === "hash" ? "/#" : ""}`;
  for (const [to, shown, seen] of [
    ["/a/x y  ", "/a/x%20y%20%20", { params: { name: "x y  " } }],
    ["/a/x?q=1#part ", "/a/x?q=1#part%20", { hash: "part " }],
  ] as const) {
    await navigate(to);
    expect(window.location.href).toBe(at + shown);
    expect(route()).toMatchObject(seen);
    const link = RouterLink({ to }, "x") as HTMLAnchorElement;
    expect(link.href).toBe(at + shown);
  }
  destroyRouter();
});

it("writes the href of a target with a long run of spaces at once", () => {
  createRouter([{ path: "/a", component: page("a") }]);
  const q = `${" ".repeat(100_000)}b`;
  const start = performance.now();
  const href = RouterLink({ to: `/a?q=${q}` }, "x").getAttribute("href");
  // Several seconds when each space of the run was the start of a new scan.
  expect(performance.now() - start).toBeLessThan(1500);
  expect(href === `/a?q=${q}`).toBe(true);
  destroyRouter();
});

it.each(["history", "hash"] as const)(
  "keeps a tab and a line break of a target in the address (%s mode)",
  async (mode) => {
    window.history.replaceState(null, "", "/");
    createRouter([{ path: "/a/:name", component: page("a") }], { mode });
    const to = "/a/x\ty\r\nz?q=1\n2";
    const shown = "/a/x%09y%0D%0Az?q=1%0A2";
    expect(RouterLink({ to }, "x").getAttribute("href")).toBe(mode === "hash" ? `#${shown}` : shown);
    await navigate(to);
    expect(window.location.href).toBe(`http://localhost:3000${mode === "hash" ? "/#" : ""}${shown}`);
    const seen = { params: { name: "x\ty\r\nz" }, query: { q: "1\n2" } };
    expect(route()).toMatchObject(seen);
    destroyRouter();
    // As a reload reads it.
    createRouter([{ path: "/a/:name", component: page("a") }], { mode });
    await vi.waitFor(() => expect(route()).toMatchObject(seen));
    destroyRouter();
  },
);

it.each([
  ["/x/about", [{ path: "/about", alias: "/x/about", redirect: "/x/about" }]],
  [
    "/x/about",
    [{ path: "/x", component: page("x"), children: [{ path: "/info", alias: "/about", redirect: "/x/about" }] }],
  ],
  ["/x/info", [{ path: "/about", alias: "/x/info", redirect: "/x/info" }]],
  ["/x/about/", [{ path: "/about", alias: ["/x/about/", "/x/about"], redirect: "/x/about/" }]],
] as const)("the page of %s keeps it next to a redirect with that alias (%#)", async (path, redirects) => {
  const own = { path, component: page("page") };
  for (const table of [
    [own, ...redirects],
    [...redirects, own],
  ] as RouteDef[][]) {
    expect(await renderRoute(table, path)).toMatchObject({ status: 200, route: { path } });
    expect(resolveServerRoute(path, table as SSRRouteDef[])).toMatchObject({ route: { path }, redirect: undefined });
  }
});

describe("one slash for several leads only to a more specific route", () => {
  const named = (path: string) => ({ path, name: path, component: page(path) });
  it.each([
    ["/files//edit", ["/files/*/edit", "*"], "/files/*/edit"],
    ["/files//edit", ["/files/*/edit", "/files/:a"], "/files/:a"],
    ["/files//edit", ["/files/edit", "/files/*/edit", "*"], "/files/edit"],
    ["/proxy/a//b", ["/proxy/:rest*", "*"], "/proxy/:rest*"],
    ["/docs//intro", ["/docs/intro", "*"], "/docs/intro"],
    ["/docs//intro", ["/other"], undefined],
  ])("%s with %j", async (path, paths, name) => {
    const table = paths.map(named);
    for (const routes of [table, [...table].reverse()]) {
      createRouter(routes, { mode: "memory", url: "/" });
      await navigate(path).catch(() => {});
      expect(route().matched.map((record) => record.name)).toEqual(name === undefined ? [] : [name]);
      expect(resolveServerRoute(path, routes as SSRRouteDef[]).route?.name).toBe(name);
      destroyRouter();
    }
  });
});

describe("a layout without a path of its own leaves `/` to its page", () => {
  const layout = () => {
    const el = page("layout")() as HTMLElement;
    el.append(Outlet());
    return el;
  };
  const home = { path: "/", name: "home", component: page("home") };
  const about = { path: "/about", name: "about", component: page("about") };
  const group = { path: "", name: "group", component: layout, beforeEnter: () => true, children: [about] };
  const names = () => route().matched.map((record) => record.name);
  const served = (path: string, table: RouteDef[]) => resolveServerRoute(path, table as SSRRouteDef[]).route?.name;

  it.each([
    ["the page first", [home, group], ["home"]],
    ["the page last", [group, home], ["home"]],
    ["an index route of its own", [{ ...group, children: [about, { ...home, path: "" }] }], ["group", "home"]],
    [
      "its own, and a page",
      [home, { ...group, children: [about, { ...home, name: "index", path: "" }] }],
      ["group", "index"],
    ],
    ["an alias", [{ ...home, path: "/home", alias: "/" }, group], ["home"]],
    ["a redirect that leads to the page", [home, { path: "", redirect: "/" }], ["home"]],
    ["a page written so", [{ ...home, path: "" }, group], ["home"]],
    ["none", [group], ["group"]],
    ["two of them", [group, { ...group, name: "second" }], ["second"]],
  ] as [string, RouteDef[], string[]][])("with %s", async (_with, table, expected) => {
    createRouter(table, { mode: "memory", url: "/" });
    await vi.waitFor(() => expect(names()).toEqual(expected));
    expect(served("/", table)).toBe(expected[expected.length - 1]);
    if (table.some((record) => record.children)) {
      await navigate("/about");
      expect(names()).toEqual([expected[0] === "home" ? "group" : expected[0], "about"]);
    }
    destroyRouter();
  });

  it("in a layout, whose own page it still is", async () => {
    const section = (children: RouteDef[]) => [{ path: "/s", name: "s", component: layout, children }] as RouteDef[];
    for (const [children, expected] of [
      [[group], ["s", "group"]],
      [
        [{ ...home, path: "" }, group],
        ["s", "home"],
      ],
    ] as [RouteDef[], string[]][]) {
      const table = section(children);
      createRouter(table, { mode: "memory", url: "/s" });
      await vi.waitFor(() => expect(names()).toEqual(expected));
      expect(served("/s", table)).toBe(expected[1]);
      destroyRouter();
    }
  });

  it("when it is added later, also after the page has gone", async () => {
    const router = createRouter([{ ...home, alias: "/start" }], { mode: "memory", url: "/" });
    await vi.waitFor(() => expect(names()).toEqual(["home"]));
    router.addRoute(group);
    for (const [to, expected] of [
      ["/about", ["group", "about"]],
      ["/", ["home"]],
      ["/start", ["home"]],
    ] as const) {
      await navigate(to);
      expect(names()).toEqual(expected);
    }
    expect(buildURL({ name: "home" })).toBe("/");
    router.addRoute({ ...home, path: "", name: "new" });
    await navigate("/?again");
    expect(names()).toEqual(["new"]);
    router.removeRoute("/");
    await navigate("/about");
    expect(names()).toEqual(["group", "about"]);
    router.addRoute(home);
    await navigate("/");
    expect(names()).toEqual(["home"]);
    await navigate("/about");
    expect(names()).toEqual(["group", "about"]);
    destroyRouter();
  });
});

it("tells of a param that is missing, once", () => {
  const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
  createRouter([
    { path: "/miss/:id/:tab?/:rest*", name: "miss", component: page("a") },
    { path: "/s", name: "none", component: page("s") },
  ]);
  const told = () => warned.mock.calls.flat().map(String);
  expect(buildURL({ name: "miss", params: { id: "1" } })).toBe("/miss/1");
  expect(buildURL({ name: "none" })).toBe("/s");
  expect(buildURL({ path: "/miss/:id" })).toBe("/miss/:id");
  expect(buildURL({ path: "/s?q=:q", params: { q: undefined as never } })).toBe("/s?q=undefined");
  expect(told()).toEqual([]);
  for (let i = 0; i < 2; i++) {
    expect(buildURL({ name: "miss" })).toBe("/miss/:id");
    expect(buildURL({ path: "/miss/:key", params: { key: undefined as never } })).toBe("/miss/undefined");
  }
  expect(told()).toEqual([
    expect.stringContaining('route "miss" has no value for the param "id"'),
    expect.stringContaining('"/miss/:key" has no value for the param "key"'),
  ]);
  destroyRouter();
  warned.mockRestore();
});

it("keeps a slash in front of the value of a rest param, which the page is given", async () => {
  createRouter([{ path: "/f/:path*", name: "f", component: page("f") }], { mode: "memory" });
  for (const path of ["/a/b", "//a", "a//b", "a/"]) {
    await navigate({ name: "f", params: { path } });
    expect(route().params).toEqual({ path });
  }
  destroyRouter();
});
