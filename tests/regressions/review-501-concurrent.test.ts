// Review 5.0.1, F15 (deferredValue), F16 (transitionState) and F18 (uniqueId).
import { afterEach, describe, expect, it, vi } from "vitest";
import { setRuntimeErrorHandler } from "../../src/core/errors";
import { signal } from "../../src/core/signals/signal";
import { runInSSRContext, withSSR } from "../../src/core/ssr-context";
import {
  deferredValue,
  resetIdCounter,
  setIdPrefix,
  startTransition,
  transitionState,
  uniqueId,
} from "../../src/performance/concurrent";
import { flushScheduler, pendingTasks } from "../../src/performance/scheduler";
import { getSubscriberCount } from "../../src/reactivity/track";

const subscribers = (getter: unknown) => getSubscriberCount((getter as { __signal: never }).__signal);

afterEach(() => {
  flushScheduler();
  resetIdCounter();
  setIdPrefix("sibu");
});

describe("deferredValue().dispose()", () => {
  it("releases the source, the queued update and later changes", () => {
    const [source, setSource] = signal(1);
    const many = Array.from({ length: 50 }, () => deferredValue(source));
    flushScheduler();
    expect(subscribers(source)).toBe(50);
    setSource(2);
    for (const d of many) d.dispose();
    for (const d of many) d.dispose();
    expect(subscribers(source)).toBe(0);
    expect(pendingTasks()).toBe(0);
    setSource(3);
    expect(pendingTasks()).toBe(0);
    flushScheduler();
    expect(many.map((d) => d()).every((v) => v === 1)).toBe(true);
  });

  it("works before the first flush and from inside its own update", () => {
    const [source, setSource] = signal(1);
    const early = deferredValue(source);
    early.dispose();
    expect(pendingTasks()).toBe(0);

    const late = deferredValue(source);
    flushScheduler();
    const off = deferredValue(() => {
      if (late() === 2) late.dispose();
      return late();
    });
    setSource(2);
    flushScheduler();
    setSource(3);
    flushScheduler();
    expect(late()).toBe(2);
    off.dispose();
    expect(subscribers(source)).toBe(0);
  });

  it("queues one update for a burst of changes", () => {
    const [source, setSource] = signal(0);
    const d = deferredValue(source);
    for (let i = 1; i <= 20; i++) setSource(i);
    expect(pendingTasks()).toBe(1);
    flushScheduler();
    expect(d()).toBe(20);
    d.dispose();
  });
});

describe("transitionState", () => {
  it("ends when the callback throws, and the error is reported", () => {
    const seen: unknown[] = [];
    setRuntimeErrorHandler((error) => void seen.push(error));
    const [pending, start] = transitionState();
    const boom = new Error("callback failed");
    start(() => {
      throw boom;
    });
    expect(pending()).toBe(true);
    flushScheduler();
    expect(pending()).toBe(false);
    expect(seen).toEqual([boom]);
    setRuntimeErrorHandler(null);
  });

  it("stays pending until the last of several ends", () => {
    const [pending, start] = transitionState();
    const log: boolean[] = [];
    start(() => {
      log.push(pending());
      start(() => {
        log.push(pending());
      });
      startTransition(() => log.push(pending()));
    });
    start(() => log.push(pending()));
    flushScheduler();
    expect(log).toEqual([true, true, true, true]);
    expect(pending()).toBe(false);
  });
});

describe("uniqueId in server requests", () => {
  it("counts per request, whatever the order they finish in", async () => {
    const request = (count: number, gate: Promise<unknown>) =>
      runInSSRContext(async () => {
        resetIdCounter();
        const out = [uniqueId()];
        for (let i = 1; i < count; i++) {
          await gate;
          out.push(uniqueId());
        }
        return out;
      });
    let open!: () => void;
    const gate = new Promise<void>((r) => {
      open = r;
    });
    const a = request(3, gate);
    const b = await request(2, Promise.resolve());
    open();
    expect(b).toEqual(["sibu-0", "sibu-1"]);
    expect(await a).toEqual(["sibu-0", "sibu-1", "sibu-2"]);
  });

  it("matches a fresh client, and leaves the client's counter alone", () => {
    expect(uniqueId()).toBe("sibu-0");
    const server = runInSSRContext(() => [uniqueId(), uniqueId("label")]);
    expect(server).toEqual(["sibu-0", "sibu-1-label"]);
    expect(uniqueId()).toBe("sibu-1");
  });

  it("keeps a request's prefix to itself and starts from the page's", () => {
    setIdPrefix("app");
    expect(
      runInSSRContext(() => {
        const first = uniqueId();
        setIdPrefix("own");
        return [first, uniqueId()];
      }),
    ).toEqual(["app-0", "own-1"]);
    expect(runInSSRContext(() => uniqueId())).toBe("app-0");
    expect(uniqueId()).toBe("app-0");
  });

  it("shares the request's counter inside withSSR", () => {
    expect(runInSSRContext(() => [uniqueId(), withSSR(() => uniqueId()), uniqueId()])).toEqual([
      "sibu-0",
      "sibu-1",
      "sibu-2",
    ]);
  });

  it("shares one client counter between duplicate copies", async () => {
    expect(uniqueId()).toBe("sibu-0");
    vi.resetModules();
    const copy = await import("../../src/performance/concurrent");
    expect(copy.uniqueId).not.toBe(uniqueId);
    expect(copy.uniqueId()).toBe("sibu-1");
    expect(runInSSRContext(() => [uniqueId(), copy.uniqueId()])).toEqual(["sibu-0", "sibu-1"]);
  });
});
