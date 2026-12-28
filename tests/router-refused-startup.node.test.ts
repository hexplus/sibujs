// @vitest-environment node
/** Without a DOM there is no address the router was opened with. */
import { expect, it, vi } from "vitest";
import { type Component, createRouter, destroyRouter } from "../src/plugins/router";

const page = (() => null) as unknown as Component;

it.each(["history", "memory"] as const)(
  "a navigation refused at startup does not lead to a page nobody asked for (%s mode)",
  async (mode) => {
    const guard = vi.fn((_to, _from, next) => next());
    const router = createRouter(
      [
        { path: "/", component: page },
        { path: "/private", component: page, beforeEnter: () => false },
      ],
      { mode },
    );
    router.beforeEach(guard);
    await expect(router.navigate("/private")).resolves.toMatchObject({ success: false, reason: "guard" });
    await router.whenNavigated();
    expect(router.currentRoute.matched).toEqual([]);
    expect(router.initialOutcome?.result).toMatchObject({ success: false, reason: "guard" });
    expect(guard).toHaveBeenCalledTimes(1);
    destroyRouter();
  },
);

it("a memory router has one: the URL it was given", async () => {
  const router = createRouter(
    [
      { path: "/public", component: page },
      { path: "/private", component: page, beforeEnter: () => false },
    ],
    { mode: "memory", url: "/public" },
  );
  await router.navigate("/private");
  await router.whenNavigated();
  expect(router.currentRoute.path).toBe("/public");
  destroyRouter();
});

it.each(["history", "hash", "memory"] as const)(
  "without an address bar the route has the address (%s mode)",
  async (mode) => {
    const router = createRouter([{ path: "/", component: page }], { mode });
    await router.navigate("/?a=1#x");
    await expect(router.navigate("/?a=1#x")).resolves.toMatchObject({ success: false, reason: "duplicate" });
    await router.navigate({ hash: "y" });
    expect(router.currentRoute).toMatchObject({ path: "/", query: { a: "1" }, hash: "y" });
    await router.navigate("?b=2");
    expect(router.currentRoute).toMatchObject({ query: { b: "2" }, hash: "" });
    destroyRouter();
  },
);
