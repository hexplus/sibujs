/**
 * `query().isStale()` turns true when `staleTime` elapses, and readers are
 * notified. The derived used to depend only on data/update time, so time
 * passing never invalidated it and a fresh query read as fresh forever.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effect } from "../src/core/signals/effect";
import { __resetQueryCache, query } from "../src/data/query";

describe("query isStale expiry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    __resetQueryCache();
  });

  it("flips to stale and notifies readers once staleTime elapses", async () => {
    const q = query("stale-expiry", async () => "value", { staleTime: 1_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(q.data()).toBe("value");

    const seen: boolean[] = [];
    const stop = effect(() => {
      seen.push(q.isStale());
    });
    expect(seen).toEqual([false]);

    await vi.advanceTimersByTimeAsync(999);
    expect(q.isStale()).toBe(false);
    expect(seen).toEqual([false]);

    await vi.advanceTimersByTimeAsync(1);
    expect(seen).toEqual([false, true]);
    expect(q.isStale()).toBe(true);

    stop();
    q.dispose();
  });

  it("re-arms for new data after a refetch", async () => {
    let n = 0;
    const q = query("stale-rearm", async () => ++n, { staleTime: 500 });
    await vi.advanceTimersByTimeAsync(0);
    expect(q.data()).toBe(1);
    const stop = effect(() => {
      q.isStale();
    });

    await vi.advanceTimersByTimeAsync(500);
    expect(q.isStale()).toBe(true);

    await q.refetch();
    expect(q.data()).toBe(2);
    expect(q.isStale()).toBe(false);

    await vi.advanceTimersByTimeAsync(500);
    expect(q.isStale()).toBe(true);

    stop();
    q.dispose();
  });

  it("leaves no timer behind after dispose", async () => {
    const q = query("stale-dispose", async () => "value", { staleTime: 60_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(q.data()).toBe("value");
    expect(q.isStale()).toBe(false);
    const before = vi.getTimerCount();

    q.dispose();

    // The stale timer is gone; only the cache GC timer may be scheduled.
    expect(vi.getTimerCount()).toBeLessThanOrEqual(before);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(q.isStale()).toBe(false);
  });

  it("schedules nothing for an infinite staleTime", async () => {
    const q = query("stale-infinite", async () => "value", { staleTime: Number.POSITIVE_INFINITY });
    await vi.advanceTimersByTimeAsync(0);
    expect(q.data()).toBe("value");
    const before = vi.getTimerCount();
    expect(q.isStale()).toBe(false);
    expect(vi.getTimerCount()).toBe(before);
    q.dispose();
  });
});
