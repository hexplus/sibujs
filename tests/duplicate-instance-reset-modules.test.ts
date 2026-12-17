/**
 * `vi.resetModules()` / `jest.resetModules()` evaluates sibujs a second time
 * in the same process. The second copy finds the first copy's registry and
 * routes through it, so the two copies share one runtime; the "Multiple
 * instances" dev warning stays silent for that case (same version, test
 * runner) and still fires for a different version or outside a test runner.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const REACTIVE_KEY = Symbol.for("sibujs.reactive.v1");
const DUPLICATE = "Multiple instances of the reactive runtime";

type Registry = Record<symbol, { version: string; __dupWarned?: boolean } | undefined>;

const duplicateWarnings = (warn: { mock: { calls: unknown[][] } }) =>
  warn.mock.calls.filter((c) => String(c[0]).includes(DUPLICATE));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the duplicate-runtime warning after a module reset", () => {
  it("is silent for the same version under Vitest", async () => {
    await import("../src/reactivity/track");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.resetModules();
    await import("../src/reactivity/track");
    expect(duplicateWarnings(warn)).toEqual([]);
    // Not marked as warned: a later copy of another version still reports.
    expect((globalThis as unknown as Registry)[REACTIVE_KEY]?.__dupWarned).not.toBe(true);
  });

  it("is silent for the same version under Jest", async () => {
    await import("../src/reactivity/track");
    vi.stubEnv("VITEST", undefined);
    vi.stubEnv("JEST_WORKER_ID", "1");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.resetModules();
    await import("../src/reactivity/track");
    expect(duplicateWarnings(warn)).toEqual([]);
  });

  it("still fires outside a test runner", async () => {
    await import("../src/reactivity/track");
    vi.stubEnv("VITEST", undefined);
    vi.stubEnv("JEST_WORKER_ID", undefined);
    const registry = (globalThis as unknown as Registry)[REACTIVE_KEY];
    if (registry) registry.__dupWarned = false;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.resetModules();
    await import("../src/reactivity/track");
    expect(duplicateWarnings(warn)).toHaveLength(1);
    if (registry) registry.__dupWarned = false;
  });

  it("still fires for a different version under a test runner", async () => {
    await import("../src/reactivity/track");
    const registry = (globalThis as unknown as Registry)[REACTIVE_KEY];
    expect(registry).toBeDefined();
    const version = registry!.version;
    registry!.version = "0.0.0-other";
    registry!.__dupWarned = false;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      vi.resetModules();
      await import("../src/reactivity/track");
    } finally {
      registry!.version = version;
      registry!.__dupWarned = false;
    }
    expect(duplicateWarnings(warn)).toHaveLength(1);
  });
});

describe("two copies after a module reset share one runtime", () => {
  const load = async () => ({
    core: await import("../index"),
    data: await import("../data"),
    router: await import("../src/plugins/router"),
  });

  it("signals, effects, deriveds, batching, bindings, the router and the query cache", async () => {
    const A = await load();
    vi.resetModules();
    const B = await load();
    expect(B.core.signal).not.toBe(A.core.signal);

    // A signal from one copy drives an effect from the other.
    const [count, setCount] = A.core.signal(0);
    const seen: number[] = [];
    const stop = B.core.effect(() => void seen.push(count()));
    setCount(1);
    expect(seen).toEqual([0, 1]);
    stop();

    // A derived and a batch from the other copy.
    const doubled = B.core.derived(() => count() * 2);
    B.core.batch(() => setCount(5));
    expect(doubled()).toBe(10);

    // A binding built by one copy inside a tree mounted by the other.
    const root = document.createElement("div");
    const mounted = A.core.mount(() => B.core.div(() => `n=${count()}`), root);
    setCount(7);
    expect(root.textContent).toBe("n=7");
    mounted.unmount();

    // The router one copy created is the one the other reads.
    history.replaceState(null, "", "/x");
    A.router.createRouter([{ path: "/x", component: () => document.createElement("p") }], { mode: "history" });
    await B.router.routerReady();
    expect(B.router.route().path).toBe("/x");
    B.router.destroyRouter();

    // One query cache: one fetch for a key observed through both copies.
    let calls = 0;
    const q1 = A.data.query("reset-shared", async () => ++calls);
    const q2 = B.data.query("reset-shared", async () => ++calls);
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toBe(1);
    expect(q2.data()).toBe(1);
    q1.dispose();
    q2.dispose();
  });
});
