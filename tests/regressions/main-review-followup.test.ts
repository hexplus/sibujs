// Found by reviewing the fixes for the main review, and the code next to them.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clipboard } from "../../src/browser/clipboard";
import { resize } from "../../src/browser/resize";
import { title } from "../../src/browser/title";
import { dispose } from "../../src/core/rendering/dispose";
import { div, span } from "../../src/core/rendering/html";
import { effect } from "../../src/core/signals/effect";
import { signal } from "../../src/core/signals/signal";
import { store } from "../../src/core/signals/store";
import { infiniteQuery } from "../../src/data/infiniteQuery";
import { mutation } from "../../src/data/mutation";
import { __resetQueryCache, query } from "../../src/data/query";
import { resource } from "../../src/data/resource";
import { getSubscriberCount } from "../../src/devtools/introspect";
import { optimisticList } from "../../src/patterns/optimistic";
import { persisted } from "../../src/patterns/persist";
import { timeline } from "../../src/patterns/timeTravel";
import { Head } from "../../src/platform/head";
import { createISR } from "../../src/platform/incrementalRegeneration";
import { createTestHarness } from "../../src/plugins/ecosystem";
import {
  createRouter,
  destroyRouter,
  KeepAliveRoute,
  navigate,
  Outlet,
  Route,
  type RouteDef,
  Suspense,
} from "../../src/plugins/router";
import { createCypressAdapter, createJestAdapter, createUniversalAdapter } from "../../src/testing/adapters";
import { testComponent } from "../../src/testing/e2e";
import { render, unmountAll } from "../../src/testing/index";
import { waitForSignal } from "../../src/testing/queries";
import { snapshotComponent } from "../../src/testing/snapshot";

const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => {
  for (let i = 0; i < 6; i++) await tick();
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("clipboard(): a newer copy that fails", () => {
  it("does not leave `copied` true", async () => {
    vi.useFakeTimers();
    let fail = false;
    vi.stubGlobal("navigator", {
      clipboard: {
        writeText: async () => {
          if (fail) throw new Error("denied");
        },
      },
    });
    const c = clipboard();
    const stop = effect(() => {
      if (c.copied() && !fail) {
        fail = true;
        c.copy("b").catch(() => {});
      }
    });
    await c.copy("a");
    expect(c.copied()).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(c.copied()).toBe(false);
    stop();
    c.dispose();
  });
});

describe("refetch() replaced by one a reader started", () => {
  afterEach(() => __resetQueryCache());

  it("query(): waits for the request that replaced it", async () => {
    let n = 0;
    const q = query("main-review-f1", async () => {
      await tick();
      return ++n;
    });
    await vi.waitFor(() => expect(q.data()).toBe(1));
    let once = true;
    const stop = effect(() => {
      if (q.fetching() && once) {
        once = false;
        void q.refetch();
      }
    });
    await q.refetch();
    expect(q.data()).toBe(2);
    expect(q.fetching()).toBe(false);
    stop();
    q.dispose();
  });

  for (const from of ["loading", "abort listener"] as const) {
    it(`resource(): waits for the fetch that replaced it (${from})`, async () => {
      let n = 0;
      let again = false;
      const r = resource(
        async ({ signal: s }: { signal: AbortSignal }) => {
          const mine = ++n;
          if (from === "abort listener" && mine === 1) s.addEventListener("abort", () => void r.refetch());
          await tick();
          return mine;
        },
        { immediate: false },
      );
      const stop = effect(() => {
        if (from === "loading" && r.loading() && !again) {
          again = true;
          void r.refetch();
        }
      });
      if (from === "abort listener") void r.refetch();
      await r.refetch();
      expect(r.data()).toBe(from === "loading" ? 1 : 2);
      expect(r.loading()).toBe(false);
      stop();
      r.dispose();
    });
  }

  it("resource(): resolves when a reader aborts or disposes it", async () => {
    for (const act of ["abort", "dispose"] as const) {
      const r = resource(() => new Promise<number>(() => {}), { immediate: false });
      const stop = effect(() => {
        if (r.loading()) r[act]();
      });
      await r.refetch();
      stop();
      r.dispose();
    }
  });
});

describe("persisted(): a value that goes back to the other tab's", () => {
  it("is stored", () => {
    localStorage.setItem("main-review-f2", "1");
    const [value, setValue] = persisted("main-review-f2", 0);
    let changes = 0;
    const stops = [
      effect(() => {
        if (value() === 5 && changes++ === 0) setValue(6);
      }),
      effect(() => {
        if (value() === 6) setValue(5);
      }),
    ];
    window.dispatchEvent(
      new StorageEvent("storage", { key: "main-review-f2", newValue: "5", storageArea: localStorage }),
    );
    expect(value()).toBe(5);
    expect(localStorage.getItem("main-review-f2")).toBe("5");
    for (const stop of stops) stop();
    setValue.dispose();
    localStorage.removeItem("main-review-f2");
  });
});

describe("store(): freezing", () => {
  it("is refused before anything changes", () => {
    const [state, actions] = store({ a: 1 });
    expect(() => Object.freeze(state)).toThrow(/Direct mutation/);
    expect(() => Object.seal(state)).toThrow(/Direct mutation/);
    expect(Object.isExtensible(state)).toBe(true);
    actions.setState({ a: 2 });
    expect({ ...state }).toEqual({ a: 2 });
    expect(state).toEqual({ a: 2 });
  });
});

describe("an abort listener that starts new work", () => {
  it("is not reset by the mutation().reset() that woke it", async () => {
    const signals: AbortSignal[] = [];
    const m = mutation((name: string, s?: AbortSignal) => {
      signals.push(s as AbortSignal);
      if (name === "a") s?.addEventListener("abort", () => m.mutate("b"));
      return new Promise<string>(() => {});
    });
    m.mutate("a");
    m.reset();
    await tick();
    expect(signals).toHaveLength(2);
    expect(m.loading()).toBe(true);
    expect(m.isIdle()).toBe(false);
    m.reset();
    expect(signals[1].aborted).toBe(true);
    expect(m.loading()).toBe(false);
  });

  it("is not cleared by the infiniteQuery() key change that woke it", async () => {
    const [key, setKey] = signal("a");
    const [on, setOn] = signal(true);
    let calls = 0;
    const q = infiniteQuery(
      key,
      ({ signal: s }) => {
        if (++calls === 1) s.addEventListener("abort", () => void q.refetch());
        return new Promise<number>(() => {});
      },
      { initialPageParam: 0, getNextPageParam: () => undefined, enabled: on },
    );
    setOn(false);
    setKey("b");
    await tick();
    expect(calls).toBe(2);
    expect(q.fetching()).toBe(true);
    q.dispose();
  });
});

describe("calls that must not subscribe the effect they are made in", () => {
  it("optimisticList(): actions, predicates and patches", async () => {
    const [other, setOther] = signal(0);
    const calls: Record<string, (l: ReturnType<typeof optimisticList<{ n: number }>>) => unknown> = {
      add: (l) => l.add({ n: 1 }, async () => ({ n: other() })),
      removeAction: (l) =>
        l.remove(
          () => false,
          async () => void other(),
        ),
      removePredicate: (l) =>
        l.remove(
          () => other() < 0,
          async () => {},
        ),
      updateAction: (l) =>
        l.update(
          () => true,
          {},
          async () => ({ n: other() }),
        ),
      updatePredicate: (l) =>
        l.update(
          () => other() < 0,
          {},
          async () => ({ n: 1 }),
        ),
    };
    for (const [name, call] of Object.entries(calls)) {
      const list = optimisticList([{ n: 0 }]);
      let runs = 0;
      const stop = effect(() => {
        // Bounded, so that a subscribed effect fails here instead of looping.
        if (runs++ < 5) void call(list);
      });
      setOther((n) => n + 1);
      expect(runs, name).toBe(1);
      stop();
      await tick();
    }
  });

  it("timeline(): the updater", () => {
    const [other, setOther] = signal(1);
    const t = timeline(0);
    let runs = 0;
    const stop = effect(() => {
      runs++;
      t.set((n) => n + other());
    });
    setOther(2);
    expect(runs).toBe(1);
    expect(t.value()).toBe(1);
    stop();
  });
});

describe("a getter that disposes its own helper", () => {
  it("resize() observes nothing", () => {
    const observe = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe = observe;
        disconnect() {}
      },
    );
    const [on, setOn] = signal(false);
    const r = resize(() => {
      if (!on()) return null;
      r.dispose();
      return document.createElement("div");
    });
    setOn(true);
    expect(observe).not.toHaveBeenCalled();
  });

  it("title() and Head() give the title back", () => {
    document.title = "before";
    const [on, setOn] = signal(false);
    const stop = title(() => {
      if (on()) stop();
      return on() ? "leaked" : "mine";
    });
    expect(document.title).toBe("mine");
    setOn(true);
    expect(document.title).toBe("before");

    setOn(false);
    const head = Head({
      title: () => {
        if (on()) dispose(head);
        return on() ? "leaked" : "mine";
      },
    });
    document.body.appendChild(head);
    expect(document.title).toBe("mine");
    setOn(true);
    expect(document.title).toBe("before");
    head.remove();
  });

  it("Head() publishes no meta entry", () => {
    const [on, setOn] = signal(false);
    const head = Head({
      meta: [
        {
          name: "main-review-2",
          content: () => {
            if (on()) dispose(head);
            return on() ? "leaked" : "mine";
          },
        },
      ],
    });
    document.body.appendChild(head);
    setOn(true);
    expect(document.head.querySelector('meta[name="main-review-2"]')).toBeNull();
    head.remove();
  });
});

describe("waitForSignal(): a predicate that throws", () => {
  it("rejects and leaves no timer", async () => {
    vi.useFakeTimers();
    const promise = waitForSignal(
      () => 1,
      () => {
        throw new Error("predicate");
      },
    );
    await expect(promise).rejects.toThrow("predicate");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("createISR(): disposed by a reader", () => {
  it("arms no timer", async () => {
    vi.useFakeTimers();
    const isr = createISR({ revalidateAfter: 1000, fetcher: async () => 1 });
    const stop = effect(() => {
      if (isr.data() === 1) isr.dispose();
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(isr.data()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });
});

describe("a component that throws gives back its bindings", () => {
  const [value] = signal("a");
  const broken = (): HTMLElement => {
    span(value);
    throw new Error("broken");
  };
  const ok = () => div(value) as HTMLElement;
  let host: HTMLElement;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    host = document.createElement("div");
    document.body.appendChild(host);
  });
  afterEach(() => {
    dispose(host);
    host.remove();
    destroyRouter();
    unmountAll();
    expect(getSubscriberCount(value)).toBe(0);
  });

  const routes: RouteDef[] = [
    { path: "/", component: () => div("home") as HTMLElement },
    { path: "/broken", component: broken },
    {
      path: "/parent",
      component: () => div(Outlet()) as HTMLElement,
      children: [{ path: "child", component: broken }],
    },
    { path: "/ok", component: ok },
  ];

  for (const [name, make, path] of [
    ["Route", () => Route(), "/broken"],
    ["KeepAliveRoute", () => KeepAliveRoute(), "/broken"],
    ["Outlet", () => Route(), "/parent/child"],
  ] as const) {
    it(name, async () => {
      createRouter(routes);
      host.appendChild(make());
      await settle();
      await navigate(path);
      await settle();
      expect(getSubscriberCount(value)).toBe(0);
      // A page that works still binds, and shows.
      await navigate("/ok");
      await settle();
      expect(host.textContent).toContain("a");
      expect(getSubscriberCount(value)).toBe(1);
    });
  }

  it("the router's Suspense content and fallback", async () => {
    host.appendChild(Suspense({ nodes: broken }));
    await settle();
    expect(getSubscriberCount(value)).toBe(0);
    host.appendChild(Suspense({ nodes: () => new Promise(() => {}), fallback: broken }));
    await settle();
    expect(getSubscriberCount(value)).toBe(0);
  });

  it("the testing helpers", () => {
    const harness = createTestHarness();
    harness.setup();
    const calls = [
      () => render(broken),
      () => createJestAdapter().render(broken),
      () => createUniversalAdapter().render(broken),
      () => createCypressAdapter().mount(broken),
      () => testComponent(broken),
      () => snapshotComponent(broken),
      () => harness.render(broken),
    ];
    for (const call of calls) {
      expect(call).toThrow("broken");
      expect(getSubscriberCount(value)).toBe(0);
    }
    harness.teardown();
  });
});
