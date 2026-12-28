import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStubFetch } from "../fixtures/ssr-app/src/api";
import { head, routes } from "../fixtures/ssr-app/src/routes";
import { __resetQueryCache } from "../src/data/query";
import { renderRoute } from "../src/platform/renderRoute";
import { createRouter, destroyRouter, navigate, route, routerReady } from "../src/plugins/router";

let stub: ReturnType<typeof createStubFetch>;

beforeEach(() => {
  stub = createStubFetch();
  vi.stubGlobal("fetch", stub);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  __resetQueryCache();
});

const render = (url: string, extra: Parameters<typeof renderRoute>[2] = {}) =>
  renderRoute(routes, url, { router: { head }, ...extra });

describe("renderRoute — the fixture app", () => {
  it("renders / with the fetched product grid, status 200 and the route head", async () => {
    const r = await render("/");
    expect(r.status).toBe(200);
    expect(r.location).toBeNull();
    expect(r.route?.name).toBe("home");
    expect(r.html.match(/<article class="card"/g)?.length).toBe(3);
    expect(r.html).toContain("Camiseta &quot;DTF&quot; &lt;premium&gt;".replace(/&quot;/g, '"'));
    expect(stub.calls).toEqual(["/api/catalog"]);
    expect(r.head).toContain("<title>Inicio · Estampados Sibu</title>");
    expect(r.head).toContain(
      '<meta property="og:image" content="https://fixture.test/og/home.png" data-sibu-head="" />',
    );
    expect(r.stateData).toMatchObject({ q: { "/api/catalog": { d: expect.any(Array) } } });
  });

  it("renders a param route", async () => {
    const r = await render("/producto/gorra");
    expect(r.status).toBe(200);
    expect(r.route?.params).toEqual({ id: "gorra" });
    expect(r.html).toContain("<h1>Gorra bordada</h1>");
    expect(r.head).toContain("<title>Producto gorra · Estampados Sibu</title>");
    expect(r.head).toContain('<link rel="canonical" href="https://fixture.test/producto/gorra" data-sibu-head="" />');
  });

  it("renders a query route; route().query works during the server render", async () => {
    const r = await render("/cotizar?servicio=bordado");
    expect(r.status).toBe(200);
    expect(r.route?.query).toEqual({ servicio: "bordado" });
    expect(r.html).toContain("Servicio: bordado");
    // The query preselects the service, and the server HTML says so.
    expect(r.html).toContain('<option value="bordado" selected="">Bordado</option>');
    expect(r.html).not.toContain('<option value="dtf" selected');
    expect(r.head).toContain('<meta name="description" content="Cotización de bordado" data-sibu-head="" />');
  });

  it("answers a redirect with its status and Location, and renders no body", async () => {
    // A static redirect target replaces the whole location, query included,
    // exactly as the browser router does.
    const r = await render("/cotizacion?servicio=dtf");
    expect(r.status).toBe(301);
    expect(r.location).toBe("/cotizar");
    expect(r.redirectBy).toBe("route");
    expect(r.html).toBe("");
  });

  it("prefixes Location with the router base", async () => {
    const r = await render("/cotizacion", { router: { head, base: "/tienda" } });
    expect(r.location).toBe("/tienda/cotizar");
  });

  it.each(["*", "/*"])("answers 404 for the page of %s", async (path) => {
    const table = [
      { path: "/", component: () => document.createElement("main") },
      { path, component: () => document.createElement("p") },
    ];
    expect((await renderRoute(table, "/missing/page")).status).toBe(404);
    expect((await renderRoute(table, "/")).status).toBe(200);
  });

  it("answers 200 for a page that takes the rest of its layout's path, 404 in one without a path", async () => {
    const leaf = () => document.createElement("p");
    const table = [
      { path: "/docs", component: leaf, children: [{ path: "/*", component: leaf }] },
      { path: "/flat/*", component: leaf },
      { path: "/own", component: leaf, children: [{ path: "*", component: leaf }] },
      { path: "", component: leaf, children: [{ path: "/*", component: leaf }] },
    ];
    const statuses = ["/docs/a/b", "/flat/a", "/own/a", "/missing"].map(
      async (at) => (await renderRoute(table, at)).status,
    );
    expect(await Promise.all(statuses)).toEqual([200, 200, 404, 404]);
  });

  it("answers by the path that led to the page when it has several", async () => {
    const leaf = () => document.createElement("p");
    const table = [
      { path: "/404", alias: "*", component: leaf },
      { path: "/shop", component: leaf, children: [{ path: "none", alias: ["*", "/away"], component: leaf }] },
      { path: "/docs", component: leaf, children: [{ path: "*", alias: "/index", component: leaf }] },
      { path: "/files/:id", alias: "/files/*", component: leaf },
    ];
    for (const [at, status] of [
      ["/missing", 404],
      ["/404", 200],
      ["/shop/a/b", 404],
      ["/shop/none", 200],
      ["/shop/away", 200],
      ["/docs/a", 404],
      ["/docs/index", 404],
      ["/files/a/b", 200],
    ] as const)
      expect([at, (await renderRoute(table, at)).status]).toEqual([at, status]);
    // The page for what is not there is that at each of its addresses: a static host asks for one.
    const other = [{ path: "*", alias: "/404", component: leaf }];
    expect((await renderRoute(other, "/404")).status).toBe(404);
    expect((await renderRoute(other, "/none")).status).toBe(404);
  });

  it("answers 404 for the * route, with its page and head", async () => {
    const r = await render("/no-existe");
    expect(r.status).toBe(404);
    expect(r.route?.name).toBe("not-found");
    expect(r.html).toContain("No existe /no-existe");
    expect(r.noindex).toBe(true);
  });

  it("renders a lazy route", async () => {
    const r = await render("/galeria");
    expect(r.status).toBe(200);
    expect(r.html).toContain("<h1>Galería de trabajos</h1>");
    expect(r.html).not.toContain("Loading");
  });

  it("renders a nested layout with Outlet()", async () => {
    const r = await render("/ayuda/envios");
    expect(r.status).toBe(200);
    expect(r.html).toContain("<h1>Centro de ayuda</h1>");
    expect(r.html).toContain("Entregamos en 48 horas");
    expect(r.head).toContain("<title>Envíos · Estampados Sibu</title>");
  });

  it("maps a guard rejection to 403 (configurable), with no body", async () => {
    const r = await render("/mi-cuenta");
    expect(r.status).toBe(403);
    expect(r.failure).toBe("guard");
    expect(r.html).toBe("");
    const r401 = await render("/mi-cuenta", { rejectStatus: 401 });
    expect(r401.status).toBe(401);
  });

  it("maps a guard redirect to 302 + Location", async () => {
    const r = await render("/pedidos");
    expect(r.status).toBe(302);
    expect(r.location).toBe("/");
    expect(r.redirectBy).toBe("guard");
    expect(r.html).toBe("");
  });

  it('renders only the shell and head for a render: "client" route', async () => {
    const r = await render("/disenador");
    expect(r.status).toBe(200);
    expect(r.render).toBe("client");
    expect(r.html).toBe("");
    expect(r.head).toContain("<title>Diseñador · Estampados Sibu</title>");
  });

  it("wraps the result in a full document on request", async () => {
    const r = await render("/", { document: { scripts: ["/assets/main.js"] } });
    expect(r.html).toMatch(/^<!DOCTYPE html>/);
    expect(r.html).toContain("<title>Inicio · Estampados Sibu</title>");
    expect(r.html).toContain('<div id="app"><!--route-outlet--><main class="landing"');
    expect(r.html.indexOf("window.__SIBU_TRANSFER__")).toBeLessThan(r.html.indexOf('<script src="/assets/main.js">'));
  });

  it("isolates concurrent renders: each request has its own router, route and data", async () => {
    const [a, b, c] = await Promise.all([render("/producto/taza"), render("/cotizar?servicio=vinil"), render("/")]);
    expect(a.html).toContain("Taza personalizada");
    expect(a.html).not.toContain("Cotiza tu pedido");
    expect(b.html).toContain("Servicio: vinil");
    expect(c.html.match(/<article class="card"/g)?.length).toBe(3);
    expect(a.stateData).toMatchObject({ q: { "/api/catalog/taza": expect.anything() } });
    expect(a.stateData?.q).not.toHaveProperty("/api/catalog");
    expect(c.stateData?.q).not.toHaveProperty("/api/catalog/taza");
  });

  it("does not touch the process-wide router", async () => {
    await render("/cotizar");
    expect(() => route()).toThrow(/Router not initialized/);
  });
});

describe('createRouter({ mode: "memory", url })', () => {
  it("starts at url and navigates without touching the browser location", async () => {
    const push = vi.spyOn(window.history, "pushState");
    const before = window.location.href;
    createRouter(
      [
        { path: "/a", component: () => document.createElement("div") },
        { path: "/b", component: () => document.createElement("div") },
      ],
      {
        mode: "memory",
        url: "/a?x=1",
      },
    );
    await routerReady();
    expect(route().path).toBe("/a");
    expect(route().query).toEqual({ x: "1" });
    await navigate("/b#top");
    expect(route().path).toBe("/b");
    expect(route().hash).toBe("top");
    expect(push).not.toHaveBeenCalled();
    expect(window.location.href).toBe(before);
    destroyRouter();
  });
});

describe('createRouter({ trailingSlash: "ignore" })', () => {
  it("resolves /cotizar/ to the /cotizar route; the default stays strict", async () => {
    const strict = await render("/cotizar/");
    expect(strict.status).toBe(404);
    const loose = await renderRoute(routes, "/cotizar/", { router: { head, trailingSlash: "ignore" } });
    expect(loose.status).toBe(200);
    expect(loose.route?.path).toBe("/cotizar");
    expect(loose.html).toContain("Cotiza tu pedido");
  });
});
