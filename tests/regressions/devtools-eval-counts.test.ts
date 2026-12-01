import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { derived } from "../../src/core/signals/derived";
import { effect } from "../../src/core/signals/effect";
import { signal } from "../../src/core/signals/signal";
import { devState, getActiveDevTools, initDevTools } from "../../src/devtools/devtools";
import { captureSignalGraph, diffSignalGraphs } from "../../src/devtools/signalGraph";

// The default devtools hook reported `evalCount: 0` for every node, so
// `diffSignalGraphs().reevaluated` was always empty; and `initDevTools({
// maxSignals })` accepted the cap but never applied it.

type Hook = { emit: (event: string, payload: unknown) => void; nodes: Map<number, unknown> };

const getHook = (): Hook => (globalThis as unknown as Record<string, Hook>).__SIBU_DEVTOOLS_GLOBAL_HOOK__;

function cleanup(): void {
  getActiveDevTools()?.destroy();
  delete (globalThis as unknown as Record<string, unknown>).__SIBU_DEVTOOLS_GLOBAL_HOOK__;
}

beforeEach(cleanup);
afterEach(cleanup);

describe("devtools evaluation counts", () => {
  it("counts a derived's re-evaluations, so diffSignalGraphs reports it as reevaluated", () => {
    initDevTools({ expose: false });
    const [count, setCount] = signal(1, { name: "count" });
    const double = derived(() => count() * 2, { name: "double" });
    const other = derived(() => 1, { name: "untouched" });
    expect(double()).toBe(2);
    other();

    const before = captureSignalGraph();
    const doubleBefore = before.nodes.find((n) => n.name === "double");
    expect(doubleBefore?.evalCount).toBe(0);

    setCount(2);
    expect(double()).toBe(4);
    setCount(3);
    expect(double()).toBe(6);

    const after = captureSignalGraph();
    expect(after.nodes.find((n) => n.name === "double")?.evalCount).toBe(2);
    const { reevaluated } = diffSignalGraphs(before, after);
    expect(reevaluated.map((n) => n.name)).toEqual(["double"]);
  });

  it("counts the re-runs of a real effect created after initDevTools", () => {
    initDevTools({ expose: false });
    const [count, setCount] = signal(0);
    const seen: number[] = [];
    const stop = effect(() => {
      seen.push(count());
    });
    const before = captureSignalGraph();
    const nodeBefore = before.nodes.find((n) => n.kind === "effect");
    expect(nodeBefore?.evalCount).toBe(0);
    setCount(1);
    setCount(2);
    const after = captureSignalGraph();
    expect(seen).toEqual([0, 1, 2]);
    expect(after.nodes.find((n) => n.kind === "effect")?.evalCount).toBe(2);
    expect(diffSignalGraphs(before, after).reevaluated.map((n) => n.kind)).toEqual(["effect"]);
    stop();
  });

  it("counts effect runs reported through effect:run", () => {
    initDevTools({ expose: false });
    const hook = getHook();
    const effectFn = () => {};
    hook.emit("effect:create", { effectFn });
    const before = captureSignalGraph();
    hook.emit("effect:run", { effectFn, runCount: 1 });
    hook.emit("effect:run", { effectFn, runCount: 2 });
    const after = captureSignalGraph();
    const node = after.nodes.find((n) => n.kind === "effect");
    expect(node?.evalCount).toBe(2);
    expect(diffSignalGraphs(before, after).reevaluated).toHaveLength(1);
  });
});

describe("initDevTools({ maxSignals })", () => {
  it("keeps at most maxSignals nodes, dropping the oldest", () => {
    initDevTools({ expose: false, maxSignals: 3 });
    for (let i = 0; i < 5; i++) signal(i, { name: `s${i}` });
    const names = captureSignalGraph().nodes.map((n) => n.name);
    expect(names).toEqual(["s2", "s3", "s4"]);
    expect(getActiveDevTools()?.getSignals()).toHaveLength(3);
  });

  it("does not cap the inventory when maxSignals is not set", () => {
    initDevTools({ expose: false });
    for (let i = 0; i < 5; i++) signal(i);
    expect(captureSignalGraph().nodes).toHaveLength(5);
  });

  it("devState still names its node when the inventory is at the cap", () => {
    initDevTools({ expose: false, maxSignals: 2 });
    signal(0);
    signal(1);
    devState("Cart.total", 10);
    const names = captureSignalGraph().nodes.map((n) => n.name);
    expect(names).toContain("Cart.total");
    expect(names).toHaveLength(2);
  });
});
