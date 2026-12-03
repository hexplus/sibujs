// Review 5.0.1, F06: an API that means "store this value" stores a function like
// any other value. Only a signal setter (and what documents an updater) calls it.
import { afterEach, describe, expect, it, vi } from "vitest";
import { context } from "../../src/core/rendering/context";
import { dispose } from "../../src/core/rendering/dispose";
import { each } from "../../src/core/rendering/each";
import { div, span } from "../../src/core/rendering/html";
import { asyncDerived } from "../../src/core/signals/asyncDerived";
import { ref } from "../../src/core/signals/ref";
import { signal } from "../../src/core/signals/signal";
import { store } from "../../src/core/signals/store";
import { debounce } from "../../src/data/debounce";
import { infiniteQuery } from "../../src/data/infiniteQuery";
import { mutation } from "../../src/data/mutation";
import { previous } from "../../src/data/previous";
import { __resetQueryCache, query, setQueryData } from "../../src/data/query";
import { resource } from "../../src/data/resource";
import { throttle } from "../../src/data/throttle";
import { optimistic } from "../../src/patterns/optimistic";
import { deferredValue } from "../../src/performance/concurrent";
import { flushScheduler } from "../../src/performance/scheduler";
import { createISR } from "../../src/platform/incrementalRegeneration";
import { createSharedScope } from "../../src/platform/microfrontend";
import { createAction } from "../../src/platform/routeActions";
import { defer } from "../../src/reactivity/concurrent";

type Fn = () => unknown;
const never = (): Fn =>
  vi.fn(() => {
    throw new Error("called");
  });
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

afterEach(() => {
  __resetQueryCache();
  vi.useRealTimers();
});

describe("function values are stored, not called", () => {
  it("ref", () => {
    const fn = never();
    const box = ref<Fn>(() => 0);
    box.current = fn;
    expect(box.current).toBe(fn);
    expect(fn).not.toHaveBeenCalled();
  });

  it("context: provide, set, withContext and what they restore", () => {
    const initial = never();
    const next = never();
    const other = never();
    const ctx = context<Fn>(initial);
    const undo = ctx.provide(next);
    expect(ctx.get()).toBe(next);
    ctx.withContext(other, () => expect(ctx.get()).toBe(other));
    expect(ctx.get()).toBe(next);
    undo();
    expect(ctx.get()).toBe(initial);
    ctx.set(other);
    expect(ctx.get()).toBe(other);
    for (const fn of [initial, next, other]) expect(fn).not.toHaveBeenCalled();
  });

  it("asyncDerived: value and error", async () => {
    const fn = never();
    const [fail, setFail] = signal(false);
    const d = asyncDerived<Fn | null>(() => (fail() ? Promise.reject(fn) : Promise.resolve(fn)), null);
    await settle();
    expect(d.value()).toBe(fn);
    setFail(true);
    await settle();
    expect(d.error()).toBe(fn);
    expect(fn).not.toHaveBeenCalled();
    d.dispose();
  });

  it("resource, whose mutate() still takes an updater", async () => {
    const fn = never();
    const r = resource<Fn>(async () => fn, { immediate: false });
    await r.refetch();
    expect(r.data()).toBe(fn);
    expect(fn).not.toHaveBeenCalled();
    const next = never();
    r.mutate(() => next);
    expect(r.data()).toBe(next);
    expect(next).not.toHaveBeenCalled();
    r.dispose();
  });

  it("query, with and without select, and setQueryData", async () => {
    const fn = never();
    const plain = query<Fn>("fn-plain", async () => fn);
    const selected = query<Fn>("fn-select", async () => fn, { select: (f) => f });
    await settle();
    expect(plain.data()).toBe(fn);
    expect(selected.data()).toBe(fn);
    const next = never();
    setQueryData<Fn>("fn-plain", () => next);
    expect(plain.data()).toBe(next);
    expect(fn).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    plain.dispose();
    selected.dispose();
  });

  it("infiniteQuery page parameters", async () => {
    const param = never();
    const seen: unknown[] = [];
    const q = infiniteQuery<number, Fn>(
      "fn-pages",
      async ({ pageParam }) => {
        seen.push(pageParam);
        return seen.length;
      },
      { initialPageParam: param, getNextPageParam: () => param },
    );
    await settle();
    await q.fetchNextPage();
    expect(seen).toEqual([param, param]);
    expect(param).not.toHaveBeenCalled();
    q.dispose();
  });

  it("mutation and createAction", async () => {
    const fn = never();
    const m = mutation<Fn, void>(async () => fn);
    await m.mutateAsync();
    expect(m.data()).toBe(fn);
    const a = createAction<Fn>(async () => fn);
    await a.submit({});
    expect(a.data()).toBe(fn);
    expect(fn).not.toHaveBeenCalled();
  });

  it("debounce, throttle, previous, deferredValue and defer", async () => {
    vi.useFakeTimers();
    const first = never();
    const second = never();
    const [source, setSource] = signal<Fn>(first);
    const mirrors = [debounce(source, 5), throttle(source, 5), deferredValue(source), defer(source)];
    const prev = previous(source);
    flushScheduler();
    setSource(() => second);
    await vi.advanceTimersByTimeAsync(100);
    flushScheduler();
    for (const mirror of mirrors) expect(mirror()).toBe(second);
    expect(prev()).toBe(first);
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    for (const mirror of [...mirrors, prev]) mirror.dispose();
  });

  it("optimistic: the guess, the result and the way back", async () => {
    const initial = never();
    const guess = never();
    const result = never();
    const o = optimistic<Fn>(initial);
    const failing = o.update(guess, async () => {
      throw new Error("no");
    });
    expect(o.value()).toBe(guess);
    await failing;
    expect(o.value()).toBe(initial);
    await o.update(guess, async () => result);
    expect(o.value()).toBe(result);
    for (const fn of [initial, guess, result]) expect(fn).not.toHaveBeenCalled();
  });

  it("createISR, createSharedScope and store reset", async () => {
    const fn = never();
    const isr = createISR<Fn>({ fetcher: async () => fn, revalidateAfter: 10_000 });
    await isr.revalidate();
    expect(isr.data()).toBe(fn);
    isr.dispose();

    const shared = createSharedScope<{ run: Fn }>({ run: () => 0 });
    shared.set("run", fn);
    expect(shared.get("run")).toBe(fn);

    const [s, actions] = store<{ run: Fn }>({ run: fn });
    actions.setState({ run: () => 1 });
    actions.reset();
    expect(s.run).toBe(fn);
    expect(fn).not.toHaveBeenCalled();
  });

  it("each rows", async () => {
    const first = Object.assign(never(), { id: 1 });
    const second = Object.assign(never(), { id: 1 });
    const [items, setItems] = signal([first]);
    let read: () => unknown = () => null;
    const host = div([
      each(
        items,
        (item) => {
          read = item;
          return span("row");
        },
        { key: (item) => (item as unknown as { id: number }).id },
      ),
    ]);
    document.body.append(host);
    await settle();
    setItems([second]);
    await settle();
    expect(read()).toBe(second);
    expect(second).not.toHaveBeenCalled();
    dispose(host);
    host.remove();
  });

  it("a signal setter still runs an updater", () => {
    const [n, setN] = signal(1);
    setN((v) => v + 1);
    expect(n()).toBe(2);
  });
});
