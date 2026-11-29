import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resize } from "../src/browser/resize";
import { signal } from "../src/core/signals/signal";

describe("resize", () => {
  let observerCallback: ResizeObserverCallback;
  let observedElements: Element[];
  let disconnected: boolean;

  beforeEach(() => {
    observedElements = [];
    disconnected = false;

    vi.stubGlobal(
      "ResizeObserver",
      class MockResizeObserver {
        constructor(callback: ResizeObserverCallback) {
          observerCallback = callback;
        }
        observe(el: Element) {
          observedElements.push(el);
        }
        unobserve(el: Element) {
          observedElements = observedElements.filter((e) => e !== el);
        }
        disconnect() {
          disconnected = true;
          observedElements = [];
        }
      },
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns initial width and height of 0", () => {
    const el = document.createElement("div");
    const { width, height } = resize(() => el);
    expect(width()).toBe(0);
    expect(height()).toBe(0);
  });

  it("updates width and height when element resizes", () => {
    const el = document.createElement("div");
    const { width, height } = resize(() => el);

    observerCallback([{ contentRect: { width: 300, height: 200 } } as ResizeObserverEntry], {} as ResizeObserver);

    expect(width()).toBe(300);
    expect(height()).toBe(200);
  });

  it("handles null target gracefully", () => {
    const { width, height } = resize(() => null);
    expect(width()).toBe(0);
    expect(height()).toBe(0);
  });

  it("resets to 0 × 0 when the target becomes null, and measures again when it returns", () => {
    const el = document.createElement("div");
    const [target, setTarget] = signal<HTMLElement | null>(el);
    const { width, height, dispose } = resize(target);
    observerCallback([{ contentRect: { width: 300, height: 200 } } as ResizeObserverEntry], {} as ResizeObserver);
    expect([width(), height()]).toEqual([300, 200]);

    setTarget(null);
    expect(disconnected).toBe(true);
    expect([width(), height()]).toEqual([0, 0]);

    setTarget(el);
    expect(observedElements).toContain(el);
    observerCallback([{ contentRect: { width: 120, height: 80 } } as ResizeObserverEntry], {} as ResizeObserver);
    expect([width(), height()]).toEqual([120, 80]);
    dispose();
  });

  it("resets when a ref target is cleared", () => {
    const ref = { current: document.createElement("div") as HTMLElement | null };
    const [tick, setTick] = signal(0);
    const { width, dispose } = resize(() => {
      tick();
      return ref.current;
    });
    observerCallback([{ contentRect: { width: 50, height: 50 } } as ResizeObserverEntry], {} as ResizeObserver);
    ref.current = null;
    setTick(1);
    expect(width()).toBe(0);
    dispose();
  });

  it("cleans up on dispose", () => {
    const el = document.createElement("div");
    const { dispose } = resize(() => el);

    expect(observedElements).toContain(el);
    dispose();
    expect(disconnected).toBe(true);
  });
});
