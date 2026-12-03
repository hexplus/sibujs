// Review 5.0.1, F12: every observer of a query shows the shared request.
import { afterEach, describe, expect, it, vi } from "vitest";
import { signal } from "../../src/core/signals/signal";
import { __resetQueryCache, clearQueryCache, invalidateQueries, query } from "../../src/data/query";

const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function source() {
  const requests: { resolve(v: number): void; reject(e: unknown): void }[] = [];
  const fetcher = vi.fn(() => new Promise<number>((resolve, reject) => void requests.push({ resolve, reject })));
  return { fetcher, requests };
}
const fresh = { initialData: 1, staleTime: Number.POSITIVE_INFINITY, retry: { maxRetries: 0 } };

afterEach(() => __resetQueryCache());

describe("fetching() of observers sharing a query", () => {
  it("is true for all three during one request, and false after it", async () => {
    const { fetcher, requests } = source();
    const all = [1, 2, 3].map(() => query("shared", fetcher, fresh));
    const pending = all[0].refetch();
    expect(all.map((q) => q.fetching())).toEqual([true, true, true]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    requests[0].resolve(2);
    await pending;
    expect(all.map((q) => q.fetching())).toEqual([false, false, false]);
    expect(all.map((q) => q.data())).toEqual([2, 2, 2]);
    for (const q of all) q.dispose();
  });

  it("survives the one that started it, and ends on failure and cancellation", async () => {
    for (const error of [new Error("down"), new DOMException("stop", "AbortError")]) {
      const { fetcher, requests } = source();
      const a = query(`fail-${error.name}`, fetcher, fresh);
      const b = query(`fail-${error.name}`, fetcher, fresh);
      const pending = a.refetch();
      a.dispose();
      expect(b.fetching()).toBe(true);
      requests[0].reject(error);
      await pending;
      await settle();
      expect(b.fetching()).toBe(false);
      b.dispose();
    }
  });

  it("follows an observer to its new key", async () => {
    const { fetcher, requests } = source();
    const [key, setKey] = signal("k1");
    const a = query("k1", fetcher, fresh);
    const b = query(key, fetcher, fresh);
    void a.refetch();
    expect(b.fetching()).toBe(true);
    setKey("k2");
    expect(b.fetching()).toBe(false);
    setKey("k1");
    expect(b.fetching()).toBe(true);
    requests[0].resolve(2);
    await settle();
    expect(b.fetching()).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
    a.dispose();
    b.dispose();
  });

  it("covers invalidation and a cleared cache with one request each", async () => {
    const { fetcher, requests } = source();
    const a = query("inv", fetcher, fresh);
    const b = query("inv", fetcher, fresh);
    invalidateQueries("inv");
    expect([a.fetching(), b.fetching()]).toEqual([true, true]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    clearQueryCache();
    expect([a.fetching(), b.fetching()]).toEqual([true, true]);
    expect(fetcher).toHaveBeenCalledTimes(2);
    requests[0].resolve(5);
    await settle();
    expect([a.fetching(), b.fetching()]).toEqual([true, true]);
    requests[1].resolve(6);
    await settle();
    expect([a.fetching(), b.fetching()]).toEqual([false, false]);
    expect([a.data(), b.data()]).toEqual([6, 6]);
    a.dispose();
    b.dispose();
  });
});
