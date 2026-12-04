// A signal setter runs its readers at once. These tests dispose a helper (or
// start newer work) from such a reader, and check the helper does not go on to
// take a listener, a timer, a lock or a request.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { battery } from "../../src/browser/battery";
import { clipboard } from "../../src/browser/clipboard";
import { draggable, dropZone } from "../../src/browser/dragDrop";
import { idle } from "../../src/browser/idle";
import { intersection } from "../../src/browser/intersection";
import { permissions } from "../../src/browser/permissions";
import { scroll } from "../../src/browser/scroll";
import { wakeLock } from "../../src/browser/wakeLock";
import { effect } from "../../src/core/signals/effect";
import { signal } from "../../src/core/signals/signal";
import { infiniteQuery } from "../../src/data/infiniteQuery";
import { mutation } from "../../src/data/mutation";
import { __resetQueryCache, query } from "../../src/data/query";
import { resource } from "../../src/data/resource";
import { throttle } from "../../src/data/throttle";
import { getSubscriberCount } from "../../src/devtools/introspect";
import { type MobXAdapterAPI, mobXAdapter } from "../../src/ecosystem/adapters/mobx";
import { lazyEffect } from "../../src/patterns/lazyEffect";
import { infiniteScroll } from "../../src/performance/infiniteScroll";
import { inject, plugin, resetPlugins } from "../../src/plugins/plugin";

const tick = () => new Promise((r) => setTimeout(r, 0));

class CountingTarget extends EventTarget {
  listeners = 0;
  override addEventListener(...args: Parameters<EventTarget["addEventListener"]>): void {
    this.listeners++;
    super.addEventListener(...args);
  }
  override removeEventListener(...args: Parameters<EventTarget["removeEventListener"]>): void {
    this.listeners--;
    super.removeEventListener(...args);
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("browser helpers disposed by a reader", () => {
  it("permissions() attaches no listener", async () => {
    const status = Object.assign(new CountingTarget(), { state: "granted" });
    vi.stubGlobal("navigator", { permissions: { query: async () => status } });
    const p = permissions("camera");
    const stop = effect(() => {
      if (p.state() === "granted") p.dispose();
    });
    await tick();
    expect(status.listeners).toBe(0);
    status.state = "denied";
    status.dispatchEvent(new Event("change"));
    expect(p.state()).toBe("granted");
    stop();
  });

  it("battery() attaches no listener", async () => {
    const manager = Object.assign(new CountingTarget(), {
      level: 0.5,
      charging: true,
      chargingTime: 1,
      dischargingTime: 2,
    });
    vi.stubGlobal("navigator", { getBattery: async () => manager });
    const b = battery();
    const stop = effect(() => {
      if (b.level() !== null) b.dispose();
    });
    await tick();
    expect(manager.listeners).toBe(0);
    stop();
  });

  it("idle() starts no timer", () => {
    vi.useFakeTimers();
    const i = idle(100);
    vi.advanceTimersByTime(100);
    expect(i.idle()).toBe(true);
    const stop = effect(() => {
      if (!i.idle()) i.dispose();
    });
    document.dispatchEvent(new Event("mousemove"));
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(i.idle()).toBe(false);
    stop();
  });

  it("scroll() starts no timer, and a target that disposes it gets no listener", () => {
    vi.useFakeTimers();
    const s = scroll();
    const stop = effect(() => {
      if (s.isScrolling()) s.dispose();
    });
    window.dispatchEvent(new Event("scroll"));
    expect(vi.getTimerCount()).toBe(0);
    stop();

    const el = document.createElement("div");
    const add = vi.spyOn(el, "addEventListener");
    const [on, setOn] = signal(false);
    const t = scroll(() => {
      if (!on()) return null;
      t.dispose();
      return el;
    });
    setOn(true);
    expect(add).not.toHaveBeenCalled();
  });

  it("clipboard() starts no timer, and a newer copy keeps its own", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: async () => {} } });
    const set = vi.spyOn(globalThis, "setTimeout");
    for (const reader of ["text", "copied"] as const) {
      const c = clipboard();
      const stop = effect(() => {
        if (c[reader]()) c.dispose();
      });
      set.mockClear();
      await c.copy("a");
      expect(set).not.toHaveBeenCalled();
      expect(c.copied()).toBe(reader === "copied");
      stop();
    }
  });

  it("wakeLock() asks for no lock after dispose()", async () => {
    const request = vi.fn(async () => Object.assign(new EventTarget(), { released: false, release: async () => {} }));
    vi.stubGlobal("navigator", { wakeLock: { request } });
    const w = wakeLock();
    await w.request();
    expect(w.active()).toBe(true);
    const stop = effect(() => {
      if (!w.active()) void w.request();
    });
    w.dispose();
    await tick();
    expect(request).toHaveBeenCalledTimes(1);
    expect(w.active()).toBe(false);
    stop();
  });

  it("wakeLock() asks for no lock when the reader of a lost one disposes or releases", async () => {
    for (const act of ["dispose", "release"] as const) {
      const sentinels: { released: boolean }[] = [];
      const request = vi.fn(async () => {
        const s = Object.assign(new EventTarget(), { released: false, release: async () => {} });
        sentinels.push(s);
        return s;
      });
      vi.stubGlobal("navigator", { wakeLock: { request } });
      const w = wakeLock();
      await w.request();
      const stop = effect(() => {
        if (!w.active()) void w[act]();
      });
      // Released with no event, so request() itself finds out.
      sentinels[0].released = true;
      await w.request();
      expect(request).toHaveBeenCalledTimes(1);
      stop();
      w.dispose();
    }
  });

  for (const kind of ["draggable", "dropZone"] as const) {
    it(`${kind}() attaches nothing when its target getter disposes it`, () => {
      const el = document.createElement("div");
      const add = vi.spyOn(el, "addEventListener");
      const [on, setOn] = signal(false);
      const target = () => {
        if (!on()) return null;
        d.dispose();
        return el;
      };
      const d = kind === "draggable" ? draggable(target) : dropZone(target, { onDrop() {} });
      setOn(true);
      expect(add).not.toHaveBeenCalled();
      expect(el.hasAttribute("draggable")).toBe(false);
    });
  }
});

describe("observers read their last queued entry", () => {
  let deliver: (entries: Partial<IntersectionObserverEntry>[]) => void;
  beforeEach(() => {
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(cb: (entries: unknown[]) => void) {
          deliver = cb;
        }
        observe() {}
        unobserve() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      },
    );
  });
  const out = { isIntersecting: false, intersectionRatio: 0 };
  const inside = { isIntersecting: true, intersectionRatio: 0.5 };

  it("lazyEffect() and intersection()", () => {
    const run = vi.fn();
    const stop = lazyEffect(document.createElement("div"), run);
    deliver([inside, out]);
    expect(run).not.toHaveBeenCalled();
    deliver([out, inside]);
    expect(run).toHaveBeenCalledTimes(1);
    stop();

    const i = intersection();
    i.observe(document.createElement("div"));
    deliver([out, inside]);
    expect(i.isIntersecting()).toBe(true);
    expect(i.intersectionRatio()).toBe(0.5);
  });

  it("infiniteScroll() loads when the sentinel came into view last", async () => {
    const onLoadMore = vi.fn(async () => {});
    const s = infiniteScroll({ onLoadMore, hasMore: () => true });
    s.sentinelRef.current = document.createElement("div");
    deliver([out, inside]);
    expect(onLoadMore).toHaveBeenCalledTimes(1);
    s.dispose();
    await tick();
  });

  it("lazyEffect() stops an effect whose first run calls the cleanup", () => {
    const [value, setValue] = signal(0);
    let runs = 0;
    const stop = lazyEffect(document.createElement("div"), () => {
      runs++;
      value();
      stop();
    });
    deliver([inside]);
    expect(getSubscriberCount(value)).toBe(0);
    setValue(1);
    expect(runs).toBe(1);
  });
});

describe("mobXAdapter: destroy() during a first run", () => {
  const disposeAutorun = vi.fn();
  function api() {
    resetPlugins();
    plugin(
      mobXAdapter({
        autorun: (view) => {
          view();
          return disposeAutorun;
        },
      }),
    );
    return inject<MobXAdapterAPI>("mobx");
  }

  it("stops the bridge that was being created", () => {
    disposeAutorun.mockClear();
    const a = api();
    const [value, setValue] = signal(0);
    const seen: unknown[] = [];
    a.toMobX(value, (v: unknown) => {
      seen.push(v);
      a.destroy();
    });
    setValue(1);
    expect(seen).toEqual([0]);
    expect(getSubscriberCount(value)).toBe(0);

    a.fromMobX(() => a.destroy());
    expect(disposeAutorun).toHaveBeenCalledTimes(1);
  });
});

describe("throttle()", () => {
  it("starts no window after a reader disposed it", () => {
    vi.useFakeTimers();
    const [value, setValue] = signal(0);
    const t = throttle(value, 100);
    const stop = effect(() => {
      if (t() === 2) t.dispose();
    });
    setValue(1);
    setValue(2);
    vi.advanceTimersByTime(100);
    expect(t()).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });

  it("keeps a change that a reader of the trailing value makes", () => {
    vi.useFakeTimers();
    const [value, setValue] = signal(0);
    const t = throttle(value, 100);
    const stop = effect(() => {
      if (t() === 2) setValue(3);
    });
    setValue(1);
    setValue(2);
    vi.advanceTimersByTime(100);
    vi.advanceTimersByTime(100);
    expect(t()).toBe(3);
    stop();
    t.dispose();
  });
});

describe("mutation(): reset or a newer run from a reader", () => {
  for (const act of ["reset", "mutate"] as const) {
    it(`runs no step of the run that ${act}() replaced`, async () => {
      const steps: string[] = [];
      const m = mutation(
        async (n: number) => {
          steps.push(`fn ${n}`);
          return n;
        },
        { onMutate: (n) => void steps.push(`onMutate ${n}`) },
      );
      let once = true;
      const stop = effect(() => {
        if (m.loading() && once) {
          once = false;
          if (act === "reset") m.reset();
          else m.mutate(2);
        }
      });
      await expect(m.mutateAsync(1)).rejects.toMatchObject({ name: "AbortError" });
      await tick();
      expect(steps).toEqual(act === "reset" ? [] : ["onMutate 2", "fn 2"]);
      expect(m.loading()).toBe(false);
      expect(m.data()).toBe(act === "reset" ? undefined : 2);
      stop();
    });
  }

  it("stays idle when an abort listener resets it", async () => {
    const started: number[] = [];
    const m = mutation(async (n: number, s?: AbortSignal) => {
      started.push(n);
      s?.addEventListener("abort", () => m.reset());
      return new Promise<number>(() => {});
    });
    m.mutate(1);
    await expect(m.mutateAsync(2)).rejects.toMatchObject({ name: "AbortError" });
    expect(started).toEqual([1]);
    expect(m.loading()).toBe(false);
    expect(m.isIdle()).toBe(true);
  });

  it("does not subscribe the effect that calls mutate()", async () => {
    const [n, setN] = signal(0);
    let runs = 0;
    const m = mutation(async () => n());
    const stop = effect(() => {
      runs++;
      m.mutate();
    });
    setN(1);
    expect(runs).toBe(1);
    await tick();
    stop();
  });
});

describe("resource(): disposed or superseded while a fetch starts", () => {
  it("starts no fetch after an abort listener disposed it", () => {
    const fetcher = vi.fn(({ signal: s }: { signal: AbortSignal }) => {
      s.addEventListener("abort", () => r.dispose());
      return new Promise<number>(() => {});
    });
    const r = resource(fetcher);
    r.refetch();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("keeps the newer fetch an abort listener started", async () => {
    let calls = 0;
    const r = resource(async ({ signal: s }: { signal: AbortSignal }) => {
      const n = ++calls;
      if (n === 1) {
        s.addEventListener("abort", () => r.refetch());
        return new Promise<number>(() => {});
      }
      return n;
    });
    r.refetch();
    await vi.waitFor(() => expect(r.data()).toBe(2));
    expect(calls).toBe(2);
    expect(r.loading()).toBe(false);
    r.dispose();
  });

  it("does not announce a fetch that a reader of loading disposed", async () => {
    const onStart = vi.fn();
    const fetcher = vi.fn(async () => 1);
    const r = resource(fetcher, { immediate: false, onStart });
    const stop = effect(() => {
      if (r.loading()) r.dispose();
    });
    r.refetch();
    await tick();
    expect(onStart).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    stop();
  });
});

describe("infiniteQuery(): disposed or superseded while a fetch starts", () => {
  const base = { initialPageParam: 0, getNextPageParam: (_: unknown, all: unknown[]) => all.length };

  it("starts no fetch after an abort listener disposed it", async () => {
    const fetcher = vi.fn(({ signal: s }: { signal: AbortSignal }) => {
      s.addEventListener("abort", () => q.dispose());
      return new Promise<number>(() => {});
    });
    const q = infiniteQuery("main-review-a", fetcher, base);
    await q.refetch();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("keeps the newer fetch a reader started as the one in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const fetcher = vi.fn(async () => {
      await gate;
      return 1;
    });
    const q = infiniteQuery("main-review-b", fetcher, { ...base, enabled: false });
    let once = true;
    const stop = effect(() => {
      if (q.fetching() && once) {
        once = false;
        void q.refetch();
      }
    });
    void q.refetch();
    await tick();
    // Joins the running request. With the replaced one in its place, it was
    // gone by now and this started another, dropping the first page.
    const next = q.fetchNextPage();
    release();
    await next;
    expect(q.pages()).toEqual([1]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    stop();
    q.dispose();
  });

  it("does not refetch when a signal the fetcher read changes", async () => {
    const [n, setN] = signal(0);
    const fetcher = vi.fn(async () => n());
    const q = infiniteQuery("main-review-c", fetcher, base);
    await vi.waitFor(() => expect(q.pages()).toEqual([0]));
    setN(1);
    await tick();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(q.pages()).toEqual([0]);
    q.dispose();
  });
});

describe("query(): readers of fetching", () => {
  afterEach(() => __resetQueryCache());

  it("sends one request when a reader refetches", async () => {
    const fetcher = vi.fn(async () => 1);
    const q = query("main-review-q1", fetcher);
    await vi.waitFor(() => expect(q.data()).toBe(1));
    let once = true;
    const stop = effect(() => {
      if (q.fetching() && once) {
        once = false;
        void q.refetch();
      }
    });
    void q.refetch();
    await tick();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(q.fetching()).toBe(false);
    stop();
    q.dispose();
  });

  it("sends none when a reader disposes the only observer", async () => {
    const fetcher = vi.fn(async () => 1);
    const q = query("main-review-q2", fetcher);
    await vi.waitFor(() => expect(q.data()).toBe(1));
    const stop = effect(() => {
      if (q.fetching()) q.dispose();
    });
    void q.refetch();
    await tick();
    expect(fetcher).toHaveBeenCalledTimes(1);
    stop();
    // The entry stays usable.
    const again = query("main-review-q2", fetcher);
    void again.refetch();
    await tick();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(again.fetching()).toBe(false);
    again.dispose();
  });

  it("still fetches for the other observers of the key", async () => {
    let n = 0;
    const fetcher = vi.fn(async () => ++n);
    const a = query("main-review-q3", fetcher);
    const b = query("main-review-q3", fetcher);
    await vi.waitFor(() => expect(b.data()).toBe(1));
    const stop = effect(() => {
      if (a.fetching()) a.dispose();
    });
    void a.refetch();
    await vi.waitFor(() => expect(b.data()).toBe(2));
    stop();
    b.dispose();
  });

  it("does not subscribe an effect that calls refetch() to what the fetcher reads", async () => {
    const [n, setN] = signal(0);
    const q = query("main-review-q4", async () => n());
    await vi.waitFor(() => expect(q.data()).toBe(0));
    let runs = 0;
    const stop = effect(() => {
      runs++;
      void q.refetch();
    });
    setN(1);
    expect(runs).toBe(1);
    await tick();
    stop();
    q.dispose();
  });
});
