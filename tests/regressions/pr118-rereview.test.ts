// Follow-ups of the PR #118 re-review: what a joined query reports, router
// loads from before clearCache(), a resource replaced by its own fetcher, and
// the gaps a review of those fixes found next to them, then the third round
// (custom sharing views, async route rollback, a loader that clears the cache).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorBoundary } from "../../src/components/ErrorBoundary";
import {
  dispose,
  openDisposerTransaction,
  registerDisposer,
  rollBackDisposers,
  withDisposerRollback,
} from "../../src/core/rendering/dispose";
import { div, span } from "../../src/core/rendering/html";
import { asyncDerived } from "../../src/core/signals/asyncDerived";
import { effect } from "../../src/core/signals/effect";
import { signal } from "../../src/core/signals/signal";
import { infiniteQuery } from "../../src/data/infiniteQuery";
import { __resetQueryCache, query, setQueryData } from "../../src/data/query";
import { resource } from "../../src/data/resource";
import { getSubscriberCount } from "../../src/devtools/introspect";
import { clearWasmCache, wasm } from "../../src/platform/wasm";
import { createRouter, destroyRouter, lazy as lazyRoute, navigate, Route, Suspense } from "../../src/plugins/router";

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
    /** The load of a real navigation: only its failures are held against the next one. */
    const render = async () =>
      router.instantiateComponent(await router.loadPlan(route as never, "/page"), route as never, "/page");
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
    return { router, requests, load, render, cached, twoLoads };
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
    const { router, requests, render } = setup();
    const first = render();
    first.catch(() => {});
    await tick();
    requests[0].reject(new Error("down"));
    await expect(first).rejects.toThrow("down");
    await expect(render()).rejects.toThrow("failed recently");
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

describe("query(): a custom structuralSharing view reaches onSuccess", () => {
  type Value = { n: number; client?: string };
  const keepSameN = (calls: Value[]) => (prev: Value | undefined, next: Value) => {
    calls.push(next);
    return prev?.n === next.n ? prev : next;
  };
  const config = {
    initialData: { n: 1, client: "preserved" } as Value,
    staleTime: Number.POSITIVE_INFINITY,
    retry: NO_RETRY,
  };

  it("for a joined observer, when the owner's onSuccess writes the key", async () => {
    const response = deferred<Value>();
    const seen: Value[] = [];
    const calls: Value[] = [];
    const owner = query<Value>("custom", () => response.promise, {
      ...config,
      onSuccess: () => setQueryData("custom", { n: 99 }),
    });
    const joined = query<Value>("custom", () => response.promise, {
      ...config,
      structuralSharing: keepSameN(calls),
      onSuccess: (v) => seen.push(v),
    });
    const before = joined.data();
    const a = owner.refetch();
    const b = joined.refetch();
    const raw = { n: 1 };
    response.resolve(raw);
    await Promise.all([a, b]);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(before);
    expect(seen[0]).toEqual({ n: 1, client: "preserved" });
    expect(joined.data()).toEqual({ n: 99 });
    // Reconciled once for the request's result, not again for the callback.
    expect(calls.filter((v) => v === raw)).toHaveLength(1);
    owner.dispose();
    joined.dispose();
  });

  it("for the owner, when a reader writes the key as the request ends", async () => {
    const response = deferred<Value>();
    const seen: Value[] = [];
    const calls: Value[] = [];
    const owner = query<Value>("custom", () => response.promise, {
      ...config,
      structuralSharing: keepSameN(calls),
      onSuccess: (v) => seen.push(v),
    });
    const before = owner.data();
    let armed = false;
    const stop = effect(() => {
      const fetching = owner.fetching();
      if (fetching) armed = true;
      else if (armed) {
        armed = false;
        setQueryData("custom", { n: 99 });
      }
    });
    const done = owner.refetch();
    const raw = { n: 1 };
    response.resolve(raw);
    await done;
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(before);
    expect(owner.data()).toEqual({ n: 99 });
    expect(calls.filter((v) => v === raw)).toHaveLength(1);
    stop();
    owner.dispose();
  });
});

describe("router: an async component's bindings follow its result", () => {
  const settleAll = async () => {
    for (let i = 0; i < 8; i++) await tick();
  };
  let host: HTMLElement;
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    window.history.replaceState({}, "", "/");
    host = document.createElement("div");
    document.body.appendChild(host);
  });
  afterEach(() => {
    dispose(host);
    host.remove();
    destroyRouter();
  });

  async function visit(component: () => Promise<unknown>) {
    createRouter([
      { path: "/", component: () => div("home") as HTMLElement },
      { path: "/page", component: component as never },
    ]);
    host.appendChild(Route());
    await settleAll();
    await navigate("/page");
    await settleAll();
  }

  const cases = [
    ["rejects", "async failure", 0],
    ["resolves to null", "must return Element", 0],
    ["resolves to its element", "a", 1],
  ] as const;
  for (const [name, text, subscribers] of cases) {
    it(`when it ${name}`, async () => {
      const [value] = signal("a");
      await visit(async () => {
        const el = span(value);
        await Promise.resolve();
        if (name === "rejects") throw new Error("async failure");
        return name === "resolves to null" ? null : el;
      });
      expect(host.textContent).toContain(text);
      expect(getSubscriberCount(value)).toBe(subscribers);
    });
  }

  it("leaves alone what other code bound while it waited", async () => {
    const [value] = signal("a");
    const release = deferred<void>();
    let other: HTMLElement | undefined;
    const visited = visit(async () => {
      span(value);
      await release.promise;
      throw new Error("async failure");
    });
    await settleAll();
    other = span(value) as HTMLElement;
    release.resolve();
    await visited;
    await settleAll();
    expect(host.textContent).toContain("async failure");
    expect(getSubscriberCount(value)).toBe(1);
    dispose(other);
    other = undefined;
    expect(getSubscriberCount(value)).toBe(0);
  });

  for (const order of ["failure first", "success first"] as const) {
    it(`rolls back only the failed one of two pending at once (${order})`, async () => {
      const [value] = signal("a");
      const failing = deferred<void>();
      const passing = deferred<void>();
      const visited = visit(async () => {
        span(value);
        await failing.promise;
        throw new Error("async failure");
      });
      await settleAll();
      host.appendChild(
        Suspense({
          nodes: async () => {
            const el = span({ class: "ok" }, value) as HTMLElement;
            await passing.promise;
            return el;
          },
        }),
      );
      await settleAll();
      expect(getSubscriberCount(value)).toBe(2);
      const steps = order === "failure first" ? [failing, passing] : [passing, failing];
      for (const step of steps) {
        step.resolve();
        await settleAll();
      }
      await visited;
      expect(host.textContent).toContain("async failure");
      expect(host.querySelector(".ok")?.textContent).toBe("a");
      expect(getSubscriberCount(value)).toBe(1);
    });
  }

  it("a Suspense fallback that is no element", async () => {
    const [value] = signal("a");
    host.appendChild(
      Suspense({
        nodes: () => new Promise<HTMLElement>(() => {}),
        fallback: () => {
          span(value);
          return null as never;
        },
      }),
    );
    await settleAll();
    expect(getSubscriberCount(value)).toBe(0);
  });

  it("Suspense content that rejects", async () => {
    const [value] = signal("a");
    host.appendChild(
      Suspense({
        nodes: async () => {
          span(value);
          await Promise.resolve();
          throw new Error("async failure");
        },
      }),
    );
    await settleAll();
    expect(host.textContent).toContain("async failure");
    expect(getSubscriberCount(value)).toBe(0);
  });
});

describe("router: a lazy loader that clears the cache", () => {
  it("cannot put its old load back for the preload it starts", async () => {
    const OldPage = () => span("old") as HTMLElement;
    const NewPage = () => span("new") as HTMLElement;
    type Mod = { default: () => HTMLElement };
    const requests: ReturnType<typeof deferred<Mod>>[] = [];
    let replacement: Promise<void> | undefined;
    let router!: ReturnType<typeof createRouter>;
    const route = {
      path: "/page",
      component: lazyRoute(() => {
        const request = deferred<Mod>();
        requests.push(request);
        if (requests.length === 1) {
          router.clearCache();
          replacement = router.preloadPlan(route as never, "/page");
        }
        return request.promise;
      }),
    };
    router = createRouter([route as never], { mode: "memory" } as never);
    const first = router.preloadPlan(route as never, "/page");
    await tick();
    expect(requests).toHaveLength(2);
    requests[0].resolve({ default: OldPage });
    requests[1].resolve({ default: NewPage });
    await Promise.all([first, replacement]);
    const plan = (await router.loadPlan(route as never, "/page")) as { kind: string; component?: unknown };
    expect(plan.component).toBe(NewPage);
    router.destroy();
  });

  it("joins its own load when it preloads without clearing", async () => {
    type Mod = { default: () => HTMLElement };
    const requests: ReturnType<typeof deferred<Mod>>[] = [];
    let inner: Promise<void> | undefined;
    let router!: ReturnType<typeof createRouter>;
    const route = {
      path: "/page",
      component: lazyRoute(() => {
        const request = deferred<Mod>();
        requests.push(request);
        if (requests.length === 1) inner = router.preloadPlan(route as never, "/page");
        return request.promise;
      }),
    };
    router = createRouter([route as never], { mode: "memory" } as never);
    const first = router.preloadPlan(route as never, "/page");
    await tick();
    requests[0].resolve({ default: () => span("page") as HTMLElement });
    await Promise.all([first, inner]);
    expect(requests).toHaveLength(1);
    router.destroy();
  });
});

describe("abort listeners and settlement, from the third review pass", () => {
  it("infiniteQuery(): a signal an abort listener reads is not part of the key", async () => {
    const [key, setKey] = signal("a");
    const [user, setUser] = signal("u1");
    const responses: ReturnType<typeof deferred<number>>[] = [];
    const q = infiniteQuery<number, number>(
      key,
      ({ signal }) => {
        signal.addEventListener("abort", () => void user());
        const response = deferred<number>();
        responses.push(response);
        return response.promise;
      },
      { initialPageParam: 0, getNextPageParam: () => undefined, retry: NO_RETRY },
    );
    setKey("b");
    responses[1].resolve(1);
    await tick();
    expect(q.pages()).toEqual([1]);
    setUser("u2");
    await tick();
    expect(responses).toHaveLength(2);
    expect(q.pages()).toEqual([1]);
    q.dispose();
  });

  it("query(): the owner settles a request a reader refetches after", async () => {
    const responses: ReturnType<typeof deferred<number>>[] = [];
    const events: string[] = [];
    const q = query<number>(
      "k",
      () => {
        const response = deferred<number>();
        responses.push(response);
        return response.promise;
      },
      {
        ...options,
        onSuccess: (v) => events.push(`success ${v}`),
        onSettled: () => events.push("settled"),
      },
    );
    let armed = false;
    let again = true;
    const stop = effect(() => {
      if (q.fetching()) armed = true;
      else if (armed && again) {
        again = false;
        void q.refetch();
      }
    });
    const done = q.refetch();
    responses[0].resolve(7);
    await done;
    expect(events).toEqual(["success 7", "settled"]);
    expect(responses).toHaveLength(2);
    responses[1].resolve(8);
    await tick();
    expect(events).toEqual(["success 7", "settled", "success 8", "settled"]);
    stop();
    q.dispose();
  });

  it("asyncDerived(): an abort listener that refreshes sends one request, not two", async () => {
    const [source, setSource] = signal(0);
    let calls = 0;
    const state = asyncDerived(({ signal }) => {
      source();
      calls++;
      if (calls === 1) signal.addEventListener("abort", () => state.refresh());
      return new Promise<number>(() => {});
    }, 0);
    expect(calls).toBe(1);
    setSource(1);
    await tick();
    expect(calls).toBe(2);
    expect(state.loading()).toBe(true);
    state.dispose?.();
  });
});

describe("openDisposerTransaction()", () => {
  it("rolls back at once when the build throws", () => {
    const ran: string[] = [];
    const node = document.createElement("div");
    expect(() =>
      openDisposerTransaction(() => {
        registerDisposer(node, () => ran.push("a"));
        throw new Error("build");
      }),
    ).toThrow("build");
    expect(ran).toEqual(["a"]);
    dispose(node);
    expect(ran).toEqual(["a"]);
  });

  it("rolls back later, newest first, what is still registered, once", () => {
    const ran: string[] = [];
    const a = document.createElement("div");
    const b = document.createElement("div");
    const [value, end] = openDisposerTransaction(() => {
      registerDisposer(a, () => ran.push("a"));
      registerDisposer(b, () => ran.push("b"));
      return 1;
    });
    expect(value).toBe(1);
    dispose(a);
    expect(ran).toEqual(["a"]);
    end(false);
    expect(ran).toEqual(["a", "b"]);
    end(false);
    end(true);
    expect(ran).toEqual(["a", "b"]);
  });

  it("does not capture what is registered while it waits", () => {
    const ran: string[] = [];
    const [, end] = openDisposerTransaction(() => null);
    const other = document.createElement("div");
    registerDisposer(other, () => ran.push("other"));
    end(false);
    expect(ran).toEqual([]);
    dispose(other);
    expect(ran).toEqual(["other"]);
  });

  it("hands what it kept to the enclosing transaction, which can still roll it back", () => {
    const ran: string[] = [];
    const node = document.createElement("div");
    expect(() =>
      withDisposerRollback(() => {
        const [, end] = openDisposerTransaction(() => registerDisposer(node, () => ran.push("kept")));
        end(true);
        throw new Error("outer");
      }),
    ).toThrow("outer");
    expect(ran).toEqual(["kept"]);
  });
});

describe("ErrorBoundary(): async children's bindings follow their result", () => {
  for (const ends of ["rejects", "resolves"] as const) {
    it(`when the promise ${ends}`, async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const [value] = signal("a");
      const boundary = ErrorBoundary({ fallback: (err) => div(`failed: ${err.message}`) as HTMLElement }, (async () => {
        const el = span(value) as HTMLElement;
        await Promise.resolve();
        if (ends === "rejects") throw new Error("async failure");
        return el;
      }) as never);
      document.body.appendChild(boundary);
      expect(getSubscriberCount(value)).toBe(1);
      for (let i = 0; i < 4; i++) await tick();
      expect(boundary.textContent).toBe(ends === "rejects" ? "failed: async failure" : "a");
      expect(getSubscriberCount(value)).toBe(ends === "rejects" ? 0 : 1);
      dispose(boundary);
      boundary.remove();
      expect(getSubscriberCount(value)).toBe(0);
    });
  }
});

describe("withDisposerRollback(build, kept) and rollBackDisposers()", () => {
  it("keeps a successful build's registrations for a later rollback, newest first, once", () => {
    const ran: string[] = [];
    const a = document.createElement("div");
    const b = document.createElement("div");
    const kept: [Node, () => void][] = [];
    withDisposerRollback(() => {
      registerDisposer(a, () => ran.push("a"));
      registerDisposer(b, () => ran.push("b"));
    }, kept);
    expect(kept).toHaveLength(2);
    rollBackDisposers(kept);
    expect(ran).toEqual(["b", "a"]);
    expect(kept).toHaveLength(0);
    dispose(a);
    dispose(b);
    expect(ran).toEqual(["b", "a"]);
  });

  it("skips what was disposed meanwhile, and drains what a teardown registers", () => {
    const ran: string[] = [];
    const a = document.createElement("div");
    const b = document.createElement("div");
    const late = document.createElement("div");
    const kept: [Node, () => void][] = [];
    withDisposerRollback(() => {
      registerDisposer(a, () => ran.push("a"));
      registerDisposer(b, () => {
        ran.push("b");
        registerDisposer(late, () => ran.push("late"));
      });
    }, kept);
    dispose(a);
    expect(ran).toEqual(["a"]);
    rollBackDisposers(kept);
    expect(ran).toEqual(["a", "b", "late"]);
  });
});
