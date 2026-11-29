import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { p } from "../../src/core/rendering/html";
import { createRouter, destroyRouter, navigate, type RouteDef, route, routerReady } from "../../src/plugins/router";

// The browser router used `base` as configured. With "/app/", an incoming
// /app/users/1 was compared with the prefix "/app//" and not stripped, so it
// matched no route, and history writes produced "/app//users". With "/", a
// navigation wrote "//users" — a network-path reference `pushState` refuses.
// The base is now normalized once, for parsing and for history writes alike.

const routes: RouteDef[] = [
  { path: "/", component: () => p("home") },
  { path: "/users/:id", component: () => p("user") },
  { path: "/about", component: () => p("about") },
  { path: "*", component: () => p("not found") },
];

beforeEach(() => {
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  destroyRouter();
  window.history.replaceState({}, "", "/");
});

describe("a history router's base", () => {
  it.each(["/app/", "/app", "app", "//app"])(
    "%s strips an incoming URL and prefixes history writes once",
    async (base) => {
      window.history.replaceState({}, "", "/app/users/1?tab=a#top");
      createRouter(routes, { mode: "history", base });
      await routerReady();
      expect(route().path).toBe("/users/1");
      expect(route().params.id).toBe("1");
      expect(route().query).toEqual({ tab: "a" });

      await navigate("/about");
      expect(route().path).toBe("/about");
      expect(window.location.pathname).toBe("/app/about");
    },
  );

  it("treats a base of / as no base", async () => {
    const origin = window.location.origin;
    window.history.replaceState({}, "", "/users/7");
    createRouter(routes, { mode: "history", base: "/" });
    await routerReady();
    expect(route().params.id).toBe("7");

    const result = await navigate("/about");
    expect(result.success).toBe(true);
    expect(window.location.origin).toBe(origin);
    expect(window.location.pathname).toBe("/about");
  });
});
