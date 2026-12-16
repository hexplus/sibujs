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

// The re-review's remaining acceptance criteria for S01, beyond its five cases.
describe("S01 acceptance: the terminal bootstrap owner's outcome, under options", () => {
  afterEach(() => vi.restoreAllMocks());

  it("uses a configured rejectStatus for a refused successor", async () => {
    const result = await renderRoute(
      [
        {
          path: "/first",
          component: page,
          beforeEnter: () => {
            void navigate("/next");
            return true;
          },
        },
        { path: "/next", component: page, render: "client", beforeEnter: () => false },
      ],
      "/first",
      { rejectStatus: 401 },
    );
    expect(result.status).toBe(401);
    expect(result.failure).toBe("guard");
  });

  it("prefixes a successor's guard redirect with the router base", async () => {
    const result = await renderRoute(
      [
        {
          path: "/first",
          component: page,
          beforeEnter: () => {
            void navigate("/next");
            return true;
          },
        },
        { path: "/next", component: page, render: "client", beforeEnter: () => "/landing" },
        { path: "/landing", component: page, render: "client" },
      ],
      "/app/first",
      { router: { base: "/app" } },
    );
    expect(result.status).toBe(302);
    expect(result.location).toBe("/app/landing");
    expect(result.redirectBy).toBe("guard");
  });

  it("follows several supersessions to the last owner", async () => {
    const result = await renderRoute(
      [
        {
          path: "/first",
          component: page,
          beforeEnter: () => {
            void navigate("/second");
            return true;
          },
        },
        {
          path: "/second",
          component: page,
          beforeEnter: () => {
            void navigate("/third");
            return true;
          },
        },
        { path: "/third", component: page, render: "client" },
      ],
      "/first",
    );
    expect(result.status).toBe(200);
    expect(result.failure).toBeNull();
    expect(result.route?.path).toBe("/third");
  });

  it("is not changed by a navigation made after the outcome is in", async () => {
    let later: Promise<NavigationResult> | undefined;
    const result = await renderRoute(
      [
        {
          path: "/first",
          component: page,
          render: "client",
          beforeEnter: () => {
            // After the bootstrap settles: never part of it.
            setTimeout(() => {
              later = navigate("/other");
            }, 0);
            return true;
          },
        },
        { path: "/other", component: page, render: "client", beforeEnter: () => false },
      ],
      "/first",
    );
    expect(result.status).toBe(200);
    expect(result.route?.path).toBe("/first");
    await new Promise((r) => setTimeout(r, 5));
    await later;
    expect(result.status).toBe(200);
  });
});
