// Follow-ups of the PR #118 review: cached component factories that throw,
// requests whose fetcher calls back into the query, and observers that join a
// request another one started.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispose } from "../../src/core/rendering/dispose";
import { span } from "../../src/core/rendering/html";
import { effect } from "../../src/core/signals/effect";
import { signal } from "../../src/core/signals/signal";
import { infiniteQuery } from "../../src/data/infiniteQuery";
import { __resetQueryCache, clearQueryCache, query } from "../../src/data/query";
import { resource } from "../../src/data/resource";
import { getSubscriberCount } from "../../src/devtools/introspect";
import { createChunkRegistry, lazyChunk } from "../../src/performance/chunkLoader";
import { defineRemoteComponent } from "../../src/platform/microfrontend";
import { lazyModule } from "../../src/plugins/modular";
import { createRouter, lazy as lazyRoute } from "../../src/plugins/router";

const tick = () => new Promise((r) => setTimeout(r, 0));

/** One controlled request per call. */
function controlled<T>() {
  const calls: Array<{ resolve: (v: T) => void; reject: (e: unknown) => void; signal?: AbortSignal }> = [];
  return {
    calls,
    open: (signal?: AbortSignal) =>
      new Promise<T>((resolve, reject) => {
        calls.push({ resolve, reject, signal });
      }),
  };
}

/** Whether `p` has settled by the next macrotask. */
async function settled(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  p.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  await tick();
  return done;
}

const NO_RETRY = { maxRetries: 0 };

beforeEach(() => __resetQueryCache());
afterEach(() => {
  __resetQueryCache();
  vi.restoreAllMocks();
});

describe("a cached component that throws gives back its bindings", () => {
  let value!: () => string;
  let setValue!: (v: string) => void;
  let broken = false;
  const factory = () => {
    const el = span(value) as HTMLElement;
    if (broken) throw new Error("cached render failed");
    return el;
  };
  const cases: Record<string, () => () => Element> = {
    defineRemoteComponent: () => defineRemoteComponent("r", async () => ({ default: factory })),
    lazyChunk: () => lazyChunk("c", async () => factory, createChunkRegistry()),
  };
  beforeEach(() => {
    broken = false;
    [value, setValue] = signal("a");
  });

  for (const [name, make] of Object.entries(cases)) {
    it(`${name}(): the error propagates and nothing stays subscribed`, async () => {
      const Component = make();
      const first = Component();
      await tick();
      dispose(first);
      expect(getSubscriberCount(value)).toBe(0);
      broken = true;
      for (let i = 0; i < 3; i++) expect(() => Component()).toThrow("cached render failed");
      expect(getSubscriberCount(value)).toBe(0);
    });

    it(`${name}(): a view that works stays reactive until it is disposed`, async () => {
      const Component = make();
      dispose(Component());
      await tick();
      const el = Component();
      expect(el.tagName).toBe("SPAN");
      setValue("x");
      setValue("y");
      expect(el.textContent).toBe("y");
      expect(getSubscriberCount(value)).toBe(1);
      dispose(el);
      expect(getSubscriberCount(value)).toBe(0);
    });
  }

  it("lazyChunk(): so does a fallback that throws", () => {
    const Component = lazyChunk(
      "c",
      () => new Promise<never>(() => {}),
      createChunkRegistry(),
      () => {
        span(value);
        throw new Error("fallback failed");
      },
    );
    expect(() => Component()).toThrow("fallback failed");
    expect(getSubscriberCount(value)).toBe(0);
  });
});

describe("query(): a fetcher that calls back into the query", () => {
  it("refetch() waits for the request that is running", async () => {
    const server = controlled<number>();
    let reenter = false;
    const q = query<number>(
      "k",
      ({ signal }) => {
        const p = server.open(signal);
        if (reenter) {
          reenter = false;
          void q.refetch();
        }
        return p;
      },
      { initialData: 0, staleTime: Number.POSITIVE_INFINITY, retry: NO_RETRY },
    );
    await tick();
    const before = server.calls.length;
    reenter = true;
    const outer = q.refetch();
    const started = server.calls.slice(before);
    started[0].resolve(1);
    await tick();
    const later = q.refetch();
    if (started.length > 1) {
      // A newer request took over: it is the one to wait for.
      expect(await settled(later)).toBe(false);
      started[1].resolve(2);
    } else {
      for (const call of server.calls.slice(before + 1)) call.resolve(2);
    }
    await later;
    await outer;
    expect(q.data()).toBe(2);
    expect(q.fetching()).toBe(false);
    q.dispose();
  });

  it("joins the request, however often the fetcher refetches", async () => {
    const server = controlled<number>();
    const q = query<number>(
      "k",
      ({ signal }) => {
        // Bounded, for the code this guards against.
        if (server.calls.length < 5) {
          const p = server.open(signal);
          void q.refetch();
          return p;
        }
        return Promise.resolve(-1);
      },
      { initialData: 0, staleTime: Number.POSITIVE_INFINITY, retry: NO_RETRY },
    );
    const done = q.refetch();
    expect(server.calls.length).toBe(1);
    server.calls[0].resolve(3);
    await done;
    expect(q.data()).toBe(3);
    q.dispose();
  });

  it("refetch() waits for the replacement when the fetcher clears the cache", async () => {
    const server = controlled<number>();
    let clear = false;
    const q = query<number>(
      "k",
      ({ signal }) => {
        const p = server.open(signal);
        if (clear) {
          clear = false;
          clearQueryCache();
        }
        return p;
      },
      { retry: NO_RETRY },
    );
    server.calls[0].resolve(0);
    await tick();
    clear = true;
    const outer = q.refetch();
    expect(server.calls.length).toBe(3);
    expect(server.calls[1].signal?.aborted).toBe(true);
    server.calls[1].reject(new Error("late"));
    expect(await settled(outer)).toBe(false);
    server.calls[2].resolve(2);
    await outer;
    expect(q.data()).toBe(2);
    expect(q.error()).toBeUndefined();
    expect(q.fetching()).toBe(false);
    q.dispose();
  });
});

describe("query(): an observer that joins a request", () => {
  /** `second` joins from the notification that `first`'s request is running. */
  function pair(callbacks: { onSuccess?: (v: number) => void; onError?: (e: Error) => void; onSettled?: () => void }) {
    const server = controlled<number>();
    const options = { initialData: 0, staleTime: Number.POSITIVE_INFINITY, retry: NO_RETRY };
    const fetcher = ({ signal }: { signal: AbortSignal }) => server.open(signal);
    const first = query<number>("shared", fetcher, options);
    const second = query<number>("shared", fetcher, { ...options, ...callbacks });
    let once = true;
    let joined: Promise<void> | undefined;
    const stop = effect(() => {
      if (second.fetching() && once) {
        once = false;
        joined = second.refetch();
      }
    });
    return {
      server,
      first,
      second,
      start: async () => {
        const base = server.calls.length;
        const owner = first.refetch();
        await Promise.resolve();
        return { call: server.calls[base], sent: () => server.calls.length - base, all: [owner, joined] };
      },
      end: () => {
        stop();
        first.dispose();
        second.dispose();
      },
    };
  }

  it("reports the new value", async () => {
    const seen: string[] = [];
    const p = pair({
      onSuccess: (v) => seen.push(`success ${v} ${p.second.data()} ${p.second.fetching()}`),
      onSettled: () => seen.push("settled"),
    });
    const { call, sent, all } = await p.start();
    expect(sent()).toBe(1);
    call.resolve(7);
    await Promise.all(all);
    expect(p.second.data()).toBe(7);
    expect(seen).toEqual(["success 7 7 false", "settled"]);
    p.end();
  });

  it("reports the error", async () => {
    const seen: string[] = [];
    const p = pair({
      onSuccess: (v) => seen.push(`success ${v}`),
      onError: (e) => seen.push(`${e.message} ${p.second.error()?.message} ${p.second.fetching()}`),
      onSettled: () => seen.push("settled"),
    });
    const { call, all } = await p.start();
    call.reject(new Error("down"));
    await Promise.all(all);
    expect(seen).toEqual(["down down false", "settled"]);
    p.end();
  });

  it("does not report an aborted request as a success", async () => {
    const seen: string[] = [];
    const p = pair({ onSuccess: (v) => seen.push(`success ${v}`), onSettled: () => seen.push("settled") });
    const { call, all } = await p.start();
    call.reject(new DOMException("gone", "AbortError"));
    await Promise.all(all);
    expect(seen).toEqual(["settled"]);
    expect(p.second.fetching()).toBe(false);
    p.end();
  });

  it("keeps the success when its onSuccess throws", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const p = pair({
      onSuccess: () => {
        throw new Error("mine");
      },
    });
    const { call, all } = await p.start();
    call.resolve(7);
    await Promise.all(all);
    expect(p.second.data()).toBe(7);
    expect(p.second.error()).toBeUndefined();
    expect(log).toHaveBeenCalled();
    p.end();
  });

  it("shares one request in the ordinary case, and each reports it", async () => {
    const server = controlled<number>();
    const seen: string[] = [];
    const make = (name: string) =>
      query<number>("k", ({ signal }) => server.open(signal), { onSuccess: (v) => seen.push(`${name} ${v}`) });
    const a = make("a");
    const b = make("b");
    expect(server.calls.length).toBe(1);
    server.calls[0].resolve(4);
    await tick();
    expect(seen).toEqual(["a 4", "b 4"]);
    a.dispose();
    b.dispose();
  });
});

describe("infiniteQuery(): a fetcher that calls back into the query", () => {
  const make = (inside: (q: ReturnType<typeof infiniteQuery<number, number>>) => void) => {
    const server = controlled<number>();
    let reenter = false;
    const q = infiniteQuery<number, number>(
      "k",
      ({ signal }) => {
        const p = server.open(signal);
        if (reenter) {
          reenter = false;
          inside(q);
        }
        return p;
      },
      { getNextPageParam: (last) => last + 1, retry: NO_RETRY },
    );
    return {
      server,
      q,
      ready: async () => {
        server.calls[0].resolve(0);
        await tick();
        server.calls.length = 0;
        reenter = true;
      },
    };
  };

  it("fetchNextPage() joins the newer request", async () => {
    const { server, q, ready } = make((self) => void self.refetch());
    await ready();
    const outer = q.refetch();
    expect(server.calls.length).toBe(2);
    expect(server.calls[0].signal?.aborted).toBe(true);
    server.calls[0].resolve(50);
    expect(await settled(outer)).toBe(false);
    const next = q.fetchNextPage();
    expect(server.calls.length).toBe(2);
    expect(server.calls[1].signal?.aborted).toBe(false);
    server.calls[1].resolve(9);
    await next;
    await outer;
    expect(q.pages()).toEqual([9]);
    expect(q.fetching()).toBe(false);
    q.dispose();
  });

  it("a fetchNextPage() from the fetcher joins its own request", async () => {
    const { server, q, ready } = make((self) => void self.fetchNextPage());
    await ready();
    const next = q.fetchNextPage();
    expect(server.calls.length).toBe(1);
    server.calls[0].resolve(1);
    await next;
    expect(q.pages()).toEqual([0, 1]);
    q.dispose();
  });

  it("joins the running page in the ordinary case, and releases it after", async () => {
    const { server, q } = make(() => {});
    const a = q.fetchNextPage();
    const b = q.fetchNextPage();
    expect(a).toBe(b);
    expect(server.calls.length).toBe(1);
    server.calls[0].resolve(0);
    await a;
    const c = q.fetchNextPage();
    expect(server.calls.length).toBe(2);
    server.calls[1].resolve(1);
    await c;
    expect(q.pages()).toEqual([0, 1]);
    q.dispose();
  });
});

describe("resource(): a fetch replaced twice while it starts", () => {
  it("refetch() waits for the newest", async () => {
    const server = controlled<number>();
    let depth = 0;
    const r = resource<number>(
      ({ signal }) => {
        const p = server.open(signal);
        // The second fetch is replaced by a third, from its own fetcher.
        if (depth === 1) {
          depth = 2;
          void r.refetch();
        }
        return p;
      },
      { immediate: false, retry: NO_RETRY },
    );
    const stop = effect(() => {
      if (r.loading() && depth === 0) {
        depth = 1;
        void r.refetch();
      }
    });
    const outer = r.refetch();
    expect(server.calls.length).toBe(2);
    server.calls[0].reject(new DOMException("gone", "AbortError"));
    expect(await settled(outer)).toBe(false);
    server.calls[1].resolve(5);
    await outer;
    expect(r.data()).toBe(5);
    stop();
    r.dispose();
  });

  it("refetch() waits for the fetch that onStart began", async () => {
    const server = controlled<number>();
    let once = true;
    const r = resource<number>(({ signal }) => server.open(signal), {
      immediate: false,
      retry: NO_RETRY,
      onStart: () => {
        if (once) {
          once = false;
          void r.refetch();
        }
      },
    });
    const outer = r.refetch();
    expect(server.calls.length).toBe(1);
    expect(await settled(outer)).toBe(false);
    server.calls[0].resolve(5);
    await outer;
    expect(r.data()).toBe(5);
    r.dispose();
  });
});

describe("a load that is asked for again while it starts", () => {
  it("lazyModule(): a get() from the loader joins it", async () => {
    let loads = 0;
    const m = lazyModule(async () => {
      const mine = ++loads;
      if (mine === 1) void m.get();
      return mine;
    });
    expect(await m.get()).toBe(1);
    expect(await m.get()).toBe(1);
    expect(loads).toBe(1);
  });

  const routed = (loader: () => Promise<unknown>) => {
    const route = { path: "/page", component: lazyRoute(loader as never) };
    const router = createRouter([route as never], { mode: "memory" } as never);
    const load = () => router.preloadPlan(route as never, "/page");
    return { router, load };
  };
  const Page = () => span("page") as HTMLElement;

  it("router: a load from before clearCache() does not release a newer one", async () => {
    const server = controlled<{ default: () => HTMLElement }>();
    const { router, load } = routed(() => server.open());
    const base = server.calls.length;
    const old = load();
    await tick();
    router.clearCache();
    const newer = load();
    await tick();
    expect(server.calls.length - base).toBe(2);
    server.calls[base].resolve({ default: Page });
    await old;
    // What the old load put in the cache is the same component; only the slot
    // of the newer load is at stake.
    (router as unknown as { loader: { planCache: { clear(): void } } }).loader.planCache.clear();
    const joined = load();
    await tick();
    expect(server.calls.length - base).toBe(2);
    server.calls[base + 1].resolve({ default: Page });
    await Promise.all([newer, joined]);
    router.destroy();
  });
});
