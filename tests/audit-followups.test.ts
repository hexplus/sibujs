import { afterEach, describe, expect, it } from "vitest";
import { initDevTools } from "../src/devtools/devtools";
import { captureSignalGraph } from "../src/devtools/signalGraph";
import { type NormalizedSchema, normalize } from "../src/performance/normalize";
import { createAction } from "../src/platform/routeActions";
import { lazyModule } from "../src/plugins/modular";
import { createRouter, destroyRouter, navigate, route } from "../src/plugins/router";

describe("lazyModule — caches a loader that resolves to undefined/falsy (D11)", () => {
  it("invokes the loader only once even when it resolves to undefined", async () => {
    let calls = 0;
    const m = lazyModule(async () => {
      calls++;
      return undefined;
    });
    await m.get();
    await m.get();
    await m.get();
    expect(calls).toBe(1);
    expect(m.loaded).toBe(true);
  });
});

describe("normalize — child relations default to id, not the parent idKey (D12)", () => {
  it("normalizes a child with the default id key when the parent has a custom one", () => {
    const schema: NormalizedSchema = {
      name: "post",
      idKey: "postId",
      relations: { author: "user" },
    };
    const data = { postId: "p1", title: "Hello", author: { id: "u1", name: "Alice" } };

    const { entities } = normalize(data, schema);

    expect((entities.user as Record<string, unknown>).u1).toMatchObject({ id: "u1", name: "Alice" });
    // Before the fix the child reused the parent idKey ("postId") → String(undefined).
    expect((entities.user as Record<string, unknown>).undefined).toBeUndefined();
  });
});

describe("createAction — a slow older submit cannot clobber a newer one (D7)", () => {
  it("keeps the latest run's result even when an earlier run resolves later", async () => {
    let resolveFirst!: (v: string) => void;
    let resolveSecond!: (v: string) => void;

    const action = createAction<string>((input) => {
      const id = (input as { id: number }).id;
      return new Promise<string>((resolve) => {
        if (id === 1) resolveFirst = resolve;
        else resolveSecond = resolve;
      });
    });

    const p1 = action.submit({ id: 1 });
    const p2 = action.submit({ id: 2 });

    // The newer (second) submit resolves first.
    resolveSecond("second");
    await p2;
    expect(action.data()).toBe("second");
    expect(action.loading()).toBe(false);

    // The older (first) submit resolves late — it must NOT overwrite state.
    resolveFirst("first");
    await p1;
    expect(action.data()).toBe("second");
  });
});

describe("router — a broad param route does not shadow a more specific one (D16)", () => {
  afterEach(() => {
    try {
      destroyRouter();
    } catch {}
    window.history.replaceState({}, "", "/");
  });

  it("matches the more specific route even when the broad one is registered first", async () => {
    createRouter([
      // Broad two-param route registered FIRST — registration order used to win.
      { path: "/:section/:item", component: () => document.createElement("div") },
      // More specific (one static segment) route registered second.
      { path: "/users/:id", component: () => document.createElement("div") },
    ]);

    await navigate("/users/42");

    // Specificity wins: params come from "/users/:id", not "/:section/:item".
    expect(route().params).toEqual({ id: "42" });
  });
});

describe("captureSignalGraph — the real devtools hook exposes the node inventory (D4)", () => {
  afterEach(() => {
    delete (globalThis as unknown as Record<string, unknown>).__SIBU_DEVTOOLS_GLOBAL_HOOK__;
  });

  it("reports id/name/kind/value for tracked nodes (was always-empty before wiring)", () => {
    initDevTools();
    const hook = (
      globalThis as unknown as {
        __SIBU_DEVTOOLS_GLOBAL_HOOK__: { nodes: Map<number, unknown> };
      }
    ).__SIBU_DEVTOOLS_GLOBAL_HOOK__;

    hook.nodes.set(1, { id: 1, type: "signal", name: "count", ref: { value: 42, __sc: 1 }, createdAt: 0 });
    hook.nodes.set(2, { id: 2, type: "computed", name: "doubled", ref: { _v: 84, __sc: 0 }, createdAt: 0 });
    hook.nodes.set(3, { id: 3, type: "effect", name: "logger", ref: {}, createdAt: 0 });

    const snap = captureSignalGraph();
    const byId = Object.fromEntries(snap.nodes.map((n) => [n.id, n]));

    expect(byId["1"]).toMatchObject({ name: "count", kind: "signal", value: "42" });
    expect(byId["2"]).toMatchObject({ name: "doubled", kind: "derived", value: "84" }); // computed -> "derived"
    expect(byId["3"]).toMatchObject({ name: "logger", kind: "effect", value: "undefined" });

    // Edge identities aren't tracked by the lightweight registry → 0 edges.
    expect(snap.edgeCount).toBe(0);
  });
});
