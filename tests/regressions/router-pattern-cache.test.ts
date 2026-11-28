import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addRoute, createRouter, destroyRouter, navigate, removeRoute, route } from "../../src/plugins/router";

// Perf F7: compiled route patterns lived in a 50-entry LRU. A lookup that
// scanned more pattern routes than that evicted, at the start of every scan,
// the patterns the end of the scan needed, so with 51 or more pattern routes
// every miss (and every late match) recompiled every pattern it visited.

const component = () => () => document.createElement("div");

/** `count` parameterized routes, `/r0/:id` … `/r{count-1}/:id`. */
function patternRoutes(count: number) {
  return Array.from({ length: count }, (_, i) => ({ path: `/r${i}/:id`, component: component() }));
}

/**
 * Counts the route patterns compiled while `fn` runs: compilation is the one
 * place the router builds a `^/…$` regex at runtime.
 */
async function countCompilations(fn: () => Promise<unknown>): Promise<number> {
  const Native = globalThis.RegExp;
  let compiled = 0;
  globalThis.RegExp = new Proxy(Native, {
    construct(target, args: [string | RegExp, string?]) {
      if (typeof args[0] === "string" && args[0].startsWith("^/")) compiled++;
      return Reflect.construct(target, args);
    },
  });
  try {
    await fn();
  } finally {
    globalThis.RegExp = Native;
  }
  return compiled;
}

beforeEach(() => {
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  destroyRouter();
});

describe("compiled route patterns", () => {
  it.each([49, 50, 51, 100, 200])("are compiled once each with %i pattern routes", async (count) => {
    createRouter([{ path: "/", component: component() }, ...patternRoutes(count)]);

    // The first miss compiles every pattern once.
    expect(await countCompilations(() => navigate("/missing/a/b"))).toBe(count);
    // Later misses and matches at the end of the scan reuse them.
    expect(await countCompilations(() => navigate("/missing/c/d"))).toBe(0);
    expect(await countCompilations(() => navigate(`/r${count - 1}/7`))).toBe(0);
    expect(route().params.id).toBe("7");
  });

  it("are rebuilt for a route added after they were compiled", async () => {
    createRouter([{ path: "/", component: component() }, ...patternRoutes(60)]);
    await navigate("/missing/a/b");

    addRoute({ path: "/late/:slug", component: component() });
    await navigate("/late/hello");
    expect(route().params.slug).toBe("hello");
    expect(await countCompilations(() => navigate("/late/again"))).toBe(0);
    expect(route().params.slug).toBe("again");
  });

  it("stop matching a removed route", async () => {
    createRouter([{ path: "/", component: component() }, ...patternRoutes(60)]);
    await navigate("/r59/1");
    expect(route().params.id).toBe("1");

    removeRoute("/r59/:id");
    await navigate("/r59/2");
    expect(route().params.id).toBeUndefined();
  });
});
