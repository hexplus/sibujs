// A component that throws is replaced by an error message, so nothing can
// dispose what it had registered: it must be given back when it throws.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispose, registerDisposer } from "../../src/core/rendering/dispose";
import { span } from "../../src/core/rendering/html";
import { signal } from "../../src/core/signals/signal";
import { createHMRBoundary, registerHMR } from "../../src/devtools/hmr";
import { getSubscriberCount } from "../../src/devtools/introspect";
import { withErrorTracking } from "../../src/devtools/sourceMaps";
import { withBoundary } from "../../src/patterns/composable";
import { createChunkRegistry, lazyChunk } from "../../src/performance/chunkLoader";
import { defineRemoteComponent } from "../../src/platform/microfrontend";

const [value, setValue] = signal("a");
const subscribers = () => getSubscriberCount(value);
const tick = () => new Promise((r) => setTimeout(r, 0));

/** Binds `value`, then throws. */
function broken(reason: unknown = new Error("broken")): () => HTMLElement {
  return () => {
    span(value);
    throw reason;
  };
}
const working = () => span(value) as HTMLElement;

let before = 0;
beforeEach(() => {
  before = subscribers();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("a component that throws gives back its bindings", () => {
  it("withBoundary()", () => {
    const el = withBoundary("b", broken())();
    expect(el.textContent).toContain("broken");
    expect(subscribers()).toBe(before);
  });

  it("withBoundary(), when the result cannot be inserted", () => {
    const el = withBoundary("b", () => {
      working();
      return "text" as never;
    })();
    expect(el.querySelector("[data-sibu-boundary-error]")).not.toBeNull();
    expect(subscribers()).toBe(before);
  });

  it("withErrorTracking()", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const el = withErrorTracking("w", broken())();
    expect(el.textContent).toContain("broken");
    expect(subscribers()).toBe(before);
  });

  it("defineRemoteComponent()", async () => {
    const Remote = defineRemoteComponent("r", async () => ({ default: broken() }));
    const el = Remote();
    await tick();
    expect(el.textContent).toContain("broken");
    expect(subscribers()).toBe(before);
  });

  for (const reason of [new Error("broken"), "broken", null]) {
    it(`lazyChunk(), throwing ${reason === null ? "null" : typeof reason}`, async () => {
      const el = lazyChunk("c", async () => broken(reason), createChunkRegistry())();
      await tick();
      expect(el.textContent).toBe(`Failed to load chunk 'c': ${reason === null ? "null" : "broken"}`);
      expect(subscribers()).toBe(before);
    });
  }

  it("registerHMR() update, which keeps the old version", () => {
    const host = document.createElement("div");
    const hmr = registerHMR("main-review", working, host);
    expect(() => hmr.update(broken())).toThrow("broken");
    expect(subscribers()).toBe(before + 1);
    setValue("b");
    expect(host.textContent).toBe("b");
    hmr.dispose();
    expect(subscribers()).toBe(before);
  });

  it("createHMRBoundary() accept, which keeps the old version", () => {
    let accepted!: () => void;
    (globalThis as any).__SIBU_HMR_ACCEPT__ = (_id: string, cb: () => void) => {
      accepted = cb;
    };
    try {
      let fail = false;
      const boundary = createHMRBoundary("main-review");
      const wrapper = boundary.wrap(() => (fail ? broken()() : working()));
      boundary.accept();
      fail = true;
      expect(() => accepted()).toThrow("broken");
      expect(subscribers()).toBe(before + 1);
      dispose(wrapper);
      expect(subscribers()).toBe(before);
    } finally {
      (globalThis as any).__SIBU_HMR_ACCEPT__ = undefined;
    }
  });
});

describe("a component that works keeps its bindings until it is disposed", () => {
  const cases: Record<string, () => HTMLElement> = {
    withBoundary: () => withBoundary("b", working)(),
    withErrorTracking: () => withErrorTracking("w", working)(),
    defineRemoteComponent: () => defineRemoteComponent("r", async () => ({ default: working }))() as HTMLElement,
    lazyChunk: () => lazyChunk("c", async () => working, createChunkRegistry())(),
  };
  for (const [name, make] of Object.entries(cases)) {
    it(name, async () => {
      const el = make();
      await tick();
      setValue("x");
      setValue("y");
      expect(el.textContent).toBe("y");
      expect(subscribers()).toBe(before + 1);
      dispose(el);
      expect(subscribers()).toBe(before);
    });
  }

  it("defineRemoteComponent() disposes a component whose own build disposed the container", async () => {
    const cleanup = vi.fn();
    let el!: HTMLElement;
    const Remote = defineRemoteComponent("r", async () => ({
      default: () => {
        const node = working();
        registerDisposer(node, cleanup);
        dispose(el);
        return node;
      },
    }));
    el = Remote() as HTMLElement;
    await tick();
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(subscribers()).toBe(before);
    expect(el.textContent).toBe("Loading...");
  });
});
