/**
 * PR #121 review findings.
 *
 * 1. A request cancelled through the `signal` option could still commit: the
 *    extra signal aborts the request's controller, but a fetcher that ignores
 *    its signal resolves anyway, `withRetry` returns the value, and the
 *    request still owned its entry (query) or run (infiniteQuery). It also
 *    kept the request slot until that fetcher settled, so nothing newer could
 *    start. A cancelled request now ends at once, through the same path as a
 *    fetcher that rejects with an AbortError, and its late value is dropped.
 * 2. `query().dispose()` of a key's last observer abandons the request a
 *    microtask later, and abandoning used to clear the entry's GC timer that
 *    the same dispose had just armed: the entry stayed in the cache forever.
 *    Abandoning a request no longer touches the entry's collection.
 *    `cacheTime: Infinity` (a timer delay that overflows and fires at once)
 *    now keeps the entry, as a negative value does.
 * 3. The role queries named a control inside a `<label>` by the label's whole
 *    text, the control's own included: a wrapped `<select>` was named
 *    "Country Chile Costa Rica". The control's subtree is now left out.
 *
 * Asynchronous work is driven by deferred promises and fake timers; nothing
 * waits on real time.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { p } from "../../src/core/rendering/html";
import { signal } from "../../src/core/signals/signal";
import { infiniteQuery } from "../../src/data/infiniteQuery";
import {
  __resetQueryCache,
  clearQueryCache,
  getQueryData,
  invalidateQueries,
  query,
  setQueryData,
} from "../../src/data/query";
import { resource } from "../../src/data/resource";
import { renderToStringAsync } from "../../src/platform/ssrAsync";
import { findByRole, queryAllByRole, queryByRole, render, unmountAll } from "../../src/testing";
import { accessibleName, roleOf } from "../../src/testing/roles";
import { __resetTransfer } from "../../src/utils/transfer";

interface RawEntry {
  data: unknown;
  promise: unknown;
  gcTimer: unknown;
}
const CACHE_KEY = Symbol.for("sibujs.query.cache.v1");
const rawCache = (): Map<string, RawEntry> =>
  (globalThis as unknown as Record<symbol, Map<string, RawEntry>>)[CACHE_KEY];

/** Lets every queued microtask (and the ones they queue) run. */
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/**
 * A fetcher that IGNORES its signal: each call returns a promise only the test
 * settles. Records the signal and how often it was called.
 */
function ignoring<T>() {
  const calls: { signal: AbortSignal; resolve: (v: T) => void; reject: (e: unknown) => void }[] = [];
  const fetcher = vi.fn(
    ({ signal }: { signal: AbortSignal }) =>
      new Promise<T>((resolve, reject) => {
        calls.push({ signal, resolve, reject });
      }),
  );
  return { calls, fetcher };
}

/** A fetcher that rejects with an AbortError when its signal aborts, as `fetch()` does. */
function cooperative<T>() {
  const calls: { signal: AbortSignal; resolve: (v: T) => void }[] = [];
  const fetcher = vi.fn(
    ({ signal }: { signal: AbortSignal }) =>
      new Promise<T>((resolve, reject) => {
        calls.push({ signal, resolve });
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      }),
  );
  return { calls, fetcher };
}

afterEach(() => {
  vi.useRealTimers();
  __resetQueryCache();
  unmountAll();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

// ─── Finding 1: a cancelled request cannot commit ───────────────────────────

describe("Finding 1: query() cancelled through `signal` with a fetcher that ignores it", () => {
  it("1.1 does not commit the late value or call onSuccess, and ends the request at once", async () => {
    const extra = new AbortController();
    const { calls, fetcher } = ignoring<string>();
    const onSuccess = vi.fn();
    const onError = vi.fn();
    const onSettled = vi.fn();
    const q = query("f1-1", fetcher, { signal: extra.signal, onSuccess, onError, onSettled });
    expect(q.fetching()).toBe(true);

    extra.abort();
    await flush();
    // Ended now, not when the fetcher gets round to settling.
    expect(calls[0].signal.aborted).toBe(true);
    expect(q.fetching()).toBe(false);
    expect(rawCache().get("f1-1")?.promise).toBeNull();
    expect(onSettled).toHaveBeenCalledTimes(1);

    calls[0].resolve("late");
    await flush();
    expect(q.data()).toBeUndefined();
    expect(getQueryData("f1-1")).toBeUndefined();
    expect(q.dataUpdatedAt()).toBe(0);
    expect(q.error()).toBeUndefined();
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledTimes(1);
    q.dispose();
  });

  it("1.2 a cancelled background refetch keeps the cached data and its timestamp", async () => {
    const extra = new AbortController();
    const { calls, fetcher } = ignoring<string>();
    const q = query("f1-2", fetcher, { signal: extra.signal });
    calls[0].resolve("v1");
    await flush();
    expect(q.data()).toBe("v1");
    const writtenAt = q.dataUpdatedAt();
    expect(writtenAt).toBeGreaterThan(0);

    q.refetch();
    expect(q.fetching()).toBe(true);
    extra.abort();
    await flush();
    calls[1].resolve("v2");
    await flush();

    expect(q.data()).toBe("v1");
    expect(getQueryData("f1-2")).toBe("v1");
    expect(q.dataUpdatedAt()).toBe(writtenAt);
    expect(q.fetching()).toBe(false);
    q.dispose();
  });

  it("1.4 a cancelled request that resolves after a newer one cannot overwrite it", async () => {
    const extra = new AbortController();
    const a = ignoring<string>();
    const b = ignoring<string>();
    const onSuccessA = vi.fn();
    const onSuccessB = vi.fn();
    const first = query("f1-4", a.fetcher, { signal: extra.signal, onSuccess: onSuccessA });
    const second = query("f1-4", b.fetcher, { onSuccess: onSuccessB });
    // The second observer joined request A.
    expect(a.calls).toHaveLength(1);
    expect(b.calls).toHaveLength(0);

    extra.abort();
    await flush();
    // A no longer holds the key: a refetch starts request B.
    second.refetch();
    expect(b.calls).toHaveLength(1);
    b.calls[0].resolve("B");
    await flush();
    expect(second.data()).toBe("B");
    expect(first.data()).toBe("B");

    a.calls[0].resolve("A");
    await flush();
    expect(second.data()).toBe("B");
    expect(first.data()).toBe("B");
    expect(getQueryData("f1-4")).toBe("B");
    expect(second.fetching()).toBe(false);
    expect(onSuccessA).not.toHaveBeenCalledWith("A");
    expect(onSuccessB).toHaveBeenCalledTimes(1);
    expect(onSuccessB).toHaveBeenCalledWith("B");
    first.dispose();
    second.dispose();
  });

  it("1.5 an already-aborted signal calls no fetcher and commits nothing", async () => {
    const { fetcher } = ignoring<string>();
    const onSuccess = vi.fn();
    const q = query("f1-5", fetcher, { signal: AbortSignal.abort(), onSuccess });
    await flush();
    expect(fetcher).not.toHaveBeenCalled();
    expect(q.data()).toBeUndefined();
    expect(q.fetching()).toBe(false);
    expect(onSuccess).not.toHaveBeenCalled();
    q.dispose();
  });

  it("1.6 cancelling during the retry delay makes no further attempt", async () => {
    vi.useFakeTimers();
    const extra = new AbortController();
    const fetcher = vi.fn(() => Promise.reject(new Error("down")));
    const onError = vi.fn();
    const q = query("f1-6", fetcher, {
      signal: extra.signal,
      onError,
      retry: { maxRetries: 3, baseDelay: 1000, jitter: 0 },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
    extra.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(q.error()).toBeUndefined();
    expect(q.fetching()).toBe(false);
    q.dispose();
  });

  it("1.6 cancelling while a retry attempt runs commits nothing and stops retrying", async () => {
    vi.useFakeTimers();
    const extra = new AbortController();
    let attempt = 0;
    let resolveSecond!: (v: string) => void;
    const fetcher = vi.fn(() => {
      attempt++;
      if (attempt === 1) return Promise.reject(new Error("down"));
      return new Promise<string>((resolve) => {
        resolveSecond = resolve;
      });
    });
    const onSuccess = vi.fn();
    const q = query("f1-6b", fetcher, {
      signal: extra.signal,
      onSuccess,
      retry: { maxRetries: 3, baseDelay: 1000, jitter: 0 },
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    extra.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(q.fetching()).toBe(false);
    resolveSecond("late");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(q.data()).toBeUndefined();
    expect(onSuccess).not.toHaveBeenCalled();
    q.dispose();
  });

  it("1.7 a cooperative fetcher behaves as before, and as one that ignores the signal", async () => {
    const run = async (kind: "cooperative" | "ignoring") => {
      const extra = new AbortController();
      const { calls, fetcher } = kind === "cooperative" ? cooperative<string>() : ignoring<string>();
      const onSuccess = vi.fn();
      const onError = vi.fn();
      const onSettled = vi.fn();
      const q = query(`f1-7-${kind}`, fetcher, { signal: extra.signal, onSuccess, onError, onSettled });
      extra.abort();
      await flush();
      calls[0].resolve("late");
      await flush();
      const seen = {
        data: q.data(),
        fetching: q.fetching(),
        error: q.error(),
        success: onSuccess.mock.calls.length,
        error_: onError.mock.calls.length,
        settled: onSettled.mock.calls.length,
      };
      q.dispose();
      return seen;
    };
    const coop = await run("cooperative");
    expect(coop).toEqual({ data: undefined, fetching: false, error: undefined, success: 0, error_: 0, settled: 1 });
    expect(await run("ignoring")).toEqual(coop);
  });

  it("removes its listener on the extra signal when the cancelled request ends", async () => {
    const extra = new AbortController();
    const remove = vi.spyOn(extra.signal, "removeEventListener");
    const { fetcher } = ignoring<string>();
    const q = query("f1-unlink", fetcher, { signal: extra.signal });
    extra.abort();
    await flush();
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    q.dispose();
  });
});

describe("Finding 1: infiniteQuery() cancelled through `signal` with a fetcher that ignores it", () => {
  it("1.3 appends no page, keeps the params, brings the flags down, and calls no onSuccess", async () => {
    const extra = new AbortController();
    const { calls, fetcher } = ignoring<number[]>();
    const onSuccess = vi.fn();
    const q = infiniteQuery("i1-3", fetcher, {
      getNextPageParam: (last: number[]) => last[0] + 1,
      signal: extra.signal,
      onSuccess,
    });
    calls[0].resolve([1]);
    await flush();
    expect(q.pages()).toEqual([[1]]);
    expect(onSuccess).toHaveBeenCalledTimes(1);

    const next = q.fetchNextPage();
    expect(q.fetchingNextPage()).toBe(true);
    extra.abort();
    await flush();
    expect(q.fetchingNextPage()).toBe(false);
    expect(q.fetching()).toBe(false);
    // The fetch promise settles too: nothing is left waiting on the fetcher.
    await expect(next).resolves.toBeUndefined();

    calls[1].resolve([2]);
    await flush();
    expect(q.pages()).toEqual([[1]]);
    expect(q.hasNextPage()).toBe(true);
    expect(q.error()).toBeUndefined();
    expect(onSuccess).toHaveBeenCalledTimes(1);
    q.dispose();
  });

  it("1.4 a request replaced by refetch() cannot overwrite the newer pages when it resolves late", async () => {
    const { calls, fetcher } = ignoring<number[]>();
    const q = infiniteQuery("i1-4", fetcher, { getNextPageParam: () => undefined });
    q.refetch();
    expect(calls).toHaveLength(2);
    calls[1].resolve([2]);
    await flush();
    calls[0].resolve([1]);
    await flush();
    expect(q.pages()).toEqual([[2]]);
    expect(q.fetching()).toBe(false);
    q.dispose();
  });

  it("1.5 an already-aborted signal calls no fetcher", async () => {
    const { fetcher } = ignoring<number[]>();
    const q = infiniteQuery("i1-5", fetcher, { getNextPageParam: () => undefined, signal: AbortSignal.abort() });
    await flush();
    expect(fetcher).not.toHaveBeenCalled();
    expect(q.pages()).toEqual([]);
    expect(q.fetching()).toBe(false);
    q.dispose();
  });

  it("1.7 a cooperative fetcher still cancels without an error", async () => {
    const extra = new AbortController();
    const { calls, fetcher } = cooperative<number[]>();
    const onError = vi.fn();
    const q = infiniteQuery("i1-7", fetcher, { getNextPageParam: () => undefined, signal: extra.signal, onError });
    extra.abort();
    await flush();
    expect(calls[0].signal.aborted).toBe(true);
    expect(q.fetching()).toBe(false);
    expect(q.error()).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
    q.dispose();
  });
});

// ─── Finding 2: abandoning a request keeps the entry collectable ────────────

describe("Finding 2: an entry abandoned with a request in flight is still collected", () => {
  beforeEach(() => vi.useFakeTimers());

  it("2.1 is removed after cacheTime", async () => {
    const { fetcher } = ignoring<string>();
    const q = query("g2-1", fetcher, { cacheTime: 1000 });
    q.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(rawCache().has("g2-1")).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(rawCache().has("g2-1")).toBe(false);
  });

  it("2.2 keeps its data until cacheTime, then is removed", async () => {
    const { calls, fetcher } = ignoring<string>();
    const q = query("g2-2", fetcher, { cacheTime: 1000 });
    calls[0].resolve("v1");
    await vi.advanceTimersByTimeAsync(0);
    q.refetch();
    q.dispose();
    await vi.advanceTimersByTimeAsync(500);
    expect(calls[1].signal.aborted).toBe(true);
    expect(getQueryData("g2-2")).toBe("v1");
    await vi.advanceTimersByTimeAsync(500);
    expect(rawCache().has("g2-2")).toBe(false);
  });

  it("2.3 a new observer before cacheTime keeps the entry past the old deadline", async () => {
    const { calls, fetcher } = ignoring<string>();
    const q = query("g2-3", fetcher, { cacheTime: 1000 });
    q.dispose();
    await vi.advanceTimersByTimeAsync(500);
    const again = query("g2-3", fetcher, { cacheTime: 1000 });
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(rawCache().has("g2-3")).toBe(true);
    calls[1].resolve("v");
    await vi.advanceTimersByTimeAsync(0);
    expect(again.data()).toBe("v");
    again.dispose();
  });

  it("2.4 an observer created before the abandonment microtask joins the request, which stays", async () => {
    const { calls, fetcher } = ignoring<string>();
    const q = query("g2-4", fetcher, { cacheTime: 1000 });
    q.dispose();
    const again = query("g2-4", fetcher, { cacheTime: 1000 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toHaveLength(1);
    expect(calls[0].signal.aborted).toBe(false);
    expect(rawCache().has("g2-4")).toBe(true);
    calls[0].resolve("v");
    await vi.advanceTimersByTimeAsync(0);
    expect(again.data()).toBe("v");
    expect(again.fetching()).toBe(false);
    again.dispose();
  });

  it("2.5 cacheTime 0 removes it as soon as the timers run", async () => {
    const { fetcher } = ignoring<string>();
    const q = query("g2-5", fetcher, { cacheTime: 0 });
    q.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(rawCache().has("g2-5")).toBe(false);
  });

  it("2.6 cacheTime Infinity keeps it, with no timer armed", async () => {
    const { calls, fetcher } = ignoring<string>();
    const q = query("g2-6", fetcher, { cacheTime: Number.POSITIVE_INFINITY });
    calls[0].resolve("kept");
    await vi.advanceTimersByTimeAsync(0);
    q.dispose();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(getQueryData("g2-6")).toBe("kept");
    expect(rawCache().get("g2-6")?.gcTimer).toBeNull();
  });

  it("2.7 several abandoned keys are all removed, and no timer is left", async () => {
    const { calls, fetcher } = ignoring<string>();
    const keys = ["g2-7a", "g2-7b", "g2-7c", "g2-7d"];
    const observers = keys.map((k) => query(k, fetcher, { cacheTime: 1000 }));
    expect(calls).toHaveLength(keys.length);
    for (const q of observers) q.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.every((c) => c.signal.aborted)).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    for (const k of keys) expect(rawCache().has(k)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("2.8 a late result after the entry was collected does not recreate it", async () => {
    const { calls, fetcher } = ignoring<string>();
    const q = query("g2-8", fetcher, { cacheTime: 1000 });
    q.dispose();
    await vi.advanceTimersByTimeAsync(1000);
    expect(rawCache().has("g2-8")).toBe(false);
    calls[0].resolve("late");
    await vi.advanceTimersByTimeAsync(0);
    expect(rawCache().has("g2-8")).toBe(false);
    expect(getQueryData("g2-8")).toBeUndefined();
  });

  it("2.9 with two observers, the request and the entry stay until the last one leaves", async () => {
    const { calls, fetcher } = ignoring<string>();
    const a = query("g2-9", fetcher, { cacheTime: 1000 });
    const b = query("g2-9", fetcher, { cacheTime: 1000 });
    a.dispose();
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls[0].signal.aborted).toBe(false);
    expect(rawCache().get("g2-9")?.gcTimer).toBeNull();
    expect(b.fetching()).toBe(true);
    b.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls[0].signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(rawCache().has("g2-9")).toBe(false);
  });

  it("combined: cancel, late result, dispose, collection and a fresh observer", async () => {
    const extra = new AbortController();
    const { calls, fetcher } = ignoring<string>();
    const onSuccess = vi.fn();
    const q = query("g2-all", fetcher, { cacheTime: 1000, signal: extra.signal, onSuccess });
    extra.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(q.fetching()).toBe(false);
    q.dispose();
    calls[0].resolve("cancelled");
    await vi.advanceTimersByTimeAsync(999);
    expect(getQueryData("g2-all")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(rawCache().has("g2-all")).toBe(false);

    const fresh = query("g2-all", fetcher, { cacheTime: 1000 });
    expect(calls).toHaveLength(2);
    calls[1].resolve("fresh");
    await vi.advanceTimersByTimeAsync(0);
    expect(fresh.data()).toBe("fresh");
    expect(onSuccess).not.toHaveBeenCalled();
    fresh.dispose();
    await vi.advanceTimersByTimeAsync(1000);
    expect(rawCache().has("g2-all")).toBe(false);
  });
});

// ─── Finding 3: a control inside its label is not part of its name ──────────

describe("Finding 3: accessible name of a control wrapped in its <label>", () => {
  const mount = (html: string): HTMLElement => {
    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.appendChild(container);
    return container;
  };

  it("3.1 a wrapped select is named by the label text, without its options", () => {
    const c = mount(
      "<label>\n  Country\n  <select>\n    <option>Chile</option>\n    <option>Costa Rica</option>\n  </select>\n</label>",
    );
    const select = c.querySelector("select") as HTMLSelectElement;
    expect(accessibleName(select)).toBe("Country");
    expect(queryByRole(c, "combobox", { name: "Country" })).toBe(select);
    expect(accessibleName(select)).not.toMatch(/Chile|Costa Rica/);
  });

  it("3.2 an explicitly associated label is unchanged", () => {
    const c = mount('<label for="country">Country</label><select id="country"><option>Chile</option></select>');
    const select = c.querySelector("select") as HTMLSelectElement;
    expect(accessibleName(select)).toBe("Country");
    expect(queryByRole(c, "combobox", { name: "Country" })).toBe(select);
  });

  it("3.2 a label with `for` that also wraps its control leaves the control out", () => {
    const c = mount('<label for="c2">Country <select id="c2"><option>Chile</option></select></label>');
    expect(accessibleName(c.querySelector("select") as Element)).toBe("Country");
  });

  it("3.3 nested label markup is kept and normalized", () => {
    const c = mount(
      "<label>\n  <span>Shipping</span>\n  <strong>Country</strong>\n  <select><option>Chile</option></select>\n</label>",
    );
    expect(accessibleName(c.querySelector("select") as Element)).toBe("Shipping Country");
    expect(queryByRole(c, "combobox", { name: "Shipping Country" })).not.toBeNull();
  });

  it("3.4 text before and after the control are both kept", () => {
    const c = mount("<label>\n  Country\n  <select><option>Chile</option></select>\n  of residence\n</label>");
    expect(accessibleName(c.querySelector("select") as Element)).toBe("Country of residence");
  });

  it("3.4 the words either side stay separate when no whitespace surrounds the control", () => {
    const c = mount("<label>Country<select><option>Chile</option></select>of residence</label>");
    expect(accessibleName(c.querySelector("select") as Element)).toBe("Country of residence");
  });

  it("3.5 a wrapped textarea is not named by its own content", () => {
    const c = mount("<label>\n  Description\n  <textarea>Existing content</textarea>\n</label>");
    const textarea = c.querySelector("textarea") as HTMLTextAreaElement;
    expect(accessibleName(textarea)).toBe("Description");
    expect(queryByRole(c, "textbox", { name: "Description" })).toBe(textarea);
  });

  it("3.5 a deeply nested control inside its label is left out too", () => {
    const c = mount("<label><span>Size <em><select><option>XL</option></select></em> (EU)</span></label>");
    expect(accessibleName(c.querySelector("select") as Element)).toBe("Size (EU)");
  });

  it("3.6 aria-label still wins over the wrapping label", () => {
    const c = mount('<label>Country <select aria-label="Destination"><option>Chile</option></select></label>');
    const select = c.querySelector("select") as HTMLSelectElement;
    expect(accessibleName(select)).toBe("Destination");
    expect(queryByRole(c, "combobox", { name: "Destination" })).toBe(select);
    expect(queryByRole(c, "combobox", { name: "Country" })).toBeNull();
  });

  it("3.6 aria-labelledby still wins, and a referenced element wrapping the control leaves it out", () => {
    const c = mount(
      '<span id="dest">Destination</span><label>Country <select aria-labelledby="dest"><option>Chile</option></select></label>' +
        '<div id="wrap">Origin <select aria-labelledby="wrap"><option>Peru</option></select></div>',
    );
    const [first, second] = Array.from(c.querySelectorAll("select"));
    expect(accessibleName(first)).toBe("Destination");
    expect(accessibleName(second)).toBe("Origin");
  });

  it("3.6 aria-labelledby referencing the element itself still reads its own content", () => {
    const c = mount('<span id="file">report.pdf</span><button id="del" aria-labelledby="del file">Delete</button>');
    expect(accessibleName(c.querySelector("button") as Element)).toBe("Delete report.pdf");
  });

  it("3.7 naming leaves the DOM, the references and the form values as they were", () => {
    const c = mount(
      "<label>Country <select><option>Chile</option><option>Costa Rica</option></select> of residence</label>" +
        "<label>Description <textarea>Existing content</textarea></label>",
    );
    const select = c.querySelector("select") as HTMLSelectElement;
    const textarea = c.querySelector("textarea") as HTMLTextAreaElement;
    select.selectedIndex = 1;
    textarea.value = "Edited";
    const before = c.innerHTML;
    const options = Array.from(select.options);
    for (let i = 0; i < 3; i++) {
      accessibleName(select);
      accessibleName(textarea);
      queryAllByRole(c, "combobox", { name: /Country/ });
    }
    expect(c.innerHTML).toBe(before);
    expect(c.querySelector("select")).toBe(select);
    expect(Array.from(select.options)).toEqual(options);
    expect(select.selectedIndex).toBe(1);
    expect(select.value).toBe("Costa Rica");
    expect(textarea.value).toBe("Edited");
  });

  it("3.8 every role query variant finds the wrapped control by its name", async () => {
    const c = mount("<label>Country <select><option>Chile</option></select></label>");
    const select = c.querySelector("select") as HTMLSelectElement;
    expect(queryByRole(c, "combobox", { name: "Country" })).toBe(select);
    expect(queryByRole(c, "combobox", { name: "  Country " })).toBe(select);
    expect(queryByRole(c, "combobox", { name: /^count/i })).toBe(select);
    expect(queryByRole(c, "combobox", { name: /Chile/ })).toBeNull();
    const rendered = render(() => {
      const label = document.createElement("label");
      label.append("Country ", document.createElement("select"));
      (label.lastChild as HTMLSelectElement).append(new Option("Chile"));
      return label;
    });
    expect(rendered.getByRole("combobox", { name: "Country" })).toBe(rendered.element.querySelector("select"));
    expect(queryAllByRole(c, "combobox", { name: "Country" })).toEqual([select]);
    await expect(findByRole(c, "combobox", { name: "Country" })).resolves.toBe(select);
  });
});

// ─── Second review: reentrant abort listeners ───────────────────────────────
//
// An abort listener runs synchronously inside `abort()`. One that mounts an
// observer of the same key used to find the cancelled request still holding
// the entry (and join it, never starting its own), or the entry about to be
// dropped from the cache (and attach to an orphan). The slot is now released,
// and a discarded entry removed, before `abort()` runs.

describe("second review: an observer mounted from an abort listener", () => {
  it("after the last observer's dispose, starts a request of its own and gets its data", async () => {
    const first = ignoring<string>();
    const second = ignoring<string>();
    let replacement: ReturnType<typeof query<string>> | undefined;
    const q = query("r-dispose", first.fetcher);
    first.calls[0].signal.addEventListener("abort", () => {
      replacement = query("r-dispose", second.fetcher);
    });
    q.dispose();
    await flush();
    expect(first.calls[0].signal.aborted).toBe(true);
    expect(second.calls).toHaveLength(1);
    expect(replacement?.fetching()).toBe(true);
    second.calls[0].resolve("own");
    await flush();
    expect(replacement?.data()).toBe("own");
    expect(replacement?.fetching()).toBe(false);
    // The cancelled request settling late changes nothing.
    first.calls[0].resolve("old");
    await flush();
    expect(replacement?.data()).toBe("own");
    replacement?.dispose();
  });

  it("with a cooperative fetcher, still gets a request and data of its own", async () => {
    const first = cooperative<string>();
    const second = cooperative<string>();
    let replacement: ReturnType<typeof query<string>> | undefined;
    const q = query("r-coop", first.fetcher);
    first.calls[0].signal.addEventListener("abort", () => {
      replacement = query("r-coop", second.fetcher);
    });
    q.dispose();
    await flush();
    expect(second.calls).toHaveLength(1);
    second.calls[0].resolve("own");
    await flush();
    expect(replacement?.data()).toBe("own");
    expect(replacement?.fetching()).toBe(false);
    replacement?.dispose();
  });

  it("when the GC timer discards the entry, uses a live entry in the cache", async () => {
    vi.useFakeTimers();
    const first = ignoring<string>();
    const second = ignoring<string>();
    const [key, setKey] = signal("r-gc");
    let replacement: ReturnType<typeof query<string>> | undefined;
    // A key change leaves the previous key's request running (cache warm-up):
    // the GC timer is what abandons it.
    const q = query(() => key(), first.fetcher, { cacheTime: 1000 });
    first.calls[0].signal.addEventListener("abort", () => {
      replacement = query("r-gc", second.fetcher, { cacheTime: 1000 });
    });
    setKey("r-gc-other");
    await vi.advanceTimersByTimeAsync(1000);
    expect(first.calls[0].signal.aborted).toBe(true);
    expect(second.calls).toHaveLength(1);
    second.calls[0].resolve("own");
    await vi.advanceTimersByTimeAsync(0);
    expect(replacement?.data()).toBe("own");
    expect(rawCache().has("r-gc")).toBe(true);
    expect(getQueryData("r-gc")).toBe("own");
    q.dispose();
    replacement?.dispose();
  });

  it("during clearQueryCache(), uses a live entry in the cache", async () => {
    const first = ignoring<string>();
    const second = ignoring<string>();
    let replacement: ReturnType<typeof query<string>> | undefined;
    query("r-clear-other", () => new Promise<string>(() => {}));
    const warm = query("r-clear", first.fetcher);
    warm.dispose();
    // Before the dispose microtask runs: the request is still the entry's.
    first.calls[0].signal.addEventListener("abort", () => {
      replacement = query("r-clear", second.fetcher);
    });
    clearQueryCache();
    await flush();
    expect(first.calls[0].signal.aborted).toBe(true);
    expect(second.calls).toHaveLength(1);
    second.calls[0].resolve("own");
    await flush();
    expect(replacement?.data()).toBe("own");
    expect(rawCache().has("r-clear")).toBe(true);
    expect(getQueryData("r-clear")).toBe("own");
    replacement?.dispose();
  });
});

// ─── Second review: every label of a control ────────────────────────────────

describe("second review: a control named by several labels", () => {
  const mount = (html: string): HTMLElement => {
    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.appendChild(container);
    return container;
  };

  it("joins a wrapping label and a `for` label, in document order", () => {
    const c = mount('<label>Shipping <select id="country"></select></label><label for="country">country</label>');
    const select = c.querySelector("select") as HTMLSelectElement;
    expect(accessibleName(select)).toBe("Shipping country");
    expect(queryByRole(c, "combobox", { name: "Shipping country" })).toBe(select);
  });

  it("follows document order when the `for` label comes first", () => {
    const c = mount('<label for="dest">Destination</label><label>Shipping <select id="dest"></select></label>');
    expect(accessibleName(c.querySelector("select") as Element)).toBe("Destination Shipping");
  });

  it("joins several `for` labels", () => {
    const c = mount('<label for="q">Quantity</label><input id="q"><label for="q">(units)</label>');
    expect(accessibleName(c.querySelector("input") as Element)).toBe("Quantity (units)");
  });

  it("reads a wrapping label that also points at the control once", () => {
    const c = mount('<label for="once">Country <select id="once"><option>Chile</option></select></label>');
    expect(accessibleName(c.querySelector("select") as Element)).toBe("Country");
  });

  it("a wrapping label whose `for` names another control does not label this one", () => {
    const c = mount('<label for="other">Billing <select id="mine"></select></label><input id="other">');
    expect(accessibleName(c.querySelector("select") as Element)).toBe("");
    expect(accessibleName(c.querySelector("input") as Element)).toBe("Billing");
  });

  it("a wrapping label labels only its first control", () => {
    const c = mount('<label>Name <input id="first"> <input id="second"></label>');
    const [first, second] = Array.from(c.querySelectorAll("input"));
    expect(accessibleName(first)).toBe("Name");
    expect(accessibleName(second)).toBe("");
  });

  it("a control without an id is still named by its wrapping label", () => {
    const c = mount("<label>Country <select></select></label>");
    expect(accessibleName(c.querySelector("select") as Element)).toBe("Country");
  });
});

// ─── Third review: listeners on the caller's signal ─────────────────────────
//
// The listener a request puts on the caller's long-lived `signal` used to go
// only when the request's promise settled. A fetcher that never settles kept
// it there after `dispose()`, `abort()` or a replacement request, one more per
// request. It now goes as soon as the request is cancelled.

/** Counts the "abort" listeners currently attached to `signal`. */
function abortListeners(signal: AbortSignal): () => number {
  const live = new Set<unknown>();
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  vi.spyOn(signal, "addEventListener").mockImplementation((type, listener, options) => {
    if (type === "abort") live.add(listener);
    add(type, listener, options);
  });
  vi.spyOn(signal, "removeEventListener").mockImplementation((type, listener, options) => {
    if (type === "abort") live.delete(listener);
    remove(type, listener, options);
  });
  return () => live.size;
}

const never = () => new Promise<string>(() => {});

describe("third review: no listener is left on the caller's signal", () => {
  it("resource(): dispose() removes it, though the fetcher never settles", async () => {
    const extra = new AbortController();
    const count = abortListeners(extra.signal);
    const r = resource(never, { signal: extra.signal });
    await flush();
    expect(count()).toBe(1);
    r.dispose();
    await flush();
    expect(count()).toBe(0);
  });

  it("resource(): abort() removes it, and refetch() settles", async () => {
    const extra = new AbortController();
    const count = abortListeners(extra.signal);
    const r = resource(never, { signal: extra.signal, immediate: false });
    const pending = r.refetch();
    await flush();
    expect(count()).toBe(1);
    r.abort();
    await flush();
    expect(count()).toBe(0);
    await expect(pending).resolves.toBeUndefined();
    r.dispose();
  });

  it("resource(): replacement requests do not pile listeners up", async () => {
    const extra = new AbortController();
    const count = abortListeners(extra.signal);
    const r = resource(never, { signal: extra.signal });
    for (let i = 0; i < 10; i++) {
      r.refetch();
      await flush();
      expect(count()).toBe(1);
    }
    r.dispose();
    await flush();
    expect(count()).toBe(0);
  });

  it("resource(): a source change replaces the request and its listener", async () => {
    const extra = new AbortController();
    const count = abortListeners(extra.signal);
    const [id, setId] = signal(1);
    const r = resource(id, () => never(), { signal: extra.signal });
    for (let i = 2; i < 8; i++) {
      setId(i);
      await flush();
      expect(count()).toBe(1);
    }
    r.dispose();
    await flush();
    expect(count()).toBe(0);
  });

  it("resource(): the caller's signal still cancels, and a cooperative fetcher is unchanged", async () => {
    const extra = new AbortController();
    const count = abortListeners(extra.signal);
    const { calls, fetcher } = cooperative<string>();
    const onError = vi.fn();
    const r = resource(fetcher, { signal: extra.signal, onError });
    extra.abort();
    await flush();
    expect(calls[0].signal.aborted).toBe(true);
    expect(r.loading()).toBe(false);
    expect(r.error()).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
    expect(count()).toBe(0);
    r.dispose();
  });

  it("resource(): a result that arrives normally is still committed", async () => {
    const extra = new AbortController();
    const count = abortListeners(extra.signal);
    const r = resource(() => Promise.resolve("ok"), { signal: extra.signal });
    await flush();
    expect(r.data()).toBe("ok");
    expect(count()).toBe(0);
    r.dispose();
  });

  it("query(): the last observer's dispose removes it, though the fetcher never settles", async () => {
    const extra = new AbortController();
    const count = abortListeners(extra.signal);
    const q = query("t-query", never, { signal: extra.signal });
    expect(count()).toBe(1);
    q.dispose();
    await flush();
    expect(count()).toBe(0);
  });

  it("infiniteQuery(): dispose() and a replacing refetch() remove it, though the fetcher never settles", async () => {
    const extra = new AbortController();
    const count = abortListeners(extra.signal);
    const q = infiniteQuery("t-infinite", () => new Promise<number[]>(() => {}), {
      getNextPageParam: () => undefined,
      signal: extra.signal,
    });
    await flush();
    for (let i = 0; i < 5; i++) {
      q.refetch();
      await flush();
      expect(count()).toBe(1);
    }
    q.dispose();
    await flush();
    expect(count()).toBe(0);
  });
});

// ─── Third review: a detached <label> as the root ───────────────────────────

describe("third review: controls inside a detached <label>", () => {
  const detachedLabel = (html: string): HTMLLabelElement => {
    const label = document.createElement("label");
    label.innerHTML = html;
    return label;
  };

  it("names a control with an id by the label that is its root", () => {
    const label = detachedLabel('\n  Country\n  <select id="country"><option>Chile</option></select>\n');
    const select = label.querySelector("select") as HTMLSelectElement;
    expect(accessibleName(select)).toBe("Country");
    expect(queryByRole(label, "combobox", { name: "Country" })).toBe(select);
  });

  it("names a control without an id the same way (unchanged)", () => {
    const label = detachedLabel("Country <select><option>Chile</option></select>");
    expect(queryByRole(label, "combobox", { name: "Country" })).toBe(label.querySelector("select"));
  });

  it("a detached root label whose `for` names another element does not name the control", () => {
    const label = detachedLabel('Billing <select id="mine"></select>');
    label.setAttribute("for", "other");
    expect(accessibleName(label.querySelector("select") as Element)).toBe("");
  });

  it("a detached fragment keeps joining its labels in document order", () => {
    const root = document.createElement("div");
    root.innerHTML = '<label>Shipping <select id="c"></select></label><label for="c">country</label>';
    expect(accessibleName(root.querySelector("select") as Element)).toBe("Shipping country");
  });

  it("a detached root label is read once even when it also points at the control", () => {
    const label = detachedLabel('Country <select id="once"></select>');
    label.setAttribute("for", "once");
    expect(accessibleName(label.querySelector("select") as Element)).toBe("Country");
  });
});

// ─── Fourth review: a request cancelled through `signal` is not joined ──────
//
// The caller's `signal` aborted the request's controller while `entry.promise`
// still held the cancelled request, until its `catch` ran a few microtasks
// later. An observer of the key created in between (from an abort listener, or
// right after `abort()` returned) joined that request instead of starting its
// own, and was left with no data. The slot is now released before the abort,
// as the other cancellation paths already did.

describe("fourth review: an observer created as a request is cancelled through `signal`", () => {
  it("4.1.1 created right after abort(), with no microtask between, runs its own fetcher and gets its data", async () => {
    const extra = new AbortController();
    const a = ignoring<string>();
    const b = ignoring<string>();
    const first = query("q4-1", a.fetcher, { signal: extra.signal });
    extra.abort();
    const second = query("q4-1", b.fetcher, { signal: new AbortController().signal });
    expect(b.calls).toHaveLength(1);
    expect(b.calls[0].signal.aborted).toBe(false);
    b.calls[0].resolve("B");
    await flush();
    expect(second.data()).toBe("B");
    expect(second.fetching()).toBe(false);
    expect(second.loading()).toBe(false);
    expect(getQueryData("q4-1")).toBe("B");
    first.dispose();
    second.dispose();
  });

  it("4.1.2 created inside an abort listener of the cancelled request, starts a request of its own", async () => {
    const extra = new AbortController();
    const a = ignoring<string>();
    const b = ignoring<string>();
    let second: ReturnType<typeof query<string>> | undefined;
    const first = query("q4-2", a.fetcher, { signal: extra.signal });
    a.calls[0].signal.addEventListener("abort", () => {
      second = query("q4-2", b.fetcher, { signal: new AbortController().signal });
    });
    extra.abort();
    expect(a.calls[0].signal.aborted).toBe(true);
    expect(b.calls).toHaveLength(1);
    expect(second?.fetching()).toBe(true);
    b.calls[0].resolve("B");
    await flush();
    expect(second?.data()).toBe("B");
    expect(second?.fetching()).toBe(false);
    first.dispose();
    second?.dispose();
  });

  it("4.1.3 the cancelled request resolving after the replacement commits nothing and calls no callback", async () => {
    const extra = new AbortController();
    const a = ignoring<string>();
    const b = ignoring<string>();
    const onSuccessA = vi.fn();
    const onSuccessB = vi.fn();
    const onErrorA = vi.fn();
    const first = query("q4-3", a.fetcher, { signal: extra.signal, onSuccess: onSuccessA, onError: onErrorA });
    extra.abort();
    const second = query("q4-3", b.fetcher, { onSuccess: onSuccessB });
    b.calls[0].resolve("new");
    await flush();
    a.calls[0].resolve("old");
    await flush();
    expect(second.data()).toBe("new");
    expect(first.data()).toBe("new");
    expect(getQueryData("q4-3")).toBe("new");
    expect(onSuccessB).toHaveBeenCalledTimes(1);
    expect(onSuccessB).toHaveBeenCalledWith("new");
    expect(onSuccessA).not.toHaveBeenCalled();
    expect(onErrorA).not.toHaveBeenCalled();
    first.dispose();
    second.dispose();
  });

  it("4.1.4 the cancelled request's cleanup leaves the replacement's request, controller and fetching state alone", async () => {
    const extra = new AbortController();
    const a = ignoring<string>();
    const b = ignoring<string>();
    const first = query("q4-4", a.fetcher, { signal: extra.signal });
    extra.abort();
    const second = query("q4-4", b.fetcher);
    const replacement = rawCache().get("q4-4")?.promise;
    expect(replacement).not.toBeNull();
    // The cancelled request's catch and finally run now.
    await flush();
    expect(rawCache().get("q4-4")?.promise).toBe(replacement);
    expect(b.calls[0].signal.aborted).toBe(false);
    expect(second.fetching()).toBe(true);
    expect(first.fetching()).toBe(true);
    b.calls[0].resolve("B");
    await flush();
    expect(second.data()).toBe("B");
    expect(second.fetching()).toBe(false);
    expect(first.fetching()).toBe(false);
    expect(rawCache().get("q4-4")?.promise).toBeNull();
    first.dispose();
    second.dispose();
  });

  it("4.1.5 observers whose signals are live still share one request", async () => {
    const one = new AbortController();
    const two = new AbortController();
    const { calls, fetcher } = ignoring<string>();
    const onSuccess = vi.fn();
    const first = query("q4-5", fetcher, { signal: one.signal, onSuccess });
    const second = query("q4-5", fetcher, { signal: two.signal, onSuccess });
    const third = query("q4-5", fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    calls[0].resolve("shared");
    await flush();
    expect([first.data(), second.data(), third.data()]).toEqual(["shared", "shared", "shared"]);
    expect([first.fetching(), second.fetching(), third.fetching()]).toEqual([false, false, false]);
    expect(onSuccess).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledTimes(1);
    first.dispose();
    second.dispose();
    third.dispose();
  });

  it("4.1.6 after consecutive cancellations only the last request commits, whatever order they resolve in", async () => {
    const extraA = new AbortController();
    const extraB = new AbortController();
    const a = ignoring<string>();
    const b = ignoring<string>();
    const c = ignoring<string>();
    const onSuccess = vi.fn();
    const qa = query("q4-6", a.fetcher, { signal: extraA.signal, onSuccess });
    extraA.abort();
    const qb = query("q4-6", b.fetcher, { signal: extraB.signal, onSuccess });
    extraB.abort();
    const qc = query("q4-6", c.fetcher, { onSuccess });
    expect([a.calls.length, b.calls.length, c.calls.length]).toEqual([1, 1, 1]);
    b.calls[0].resolve("B");
    await flush();
    expect(getQueryData("q4-6")).toBeUndefined();
    expect(qc.fetching()).toBe(true);
    c.calls[0].resolve("C");
    await flush();
    a.calls[0].resolve("A");
    await flush();
    expect(getQueryData("q4-6")).toBe("C");
    expect([qa.data(), qb.data(), qc.data()]).toEqual(["C", "C", "C"]);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledWith("C");
    expect(qc.fetching()).toBe(false);
    qa.dispose();
    qb.dispose();
    qc.dispose();
  });

  it("4.1.7 a cancelled background refetch keeps the cached data while a replacement refetch commits", async () => {
    const extra = new AbortController();
    const a = ignoring<string>();
    const b = ignoring<string>();
    const first = query("q4-7", a.fetcher, { signal: extra.signal });
    a.calls[0].resolve("v1");
    await flush();
    const writtenAt = first.dataUpdatedAt();
    first.refetch();
    expect(a.calls).toHaveLength(2);
    extra.abort();
    // Stale data (staleTime 0): a new observer refetches at once.
    const second = query("q4-7", b.fetcher);
    expect(b.calls).toHaveLength(1);
    expect(second.data()).toBe("v1");
    await flush();
    expect(getQueryData("q4-7")).toBe("v1");
    expect(first.dataUpdatedAt()).toBe(writtenAt);
    expect(second.fetching()).toBe(true);
    b.calls[0].resolve("v2");
    a.calls[1].resolve("cancelled");
    await flush();
    expect(second.data()).toBe("v2");
    expect(first.data()).toBe("v2");
    expect(getQueryData("q4-7")).toBe("v2");
    first.dispose();
    second.dispose();
  });

  it("4.1.8 cancelled during the retry delay, the retry sequence is not joined and is not retried", async () => {
    vi.useFakeTimers();
    const extra = new AbortController();
    const failing = vi.fn(() => Promise.reject(new Error("down")));
    const replacementFetcher = vi.fn(() => Promise.resolve("fresh"));
    const onError = vi.fn();
    const first = query("q4-8", failing, {
      signal: extra.signal,
      onError,
      retry: { maxRetries: 3, baseDelay: 1000, jitter: 0 },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(failing).toHaveBeenCalledTimes(1);
    extra.abort();
    const second = query("q4-8", replacementFetcher, { retry: { maxRetries: 3, baseDelay: 1000, jitter: 0 } });
    expect(replacementFetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(second.data()).toBe("fresh");
    expect(second.fetching()).toBe(false);
    expect(second.error()).toBeUndefined();
    expect(failing).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    first.dispose();
    second.dispose();
  });

  it("4.1.9 with nothing replacing it, the cancelled request still ends and reports as before", async () => {
    const extra = new AbortController();
    const { calls, fetcher } = ignoring<string>();
    const onSettledOwner = vi.fn();
    const onSettledJoined = vi.fn();
    const owner = query("q4-9", fetcher, { signal: extra.signal, onSettled: onSettledOwner });
    const joined = query("q4-9", fetcher, { onSettled: onSettledJoined });
    extra.abort();
    expect(rawCache().get("q4-9")?.promise).toBeNull();
    await flush();
    expect(owner.fetching()).toBe(false);
    expect(joined.fetching()).toBe(false);
    expect(onSettledOwner).toHaveBeenCalledTimes(1);
    expect(onSettledJoined).toHaveBeenCalledTimes(1);
    calls[0].resolve("late");
    await flush();
    expect(getQueryData("q4-9")).toBeUndefined();
    owner.dispose();
    joined.dispose();
  });
});

// ─── Fourth review: aria-labelledby pointing at a detached root ─────────────

describe("fourth review: aria-labelledby references in detached and connected trees", () => {
  const detached = (html: string, id?: string): HTMLDivElement => {
    const root = document.createElement("div");
    if (id) root.id = id;
    root.innerHTML = html;
    return root;
  };

  it("4.2.1 a detached root that owns the referenced id names the control, without the control's own text", () => {
    const root = detached('\n  Country\n  <select aria-labelledby="name"><option>Peru</option></select>\n', "name");
    const select = root.querySelector("select") as HTMLSelectElement;
    expect(accessibleName(select)).toBe("Country");
    expect(queryByRole(root, "combobox", { name: "Country" })).toBe(select);
  });

  it("4.2.2 a detached descendant that owns the id still names it", () => {
    const root = detached(
      '<div><span id="name">Country</span><select aria-labelledby="name"><option>Peru</option></select></div>',
    );
    expect(queryByRole(root, "combobox", { name: "Country" })).toBe(root.querySelector("select"));
  });

  it("4.2.3 a connected tree resolves the same names as before", () => {
    const root = detached(
      '<div id="wrap">Country <select aria-labelledby="wrap"><option>Peru</option></select></div>' +
        '<span id="lbl">Region</span><select aria-labelledby="lbl"><option>Lima</option></select>',
    );
    document.body.appendChild(root);
    const [first, second] = Array.from(root.querySelectorAll("select"));
    expect(accessibleName(first)).toBe("Country");
    expect(accessibleName(second)).toBe("Region");
    expect(queryByRole(root, "combobox", { name: "Region" })).toBe(second);
  });

  it("4.2.4 several references are read in the attribute's order, whitespace normalized", () => {
    const root = detached(
      '<span id="b">  Country\n </span><select aria-labelledby="  a\tb  "><option>Peru</option></select><span id="a">Shipping</span>',
    );
    expect(accessibleName(root.querySelector("select") as Element)).toBe("Shipping Country");
    // The root among them, in its place in the order.
    const owned = detached('<span id="c">Ship to</span><select aria-labelledby="c own"></select>', "own");
    owned.append("Peru");
    expect(accessibleName(owned.querySelector("select") as Element)).toBe("Ship to Ship to Peru");
  });

  it("4.2.5 a missing reference does not throw and falls back to the next source", () => {
    const root = detached('<label>Country <select aria-labelledby="nowhere"><option>Peru</option></select></label>');
    const select = root.querySelector("select") as HTMLSelectElement;
    expect(() => accessibleName(select)).not.toThrow();
    expect(accessibleName(select)).toBe("Country");
    const blank = detached('<select aria-labelledby="  "><option>Peru</option></select>');
    expect(accessibleName(blank.querySelector("select") as Element)).toBe("");
  });

  it("4.2.5 an empty token never resolves to a root without an id", () => {
    const root = detached('Outer <select aria-labelledby=" missing "><option>Peru</option></select>');
    expect(accessibleName(root.querySelector("select") as Element)).toBe("");
  });

  it("4.2.6 ids with colons, periods, brackets and a leading digit are compared exactly", () => {
    for (const id of [":r1:", "a.b", "list[0]", "1st", 'q"x']) {
      const root = detached("<select><option>Peru</option></select><span>Decoy</span>", id);
      root.insertBefore(document.createTextNode("Country "), root.firstChild);
      const select = root.querySelector("select") as HTMLSelectElement;
      select.setAttribute("aria-labelledby", id);
      (root.lastElementChild as Element).id = `${id}x`;
      expect(accessibleName(select)).toBe("Country Decoy");
      document.body.appendChild(root);
      expect(accessibleName(select)).toBe("Country Decoy");
      root.remove();
    }
    const nested = detached(
      '<span id="a.b">Exact</span><span id="ab">Wrong</span><select aria-labelledby="a.b"></select>',
    );
    expect(accessibleName(nested.querySelector("select") as Element)).toBe("Exact");
  });

  it("4.2.7 a detached tree resolves only its own ids", () => {
    const one = detached('<span id="n">One</span><select aria-labelledby="n"></select>');
    const two = detached('<span id="n">Two</span><select aria-labelledby="n"></select>');
    const rootOwned = detached('<select aria-labelledby="n"></select>', "n");
    rootOwned.insertBefore(document.createTextNode("Three"), rootOwned.firstChild);
    document.body.appendChild(detached('<span id="n">Connected</span>'));
    expect(accessibleName(one.querySelector("select") as Element)).toBe("One");
    expect(accessibleName(two.querySelector("select") as Element)).toBe("Two");
    expect(accessibleName(rootOwned.querySelector("select") as Element)).toBe("Three");
  });

  it("4.2.7 a DocumentFragment and a shadow root are each their own scope", () => {
    const fragment = document.createDocumentFragment();
    const holder = document.createElement("div");
    holder.innerHTML = '<span id="n">Fragment</span><select aria-labelledby="n"></select>';
    fragment.append(...Array.from(holder.childNodes));
    expect(accessibleName(fragment.querySelector("select") as Element)).toBe("Fragment");

    const host = document.createElement("div");
    host.innerHTML = '<span id="n">Light</span>';
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = '<span id="n">Shadow</span><select aria-labelledby="n"></select>';
    expect(accessibleName(shadow.querySelector("select") as Element)).toBe("Shadow");
  });

  it("4.2.8 self and circular references end, and read text rather than recurse", () => {
    const root = detached(
      '<button id="x" aria-labelledby="y x">Save</button><span id="y" aria-labelledby="x">Draft</span>',
      "outer",
    );
    const button = root.querySelector("button") as HTMLButtonElement;
    expect(accessibleName(button)).toBe("Draft Save");
    const alone = document.createElement("button");
    alone.id = "self";
    alone.setAttribute("aria-labelledby", "self");
    alone.textContent = "Alone";
    expect(accessibleName(alone)).toBe("Alone");
    const looped = detached('<select aria-labelledby="loop"></select>', "loop");
    looped.setAttribute("aria-labelledby", "loop");
    looped.insertBefore(document.createTextNode("Loop"), looped.firstChild);
    expect(accessibleName(looped.querySelector("select") as Element)).toBe("Loop");
  });

  it("4.2.9 naming leaves the DOM, its attributes and the form values as they were", () => {
    const root = detached(
      '\n  Country\n  <select aria-labelledby="name"><option>Peru</option><option>Chile</option></select>\n  <input aria-labelledby="name" value="typed">',
      "name",
    );
    const select = root.querySelector("select") as HTMLSelectElement;
    const input = root.querySelector("input") as HTMLInputElement;
    select.selectedIndex = 1;
    input.value = "edited";
    const html = root.outerHTML;
    const nodes = Array.from(root.querySelectorAll("*"));
    for (let i = 0; i < 3; i++) {
      accessibleName(select);
      accessibleName(input);
      queryAllByRole(root, "combobox", { name: /Country/ });
    }
    expect(root.outerHTML).toBe(html);
    expect(Array.from(root.querySelectorAll("*"))).toEqual(nodes);
    expect(root.id).toBe("name");
    expect(select.selectedIndex).toBe(1);
    expect(select.value).toBe("Chile");
    expect(input.value).toBe("edited");
  });
});

// ─── Fourth review: every labelable element is named by its <label> ─────────
//
// The label lookup knew all of HTML's labelable elements, but accessibleName()
// asked it only for input, select, textarea, meter and progress: an <output>
// or a <button> with a <label> was not named by it, and a hidden input was.

describe("fourth review: labels name every labelable element, and only those", () => {
  const mount = (html: string): HTMLElement => {
    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.appendChild(container);
    return container;
  };

  it("4.3.1 an output is named by its `for` label", () => {
    const c = mount('<label for="total">Total</label><output id="total">42</output>');
    const output = c.querySelector("output") as HTMLOutputElement;
    expect(accessibleName(output)).toBe("Total");
    expect(queryByRole(c, "status", { name: "Total" })).toBe(output);
  });

  it("4.3.2 an output is named by its wrapping label, without its own value", () => {
    const c = mount("<label>\n  Total\n  <output>42</output>\n</label>");
    const output = c.querySelector("output") as HTMLOutputElement;
    expect(accessibleName(output)).toBe("Total");
    expect(queryByRole(c, "status", { name: "Total" })).toBe(output);
    expect(queryByRole(c, "status", { name: /42/ })).toBeNull();
  });

  it("4.3.3 an empty button is named by its `for` label", () => {
    const c = mount('<label for="save">Save document</label><button id="save"></button>');
    expect(queryByRole(c, "button", { name: "Save document" })).toBe(c.querySelector("button"));
  });

  it("4.3.4 a button without a label is still named by its content", () => {
    const c = mount("<button>Save document</button>");
    expect(queryByRole(c, "button", { name: "Save document" })).toBe(c.querySelector("button"));
  });

  it("4.3.5 a button's label comes before its content (HTML-AAM)", () => {
    const c = mount('<label for="save">Save document</label><button id="save">Save</button>');
    const button = c.querySelector("button") as HTMLButtonElement;
    expect(accessibleName(button)).toBe("Save document");
    expect(queryByRole(c, "button", { name: "Save" })).toBeNull();
    const wrapped = mount("<label>Upload <button>Browse</button></label>");
    expect(accessibleName(wrapped.querySelector("button") as Element)).toBe("Upload");
  });

  it("4.3.6 aria-label and aria-labelledby still come before the label", () => {
    const c = mount(
      '<label for="t1">Total</label><output id="t1" aria-label="Order total">42</output>' +
        '<span id="sum">Grand total</span><label for="t2">Total</label><output id="t2" aria-labelledby="sum">42</output>' +
        '<label for="b1">Label</label><button id="b1" aria-label="Aria">Content</button>',
    );
    const [first, second] = Array.from(c.querySelectorAll("output"));
    expect(accessibleName(first)).toBe("Order total");
    expect(accessibleName(second)).toBe("Grand total");
    expect(accessibleName(c.querySelector("button") as Element)).toBe("Aria");
  });

  it("4.3.7 a wrapping label and a `for` label are joined once each, in document order", () => {
    const c = mount(
      '<label>Order <output id="o"></output></label><label for="o">total</label>' +
        '<label for="b">Send</label><label for="b">Save <button id="b">Go</button></label>',
    );
    expect(accessibleName(c.querySelector("output") as Element)).toBe("Order total");
    expect(accessibleName(c.querySelector("button") as Element)).toBe("Send Save");
  });

  const cases: [string, string, string][] = [
    ["input", '<input id="x">', "textbox"],
    ["select", '<select id="x"><option>One</option></select>', "combobox"],
    ["textarea", '<textarea id="x">Body</textarea>', "textbox"],
    ["meter", '<meter id="x" value="1"></meter>', "meter"],
    ["progress", '<progress id="x" value="1"></progress>', "progressbar"],
    ["output", '<output id="x">42</output>', "status"],
    ["button", '<button id="x">Content</button>', "button"],
  ];

  it.each(cases)("4.3.8 %s: named by a `for` label and by a wrapping label", (_tag, html, role) => {
    const explicit = mount(`<label for="x">Field</label>${html}`);
    const wrapped = mount(`<label>Field ${html.replace(' id="x"', "")}</label>`);
    const one = explicit.querySelector("#x") as Element;
    const two = wrapped.querySelector("label > *") as Element;
    expect(accessibleName(one)).toBe("Field");
    expect(accessibleName(two)).toBe("Field");
    // A role this library assigns: found by the name too.
    if (roleOf(one) === role) {
      expect(queryByRole(explicit, role, { name: "Field" })).toBe(one);
      expect(queryByRole(wrapped, role, { name: "Field" })).toBe(two);
    }
  });

  it("4.3.9 a hidden input takes no label, and is not a wrapping label's control", () => {
    const c = mount(
      '<label for="h">Secret</label><input type="hidden" id="h" value="token">' +
        '<label>Name <input type="hidden" value="t"><input id="shown"></label>',
    );
    const [hidden, nested, shown] = Array.from(c.querySelectorAll("input"));
    expect(accessibleName(hidden)).toBe("");
    expect(accessibleName(nested)).toBe("");
    expect(accessibleName(shown)).toBe("Name");
  });

  it("4.3.10 detached trees name labelable elements the same way", () => {
    const root = document.createElement("div");
    root.innerHTML =
      '<label for="total">Total</label><output id="total">42</output>' +
      '<label>Upload <button>Browse</button></label><label for="h">Secret</label><input type="hidden" id="h">';
    expect(accessibleName(root.querySelector("output") as Element)).toBe("Total");
    expect(accessibleName(root.querySelector("button") as Element)).toBe("Upload");
    expect(accessibleName(root.querySelector("input") as Element)).toBe("");
    expect(queryByRole(root, "status", { name: "Total" })).toBe(root.querySelector("output"));
    const label = document.createElement("label");
    label.innerHTML = 'Total <output id="t">42</output>';
    expect(queryByRole(label, "status", { name: "Total" })).toBe(label.querySelector("output"));
  });

  it("4.3.5 an input button's label comes before its value (HTML-AAM), which still names it alone", () => {
    const c = mount(
      '<label for="go">Pay now</label><input type="submit" id="go" value="Go">' +
        '<label>Reset form <input type="reset" value="Clear"></label>' +
        '<input type="button" value="Plain"><input type="image" id="img" alt="Map"><label for="img">Ignored</label>',
    );
    const [submit, reset, plain, image] = Array.from(c.querySelectorAll("input"));
    expect(accessibleName(submit)).toBe("Pay now");
    expect(accessibleName(reset)).toBe("Reset form");
    expect(accessibleName(plain)).toBe("Plain");
    // An image button keeps its `alt` first, as before.
    expect(accessibleName(image)).toBe("Map");
  });

  it("4.3.x an element that is not labelable keeps its own naming", () => {
    const c = mount(
      '<label for="d">Ignored</label><div id="d" role="button">Content</div><label for="a">Ignored</label><a id="a" href="#">Link</a>',
    );
    expect(accessibleName(c.querySelector("div") as Element)).toBe("Content");
    expect(accessibleName(c.querySelector("a") as Element)).toBe("Link");
  });
});

// ─── Fifth review: listener order on the caller's signal ────────────────────
//
// The slot was freed by the request's own listener on the caller's signal. A
// listener the application added to that signal BEFORE creating the query runs
// first, and an observer of the key it created still found the cancelled
// request and joined it. A request whose caller's signal has aborted is now
// never joined, whichever listener runs first.

describe("fifth review: an observer created from an earlier listener on the caller's signal", () => {
  it("5.1.1 a query created there runs its own fetcher and gets its data", async () => {
    const extra = new AbortController();
    const a = ignoring<string>();
    const b = ignoring<string>();
    let replacement: ReturnType<typeof query<string>> | undefined;
    extra.signal.addEventListener("abort", () => {
      replacement = query("q5-1", b.fetcher);
    });
    const first = query("q5-1", a.fetcher, { signal: extra.signal });
    extra.abort();
    expect(a.calls[0].signal.aborted).toBe(true);
    expect(b.calls).toHaveLength(1);
    expect(b.calls[0].signal.aborted).toBe(false);
    expect(replacement?.fetching()).toBe(true);
    b.calls[0].resolve("B");
    await flush();
    expect(replacement?.data()).toBe("B");
    expect(replacement?.fetching()).toBe(false);
    expect(first.data()).toBe("B");
    first.dispose();
    replacement?.dispose();
  });

  it("5.1.2 an existing observer's refetch() from there starts a request too", async () => {
    const extra = new AbortController();
    const a = ignoring<string>();
    const onSuccess = vi.fn();
    let other: ReturnType<typeof query<string>> | undefined;
    extra.signal.addEventListener("abort", () => {
      other?.refetch();
    });
    const first = query("q5-2", a.fetcher, { signal: extra.signal });
    other = query("q5-2", a.fetcher, { onSuccess });
    // Joined the first request.
    expect(a.calls).toHaveLength(1);
    extra.abort();
    expect(a.calls).toHaveLength(2);
    expect(a.calls[1].signal.aborted).toBe(false);
    a.calls[1].resolve("fresh");
    await flush();
    expect(other.data()).toBe("fresh");
    expect(onSuccess).toHaveBeenCalledWith("fresh");
    first.dispose();
    other.dispose();
  });

  it("5.1.3 the cancelled request's own listener and cleanup then leave the replacement alone", async () => {
    const extra = new AbortController();
    const a = ignoring<string>();
    const b = ignoring<string>();
    const onSuccessA = vi.fn();
    const onSettledA = vi.fn();
    let replacement: ReturnType<typeof query<string>> | undefined;
    let slot: unknown;
    extra.signal.addEventListener("abort", () => {
      replacement = query("q5-3", b.fetcher);
      slot = rawCache().get("q5-3")?.promise;
    });
    const first = query("q5-3", a.fetcher, { signal: extra.signal, onSuccess: onSuccessA, onSettled: onSettledA });
    extra.abort();
    expect(slot).not.toBeNull();
    expect(rawCache().get("q5-3")?.promise).toBe(slot);
    expect(b.calls[0].signal.aborted).toBe(false);
    await flush();
    expect(rawCache().get("q5-3")?.promise).toBe(slot);
    expect(first.fetching()).toBe(true);
    a.calls[0].resolve("old");
    await flush();
    expect(getQueryData("q5-3")).toBeUndefined();
    b.calls[0].resolve("new");
    await flush();
    expect(getQueryData("q5-3")).toBe("new");
    expect(replacement?.fetching()).toBe(false);
    expect(onSuccessA).not.toHaveBeenCalled();
    first.dispose();
    replacement?.dispose();
  });

  it("5.1.4 an observer mounted there does not report the cancelled request as running", () => {
    const extra = new AbortController();
    const a = ignoring<string>();
    let seen: boolean | undefined;
    extra.signal.addEventListener("abort", () => {
      // Disabled: it fetches nothing, and only mirrors the entry.
      const observer = query("q5-4", a.fetcher, { enabled: false });
      seen = observer.fetching();
      observer.dispose();
    });
    const first = query("q5-4", a.fetcher, { signal: extra.signal });
    extra.abort();
    expect(seen).toBe(false);
    first.dispose();
  });

  it("5.1.5 a request whose caller's signal is live is still joined, and the entry keeps no signal after it", async () => {
    const extra = new AbortController();
    const { calls, fetcher } = ignoring<string>();
    const first = query("q5-5", fetcher, { signal: extra.signal });
    const second = query("q5-5", fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    calls[0].resolve("shared");
    await flush();
    expect([first.data(), second.data()]).toEqual(["shared", "shared"]);
    const entry = rawCache().get("q5-5") as unknown as Record<string, unknown>;
    expect(Object.values(entry)).not.toContain(extra.signal);
    first.dispose();
    second.dispose();
  });
});

// ─── Fifth review: cancelled from inside the pagination callbacks ───────────
//
// `getNextPageParam` / `getPreviousPageParam` run after the last cancellation
// check and before the page is committed. One that cancelled the request
// (through the caller's signal, `dispose()` or a `refetch()`) still had its
// page appended. The request is checked again after them.

describe("fifth review: infiniteQuery() cancelled from a pagination callback", () => {
  it("5.2.1 the caller's signal aborted in getNextPageParam: no page, params kept, no onSuccess", async () => {
    const extra = new AbortController();
    const { calls, fetcher } = ignoring<number[]>();
    const onSuccess = vi.fn();
    const onError = vi.fn();
    let cancel = false;
    const q = infiniteQuery("i5-1", fetcher, {
      getNextPageParam: (last: number[]) => {
        if (cancel) extra.abort();
        return last[0] + 1;
      },
      signal: extra.signal,
      onSuccess,
      onError,
    });
    calls[0].resolve([1]);
    await flush();
    expect(q.pages()).toEqual([[1]]);
    cancel = true;
    q.fetchNextPage();
    calls[1].resolve([2]);
    await flush();
    expect(q.pages()).toEqual([[1]]);
    expect(q.hasNextPage()).toBe(true);
    expect(q.fetching()).toBe(false);
    expect(q.fetchingNextPage()).toBe(false);
    expect(q.error()).toBeUndefined();
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    q.dispose();
  });

  it("5.2.1 the first page is not committed either", async () => {
    const extra = new AbortController();
    const { calls, fetcher } = ignoring<number[]>();
    const onSuccess = vi.fn();
    const q = infiniteQuery("i5-1b", fetcher, {
      getNextPageParam: () => {
        extra.abort();
        return 2;
      },
      signal: extra.signal,
      onSuccess,
    });
    // Before any page: the initial param, kept as it is.
    const hadNext = q.hasNextPage();
    calls[0].resolve([1]);
    await flush();
    expect(q.pages()).toEqual([]);
    expect(q.data()).toBeUndefined();
    expect(q.hasNextPage()).toBe(hadNext);
    expect(q.fetching()).toBe(false);
    expect(onSuccess).not.toHaveBeenCalled();
    q.dispose();
  });

  it("5.2.2 the caller's signal aborted in getPreviousPageParam: no page prepended", async () => {
    const extra = new AbortController();
    const { calls, fetcher } = ignoring<number[]>();
    const onSuccess = vi.fn();
    let cancel = false;
    const q = infiniteQuery("i5-2", fetcher, {
      initialPageParam: 5,
      getNextPageParam: () => undefined,
      getPreviousPageParam: (first: number[]) => {
        if (cancel) extra.abort();
        return first[0] - 1;
      },
      signal: extra.signal,
      onSuccess,
    });
    calls[0].resolve([5]);
    await flush();
    expect(q.hasPreviousPage()).toBe(true);
    cancel = true;
    q.fetchPreviousPage();
    expect(q.fetchingPreviousPage()).toBe(true);
    calls[1].resolve([4]);
    await flush();
    expect(q.pages()).toEqual([[5]]);
    expect(q.hasPreviousPage()).toBe(true);
    expect(q.fetchingPreviousPage()).toBe(false);
    expect(q.fetching()).toBe(false);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    q.dispose();
  });

  it("5.2.3 dispose() in the callback commits nothing", async () => {
    const { calls, fetcher } = ignoring<number[]>();
    const onSuccess = vi.fn();
    let q: ReturnType<typeof infiniteQuery<number[], number>> | undefined;
    q = infiniteQuery("i5-3", fetcher, {
      getNextPageParam: () => {
        q?.dispose();
        return undefined;
      },
      onSuccess,
    });
    calls[0].resolve([1]);
    await flush();
    expect(q.pages()).toEqual([]);
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("5.2.4 refetch() in the callback: only the newer run commits", async () => {
    const { calls, fetcher } = ignoring<number[]>();
    const onSuccess = vi.fn();
    let restart = true;
    let q: ReturnType<typeof infiniteQuery<number[], number>> | undefined;
    q = infiniteQuery("i5-4", fetcher, {
      getNextPageParam: () => {
        if (restart) {
          restart = false;
          q?.refetch();
        }
        return undefined;
      },
      onSuccess,
    });
    calls[0].resolve([1]);
    await flush();
    expect(calls).toHaveLength(2);
    expect(q.pages()).toEqual([]);
    expect(q.fetching()).toBe(true);
    calls[1].resolve([2]);
    await flush();
    expect(q.pages()).toEqual([[2]]);
    expect(q.fetching()).toBe(false);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onSuccess).toHaveBeenCalledWith([[2]]);
    q.dispose();
  });

  it("5.2.5 callbacks that cancel nothing commit as before", async () => {
    const extra = new AbortController();
    const { calls, fetcher } = ignoring<number[]>();
    const onSuccess = vi.fn();
    const q = infiniteQuery("i5-5", fetcher, {
      getNextPageParam: (last: number[]) => (last[0] < 2 ? last[0] + 1 : undefined),
      getPreviousPageParam: () => undefined,
      signal: extra.signal,
      onSuccess,
    });
    calls[0].resolve([1]);
    await flush();
    q.fetchNextPage();
    calls[1].resolve([2]);
    await flush();
    expect(q.pages()).toEqual([[1], [2]]);
    expect(q.hasNextPage()).toBe(false);
    expect(onSuccess).toHaveBeenCalledTimes(2);
    q.dispose();
  });
});

// The same rule in resource(): a custom `structuralSharing` runs after the last
// check and before the data is written. One that cancelled the request still
// had its result committed, `onSuccess` included.

describe("fifth review: resource() cancelled from its structuralSharing function", () => {
  it("5.3.1 the caller's signal aborted there: nothing is committed, onSuccess is not called", async () => {
    const extra = new AbortController();
    let cancel = false;
    let n = 0;
    const onSuccess = vi.fn();
    const r = resource(() => Promise.resolve({ n: ++n }), {
      signal: extra.signal,
      onSuccess,
      structuralSharing: (_prev, next) => {
        if (cancel) extra.abort();
        return next;
      },
    });
    await flush();
    expect(r.data()).toEqual({ n: 1 });
    cancel = true;
    await r.refetch();
    await flush();
    expect(r.data()).toEqual({ n: 1 });
    expect(r.loading()).toBe(false);
    expect(r.error()).toBeUndefined();
    expect(onSuccess).toHaveBeenCalledTimes(1);
    r.dispose();
  });

  it("5.3.2 abort() and dispose() there commit nothing either", async () => {
    for (const how of ["abort", "dispose"] as const) {
      let cancel = false;
      let n = 0;
      const onSuccess = vi.fn();
      const r: ReturnType<typeof resource<{ n: number }>> = resource(() => Promise.resolve({ n: ++n }), {
        onSuccess,
        structuralSharing: (_prev, next) => {
          if (cancel) r[how]();
          return next;
        },
      });
      await flush();
      cancel = true;
      void r.refetch();
      await flush();
      expect(r.data()).toEqual({ n: 1 });
      // A disposed resource keeps its last values, `loading` included.
      if (how === "abort") expect(r.loading()).toBe(false);
      expect(onSuccess).toHaveBeenCalledTimes(1);
      r.dispose();
    }
  });

  it("5.3.3 a sharing function that cancels nothing commits as before, and mutate() is unchanged", async () => {
    let n = 0;
    const share = vi.fn((_prev: { n: number }, next: { n: number }) => next);
    const r = resource(() => Promise.resolve({ n: ++n }), { structuralSharing: share });
    await flush();
    await r.refetch();
    expect(r.data()).toEqual({ n: 2 });
    r.mutate({ n: 9 });
    expect(r.data()).toEqual({ n: 9 });
    expect(share).toHaveBeenCalled();
    r.dispose();
  });
});

// ─── Sixth review: a cancellation that lands while a failure travels ────────
//
// The success path checks the signal again after its `await`; the error path
// only asked whether the error was an AbortError. A request whose fetcher had
// rejected, and which was cancelled before the rejection reached the `catch`,
// still published the error and called `onError`.

/**
 * Runs `scenario` with the cancellation landing after 0, 1, ... `max`
 * microtasks. Returns the delays at which it landed before the request had
 * handled its failure (the window this is about), with what each published.
 */
async function acrossTheWindow(
  max: number,
  scenario: (n: number) => Promise<{ handledBeforeAbort: boolean; published: unknown }>,
): Promise<Array<{ n: number; published: unknown }>> {
  const inWindow: Array<{ n: number; published: unknown }> = [];
  for (let n = 0; n <= max; n++) {
    const { handledBeforeAbort, published } = await scenario(n);
    if (!handledBeforeAbort) inWindow.push({ n, published });
  }
  return inWindow;
}

describe("sixth review: a request cancelled after its fetcher rejected, before it handled that", () => {
  it("6.1.1 query(): publishes no error and calls no onError, but still settles", async () => {
    const results = await acrossTheWindow(12, async (n) => {
      const extra = new AbortController();
      const { calls, fetcher } = ignoring<string>();
      const onError = vi.fn();
      const onSettled = vi.fn();
      const q = query(`q6-1-${n}`, fetcher, { signal: extra.signal, onError, onSettled, retry: { maxRetries: 0 } });
      calls[0].reject(new Error("offline"));
      for (let i = 0; i < n; i++) await Promise.resolve();
      const handledBeforeAbort = q.error() !== undefined;
      extra.abort();
      await flush();
      const published = {
        error: handledBeforeAbort ? "n/a" : q.error(),
        onError: handledBeforeAbort ? "n/a" : onError.mock.calls.length,
        fetching: q.fetching(),
        onSettled: onSettled.mock.calls.length,
        cached: getQueryData(`q6-1-${n}`),
      };
      q.dispose();
      return { handledBeforeAbort, published };
    });
    // The window is real: several delays land in it.
    expect(results.length).toBeGreaterThan(1);
    for (const { n, published } of results) {
      expect({ n, published }).toEqual({
        n,
        published: { error: undefined, onError: 0, fetching: false, onSettled: 1, cached: undefined },
      });
    }
  });

  it("6.1.2 infiniteQuery(): publishes no error and calls no onError, and brings its flags down", async () => {
    const results = await acrossTheWindow(12, async (n) => {
      const extra = new AbortController();
      const { calls, fetcher } = ignoring<number[]>();
      const onError = vi.fn();
      const q = infiniteQuery(`i6-1-${n}`, fetcher, {
        getNextPageParam: () => undefined,
        signal: extra.signal,
        onError,
        retry: { maxRetries: 0 },
      });
      calls[0].reject(new Error("offline"));
      for (let i = 0; i < n; i++) await Promise.resolve();
      const handledBeforeAbort = q.error() !== undefined;
      extra.abort();
      await flush();
      const published = {
        error: handledBeforeAbort ? "n/a" : q.error(),
        onError: handledBeforeAbort ? "n/a" : onError.mock.calls.length,
        fetching: q.fetching(),
        pages: q.pages(),
      };
      q.dispose();
      return { handledBeforeAbort, published };
    });
    expect(results.length).toBeGreaterThan(1);
    for (const { n, published } of results) {
      expect({ n, published }).toEqual({ n, published: { error: undefined, onError: 0, fetching: false, pages: [] } });
    }
  });

  it("6.1.4 resource() (which goes by its fetch version) publishes no error in that window either", async () => {
    const results = await acrossTheWindow(12, async (n) => {
      const extra = new AbortController();
      const { calls, fetcher } = ignoring<string>();
      const onError = vi.fn();
      const r = resource(fetcher, { signal: extra.signal, onError, retry: { maxRetries: 0 } });
      calls[0].reject(new Error("offline"));
      for (let i = 0; i < n; i++) await Promise.resolve();
      const handledBeforeAbort = r.error() !== undefined;
      extra.abort();
      await flush();
      const published = {
        error: handledBeforeAbort ? "n/a" : r.error(),
        onError: handledBeforeAbort ? "n/a" : onError.mock.calls.length,
        loading: r.loading(),
      };
      r.dispose();
      return { handledBeforeAbort, published };
    });
    expect(results.length).toBeGreaterThan(1);
    for (const { n, published } of results) {
      expect({ n, published }).toEqual({ n, published: { error: undefined, onError: 0, loading: false } });
    }
  });

  it("6.1.3 a failure handled before the cancellation is still reported, once", async () => {
    const extra = new AbortController();
    const { calls, fetcher } = ignoring<string>();
    const onError = vi.fn();
    const q = query("q6-1-3", fetcher, { signal: extra.signal, onError, retry: { maxRetries: 0 } });
    calls[0].reject(new Error("offline"));
    await flush();
    extra.abort();
    await flush();
    expect(q.error()?.message).toBe("offline");
    expect(onError).toHaveBeenCalledTimes(1);
    q.dispose();
  });
});

// ─── Sixth review: the write time of a transferred, invalidated entry ───────
//
// The browser's `dataUpdatedAt()` (when the data was written) was rebuilt from
// the transferred staleness time. A server entry invalidated after it was
// written has a staleness time of 0, so the browser reported 0 for data it
// holds. The write time is now transferred too, when it differs.

describe("sixth review: a transferred entry keeps its write time", () => {
  afterEach(() => {
    __resetTransfer();
    delete (window as unknown as Record<string, unknown>).__SIBU_TRANSFER__;
  });

  const takeOver = (stateData: unknown) => {
    (window as unknown as Record<string, unknown>).__SIBU_TRANSFER__ = stateData;
    __resetTransfer();
  };

  it("6.2.1 an entry invalidated on the server keeps its write time, and is still stale", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(50_000);
    const server = await renderToStringAsync(() => {
      const q = query("/api/written", () => Promise.resolve("fetched"), { enabled: false });
      setQueryData("/api/written", "v");
      invalidateQueries("/api/written");
      return p(() => `${q.data()}@${q.dataUpdatedAt()}`);
    });
    expect(server.html).toContain("v@50000");
    expect(server.stateData).toMatchObject({ q: { "/api/written": { d: "v", t: 0, w: 50_000 } } });
    takeOver(server.stateData);
    vi.setSystemTime(80_000);
    const idle = query("/api/written", () => Promise.resolve("client"), { enabled: false });
    expect(idle.data()).toBe("v");
    expect(idle.dataUpdatedAt()).toBe(50_000);
    expect(idle.isStale()).toBe(true);
    // Stale: an enabled observer refetches at once, showing the transferred value meanwhile.
    const fetcher = vi.fn(() => Promise.resolve("client"));
    const live = query("/api/written", fetcher, { staleTime: 60_000 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(live.dataUpdatedAt()).toBe(50_000);
    idle.dispose();
    live.dispose();
  });

  it("6.2.2 an entry whose write time is its staleness time transfers as before, without `w`", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(50_000);
    const server = await renderToStringAsync(() => {
      const q = query("/api/plain", () => Promise.resolve("v"), { staleTime: 60_000 });
      return p(() => String(q.data()));
    });
    expect((server.stateData as { q: Record<string, unknown> }).q["/api/plain"]).toEqual({ d: "v", t: 50_000 });
  });

  it("6.2.3 a payload without `w` (an earlier server) hydrates as before", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(80_000);
    takeOver({ v: 1, q: { "/api/old": { d: "v", t: 40_000 }, "/api/old-stale": { d: "s", t: 0 } } });
    const fresh = query("/api/old", () => Promise.resolve("x"), { enabled: false });
    const stale = query("/api/old-stale", () => Promise.resolve("x"), { enabled: false });
    expect(fresh.dataUpdatedAt()).toBe(40_000);
    expect(stale.dataUpdatedAt()).toBe(0);
    fresh.dispose();
    stale.dispose();
  });

  it("6.2.4 a malformed or future `w` falls back to `t`, or is clamped to now", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(80_000);
    takeOver({
      v: 1,
      q: {
        "/api/bad": { d: "v", t: 30_000, w: "soon" },
        "/api/nan": { d: "v", t: 30_000, w: null },
        "/api/future": { d: "v", t: 0, w: 99_000 },
      },
    });
    const bad = query("/api/bad", () => Promise.resolve("x"), { enabled: false });
    const nan = query("/api/nan", () => Promise.resolve("x"), { enabled: false });
    const future = query("/api/future", () => Promise.resolve("x"), { enabled: false });
    expect(bad.dataUpdatedAt()).toBe(30_000);
    expect(nan.dataUpdatedAt()).toBe(30_000);
    expect(future.dataUpdatedAt()).toBe(80_000);
    expect(future.isStale()).toBe(true);
    bad.dispose();
    nan.dispose();
    future.dispose();
  });
});

// ─── Sixth review: row headers ──────────────────────────────────────────────

describe("sixth review: a <th> is a row header or a column header by its scope", () => {
  const mount = (html: string): HTMLElement => {
    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.appendChild(container);
    return container;
  };

  it("6.3.1 the reviewer's table: two column headers and one row header", () => {
    const c = mount(
      '<table><thead><tr><th scope="col">Product</th><th scope="col">Price</th></tr></thead>' +
        '<tbody><tr><th scope="row">Coffee</th><td>$10</td></tr></tbody></table>',
    );
    expect(queryAllByRole(c, "columnheader").map((el) => el.textContent)).toEqual(["Product", "Price"]);
    expect(queryAllByRole(c, "rowheader").map((el) => el.textContent)).toEqual(["Coffee"]);
    expect(queryByRole(c, "rowheader", { name: "Coffee" })).toBe(c.querySelector("tbody th"));
    expect(queryByRole(c, "columnheader", { name: "Coffee" })).toBeNull();
  });

  it("6.3.2 rowgroup is a row header, colgroup a column header; no scope stays a column header", () => {
    const c = mount(
      '<table><tr><th scope="colgroup">Group</th><th>Plain</th><th scope="auto">Auto</th><th scope="bogus">Bogus</th></tr>' +
        '<tr><th scope="rowgroup">Section</th><th scope="ROW">Upper</th><td>1</td></tr></table>',
    );
    expect(queryAllByRole(c, "columnheader").map((el) => el.textContent)).toEqual(["Group", "Plain", "Auto", "Bogus"]);
    expect(queryAllByRole(c, "rowheader").map((el) => el.textContent)).toEqual(["Section", "Upper"]);
  });

  it("6.3.3 an explicit role still wins, and a row header is named by its content", () => {
    const c = mount(
      '<table><tr><th scope="row" role="cell">Cell</th><td role="rowheader">Explicit</td>' +
        '<th scope="row"><span>Grand</span> total</th></tr></table>',
    );
    expect(roleOf(c.querySelector("th") as Element)).toBe("cell");
    expect(queryAllByRole(c, "rowheader").map((el) => accessibleName(el))).toEqual(["Explicit", "Grand total"]);
  });
});

// ─── Seventh review: hidden content is not part of a name ───────────────────
//
// Names read from content (a button's text, a label's, an element that
// `aria-labelledby` points at) used the raw text, hidden descendants included:
// `<button><span aria-hidden="true">×</span> Close</button>` was "× Close".
// Content hidden by `aria-hidden="true"`, the `hidden` attribute or an inline
// `display: none` / `visibility: hidden` is now left out, as are `<script>`
// and `<style>`. The role queries still find hidden elements themselves.

describe("seventh review: hidden descendants are left out of names", () => {
  const mount = (html: string): HTMLElement => {
    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.appendChild(container);
    return container;
  };

  it("7.1.1 a decorative icon in a button is left out", () => {
    const c = mount('<button>\n  <span aria-hidden="true">×</span>\n  Close\n</button>');
    const button = c.querySelector("button") as HTMLButtonElement;
    expect(accessibleName(button)).toBe("Close");
    expect(queryByRole(c, "button", { name: "Close" })).toBe(button);
    expect(render(() => button.cloneNode(true) as HTMLElement).getByRole("button", { name: "Close" })).not.toBeNull();
  });

  it("7.1.2 nested hidden descendants, by each way of hiding, are left out", () => {
    const c = mount(
      "<button>Save <span><em hidden>draft</em> now</span></button>" +
        '<button>Send <i style="display: none">x</i><i style="visibility: hidden">y</i>mail</button>' +
        "<button>Run<script>var a = 1;</script><style>b{}</style> job</button>" +
        '<a href="#">Open <span aria-hidden="true"><b>icon</b></span>file</a>',
    );
    const names = queryAllByRole(c, "button").map((el) => accessibleName(el));
    expect(names).toEqual(["Save now", "Send mail", "Run job"]);
    expect(accessibleName(c.querySelector("a") as Element)).toBe("Open file");
  });

  it("7.1.3 visible text, and content that is not hidden, are unchanged", () => {
    const c = mount(
      '<button><span aria-hidden="false">Shown</span> <b>bold</b></button>' +
        '<button><span style="opacity: 0">Faded</span></button><h2>  Title\n  text </h2>',
    );
    const [first, second] = Array.from(c.querySelectorAll("button"));
    expect(accessibleName(first)).toBe("Shown bold");
    expect(accessibleName(second)).toBe("Faded");
    expect(queryByRole(c, "heading", { name: "Title text" })).not.toBeNull();
  });

  it("7.1.4 hidden elements themselves are still found, and named by their content", () => {
    const c = mount(
      '<button hidden>Hidden</button><div aria-hidden="true"><button><span aria-hidden="true">×</span>Inside</button></div>',
    );
    expect(queryByRole(c, "button", { name: "Hidden" })).toBe(c.querySelector("button"));
    expect(queryByRole(c, "button", { name: "Inside" })).toBe(c.querySelectorAll("button")[1]);
  });

  it("7.1.5 labels leave hidden content out too", () => {
    const c = mount(
      '<label>Email <span aria-hidden="true">*</span><input id="e"></label>' +
        '<label for="p">Password <abbr hidden>required</abbr></label><input id="p" type="password">' +
        '<label for="n">Name</label><label for="n" aria-hidden="true">ignored-part</label><input id="n">',
    );
    expect(queryByRole(c, "textbox", { name: "Email" })).toBe(c.querySelector("#e"));
    expect(accessibleName(c.querySelector("#p") as Element)).toBe("Password");
    // A label that is hidden as a whole still names its control, as a hidden
    // element `aria-labelledby` points at does.
    expect(accessibleName(c.querySelector("#n") as Element)).toBe("Name ignored-part");
  });

  it("7.1.6 aria-labelledby: hidden parts of a shown element are left out; a hidden element is read whole", () => {
    const c = mount(
      '<span id="shown">Delete <b aria-hidden="true">🗑</b>file</span><button aria-labelledby="shown"></button>' +
        '<span id="secret" hidden>Secret <b aria-hidden="true">x</b></span><button aria-labelledby="secret"></button>' +
        '<button id="self" aria-labelledby="self tail">Remove<i aria-hidden="true">-</i></button><span id="tail">row</span>',
    );
    const [first, second, third] = Array.from(c.querySelectorAll("button"));
    expect(accessibleName(first)).toBe("Delete file");
    expect(accessibleName(second)).toBe("Secret x");
    expect(accessibleName(third)).toBe("Remove row");
  });

  it("7.1.7 a control inside its label is still left out, and the DOM is not changed", () => {
    const c = mount(
      '<label>Country <span aria-hidden="true">▾</span><select><option>Chile</option></select> of residence</label>',
    );
    const select = c.querySelector("select") as HTMLSelectElement;
    const before = c.innerHTML;
    for (let i = 0; i < 3; i++) expect(accessibleName(select)).toBe("Country of residence");
    expect(c.innerHTML).toBe(before);
  });
});

// ─── Seventh review: an unnamed <form> is not a form landmark ───────────────

describe("seventh review: a <form> has the form role only when it has a name", () => {
  const mount = (html: string): HTMLElement => {
    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.appendChild(container);
    return container;
  };

  it("7.2.1 the reviewer's case: the named form is found, the unnamed one is not", () => {
    const c = mount(
      '<form id="anon"><input type="text"></form><form id="login" aria-label="Login"><input type="email"></form>',
    );
    expect(queryByRole(c, "form")).toBe(c.querySelector("#login"));
    expect(queryAllByRole(c, "form")).toEqual([c.querySelector("#login")]);
    expect(queryByRole(c, "form", { name: "Login" })).toBe(c.querySelector("#login"));
    expect(roleOf(c.querySelector("#anon") as Element)).toBeNull();
  });

  it("7.2.2 aria-labelledby and title name it too; a blank or dangling name does not", () => {
    const c = mount(
      '<h2 id="h">Sign up</h2><form id="a" aria-labelledby="h"></form>' +
        '<form id="b" title="Search"></form>' +
        '<form id="c" aria-label="   "></form>' +
        '<form id="d" aria-labelledby="missing"></form>' +
        '<span id="empty"> </span><form id="e" aria-labelledby="empty"></form>',
    );
    expect(queryAllByRole(c, "form").map((el) => el.id)).toEqual(["a", "b"]);
    expect(queryByRole(c, "form", { name: "Sign up" })).toBe(c.querySelector("#a"));
    expect(queryByRole(c, "form", { name: "Search" })).toBe(c.querySelector("#b"));
  });

  it("7.2.3 an explicit role is kept, named or not", () => {
    const c = mount('<form id="x" role="form"></form><form id="y" role="search"></form><div id="z" role="form"></div>');
    expect(queryAllByRole(c, "form").map((el) => el.id)).toEqual(["x", "z"]);
    expect(queryByRole(c, "search")).toBe(c.querySelector("#y"));
  });

  it("7.2.4 a name that comes and goes changes the role with it", () => {
    const c = mount("<form></form>");
    const form = c.querySelector("form") as HTMLFormElement;
    expect(queryByRole(c, "form")).toBeNull();
    form.setAttribute("aria-label", "Checkout");
    expect(queryByRole(c, "form")).toBe(form);
    form.removeAttribute("aria-label");
    expect(queryByRole(c, "form")).toBeNull();
  });
});

// ─── Eighth review: images in names ─────────────────────────────────────────
//
// Names read from text walked text nodes only, and an <img> has none: a button
// or link holding only an icon had no name, and neither did an element named
// by `aria-labelledby` pointing at an image. An <img> now gives its text
// alternative: its `aria-label`, else its `alt` (`alt=""` is decorative and
// gives nothing; no `alt` gives nothing, never the `src`).

describe("eighth review: images give their text alternative to names", () => {
  const mount = (html: string): HTMLElement => {
    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.appendChild(container);
    return container;
  };

  const content: [string, string, string, string][] = [
    ["8.1 image-only button", '<button>\n  <img src="save.svg" alt="Save">\n</button>', "button", "Save"],
    ["8.2 image-only link", '<a href="/home">\n  <img src="home.svg" alt="Home">\n</a>', "link", "Home"],
    [
      "8.3 image then text",
      '<button>\n  <img src="save.svg" alt="Save">\n  document\n</button>',
      "button",
      "Save document",
    ],
    [
      "8.4 nested image",
      '<button><span><strong><img src="download.svg" alt="Download"></strong></span></button>',
      "button",
      "Download",
    ],
    [
      "8.5 several images",
      '<button>\n  <img src="save.svg" alt="Save">\n  <img src="document.svg" alt="document">\n</button>',
      "button",
      "Save document",
    ],
    [
      "8.5 adjacent images stay separate words",
      '<button><img alt="Save"><img alt="document"></button>',
      "button",
      "Save document",
    ],
    ["8.6 decorative image", '<button>\n  <img src="decoration.svg" alt="">\n  Save\n</button>', "button", "Save"],
    ["8.7 image without alt", '<button>\n  <img src="internal-save-icon.svg">\n  Save\n</button>', "button", "Save"],
    [
      "8.8 hidden image",
      '<button>\n  <img src="close.svg" alt="Decorative icon" aria-hidden="true">\n  Close\n</button>',
      "button",
      "Close",
    ],
    [
      "8.9 image in a hidden ancestor",
      '<button>\n  <span aria-hidden="true"><img src="icon.svg" alt="Hidden text"></span>\n  Submit\n</button>',
      "button",
      "Submit",
    ],
    [
      "8.10 aria-label on the button wins",
      '<button aria-label="Save document"><img src="save.svg" alt="Save"></button>',
      "button",
      "Save document",
    ],
    [
      "8.17 an embedded image's aria-label comes before its alt",
      '<button><img src="save.svg" alt="Save" aria-label="Save document"></button>',
      "button",
      "Save document",
    ],
  ];

  it.each(content)("%s", (_title, html, role, name) => {
    const c = mount(html);
    const el = c.firstElementChild as HTMLElement;
    expect(accessibleName(el)).toBe(name);
    expect(queryByRole(c, role, { name })).toBe(el);
    expect(queryAllByRole(c, role, { name: new RegExp(`^${name}$`) })).toEqual([el]);
    expect(render(() => el.cloneNode(true) as HTMLElement).getByRole(role, { name })).not.toBeNull();
  });

  it("8.7 no src, file name or other attribute reaches a name", () => {
    const c = mount('<button><img src="/assets/internal-save-icon.svg" data-x="secret" width="16"></button>');
    expect(accessibleName(c.querySelector("button") as Element)).toBe("");
  });

  it("8.11 / 8.15 aria-labelledby pointing at an image, alone or with other references, in order", () => {
    const c = mount(
      '<img id="save-icon" src="save.svg" alt="Save document"><button id="one" aria-labelledby="save-icon"></button>' +
        '<img id="action" src="save.svg" alt="Save"><span id="target">document</span>' +
        '<button id="two" aria-labelledby="action target"></button><button id="three" aria-labelledby="target action"></button>',
    );
    expect(queryByRole(c, "button", { name: "Save document" })).toBe(c.querySelector("#one"));
    expect(accessibleName(c.querySelector("#two") as Element)).toBe("Save document");
    expect(accessibleName(c.querySelector("#three") as Element)).toBe("document Save");
  });

  it("8.11 a referenced image that is hidden still gives its alt; a decorative one gives nothing", () => {
    const c = mount(
      '<img id="h" hidden alt="Hidden icon"><button id="a" aria-labelledby="h"></button>' +
        '<img id="d" alt=""><button id="b" aria-labelledby="d">Fallback</button>',
    );
    expect(accessibleName(c.querySelector("#a") as Element)).toBe("Hidden icon");
    expect(accessibleName(c.querySelector("#b") as Element)).toBe("Fallback");
  });

  it("8.12 aria-labelledby pointing at a container with an image", () => {
    const c = mount(
      '<span id="description">\n  <img src="download.svg" alt="Download">\n  report\n</span><button aria-labelledby="description"></button>',
    );
    expect(queryByRole(c, "button", { name: "Download report" })).toBe(c.querySelector("button"));
  });

  it("8.13 / 8.14 a form named by an image is a form; by a decorative image it is not", () => {
    const c = mount(
      '<form id="named" aria-labelledby="logo"><img id="logo" src="orders.svg" alt="Orders"></form>' +
        '<form id="decorative" aria-labelledby="deco"><img id="deco" src="decorative.svg" alt=""></form>',
    );
    expect(queryByRole(c, "form", { name: "Orders" })).toBe(c.querySelector("#named"));
    expect(queryAllByRole(c, "form")).toEqual([c.querySelector("#named")]);
    expect(roleOf(c.querySelector("#decorative") as Element)).toBeNull();
    expect(render(() => c.querySelector("#named")?.cloneNode(true) as HTMLElement).element.getAttribute("id")).toBe(
      "named",
    );
  });

  it("8.16 an image in a label names its control, without the options", () => {
    const c = mount(
      '<label for="country"><img src="country.svg" alt="Country"></label><select id="country"><option>Peru</option></select>' +
        '<label><img alt="City"> <select><option>Lima</option></select></label>',
    );
    const [first, second] = Array.from(c.querySelectorAll("select"));
    expect(queryByRole(c, "combobox", { name: "Country" })).toBe(first);
    expect(accessibleName(second)).toBe("City");
    expect(queryByRole(c, "combobox", { name: /Peru|Lima/ })).toBeNull();
  });

  it("8.18 detached trees: an image-only button, and references scoped to their own tree", () => {
    const one = document.createElement("div");
    one.innerHTML =
      '<button><img alt="Save"></button><img id="icon" alt="One"><button aria-labelledby="icon"></button>';
    const two = document.createElement("div");
    two.innerHTML = '<img id="icon" alt="Two"><button aria-labelledby="icon"></button>';
    const root = document.createElement("img");
    root.id = "root";
    root.alt = "Root";
    expect(queryByRole(one, "button", { name: "Save" })).toBe(one.querySelector("button"));
    expect(queryByRole(one, "button", { name: "One" })).toBe(one.querySelectorAll("button")[1]);
    expect(queryByRole(two, "button", { name: "Two" })).toBe(two.querySelector("button"));
    expect(queryByRole(two, "button", { name: "One" })).toBeNull();
    // An image that is its own detached root, pointing at itself.
    root.setAttribute("aria-labelledby", "root");
    expect(accessibleName(root)).toBe("Root");
  });

  it("8.19 a changed alt is read on the next query", () => {
    const c = mount('<button><img alt="Save"></button>');
    const button = c.querySelector("button") as HTMLButtonElement;
    expect(queryByRole(c, "button", { name: "Save" })).toBe(button);
    (c.querySelector("img") as HTMLImageElement).setAttribute("alt", "Update");
    expect(queryByRole(c, "button", { name: "Update" })).toBe(button);
    expect(queryByRole(c, "button", { name: "Save" })).toBeNull();
  });

  it("8.20 naming leaves the DOM, the images and their attributes as they were", () => {
    const c = mount(
      '<button><img src="a.svg" alt="Save" aria-label="Save document"> now</button>' +
        '<span id="r"><img src="b.svg" alt="Down"></span><a href="#" aria-labelledby="r"></a>',
    );
    const html = c.innerHTML;
    const nodes = Array.from(c.querySelectorAll("*"));
    const images = Array.from(c.querySelectorAll("img"));
    for (let i = 0; i < 3; i++) {
      queryAllByRole(c, "button", { name: /Save/ });
      queryAllByRole(c, "link", { name: "Down" });
    }
    expect(c.innerHTML).toBe(html);
    expect(Array.from(c.querySelectorAll("*"))).toEqual(nodes);
    expect(images.every((img) => img.isConnected)).toBe(true);
    expect(images.map((img) => img.getAttribute("alt"))).toEqual(["Save", "Down"]);
    expect(c.childNodes).toHaveLength(3);
  });
});

// ─── Ninth review: a self-reference reads the element's own aria-label ──────
//
// `aria-labelledby` naming the element itself read only its content, so
// `<button id="del" aria-label="Delete" aria-labelledby="del file">` was
// named "report.pdf". A self-reference now reads the element's `aria-label`,
// else its content (the accessible name computation's order inside an
// `aria-labelledby` traversal), and follows no `aria-labelledby` of its own.

describe("ninth review: aria-labelledby naming the element itself", () => {
  const mount = (html: string): HTMLElement => {
    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.appendChild(container);
    return container;
  };

  it("9.1 the reviewer's case: its aria-label, then the other reference", () => {
    const c = mount(
      '<button id="del" aria-label="Delete" aria-labelledby="del file"></button><span id="file">report.pdf</span>',
    );
    const button = c.querySelector("button") as HTMLButtonElement;
    expect(accessibleName(button)).toBe("Delete report.pdf");
    expect(queryByRole(c, "button", { name: "Delete report.pdf" })).toBe(button);
    // Out of the document first: the copy below reuses its ids.
    c.remove();
    expect(
      render(() => c.cloneNode(true) as HTMLElement).getByRole("button", { name: "Delete report.pdf" }),
    ).not.toBeNull();
  });

  it("9.2 reference order is kept, and whitespace normalized", () => {
    const c = mount(
      '<span id="file">  report.pdf </span><button id="del" aria-label="  Delete\n " aria-labelledby=" file  del "></button>',
    );
    expect(accessibleName(c.querySelector("button") as Element)).toBe("report.pdf Delete");
  });

  it("9.3 its aria-label comes before its content; a blank one falls back to the content", () => {
    const c = mount(
      '<button id="a" aria-label="Remove" aria-labelledby="a row">Delete</button>' +
        '<button id="b" aria-label="   " aria-labelledby="b row">Delete</button>' +
        '<button id="c" aria-labelledby="c row">Delete <span aria-hidden="true">x</span></button><span id="row">row 3</span>',
    );
    const names = Array.from(c.querySelectorAll("button")).map((el) => accessibleName(el));
    expect(names).toEqual(["Remove row 3", "Delete row 3", "Delete row 3"]);
  });

  it("9.4 the element alone: its aria-label, as when it has no aria-labelledby", () => {
    const c = mount('<button id="only" aria-label="Close" aria-labelledby="only">x</button>');
    expect(accessibleName(c.querySelector("button") as Element)).toBe("Close");
  });

  it("9.5 circular and mutual references end, following no second aria-labelledby", () => {
    // Tenth review: a referenced element's own `aria-label` is read (it used to
    // be skipped here); its own `aria-labelledby` is still not followed.
    const c = mount(
      '<button id="x" aria-label="Save" aria-labelledby="x y">S</button>' +
        '<span id="y" aria-label="Draft" aria-labelledby="x">draft text</span>' +
        '<button id="p" aria-labelledby="q">P</button><button id="q" aria-label="Quit" aria-labelledby="p">Q</button>',
    );
    expect(accessibleName(c.querySelector("#x") as Element)).toBe("Save Draft");
    expect(accessibleName(c.querySelector("#p") as Element)).toBe("Quit");
    expect(accessibleName(c.querySelector("#q") as Element)).toBe("P");
  });

  it("9.6 in a detached tree too, and the DOM is not changed", () => {
    const root = document.createElement("div");
    root.innerHTML =
      '<button id="del" aria-label="Delete" aria-labelledby="del file"></button><span id="file">report.pdf</span>';
    const html = root.innerHTML;
    expect(queryByRole(root, "button", { name: "Delete report.pdf" })).toBe(root.querySelector("button"));
    expect(root.innerHTML).toBe(html);
  });
});

// ─── Tenth review: a referenced element reads its own aria-label ────────────
//
// `aria-labelledby` read another element's content only (an image aside): a
// `<span role="img" aria-label="Delete">` it pointed at gave "". Every element
// it points at now gives its `aria-label`, else its content, as the element
// itself did since the ninth review; no `aria-labelledby` is followed twice.

describe("tenth review: elements aria-labelledby points at give their aria-label", () => {
  const mount = (html: string): HTMLElement => {
    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.appendChild(container);
    return container;
  };

  it("10.1 the reviewer's case: an empty element named by aria-label", () => {
    const c = mount(
      '<button aria-labelledby="action"></button><span id="action" role="img" aria-label="Delete"></span>',
    );
    const button = c.querySelector("button") as HTMLButtonElement;
    expect(accessibleName(button)).toBe("Delete");
    expect(queryByRole(c, "button", { name: "Delete" })).toBe(button);
    expect(queryAllByRole(c, "button", { name: /^Del/ })).toEqual([button]);
  });

  it("10.2 its aria-label comes before its content; a blank one falls back to the content", () => {
    const c = mount(
      '<span id="a" aria-label="Shipping address">Addr</span><button aria-labelledby="a"></button>' +
        '<span id="b" aria-label="  ">Billing <i aria-hidden="true">*</i></span><button aria-labelledby="b"></button>',
    );
    const [first, second] = Array.from(c.querySelectorAll("button"));
    expect(accessibleName(first)).toBe("Shipping address");
    expect(accessibleName(second)).toBe("Billing");
  });

  it("10.3 several references keep their order: aria-label, text and image together", () => {
    const c = mount(
      '<span id="verb" aria-label="  Download\n "></span><span id="what">the</span><img id="icon" alt="report">' +
        '<button aria-labelledby=" verb  what icon "></button>',
    );
    expect(accessibleName(c.querySelector("button") as Element)).toBe("Download the report");
  });

  it("10.4 an image's aria-label still comes before its alt, and a hidden element still gives its aria-label", () => {
    const c = mount(
      '<img id="i" alt="Save" aria-label="Save document"><button id="one" aria-labelledby="i"></button>' +
        '<span id="h" hidden aria-label="Secret label">x</span><button id="two" aria-labelledby="h"></button>',
    );
    expect(accessibleName(c.querySelector("#one") as Element)).toBe("Save document");
    expect(accessibleName(c.querySelector("#two") as Element)).toBe("Secret label");
  });

  it("10.5 a referenced wrapper with aria-label gives it; without one, its text without the control (unchanged)", () => {
    const c = mount(
      '<div id="w1" aria-label="Destination">Origin <select aria-labelledby="w1"><option>Peru</option></select></div>' +
        '<div id="w2">Origin <select aria-labelledby="w2"><option>Peru</option></select></div>',
    );
    const [first, second] = Array.from(c.querySelectorAll("select"));
    expect(accessibleName(first)).toBe("Destination");
    expect(accessibleName(second)).toBe("Origin");
  });

  it("10.6 a form named through a referenced aria-label is a form landmark", () => {
    const c = mount(
      '<span id="t" aria-label="Checkout"></span><form aria-labelledby="t"></form><form aria-labelledby="none"></form>',
    );
    expect(queryAllByRole(c, "form")).toEqual([c.querySelector("form")]);
    expect(queryByRole(c, "form", { name: "Checkout" })).toBe(c.querySelector("form"));
  });

  it("10.7 detached, and the DOM is not changed", () => {
    const root = document.createElement("div");
    root.innerHTML =
      '<button aria-labelledby="action"></button><span id="action" role="img" aria-label="Delete"></span>';
    const html = root.innerHTML;
    expect(queryByRole(root, "button", { name: "Delete" })).toBe(root.querySelector("button"));
    expect(root.innerHTML).toBe(html);
  });
});

// ─── Eleventh review: ARIA images inside a name ─────────────────────────────
//
// Names read from text knew the native <img> only. An icon marked up as
// `role="img"` with an `aria-label` was read as its content: an empty one gave
// nothing, and one holding a glyph gave the glyph. It now gives its
// `aria-label`; without one it is read through as before.

describe('eleventh review: role="img" descendants give their aria-label', () => {
  const mount = (html: string): HTMLElement => {
    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.appendChild(container);
    return container;
  };

  const cases: [string, string, string][] = [
    ["11.1 the reviewer's empty icon", '<button>\n  <span role="img" aria-label="Delete"></span>\n</button>', "Delete"],
    [
      "11.2 an icon whose decorative glyph the aria-label overrides",
      '<button><span role="img" aria-label="Delete">🗑</span></button>',
      "Delete",
    ],
    [
      "11.3 an icon next to text, as a word of its own",
      '<button><span role="img" aria-label="Delete"></span>file</button>',
      "Delete file",
    ],
    ["11.4 an SVG icon", '<button><svg role="img" aria-label="Search"><title>ignored</title></svg></button>', "Search"],
    [
      "11.5 nested in formatting",
      '<button><b><i><span role="img" aria-label="Star"></span></i></b> 5</button>',
      "Star 5",
    ],
    [
      "11.6 an icon hidden from assistive technology is left out",
      '<button><span role="img" aria-label="Bin" aria-hidden="true"></span>Close</button>',
      "Close",
    ],
    [
      "11.7 a blank aria-label: read through, as before",
      '<button><span role="img" aria-label="  ">Save</span></button>',
      "Save",
    ],
    [
      "11.8 the first role token decides",
      '<button><span role="img presentation" aria-label="Edit">e</span></button>',
      "Edit",
    ],
  ];

  it.each(cases)("%s", (_title, html, name) => {
    const c = mount(html);
    const button = c.querySelector("button") as HTMLButtonElement;
    expect(accessibleName(button)).toBe(name);
    expect(queryByRole(c, "button", { name })).toBe(button);
  });

  it("11.9 inside a label, and inside a container aria-labelledby points at", () => {
    const c = mount(
      '<label><span role="img" aria-label="Country"></span><select><option>Peru</option></select></label>' +
        '<span id="d"><span role="img" aria-label="Delete">x</span> report</span><button aria-labelledby="d"></button>',
    );
    expect(queryByRole(c, "combobox", { name: "Country" })).toBe(c.querySelector("select"));
    expect(queryByRole(c, "button", { name: "Delete report" })).toBe(c.querySelector("button"));
  });

  it("11.10 native images and other descendants keep their own rules", () => {
    const c = mount(
      '<button id="a"><img alt="Save" aria-label="Save document"></button>' +
        '<button id="b"><span role="presentation">Plain</span> text</button>',
    );
    expect(accessibleName(c.querySelector("#a") as Element)).toBe("Save document");
    expect(accessibleName(c.querySelector("#b") as Element)).toBe("Plain text");
  });

  it("11.11 detached, and the DOM is not changed", () => {
    const root = document.createElement("div");
    root.innerHTML = '<button><span role="img" aria-label="Delete">🗑</span></button>';
    const html = root.innerHTML;
    expect(queryByRole(root, "button", { name: "Delete" })).toBe(root.querySelector("button"));
    expect(root.innerHTML).toBe(html);
  });
});

// ─── Twelfth review: an icon named through aria-labelledby ──────────────────
//
// An icon inside a name gave its `aria-label` only: one named through
// `aria-labelledby` gave nothing, and one with both gave the `aria-label`.
// An icon (`role="img"`, or an `<img>`) now gives what its `aria-labelledby`
// points at, then its `aria-label` (then an `<img>`'s `alt`). Inside an
// `aria-labelledby` traversal no second one is followed, so every chain ends.

describe("twelfth review: icons in a name follow their aria-labelledby", () => {
  const mount = (html: string): HTMLElement => {
    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.appendChild(container);
    return container;
  };

  const cases: [string, string, string][] = [
    [
      "12.1 the reviewer's case",
      '<span id="action">Delete</span><button><span role="img" aria-labelledby="action"></span></button>',
      "Delete",
    ],
    [
      "12.2 aria-labelledby comes before aria-label",
      '<span id="action">Delete</span><button><span role="img" aria-label="Remove" aria-labelledby="action"></span></button>',
      "Delete",
    ],
    [
      "12.3 a reference that gives nothing falls back to aria-label",
      '<span id="blank"> </span><button><span role="img" aria-label="Remove" aria-labelledby="missing blank"></span></button>',
      "Remove",
    ],
    [
      "12.4 several references in order, then the text after the icon",
      '<span id="a">Delete</span><span id="b" aria-label="the"></span><button><span role="img" aria-labelledby="a b">x</span> file</button>',
      "Delete the file",
    ],
    [
      "12.5 a native image too: aria-labelledby, then aria-label, then alt",
      '<span id="t">Download</span><button><img alt="Save" aria-label="Save document" aria-labelledby="t"></button>',
      "Download",
    ],
    [
      "12.6 a hidden icon is still left out",
      '<span id="t">Bin</span><button><span role="img" aria-hidden="true" aria-labelledby="t"></span>Close</button>',
      "Close",
    ],
    [
      "12.7 an icon pointing at the container that holds it: the container's text, without the control",
      '<div id="c">Trash <button><span role="img" aria-labelledby="c"></span></button></div>',
      "Trash",
    ],
    [
      "12.8 icons pointing at each other end",
      '<button><span role="img" id="i1" aria-labelledby="i2" aria-label="One"></span>' +
        '<span role="img" id="i2" aria-labelledby="i1" aria-label="Two"></span></button>',
      "Two One",
    ],
  ];

  it.each(cases)("%s", (_title, html, name) => {
    const c = mount(html);
    const button = c.querySelector("button") as HTMLButtonElement;
    expect(accessibleName(button)).toBe(name);
    expect(queryByRole(c, "button", { name })).toBe(button);
  });

  it("12.9 an icon pointing at its own button ends too", () => {
    const c = mount('<button id="b"><span role="img" aria-labelledby="b" aria-label="Bin"></span> Save</button>');
    // The icon reads the button, in which it gives its aria-label: no loop.
    expect(accessibleName(c.querySelector("button") as Element)).toBe("Bin Save Save");
  });

  it("12.10 in a label, the icon's reference is followed; inside a referenced element, it is not", () => {
    const c = mount(
      '<span id="x">Country</span><label><span role="img" aria-labelledby="x"></span><select><option>Peru</option></select></label>' +
        '<span id="d"><span role="img" aria-labelledby="x" aria-label="Bin"></span> report</span><button aria-labelledby="d"></button>',
    );
    expect(queryByRole(c, "combobox", { name: "Country" })).toBe(c.querySelector("select"));
    // Already inside an aria-labelledby traversal: the icon's own is not followed.
    expect(accessibleName(c.querySelector("button") as Element)).toBe("Bin report");
  });

  it("12.11 detached trees resolve the icon's reference in their own tree, and the DOM is not changed", () => {
    const one = document.createElement("div");
    one.innerHTML = '<span id="t">One</span><button><span role="img" aria-labelledby="t"></span></button>';
    const two = document.createElement("div");
    two.innerHTML = '<span id="t">Two</span><button><span role="img" aria-labelledby="t"></span></button>';
    const html = one.innerHTML;
    expect(queryByRole(one, "button", { name: "One" })).toBe(one.querySelector("button"));
    expect(queryByRole(two, "button", { name: "Two" })).toBe(two.querySelector("button"));
    expect(one.innerHTML).toBe(html);
  });
});

// ─── Thirteenth review: an icon named by its title ──────────────────────────
//
// An icon inside a name gave its `aria-labelledby`, `aria-label` or (an
// <img>) `alt`, but never its `title`: `<button><img title="Delete"></button>`
// had no name. `title` now comes last. An <img> with `alt=""` stays
// decorative, its `title` included (HTML-AAM: no role, no name).

describe("thirteenth review: icons in a name fall back to their title", () => {
  const mount = (html: string): HTMLElement => {
    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.appendChild(container);
    return container;
  };

  const cases: [string, string, string][] = [
    ["13.1 an ARIA image named by title", '<button>\n  <span role="img" title="Delete"></span>\n</button>', "Delete"],
    ["13.2 a native image named by title", '<button>\n  <img src="delete.svg" title="Delete">\n</button>', "Delete"],
    [
      "13.3 a decorative image's title is not read",
      '<button><img src="d.svg" alt="" title="Decoration">Save</button>',
      "Save",
    ],
    ["13.4 alt comes before title", '<button><img alt="Save" title="Save the file"></button>', "Save"],
    [
      "13.4 aria-label comes before title",
      '<button><span role="img" aria-label="Remove" title="Delete"></span></button>',
      "Remove",
    ],
    [
      "13.4 aria-labelledby comes before title",
      '<span id="t">Erase</span><button><span role="img" aria-labelledby="t" title="Delete"></span></button>',
      "Erase",
    ],
    [
      "13.5 an ARIA image's title, not its glyph",
      '<button><span role="img" title="Delete">🗑</span></button>',
      "Delete",
    ],
    [
      "13.6 a hidden icon's title is left out",
      '<button><span role="img" title="Bin" aria-hidden="true"></span>Close</button>',
      "Close",
    ],
    [
      "13.7 a word of its own next to text",
      '<button><span role="img" title="Delete"></span>file</button>',
      "Delete file",
    ],
    ["13.8 a blank title: read through, as before", '<button><span role="img" title="  ">Save</span></button>', "Save"],
  ];

  it.each(cases)("%s", (_title, html, name) => {
    const c = mount(html);
    const button = c.querySelector("button") as HTMLButtonElement;
    expect(accessibleName(button)).toBe(name);
    expect(queryByRole(c, "button", { name })).toBe(button);
  });

  it("13.9 an icon aria-labelledby points at gives its title too; a decorative one does not", () => {
    const c = mount(
      '<span id="a" role="img" title="Delete"></span><button id="one" aria-labelledby="a"></button>' +
        '<img id="b" title="Download"><button id="two" aria-labelledby="b"></button>' +
        '<img id="c" alt="" title="Decoration"><button id="three" aria-labelledby="c">Fallback</button>',
    );
    expect(accessibleName(c.querySelector("#one") as Element)).toBe("Delete");
    expect(accessibleName(c.querySelector("#two") as Element)).toBe("Download");
    expect(accessibleName(c.querySelector("#three") as Element)).toBe("Fallback");
  });

  it("13.10 inside a label and a referenced container, detached, the DOM unchanged", () => {
    const root = document.createElement("div");
    root.innerHTML =
      '<label><span role="img" title="Country"></span><select><option>Peru</option></select></label>' +
      '<span id="d"><img title="Delete"> report</span><button aria-labelledby="d"></button>';
    const html = root.innerHTML;
    expect(queryByRole(root, "combobox", { name: "Country" })).toBe(root.querySelector("select"));
    expect(queryByRole(root, "button", { name: "Delete report" })).toBe(root.querySelector("button"));
    expect(root.innerHTML).toBe(html);
  });
});
