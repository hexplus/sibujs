import { afterEach, describe, expect, it } from "vitest";
import { getActiveDevTools, initDevTools } from "../src/devtools/devtools";
import { timeline } from "../src/patterns/timeTravel";

type Hook = { nodes: Map<number, { type: string }> };

const computedCount = (): number =>
  [
    ...(globalThis as unknown as { __SIBU_DEVTOOLS_GLOBAL_HOOK__: Hook }).__SIBU_DEVTOOLS_GLOBAL_HOOK__.nodes.values(),
  ].filter((n) => n.type === "computed").length;

afterEach(() => {
  getActiveDevTools()?.destroy();
  const g = globalThis as unknown as Record<string, unknown>;
  delete g.__SIBU_DEVTOOLS_GLOBAL_HOOK__;
  delete g.__SIBU__;
  delete (window as unknown as Record<string, unknown>).__SIBU_DEVTOOLS__;
});

describe("timeline().dispose()", () => {
  it("removes its three DevTools entries and freezes the derived values", () => {
    initDevTools();
    const t = timeline(0);
    t.set(1);
    expect(t.value()).toBe(1);
    expect(t.canUndo()).toBe(true);
    expect(t.canRedo()).toBe(false);
    expect(computedCount()).toBe(3);

    t.dispose();
    expect(computedCount()).toBe(0);

    t.undo();
    expect(t.value()).toBe(1);
    expect(t.canUndo()).toBe(true);
    expect(() => t.dispose()).not.toThrow();
  });
});
