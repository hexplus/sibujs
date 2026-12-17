/**
 * A navigation that resolves the URL the browser is already on, redirected by
 * a guard or a `redirect` record, used to leave that URL in the address bar:
 * the redirect hops inherited `skipHistory`. jsdom's real `history`; the
 * happy-dom run is `router-redirect-address-bar.happy-dom.test.ts`, the
 * built-in server DOM run `router-redirect-address-bar.node.test.ts`.
 */
import { afterEach, describe, expect, it } from "vitest";
import { div, h1 } from "../src/core/rendering/html";
import { renderRoute } from "../src/platform/renderRoute";
import { hydrate } from "../src/platform/ssr";
import { createRouter, destroyRouter, Route, type RouteDef, route, routerReady } from "../src/plugins/router";
import { appRoutes, defineRedirectAddressBarCases } from "./helpers/routerRedirectAddressBar";

defineRedirectAddressBarCases("jsdom", { exactTraversalLength: true });

describe("the address bar after a redirect matches the server's Location", () => {
  afterEach(() => {
    destroyRouter();
    history.replaceState(null, "", "/");
  });

  for (const [url, base] of [
    ["/tenants", ""],
    ["/", ""],
    ["/app/tenants", "/app"],
  ] as const) {
    it(`${url}${base ? ` (base ${base})` : ""}`, async () => {
      const server = await renderRoute(appRoutes(), url, { router: { base } });
      expect(server.status).toBe(302);
      destroyRouter();
      history.replaceState(null, "", url);
      createRouter(appRoutes(), { mode: "history", base });
      await routerReady();
      expect(location.pathname + location.search + location.hash).toBe(server.location);
    });
  }
});

describe("adopt hydration of the page a client-side redirect lands on", () => {
  const routes = (): RouteDef[] => [
    { path: "/tenants", component: () => div("tenants"), beforeEnter: () => "/sign-in?next=%2Ftenants" },
    { path: "/sign-in", component: () => div({ class: "page" }, [h1("Sign in")]) },
  ];

  afterEach(() => {
    destroyRouter();
    history.replaceState(null, "", "/");
    document.body.innerHTML = "";
  });

  it("adopts the server markup with no mismatch and leaves the target URL", async () => {
    const server = await renderRoute(routes(), "/sign-in?next=%2Ftenants", { hydration: "adopt" });
    expect(server.status).toBe(200);
    const container = document.createElement("div");
    container.innerHTML = server.html;
    document.body.appendChild(container);
    const heading = container.querySelector("h1");

    // A cached shell for the old URL: the browser is on /tenants.
    history.replaceState(null, "", "/tenants");
    const len = history.length;
    createRouter(routes(), { mode: "history" });
    await routerReady();
    const result = await hydrate(() => Route(), container, { strategy: "adopt" });

    expect(result.mismatches).toEqual([]);
    expect(container.querySelector("h1")).toBe(heading);
    expect(route().path).toBe("/sign-in");
    expect(location.pathname + location.search).toBe("/sign-in?next=%2Ftenants");
    expect(history.length).toBe(len);
  });
});
