// Follow-ups of the PR #118 re-review: what a joined query reports, router
// loads from before clearCache(), a resource replaced by its own fetcher, and
// the gaps a review of those fixes found next to them.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispose } from "../../src/core/rendering/dispose";
import { div, span } from "../../src/core/rendering/html";
import { effect } from "../../src/core/signals/effect";
import { signal } from "../../src/core/signals/signal";
import { infiniteQuery } from "../../src/data/infiniteQuery";
import { __resetQueryCache, query, setQueryData } from "../../src/data/query";
import { resource } from "../../src/data/resource";
import { getSubscriberCount } from "../../src/devtools/introspect";
import { clearWasmCache, wasm } from "../../src/platform/wasm";
import { createRouter, destroyRouter, lazy as lazyRoute, navigate, Route } from "../../src/plugins/router";

const tick = () => new Promise((r) => setTimeout(r, 0));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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
const options = { initialData: 0, staleTime: Number.POSITIVE_INFINITY, retry: NO_RETRY };

beforeEach(() => __resetQueryCache());
afterEach(() => {
  __resetQueryCache();
  vi.restoreAllMocks();
});

describe("query(): onSuccess reports what the request returned", () => {
  it("to an observer that joined, when the owner's onSuccess writes the key", async () => {
    const response = deferred<number>();
    const seen: string[] = [];
    const owner = query<number>("k", () => response.promise, {
      ...options,
      onSuccess: (v) => {
        seen.push(`owner ${v}`);
        setQueryData("k", 99);
      },
    });
    const joined = query<number>("k", () => response.promise, {
      ...options,
      onSuccess: (v) => seen.push(`joined ${v}`),
    });
    const a = owner.refetch();
    const b = joined.refetch();
    response.resolve(7);
    await Promise.all([a, b]);
    expect(seen).toEqual(["owner 7", "joined 7"]);
    expect(joined.data()).toBe(99);
    expect(owner.data()).toBe(99);
    owner.dispose();
    joined.dispose();
  });

  it("to the owner, when a reader of the new value writes the key", async () => {
    const response = deferred<number>();
    const seen: number[] = [];
    const owner = query<number>("k", () => response.promise, { ...options, onSuccess: (v) => seen.push(v) });
    const stop = effect(() => {
      if (owner.data() === 7) setQueryData("k", 99);
    });
    const done = owner.refetch();
    response.resolve(7);
    await done;
    expect(seen).toEqual([7]);
    expect(owner.data()).toBe(99);
    stop();
    owner.dispose();
  });

  for (const sharing of [true, false] as const) {
    it(`with structuralSharing ${sharing}, an equal result is the reference data holds`, async () => {
      const response = deferred<{ n: number }>();
      const seen: Array<{ n: number }> = [];
      const make = (onSuccess?: (v: { n: number }) => void) =>
        query<{ n: number }>("k", () => response.promise, {
          initialData: { n: 1 },
          staleTime: Number.POSITIVE_INFINITY,
          retry: NO_RETRY,
          structuralSharing: sharing,
          onSuccess,
        });
      const owner = make();
      const joined = make((v) => seen.push(v));
      const before = joined.data();
      const a = owner.refetch();
      const b = joined.refetch();
      const raw = { n: 1 };
      response.resolve(raw);
      await Promise.all([a, b]);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toBe(joined.data());
      if (sharing) expect(seen[0]).toBe(before);
      else expect(seen[0]).toBe(raw);
      owner.dispose();
      joined.dispose();
    });
  }

  it("with a custom structuralSharing, after the key was written", async () => {
    const response = deferred<number>();
    const seen: number[] = [];
    const owner = query<number>("k", () => response.promise, {
      ...options,
      onSuccess: () => setQueryData("k", 99),
    });
    const joined = query<number>("k", () => response.promise, {
      ...options,
      structuralSharing: (_prev, next) => next,
      onSuccess: (v) => seen.push(v),
    });
    const a = owner.refetch();
    const b = joined.refetch();
    response.resolve(7);
    await Promise.all([a, b]);
    expect(seen).toEqual([7]);
    owner.dispose();
    joined.dispose();
  });
});

describe("router: a load from before clearCache()", () => {
  const OldPage = () => span("old") as HTMLElement;
  const NewPage = () => span("new") as HTMLElement;
  type Mod = { default: () => HTMLElement };

  function setup() {
    const requests: ReturnType<typeof deferred<Mod>>[] = [];
    const route = {
      path: "/page",
      component: lazyRoute(() => {
        const request = deferred<Mod>();
        requests.push(request);
        return request.promise;
      }),
    };
    const router = createRouter([route as never], { mode: "memory" } as never);
    const load = () => router.preloadPlan(route as never, "/page");
    const cached = async () => {
      const plan = (await router.loadPlan(route as never, "/page")) as { kind: string; component?: unknown };
      return plan.kind === "factory" ? plan.component : plan.kind;
    };
    /** Load A, clear the cache, load B. */
    const twoLoads = async () => {
      const base = requests.length;
      const old = load();
      old.catch(() => {});
      await tick();
      router.clearCache();
      const newer = load();
      newer.catch(() => {});
      await tick();
      expect(requests.length - base).toBe(2);
      return { old, newer, a: requests[base], b: requests[base + 1] };
    };
    return { router, requests, load, cached, twoLoads };
  }

  for (const order of ["old last", "old first"]) {
    it(`does not replace the newer factory (${order})`, async () => {
      const { router, cached, twoLoads } = setup();
      const { old, newer, a, b } = await twoLoads();
      if (order === "old last") {
        b.resolve({ default: NewPage });
        await newer;
        a.resolve({ default: OldPage });
        await old;
      } else {
        a.resolve({ default: OldPage });
        await old;
        b.resolve({ default: NewPage });
        await newer;
      }
      expect(await cached()).toBe(NewPage);
      router.destroy();
    });
  }

  it("that fails does not stop a caller from joining the newer one", async () => {
    const { router, requests, load, twoLoads } = setup();
    const { newer, a, b } = await twoLoads();
    a.reject(new Error("old network error"));
    await tick();
    const third = load();
    third.catch(() => {});
    await tick();
    b.resolve({ default: NewPage });
    await expect(newer).resolves.toBeUndefined();
    await expect(third).resolves.toBeUndefined();
    expect(requests).toHaveLength(2);
    router.destroy();
  });

  it("keeps the backoff after a failure of the current load", async () => {
    const { router, requests, load } = setup();
    const first = load();
    first.catch(() => {});
    await tick();
    requests[0].reject(new Error("down"));
    await expect(first).rejects.toThrow("down");
    await expect(load()).rejects.toThrow("failed recently");
    expect(requests).toHaveLength(1);
    router.destroy();
  });

  it("still shares one load between concurrent preloads", async () => {
    const { router, requests, load, cached } = setup();
    const both = Promise.all([load(), load()]);
    await tick();
    expect(requests).toHaveLength(1);
    requests[0].resolve({ default: NewPage });
    await both;
    expect(await cached()).toBe(NewPage);
    router.destroy();
  });
});

describe("resource(): refetch() follows a fetch its own fetcher started", () => {
  function setup() {
    const older = deferred<number>();
    const newer = deferred<number>();
    let calls = 0;
    let inner!: Promise<void>;
    const r = resource<number>(
      () => {
        if (++calls === 1) {
          inner = r.refetch();
          return older.promise;
        }
        return newer.promise;
      },
      { immediate: false, retry: NO_RETRY },
    );
    const outer = r.refetch();
    return { r, older, newer, outer, inner: () => inner, calls: () => calls };
  }

  for (const end of ["resolves", "rejects"] as const) {
    it(`waits for it when the abandoned fetch ${end} first`, async () => {
      const { r, older, newer, outer, inner } = setup();
      if (end === "resolves") older.resolve(1);
      else older.reject(new Error("old"));
      expect(await settled(outer)).toBe(false);
      expect(r.loading()).toBe(true);
      newer.resolve(2);
      await Promise.all([outer, inner()]);
      expect(r.data()).toBe(2);
      expect(r.error()).toBeUndefined();
      expect(r.loading()).toBe(false);
      r.dispose();
    });
  }

  it("ends with it when the abandoned fetch settles last", async () => {
    const { r, older, newer, outer, calls } = setup();
    newer.resolve(2);
    await outer;
    expect(r.data()).toBe(2);
    older.resolve(1);
    await tick();
    expect(r.data()).toBe(2);
    expect(calls()).toBe(2);
    r.dispose();
  });
});

describe("query(): onSuccess after the key was written, by sharing setting", () => {
  for (const sharing of [true, false] as const) {
    it(`structuralSharing ${sharing}: the joined observer gets the request's value`, async () => {
      const response = deferred<{ n: number }>();
      const seen: Array<{ n: number }> = [];
      const make = (onSuccess: (v: { n: number }) => void) =>
        query<{ n: number }>("k", () => response.promise, {
          initialData: { n: 0 },
          staleTime: Number.POSITIVE_INFINITY,
          retry: NO_RETRY,
          structuralSharing: sharing,
          onSuccess,
        });
      const owner = make(() => setQueryData("k", { n: 99 }));
      const joined = make((v) => seen.push(v));
      const a = owner.refetch();
      const b = joined.refetch();
      const raw = { n: 7 };
      response.resolve(raw);
      await Promise.all([a, b]);
      expect(seen).toEqual([{ n: 7 }]);
      if (!sharing) expect(seen[0]).toBe(raw);
      expect(joined.data()).toEqual({ n: 99 });
      owner.dispose();
      joined.dispose();
    });
  }
});

describe("infiniteQuery(): a key change while a page loads", () => {
  it("takes over before it aborts, so an abort listener that refetches sends one request", async () => {
    const [key, setKey] = signal("a");
    const signals: AbortSignal[] = [];
    let listened = false;
    const q = infiniteQuery<number, number>(
      key,
      ({ signal }) => {
        signals.push(signal);
        if (!listened) {
          listened = true;
          signal.addEventListener("abort", () => void q.refetch());
        }
        return new Promise<number>(() => {});
      },
      { initialPageParam: 0, getNextPageParam: () => undefined, retry: NO_RETRY },
    );
    expect(signals).toHaveLength(1);
    setKey("b");
    await tick();
    expect(signals).toHaveLength(2);
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
    expect(q.fetching()).toBe(true);
    q.dispose();
  });
});

describe("wasm(): reload() replaced by a reader while it starts", () => {
  it("ends with the run that replaced it", async () => {
    clearWasmCache();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    vi.spyOn(WebAssembly, "compile").mockImplementation(async () => ({}) as never);
    vi.spyOn(WebAssembly, "instantiate").mockImplementation((async () => {
      await gate;
      return { exports: {} };
    }) as never);
    const w = wasm(new Uint8Array([0]));
    release();
    await vi.waitFor(() => expect(w.loading()).toBe(false));
    let once = true;
    const stop = effect(() => {
      if (w.loading() && once) {
        once = false;
        void w.reload();
      }
    });
    await w.reload();
    expect(w.ready()).toBe(true);
    expect(w.loading()).toBe(false);
    stop();
  });
});

describe("router: a component that returns no Element", () => {
  it("gives back what it registered", async () => {
    const [value] = signal("a");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    window.history.replaceState({}, "", "/");
    const host = document.createElement("div");
    document.body.appendChild(host);
    try {
      createRouter([
        { path: "/", component: () => div("home") as HTMLElement },
        {
          path: "/none",
          component: () => {
            span(value);
            return null as never;
          },
        },
      ]);
      host.appendChild(Route());
      for (let i = 0; i < 6; i++) await tick();
      await navigate("/none");
      for (let i = 0; i < 6; i++) await tick();
      expect(host.textContent).toContain("must return Element");
      expect(getSubscriberCount(value)).toBe(0);
    } finally {
      dispose(host);
      host.remove();
      destroyRouter();
    }
  });
});
