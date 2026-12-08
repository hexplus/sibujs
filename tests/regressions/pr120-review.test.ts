import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effect } from "../../src/core/signals/effect";
import { mutation } from "../../src/data/mutation";
import { renderRoute } from "../../src/platform/renderRoute";
import {
  createRouter,
  destroyRouter,
  navigate,
  type RouteDef,
  routerPlugin,
  routerReady,
} from "../../src/plugins/router";

// Reviews of PR #120 (adc8d35, b34b2e2, 1a4ecd9, 89b1044): router plugin hooks and mutation().dispose().

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const page = (label: string) => () => {
  const el = document.createElement("div");
  el.textContent = label;
  return el;
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const originalError = console.error;

describe("routerPlugin: method receiver (F01)", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    console.error = vi.fn();
  });
  afterEach(() => {
    console.error = originalError;
    try {
      destroyRouter();
    } catch {}
  });

  it("calls onReady and onError as methods of the plugin", async () => {
    const router = createRouter([
      { path: "/", component: page("Home") },
      { path: "/broken", component: page("Broken") },
    ]);
    await router.whenNavigated();
    router.beforeEach((to, _from, next) => {
      if (to.path === "/broken") throw new Error("boom");
      next();
    });
    const events: string[] = [];
    const plugin = {
      name: "analytics",
      onReady(this: { name: string }) {
        events.push(`ready:${this.name}`);
      },
      onError(this: { name: string }) {
        events.push(`error:${this.name}`);
      },
      onNavigate(this: { name: string }) {
        events.push(`nav:${this.name}`);
      },
    };
    const off = routerPlugin(plugin);
    await navigate("/broken");
    expect(events).toEqual(["ready:analytics", "error:analytics"]);
    expect(console.error).not.toHaveBeenCalled();

    off();
    await navigate("/broken");
    expect(events).toEqual(["ready:analytics", "error:analytics"]);
  });
});

describe("routerPlugin: onReady waits for the initial navigation (F02)", () => {
  afterEach(() => {
    try {
      destroyRouter();
    } catch {}
  });

  it("does not run while the initial guards are pending, and sees the committed route", async () => {
    const gate = deferred<void>();
    let guardEntered = false;
    const router = createRouter(
      [
        { path: "/", component: page("Home") },
        { path: "/target", component: page("Target") },
      ],
      { mode: "memory", url: "/target" },
    );
    router.beforeEach(async (_to, _from, next) => {
      guardEntered = true;
      await gate.promise;
      next();
    });
    await tick();
    expect(guardEntered).toBe(true);
    expect(router.isReady).toBe(true);

    const seen: string[] = [];
    routerPlugin({ name: "late", onReady: () => seen.push(router.currentRoute.path) });
    await tick();
    expect(seen).toEqual([]);

    gate.resolve();
    await tick(10);
    expect(seen).toEqual(["/target"]);
  });

  it("does not announce a router destroyed during its initial guards", async () => {
    const gate = deferred<void>();
    const router = createRouter([{ path: "/", component: page("Home") }], { mode: "memory" });
    router.beforeEach(async (_to, _from, next) => {
      await gate.promise;
      next();
    });
    const onReady = vi.fn();
    routerPlugin({ name: "pending", onReady });
    await tick();
    destroyRouter();
    await tick(10);
    gate.resolve();
    await tick(10);
    expect(onReady).not.toHaveBeenCalled();
  });

  it("does not announce a router replaced before its initial navigation settled", async () => {
    const gate = deferred<void>();
    const first = createRouter([{ path: "/", component: page("Home") }], { mode: "memory" });
    first.beforeEach(async (_to, _from, next) => {
      await gate.promise;
      next();
    });
    const onReady = vi.fn();
    routerPlugin({ name: "replaced", onReady });
    await tick();
    createRouter([{ path: "/", component: page("Home") }], { mode: "memory" });
    gate.resolve();
    await tick(10);
    expect(onReady).not.toHaveBeenCalled();
  });

  it("still runs once for a plugin registered in the same task as createRouter()", async () => {
    createRouter([{ path: "/", component: page("Home") }], { mode: "memory" });
    const onReady = vi.fn();
    routerPlugin({ name: "early", onReady });
    await tick(10);
    expect(onReady).toHaveBeenCalledTimes(1);
  });
});

describe("mutation().dispose() cancels the whole run (F03)", () => {
  it("does not start onMutate when disposed while loading is published", async () => {
    let starts = 0;
    let calls = 0;
    const m = mutation(
      async () => {
        calls++;
        return 1;
      },
      {
        onMutate: () => {
          starts++;
        },
      },
    );
    const stop = effect(() => {
      if (m.loading()) m.dispose();
    });
    const result = await m.mutateAsync(undefined).catch((error: unknown) => error);
    stop();
    expect(starts).toBe(0);
    expect(calls).toBe(0);
    expect((result as Error).name).toBe("AbortError");
    expect(m.isIdle()).toBe(true);
  });

  it("treats a late onMutate rejection after dispose() as a cancellation", async () => {
    const preflight = deferred<void>();
    const reported: string[] = [];
    let calls = 0;
    const m = mutation(
      async () => {
        calls++;
        return 1;
      },
      {
        onMutate: () => preflight.promise,
        onError: (error) => reported.push(error.message),
      },
    );
    const pending = m.mutateAsync(undefined).catch((error: unknown) => error);
    m.dispose();
    preflight.reject(new Error("validation finished late"));
    const result = await pending;
    expect(calls).toBe(0);
    expect((result as Error).name).toBe("AbortError");
    expect(m.isIdle()).toBe(true);
    expect(m.error()).toBeUndefined();
    expect(reported).toEqual([]);
  });

  it("does not run mutationFn when onMutate resolves after dispose()", async () => {
    const preflight = deferred<void>();
    let calls = 0;
    const m = mutation(
      async () => {
        calls++;
        return 1;
      },
      { onMutate: () => preflight.promise },
    );
    const pending = m.mutateAsync(undefined).catch((error: unknown) => error);
    m.dispose();
    preflight.resolve();
    expect(((await pending) as Error).name).toBe("AbortError");
    expect(calls).toBe(0);
  });

  it("discards a result that a signal-ignoring mutationFn delivers after dispose()", async () => {
    const work = deferred<number>();
    const onSuccess = vi.fn();
    const m = mutation(() => work.promise, { onSuccess });
    const pending = m.mutateAsync(undefined).catch((error: unknown) => error);
    await tick();
    m.dispose();
    work.resolve(7);
    expect(((await pending) as Error).name).toBe("AbortError");
    expect(m.data()).toBeUndefined();
    expect(m.isIdle()).toBe(true);
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("restores a previous success and a previous error", async () => {
    let fail = false;
    const m = mutation(async (n: number) => {
      if (fail) throw new Error("bad");
      return n;
    });
    await m.mutateAsync(1);
    const gate = deferred<void>();
    const slow = mutation(async (n: number) => n, { onMutate: () => gate.promise });

    // previous success
    const p1 = m.mutateAsync(2);
    m.dispose();
    await p1.catch(() => {});
    expect(m.isSuccess()).toBe(true);

    // previous error
    fail = true;
    await m.mutateAsync(3).catch(() => {});
    expect(m.error()?.message).toBe("bad");
    fail = false;
    const p2 = m.mutateAsync(4);
    m.dispose();
    await p2.catch(() => {});
    expect(m.error()?.message).toBe("bad");
    expect(m.loading()).toBe(false);

    // idle baseline, reused afterwards
    const p3 = slow.mutateAsync(5).catch((error: unknown) => error);
    slow.dispose();
    gate.resolve();
    expect(((await p3) as Error).name).toBe("AbortError");
    expect(slow.isIdle()).toBe(true);
    const gate2 = deferred<void>();
    const reused = mutation(async (n: number) => n * 2, { onMutate: () => gate2.promise });
    const p4 = reused.mutateAsync(6);
    gate2.resolve();
    expect(await p4).toBe(12);
    expect(reused.isSuccess()).toBe(true);
  });

  it("does not let a disposed run overwrite a newer one", async () => {
    const first = deferred<number>();
    const second = deferred<number>();
    let n = 0;
    const m = mutation(() => (n++ === 0 ? first.promise : second.promise));
    const p1 = m.mutateAsync(undefined).catch((error: unknown) => error);
    await tick();
    m.dispose();
    const p2 = m.mutateAsync(undefined);
    first.reject(new Error("late failure of the disposed run"));
    await p1;
    expect(m.loading()).toBe(true);
    expect(m.error()).toBeUndefined();
    second.resolve(2);
    expect(await p2).toBe(2);
    expect(m.isSuccess()).toBe(true);
  });
});

describe("onReady follows an app navigation that owns the bootstrap (RR02)", () => {
  afterEach(() => {
    try {
      destroyRouter();
    } catch {}
  });

  function guarded() {
    const gate = deferred<boolean>();
    const entered = deferred<void>();
    const router = createRouter(
      [
        { path: "/", component: page("Home") },
        { path: "/target", component: page("Target") },
        { path: "/other", component: page("Other") },
      ],
      { mode: "memory", url: "/" },
    );
    router.beforeEach(async (to, _from, next) => {
      if (to.path === "/target") {
        entered.resolve();
        next(await gate.promise);
        return;
      }
      next();
    });
    return { router, gate, entered };
  }

  it("waits for a navigation started in the creation task, and sees its route", async () => {
    const { router, gate, entered } = guarded();
    const navigation = router.navigate("/target");
    const seen: string[] = [];
    let settled = false;
    void router.whenNavigated().then(() => (settled = true));
    routerPlugin({ name: "bootstrap", onReady: () => seen.push(router.currentRoute.path) });
    await entered.promise;
    await tick(10);
    expect(seen).toEqual([]);
    expect(settled).toBe(false);

    gate.resolve(true);
    expect((await navigation).success).toBe(true);
    await tick();
    expect(seen).toEqual(["/target"]);
    expect(settled).toBe(true);
  });

  it("runs once when that navigation is refused", async () => {
    const { router, gate, entered } = guarded();
    const navigation = router.navigate("/target");
    const seen: string[] = [];
    routerPlugin({ name: "refused", onReady: () => seen.push(router.currentRoute.path) });
    await entered.promise;
    await tick(10);
    expect(seen).toEqual([]);
    gate.resolve(false);
    expect((await navigation).success).toBe(false);
    await tick();
    expect(seen).toEqual(["/"]);
  });

  it("follows a navigation that supersedes the bootstrap owner", async () => {
    const { router, entered } = guarded();
    const first = router.navigate("/target");
    const seen: string[] = [];
    routerPlugin({ name: "superseded", onReady: () => seen.push(router.currentRoute.path) });
    await entered.promise;
    const second = router.navigate("/other");
    expect((await first).success).toBe(false);
    expect((await second).success).toBe(true);
    await tick();
    expect(seen).toEqual(["/other"]);
  });

  it("does not wait for a navigation started after the bootstrap settled", async () => {
    const { router, gate, entered } = guarded();
    await router.navigate("/other");
    const seen: string[] = [];
    routerPlugin({ name: "settled", onReady: () => seen.push(router.currentRoute.path) });
    const later = router.navigate("/target");
    await entered.promise;
    await tick();
    expect(seen).toEqual(["/other"]);
    gate.resolve(true);
    await later;
    expect(seen).toEqual(["/other"]);
  });

  it("does not announce a router destroyed while that navigation is pending", async () => {
    const { router, entered, gate } = guarded();
    void router.navigate("/target");
    const onReady = vi.fn();
    routerPlugin({ name: "destroyed", onReady });
    await entered.promise;
    destroyRouter();
    gate.resolve(true);
    await tick(10);
    expect(onReady).not.toHaveBeenCalled();
  });
});

describe("a disposed run stays cancelled when the mutation is reused (RR01)", () => {
  function reusable() {
    const firstWork = deferred<number>();
    const secondWork = deferred<number>();
    let calls = 0;
    const m = mutation(() => (++calls === 1 ? firstWork.promise : secondWork.promise));
    const outcome = (p: Promise<number>) =>
      p.then(
        (value) => ({ success: true, value }),
        (error: Error) => ({ success: false, name: error.name }),
      );
    return { m, firstWork, secondWork, outcome };
  }

  it("rejects the disposed run that resolves after the newer one", async () => {
    const { m, firstWork, secondWork, outcome } = reusable();
    const first = outcome(m.mutateAsync(undefined));
    m.dispose();
    const second = outcome(m.mutateAsync(undefined));
    secondWork.resolve(2);
    expect(await second).toEqual({ success: true, value: 2 });
    firstWork.resolve(1);
    expect(await first).toEqual({ success: false, name: "AbortError" });
    expect(m.data()).toBe(2);
    expect(m.isSuccess()).toBe(true);
  });

  it("rejects the disposed run that resolves while the newer one runs", async () => {
    const { m, firstWork, secondWork, outcome } = reusable();
    const first = outcome(m.mutateAsync(undefined));
    m.dispose();
    const second = outcome(m.mutateAsync(undefined));
    firstWork.resolve(1);
    expect(await first).toEqual({ success: false, name: "AbortError" });
    expect(m.loading()).toBe(true);
    expect(m.data()).toBeUndefined();
    secondWork.resolve(2);
    expect(await second).toEqual({ success: true, value: 2 });
    expect(m.data()).toBe(2);
  });

  it("rejects the disposed run that fails after the newer one", async () => {
    const { m, firstWork, secondWork, outcome } = reusable();
    const first = outcome(m.mutateAsync(undefined));
    m.dispose();
    const second = outcome(m.mutateAsync(undefined));
    secondWork.resolve(2);
    await second;
    firstWork.reject(new Error("late failure"));
    expect(await first).toEqual({ success: false, name: "AbortError" });
    expect(m.data()).toBe(2);
    expect(m.error()).toBeUndefined();
  });

  it("keeps resolving a superseded run that was not disposed", async () => {
    const { m, firstWork, secondWork, outcome } = reusable();
    const first = outcome(m.mutateAsync(undefined));
    const second = outcome(m.mutateAsync(undefined));
    firstWork.resolve(1);
    expect(await first).toEqual({ success: true, value: 1 });
    secondWork.resolve(2);
    expect(await second).toEqual({ success: true, value: 2 });
    expect(m.data()).toBe(2);
  });
});

describe("the initial outcome follows every startup supersession (V01, V02)", () => {
  const HOST_KEY = Symbol.for("sibujs.prerender.v1");
  const globals = globalThis as { [HOST_KEY]?: unknown };
  afterEach(() => {
    delete globals[HOST_KEY];
    try {
      destroyRouter();
    } catch {}
  });

  const routes = ["/", "/first", "/next"].map((path) => ({ path, component: page(path) }));
  function settledFlag(promise: PromiseLike<unknown>) {
    const flag = { settled: false };
    void Promise.resolve(promise).then(
      () => (flag.settled = true),
      () => (flag.settled = true),
    );
    return flag;
  }

  it("follows a held navigation that supersedes the automatic one", async () => {
    const waits: PromiseLike<unknown>[] = [];
    globals[HOST_KEY] = { route: "/first", wait: (p: PromiseLike<unknown>) => waits.push(p) };
    const firstGate = deferred<void>();
    const nextGate = deferred<void>();
    const firstEntered = deferred<void>();
    const nextEntered = deferred<void>();
    const router = createRouter(routes, { mode: "memory", url: "/first" });
    router.beforeEach(async (to, _from, next) => {
      if (to.path === "/first") {
        firstEntered.resolve();
        await firstGate.promise;
      }
      if (to.path === "/next") {
        nextEntered.resolve();
        await nextGate.promise;
      }
      next();
    });
    const seen: string[] = [];
    routerPlugin({ name: "startup", onReady: () => seen.push(router.currentRoute.path) });
    const navigated = settledFlag(router.whenNavigated());
    const ready = settledFlag(routerReady());

    await firstEntered.promise;
    const replacement = router.navigate("/next");
    await nextEntered.promise;
    await tick(10);
    expect(waits.length).toBeGreaterThan(0);
    const prerender = waits.map(settledFlag);
    await tick();
    expect(seen).toEqual([]);
    expect(navigated.settled).toBe(false);
    expect(ready.settled).toBe(false);
    expect(prerender.some((flag) => !flag.settled)).toBe(true);

    nextGate.resolve();
    expect((await replacement).success).toBe(true);
    await tick(10);
    expect(seen).toEqual(["/next"]);
    expect(navigated.settled).toBe(true);
    expect(ready.settled).toBe(true);
    expect(prerender.every((flag) => flag.settled)).toBe(true);
    firstGate.resolve();
  });

  it("settles when the automatic navigation is refused with no successor", async () => {
    const router = createRouter(routes, { mode: "memory", url: "/first" });
    router.beforeEach((to, _from, next) => next(to.path !== "/first"));
    const seen: string[] = [];
    routerPlugin({ name: "refused", onReady: () => seen.push(router.currentRoute.path) });
    await router.whenNavigated();
    await tick();
    expect(seen).toEqual(["/"]);
  });

  function reentrant(successor: "allow" | "refuse" | "fail") {
    const gate = deferred<void>();
    const entered = deferred<void>();
    const router = createRouter(routes, { mode: "memory" });
    let replacement: Promise<{ success: boolean }> | undefined;
    router.beforeEach(async (to, _from, next) => {
      if (to.path === "/first") {
        replacement = router.navigate("/next");
      }
      if (to.path === "/next") {
        entered.resolve();
        await gate.promise;
        next(successor === "fail" ? new Error("successor failed") : successor === "allow");
        return;
      }
      next();
    });
    return { router, gate, entered, replacement: () => replacement };
  }

  it("follows a navigation a guard starts synchronously during startup", async () => {
    const { router, gate, entered, replacement } = reentrant("allow");
    const first = router.navigate("/first");
    const seen: string[] = [];
    routerPlugin({ name: "reentrant", onReady: () => seen.push(router.currentRoute.path) });
    await entered.promise;
    await tick(10);
    expect(seen).toEqual([]);
    gate.resolve();
    await first;
    expect((await replacement())?.success).toBe(true);
    await tick();
    expect(seen).toEqual(["/next"]);
  });

  it.each(["refuse", "fail"] as const)("settles when that synchronous successor fails (%s)", async (mode) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { router, gate, entered, replacement } = reentrant(mode);
    const first = router.navigate("/first");
    const seen: string[] = [];
    routerPlugin({ name: "reentrant-failure", onReady: () => seen.push(router.currentRoute.path) });
    await entered.promise;
    await tick(10);
    expect(seen).toEqual([]);
    gate.resolve();
    await first;
    expect((await replacement())?.success).toBe(false);
    await tick();
    expect(seen).toEqual(["/"]);
    errors.mockRestore();
  });
});

describe("a server render answers with the navigation that finished the start (S01)", () => {
  afterEach(() => vi.restoreAllMocks());

  // A `beforeEnter` that starts a navigation to `target` and lets its own one continue.
  const startThen = (target: string) => () => {
    void navigate(target);
    return true;
  };
  // `/first` hands the start over to `target` from its `beforeEnter`.
  function handOver(target: string, extra: RouteDef[]): RouteDef[] {
    return [
      { path: "/first", component: page("First"), beforeEnter: startThen(target) },
      { path: "/landing", component: page("Landing"), render: "client" },
      ...extra,
    ];
  }

  it("answers 200 with the route of a successor that commits", async () => {
    const result = await renderRoute(
      handOver("/next", [{ path: "/next", component: page("Next"), render: "client" }]),
      "/first",
    );
    expect(result.status).toBe(200);
    expect(result.failure).toBeNull();
    expect(result.route?.path).toBe("/next");
  });

  it("renders the successor's component", async () => {
    const result = await renderRoute(handOver("/next", [{ path: "/next", component: page("Next page") }]), "/first");
    expect(result.status).toBe(200);
    expect(result.html).toContain("Next page");
    expect(result.html).not.toContain("First");
  });

  it("answers the configured refusal status for a refused successor", async () => {
    const routes = handOver("/next", [{ path: "/next", component: page("Next"), beforeEnter: () => false }]);
    const refused = await renderRoute(routes, "/first");
    expect([refused.status, refused.failure]).toEqual([403, "guard"]);
    const custom = await renderRoute(routes, "/first", { rejectStatus: 401 });
    expect([custom.status, custom.failure]).toEqual([401, "guard"]);
  });

  it("answers the successor's guard redirect, under a router base too", async () => {
    const routes = handOver("/next", [{ path: "/next", component: page("Next"), beforeEnter: () => "/landing" }]);
    const plain = await renderRoute(routes, "/first");
    expect([plain.status, plain.location, plain.redirectBy, plain.failure]).toEqual([302, "/landing", "guard", null]);
    const based = await renderRoute(routes, "/app/first", { router: { base: "/app" } });
    expect([based.status, based.location, based.redirectBy]).toEqual([302, "/app/landing", "guard"]);
  });

  it("answers the first hop of the successor's route redirect", async () => {
    const routes = handOver("/moved", [
      { path: "/moved", redirect: "/also-moved", status: 301 },
      { path: "/also-moved", redirect: "/landing", status: 308 },
    ]);
    const result = await renderRoute(routes, "/first");
    expect([result.status, result.location, result.redirectBy]).toEqual([301, "/landing", "route"]);
  });

  it("answers a successor's genuine fault as an error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const routes = handOver("/next", [
      {
        path: "/next",
        component: page("Next"),
        beforeEnter: () => {
          throw new Error("guard crashed");
        },
      },
    ]);
    const result = await renderRoute(routes, "/first");
    expect([result.status, result.failure]).toEqual([500, "error"]);
  });

  it("answers with the last of several successors", async () => {
    const routes = handOver("/second", [
      { path: "/second", component: page("Second"), beforeEnter: startThen("/next") },
      { path: "/next", component: page("Next"), render: "client" },
    ]);
    const result = await renderRoute(routes, "/first");
    expect([result.status, result.failure, result.route?.path]).toEqual([200, null, "/next"]);
  });

  it("keeps a plain guard redirect without a successor", async () => {
    const result = await renderRoute(
      [
        { path: "/first", component: page("First"), beforeEnter: () => "/landing" },
        { path: "/landing", component: page("Landing"), render: "client" },
      ],
      "/first",
    );
    expect([result.status, result.location, result.redirectBy]).toEqual([302, "/landing", "guard"]);
  });

  it("does not let a later navigation change the initial outcome", async () => {
    const router = createRouter(
      [
        { path: "/", component: page("Home") },
        { path: "/old", redirect: "/", status: 301 },
        { path: "/locked", component: page("Locked"), beforeEnter: () => false },
      ],
      { mode: "memory", url: "/old" },
    );
    await router.whenNavigated();
    const before = { ...router.initialOutcome };
    expect([before.result?.success, before.redirectStatus, before.redirectBy]).toEqual([true, 301, "route"]);
    await router.navigate("/locked");
    expect(router.initialOutcome).toEqual(before);
    destroyRouter();
  });
});
