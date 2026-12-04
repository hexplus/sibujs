import { describe, expect, it, vi } from "vitest";
import { asyncDerived } from "../../src/core/signals/asyncDerived";
import { deepEqual, deepSignal } from "../../src/core/signals/deepSignal";
import { effect } from "../../src/core/signals/effect";
import { signal } from "../../src/core/signals/signal";
import { store } from "../../src/core/signals/store";
import { optimistic } from "../../src/patterns/optimistic";
import { persisted } from "../../src/patterns/persist";
import { timeline } from "../../src/patterns/timeTravel";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("deepEqual and sparse arrays", () => {
  const sparse = (length: number, entries: Record<number, unknown> = {}): unknown[] => {
    const out: unknown[] = [];
    out.length = length;
    for (const [i, v] of Object.entries(entries)) out[Number(i)] = v;
    return out;
  };

  it("tells a hole from a value, on either side", () => {
    expect(deepEqual(sparse(2), [1, 2])).toBe(false);
    expect(deepEqual([1, 2], sparse(2))).toBe(false);
    expect(deepEqual(sparse(3, { 0: 1, 2: 3 }), [1, 2, 3])).toBe(false);
  });

  it("tells a hole from an explicit undefined, on either side", () => {
    expect(deepEqual(sparse(1), [undefined])).toBe(false);
    expect(deepEqual([undefined], sparse(1))).toBe(false);
  });

  it("holds arrays with the same holes equal", () => {
    expect(deepEqual(sparse(3, { 1: { a: 1 } }), sparse(3, { 1: { a: 1 } }))).toBe(true);
    expect(deepEqual(sparse(3, { 1: { a: 1 } }), sparse(3, { 1: { a: 2 } }))).toBe(false);
    expect(deepEqual(sparse(3), sparse(3))).toBe(true);
  });

  it("still ends on cyclic sparse arrays", () => {
    const a = sparse(3);
    const b = sparse(3);
    a[1] = a;
    b[1] = b;
    expect(deepEqual(a, b)).toBe(true);
    b[2] = 1;
    expect(deepEqual(a, b)).toBe(false);
  });

  it("lets deepSignal publish the update that fills a hole", () => {
    const [value, setValue] = deepSignal<unknown[]>(sparse(2, { 0: 1 }));
    setValue([1, 2]);
    expect(value()).toEqual([1, 2]);
  });
});

describe("optimistic: overlapping operations", () => {
  for (const order of ["first then second", "second then first"]) {
    it(`returns to the confirmed value when both fail (${order})`, async () => {
      const a = deferred<number>();
      const b = deferred<number>();
      const o = optimistic(0);
      const pa = o.update(1, () => a.promise);
      const pb = o.update(2, () => b.promise);
      const [x, px, y, py] = order === "first then second" ? [a, pa, b, pb] : [b, pb, a, pa];
      x.reject(new Error("x"));
      await px;
      expect(o.value()).toBe(x === a ? 2 : 1);
      expect(o.pending()).toBe(true);
      y.reject(new Error("y"));
      await py;
      expect(o.value()).toBe(0);
      expect(o.pending()).toBe(false);
    });
  }

  it("falls back to an older success that arrived in the meantime", async () => {
    const a = deferred<number>();
    const b = deferred<number>();
    const o = optimistic(0);
    const pa = o.update(1, () => a.promise);
    const pb = o.update(2, () => b.promise);
    a.resolve(10);
    await pa;
    expect(o.value()).toBe(2);
    b.reject(new Error("b"));
    await pb;
    expect(o.value()).toBe(10);
  });

  it("keeps a newer success over an older one that settles late, either way", async () => {
    for (const late of ["resolve", "reject"] as const) {
      const a = deferred<number>();
      const b = deferred<number>();
      const o = optimistic(0);
      const pa = o.update(1, () => a.promise);
      const pb = o.update(2, () => b.promise);
      b.resolve(20);
      await pb;
      expect(o.value()).toBe(20);
      expect(o.pending()).toBe(true);
      a[late](late === "resolve" ? 10 : (new Error("a") as never));
      await pa;
      expect(o.value()).toBe(20);
      expect(o.pending()).toBe(false);
    }
  });

  it("shows the running middle operation when the newest of three fails", async () => {
    const [a, b, c] = [deferred<number>(), deferred<number>(), deferred<number>()];
    const o = optimistic(0);
    const all = [o.update(1, () => a.promise), o.update(2, () => b.promise), o.update(3, () => c.promise)];
    a.resolve(10);
    await all[0];
    c.reject(new Error("c"));
    await all[2];
    expect(o.value()).toBe(2);
    b.reject(new Error("b"));
    await all[1];
    expect(o.value()).toBe(10);
  });

  it("keeps order when a reader starts the second operation", async () => {
    const a = deferred<number>();
    const b = deferred<number>();
    const o = optimistic(0);
    let inner: Promise<void> | undefined;
    const stop = effect(() => {
      if (o.value() === 1 && !inner) inner = o.update(2, () => b.promise);
    });
    const outer = o.update(1, () => a.promise);
    expect(o.value()).toBe(2);
    b.reject(new Error("b"));
    await inner;
    expect(o.value()).toBe(1);
    a.reject(new Error("a"));
    await outer;
    expect(o.value()).toBe(0);
    expect(o.pending()).toBe(false);
    stop();
  });

  it("publishes the value and pending together", async () => {
    const seen: string[] = [];
    const o = optimistic(0);
    const stop = effect(() => {
      seen.push(`${o.value()} ${o.pending()}`);
    });
    await o.update(1, async () => 2);
    expect(seen).toEqual(["0 false", "1 true", "2 false"]);
    stop();
  });

  it("stores function values, and absorbs a synchronous throw", async () => {
    const f = () => "f";
    const g = () => "g";
    const o = optimistic<() => string>(f);
    await o.update(g, () => {
      throw new Error("sync");
    });
    expect(o.value()).toBe(f);
    await o.update(g, async () => g);
    expect(o.value()).toBe(g);
  });

  it("does not subscribe the effect that calls update()", async () => {
    const [other, setOther] = signal(0);
    const o = optimistic(0);
    let runs = 0;
    const stop = effect(() => {
      runs++;
      void o.update(runs, async () => other() + runs);
    });
    await Promise.resolve();
    await Promise.resolve();
    setOther(1);
    expect(runs).toBe(1);
    stop();
  });
});

describe("asyncDerived: disposal while it starts a run", () => {
  for (const reader of ["loading", "error"] as const) {
    it(`does not call the factory after a reader of ${reader} disposed it`, async () => {
      const [source, setSource] = signal(0);
      const factory = vi.fn(async () => {
        source();
        throw new Error("failed");
      });
      const d = asyncDerived<number>(factory, 0);
      await vi.waitFor(() => expect(d.loading()).toBe(false));
      const stop = effect(() => {
        if (reader === "loading" ? d.loading() : d.error() === null) d.dispose();
      });
      d.refresh();
      setSource(1);
      expect(factory).toHaveBeenCalledTimes(1);
      stop();
    });
  }

  it("aborts the run a source change started when a reader then disposes it", async () => {
    const [source, setSource] = signal(0);
    const signals: AbortSignal[] = [];
    const d = asyncDerived(async (ctx) => {
      signals.push(ctx.signal);
      return source();
    }, 0);
    await vi.waitFor(() => expect(d.loading()).toBe(false));
    const stop = effect(() => {
      if (d.loading()) d.dispose();
    });
    setSource(1);
    expect(signals.at(-1)?.aborted).toBe(true);
    setSource(2);
    expect(signals).toHaveLength(2);
    await Promise.resolve();
    expect(d.value()).toBe(0);
    stop();
  });

  it("refreshes once, with the error cleared while it runs", async () => {
    let n = 0;
    const d = asyncDerived(async () => {
      if (n++ === 0) throw new Error("first");
      return n;
    }, 0);
    await vi.waitFor(() => expect(d.error()).not.toBeNull());
    const seen: string[] = [];
    const stop = effect(() => {
      seen.push(`${d.loading()} ${d.error() === null} ${d.value()}`);
    });
    d.refresh();
    await vi.waitFor(() => expect(d.loading()).toBe(false));
    expect(seen).toEqual(["false false 0", "true true 0", "false true 2"]);
    stop();
    d.dispose();
  });

  it("does not start a run whose abort listener disposed it", () => {
    let d!: ReturnType<typeof asyncDerived<number>>;
    const factory = vi.fn(({ signal: s }: { signal: AbortSignal }) => {
      s.addEventListener("abort", () => d.dispose());
      return new Promise<number>(() => {});
    });
    d = asyncDerived(factory, 0);
    d.refresh();
    expect(factory).toHaveBeenCalledTimes(1);
  });
});

describe("store: ordinary object operations", () => {
  it("shows its keys to Object.keys, in, spread, JSON and entries", () => {
    const [state, actions] = store({ name: "Fran", count: 1 });
    actions.setState({ count: 2 });
    expect(Object.keys(state)).toEqual(["name", "count"]);
    expect("count" in state).toBe(true);
    expect("missing" in state).toBe(false);
    expect({ ...state }).toEqual({ name: "Fran", count: 2 });
    expect(JSON.stringify(state)).toBe('{"name":"Fran","count":2}');
    expect(Object.entries(state)).toEqual([
      ["name", "Fran"],
      ["count", 2],
    ]);
    expect(Object.hasOwn(state, "name")).toBe(true);
  });

  it("tracks what a spread or JSON.stringify reads", () => {
    const [state, actions] = store({ a: 1, b: 1 });
    const seen: string[] = [];
    const stop = effect(() => {
      seen.push(JSON.stringify(state));
    });
    actions.setState({ b: 2 });
    expect(seen).toEqual(['{"a":1,"b":1}', '{"a":1,"b":2}']);
    stop();
  });

  it("does not subscribe an effect that only lists the keys", () => {
    const [state, actions] = store({ a: 1 });
    let runs = 0;
    const stop = effect(() => {
      runs++;
      Object.keys(state);
    });
    actions.setState({ a: 2 });
    expect(runs).toBe(1);
    stop();
  });

  it("refuses every way to write to it", () => {
    const [state, actions] = store<{ a: number }>({ a: 1 });
    const raw = state as Record<string, unknown>;
    expect(() => {
      raw.a = 2;
    }).toThrow(/Direct mutation/);
    expect(() => {
      raw.b = 2;
    }).toThrow(/Direct mutation/);
    expect(() => delete raw.a).toThrow(/Direct mutation/);
    expect(() => Object.defineProperty(raw, "a", { value: 3 })).toThrow(/Direct mutation/);
    expect(() => Object.assign(raw, { a: 4 })).toThrow(/Direct mutation/);
    expect(actions.getSnapshot()).toEqual({ a: 1 });
  });

  it("keeps special keys own, and a function-valued field a value", () => {
    const fn = () => 1;
    const [state] = store(JSON.parse('{"__proto__":5,"toString":6}'));
    expect(Object.keys(state)).toEqual(["__proto__", "toString"]);
    expect(Object.getOwnPropertyNames({ ...state })).toEqual(["__proto__", "toString"]);
    expect(Object.getPrototypeOf(state)).toBe(Object.prototype);
    const [withFn] = store({ fn });
    expect({ ...withFn }.fn).toBe(fn);
  });
});

describe("timeline: writers do not subscribe their caller", () => {
  it("runs an effect that calls set() once per source change", () => {
    const [n, setN] = signal(1);
    const t = timeline(0);
    let runs = 0;
    const stop = effect(() => {
      runs++;
      t.set(n());
    });
    expect(runs).toBe(1);
    t.undo();
    expect(t.value()).toBe(0);
    expect(runs).toBe(1);
    setN(2);
    expect(t.value()).toBe(2);
    expect(runs).toBe(2);
    stop();
  });

  it("runs an effect that calls undo(), redo() or jumpTo() once", () => {
    for (const act of ["undo", "redo", "jumpTo"] as const) {
      const t = timeline(0);
      t.set(1);
      t.set(2);
      t.jumpTo(1);
      let runs = 0;
      const stop = effect(() => {
        runs++;
        t[act](0);
      });
      t.reset();
      t.set(5);
      expect(runs).toBe(1);
      stop();
    }
  });
});

describe("persisted: a write made in response to another tab", () => {
  it("is stored, while the value from the other tab is not written back", () => {
    localStorage.setItem("main-review-persist", "1");
    const [value, setValue] = persisted("main-review-persist", 0);
    const stop = effect(() => {
      if (value() === 5) setValue(6);
    });
    const spy = vi.spyOn(Storage.prototype, "setItem");
    const send = (newValue: string) =>
      window.dispatchEvent(
        new StorageEvent("storage", { key: "main-review-persist", newValue, storageArea: localStorage }),
      );
    send("4");
    expect(value()).toBe(4);
    expect(spy).not.toHaveBeenCalled();
    send("5");
    expect(value()).toBe(6);
    expect(spy.mock.calls).toEqual([["main-review-persist", "6"]]);
    spy.mockRestore();
    stop();
    setValue.dispose();
    localStorage.removeItem("main-review-persist");
  });
});
