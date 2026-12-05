import { afterEach, describe, expect, it, vi } from "vitest";
import { Suspense } from "../../src/core/rendering/lazy";
import { derived } from "../../src/core/signals/derived";
import { signal } from "../../src/core/signals/signal";
import { mutation } from "../../src/data/mutation";
import { clearPerformanceData, getPerformanceReport, perfTracker } from "../../src/devtools/debug";
import { getActiveDevTools, initDevTools } from "../../src/devtools/devtools";
import { captureSignalGraph, createTraceProfiler } from "../../src/devtools/signalGraph";
import { createRouter, destroyRouter, Suspense as RouterSuspense } from "../../src/plugins/router";
import { fileUpload } from "../../src/widgets/FileUpload";

// Framework issues found while reviewing the documentation site's examples.

const g = globalThis as unknown as Record<string, unknown>;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe("perfTracker after clearPerformanceData()", () => {
  it("keeps recording for a tracker created before the clear", () => {
    const tracker = perfTracker("docs-review-widget");
    tracker.startMeasure();
    tracker.endMeasure();
    expect(tracker.getRenderCount()).toBe(1);

    clearPerformanceData();
    expect(tracker.getRenderCount()).toBe(0);

    tracker.startMeasure();
    tracker.endMeasure();
    tracker.startMeasure();
    tracker.endMeasure();
    expect(tracker.getRenderCount()).toBe(2);
    expect(getPerformanceReport()["docs-review-widget"]?.count).toBe(2);
  });
});

describe("mutation()", () => {
  afterEach(() => {
    getActiveDevTools()?.destroy();
    delete g.__SIBU_DEVTOOLS_GLOBAL_HOOK__;
  });

  it("adds no derived to the devtools inventory", () => {
    initDevTools({ expose: false });
    const before = captureSignalGraph().nodes.filter((n) => n.kind === "derived").length;
    const m = mutation(async (n: number) => n * 2);
    expect(m.isIdle()).toBe(true);
    expect(m.isSuccess()).toBe(false);
    const after = captureSignalGraph().nodes.filter((n) => n.kind === "derived").length;
    expect(after).toBe(before);
  });

  it("isSuccess and isIdle stay reactive", async () => {
    const m = mutation(async (n: number) => n * 2);
    expect(m.isIdle()).toBe(true);
    await m.mutateAsync(2);
    expect(m.isIdle()).toBe(false);
    expect(m.isSuccess()).toBe(true);
    expect(m.data()).toBe(4);
  });

  it("dispose() cancels an in-flight run and restores the settled state", async () => {
    let seen: AbortSignal | undefined;
    const m = mutation(
      (_n: number, signal?: AbortSignal) =>
        new Promise<number>((resolve, reject) => {
          seen = signal;
          signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
          setTimeout(() => resolve(1), 1000);
        }),
    );
    const pending = m.mutateAsync(1);
    expect(m.loading()).toBe(true);
    m.dispose();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(seen?.aborted).toBe(true);
    expect(m.loading()).toBe(false);
    expect(m.isIdle()).toBe(true);
    expect(m.error()).toBeUndefined();
  });
});

describe("signal graph tools with devtools enabled in a production build", () => {
  let prevDev: unknown;
  afterEach(() => {
    getActiveDevTools()?.destroy();
    delete g.__SIBU_DEVTOOLS_GLOBAL_HOOK__;
    if (prevDev === undefined) delete g.__SIBU_DEV__;
    else g.__SIBU_DEV__ = prevDev;
  });

  it("captures the inventory once initDevTools({ enabled: true }) installed the hook", () => {
    prevDev = g.__SIBU_DEV__;
    g.__SIBU_DEV__ = false;
    initDevTools({ enabled: true, expose: false });
    // A production build reports effects and deriveds (signals register in
    // development only).
    const [count] = signal(1);
    const doubled = derived(() => count() * 2, { name: "prod-doubled" });
    doubled();
    const snap = captureSignalGraph();
    expect(snap.nodes.some((n) => n.name === "prod-doubled")).toBe(true);
    const profiler = createTraceProfiler();
    expect(profiler.isRecording()).toBe(true);
    profiler.stop();
  });
});

describe("Suspense content as the second argument", () => {
  afterEach(() => {
    try {
      destroyRouter();
    } catch {}
  });

  it("core Suspense renders the positional content", async () => {
    const el = Suspense({ fallback: () => document.createTextNode("loading") }, () => {
      const d = document.createElement("div");
      d.textContent = "content";
      return d;
    });
    document.body.appendChild(el);
    await tick(10);
    expect(el.textContent).toBe("content");
    el.remove();
  });

  it("core Suspense still accepts the nodes prop", async () => {
    const el = Suspense({
      fallback: () => document.createTextNode("loading"),
      nodes: () => {
        const d = document.createElement("div");
        d.textContent = "legacy";
        return d;
      },
    });
    document.body.appendChild(el);
    await tick(10);
    expect(el.textContent).toBe("legacy");
    el.remove();
  });

  it("router Suspense renders the positional content", async () => {
    createRouter([{ path: "/", component: () => document.createElement("div") }]);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const node = RouterSuspense({ fallback: () => document.createElement("span") }, async () => {
      const d = document.createElement("div");
      d.className = "router-suspense-content";
      d.textContent = "routed";
      return d;
    });
    host.appendChild(node);
    await tick(30);
    expect(host.querySelector(".router-suspense-content")?.textContent).toBe("routed");
    host.remove();
  });
});

describe("fileUpload drop zone label", () => {
  it("contains no em dash", () => {
    const up = fileUpload();
    const input = document.createElement("input");
    input.type = "file";
    const dropZone = document.createElement("div");
    const unbind = up.bind({ input, dropZone });
    const label = dropZone.getAttribute("aria-label") ?? "";
    expect(label).toBe("File drop zone: click or press Enter to browse");
    unbind();
    vi.restoreAllMocks();
  });
});
