import { afterEach, describe, expect, it, vi } from "vitest";
import { renderRoute } from "../../src/platform/renderRoute";
import { type NavigationResult, navigate, type RouteDef } from "../../src/plugins/router";

// Re-review of PR #120 at 89b1044, finding S01: a server render must answer with
// the navigation that finished the router's start, not the one it superseded.
// The first route's `beforeEnter` starts `/next` and lets its own navigation go on;
// only `/next`'s guard outcome changes between the cases.

const page = () => document.createElement("div");

async function handOver(nextGuard?: RouteDef["beforeEnter"]) {
  let replacement: Promise<NavigationResult> | undefined;
  const result = await renderRoute(
    [
      {
        path: "/first",
        component: page,
        beforeEnter: () => {
          replacement = navigate("/next");
          return true;
        },
      },
      { path: "/next", component: page, render: "client", ...(nextGuard ? { beforeEnter: nextGuard } : {}) },
      { path: "/landing", component: page, render: "client" },
    ],
    "/first",
  );
  expect(replacement).toBeDefined();
  return { result, replacement: (await replacement) as NavigationResult };
}

describe("S01: renderRoute() publishes the terminal bootstrap owner's outcome", () => {
  afterEach(() => vi.restoreAllMocks());

  it("answers 200 with the committed route of a successor that commits", async () => {
    const { result, replacement } = await handOver();
    expect(replacement.success).toBe(true);
    expect(result.status).toBe(200);
    expect(result.failure).toBeNull();
    expect(result.route?.path).toBe("/next");
  });

  it("answers 403 with a guard failure for a refused successor", async () => {
    const { result, replacement } = await handOver(() => false);
    expect(replacement.success).toBe(false);
    expect(result.status).toBe(403);
    expect(result.failure).toBe("guard");
  });

  it("answers the successor's guard redirect", async () => {
    const { result } = await handOver(() => "/landing");
    expect(result.status).toBe(302);
    expect(result.location).toBe("/landing");
    expect(result.redirectBy).toBe("guard");
    expect(result.failure).toBeNull();
  });

  it("classifies a successor's genuine fault as an error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { result, replacement } = await handOver(() => {
      throw new Error("guard crashed");
    });
    expect(replacement.success).toBe(false);
    expect(result.status).toBe(500);
    expect(result.failure).toBe("error");
  });

  it("control: an ordinary guard redirect without a successor", async () => {
    const result = await renderRoute(
      [
        { path: "/first", component: page, beforeEnter: () => "/landing" },
        { path: "/landing", component: page, render: "client" },
      ],
      "/first",
    );
    expect(result.status).toBe(302);
    expect(result.location).toBe("/landing");
    expect(result.redirectBy).toBe("guard");
  });
});
