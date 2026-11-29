import { describe, expect, it } from "vitest";
import { runInSSRContext } from "../../src/core/ssr-context";
import { collectServerHead, recordServerHead } from "../../src/platform/serverHead";
import { serverHeadLayer } from "../../src/plugins/routeHead";
import type { RouteContext, RouteDef } from "../../src/plugins/router";

// `title: null` on a route clears a title a parent route or the router defaults
// set. `resolveRouteHead()` kept that `null`, but the server layer turned it
// into `undefined` — "this layer sets no title" — so an earlier layer's title
// stayed in the rendered page.

const component = () => () => document.createElement("div");

function routeOf(...matched: RouteDef[]): RouteContext {
  return { path: "/x", params: {}, query: {}, queryAll: {}, hash: "", meta: {}, matched };
}

describe("a route title that resolves to nothing, on the server", () => {
  it("clears a title inherited from a parent route", () => {
    const parent: RouteDef = { path: "/docs", component: component(), head: { title: "Docs" } };
    const child: RouteDef = { path: "/x", component: component(), head: { title: null } };
    expect(serverHeadLayer(routeOf(parent, child), undefined).title).toBeNull();
  });

  it("clears the router default title, and a getter returning nothing does too", () => {
    const defaults = { title: "Studio" };
    const cleared: RouteDef = { path: "/x", component: component(), head: { title: null } };
    const getter: RouteDef = { path: "/x", component: component(), head: { title: () => null } };
    expect(serverHeadLayer(routeOf(cleared), defaults).title).toBeNull();
    expect(serverHeadLayer(routeOf(getter), undefined).title).toBeNull();
  });

  it("leaves the title to other layers when no route nor the defaults declare one", () => {
    const plain: RouteDef = { path: "/x", component: component(), head: { description: "d" } };
    expect(serverHeadLayer(routeOf(plain), undefined).title).toBeUndefined();
  });

  it("removes an earlier layer's title from the collected head", async () => {
    const parent: RouteDef = { path: "/docs", component: component(), head: { title: "Docs" } };
    const child: RouteDef = { path: "/x", component: component(), head: { title: null } };
    const plain: RouteDef = { path: "/x", component: component(), head: { description: "d" } };
    await runInSSRContext(async () => {
      const earlier = recordServerHead({ title: "Stale", tags: [] });
      const route = recordServerHead(() => serverHeadLayer(routeOf(parent, child), undefined));
      expect(collectServerHead()).not.toContain("<title>");
      route?.();
      recordServerHead(() => serverHeadLayer(routeOf(plain), undefined));
      expect(collectServerHead()).toContain("<title>Stale</title>");
      earlier?.();
    });
  });
});
