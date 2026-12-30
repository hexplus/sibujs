/**
 * RM-002 — stale `hydrateRouter()` bootstrap must lose commit permission
 * permanently once superseded, even if the browser returns to the same URL.
 *
 * A URL-equality guard cannot express this: `/b` generation 10 and `/b`
 * generation 12 are the same string but different navigation generations. These
 * tests assert **ownership**, not URL — a stale bootstrap that replaces the
 * newer instance's DOM would destroy its signals, effects, listeners and
 * lifecycle even though `location`, `route()` and `textContent` all still look
 * correct.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispose } from "../src/core/rendering/dispose";
import { onCleanup } from "../src/core/rendering/lifecycle";
import { lifecycleScope } from "../src/core/signals/lifecycleScope";
import { signal } from "../src/core/signals/signal";
import {
  __getNavigationEpoch,
  addRoute,
  beforeEach as beforeEachGuard,
  beforeResolve,
  createRouter,
  destroyRouter,
  navigate,
  Route,
  route,
  setRoutes,
} from "../src/plugins/router";
import { hydrateRouter } from "../src/plugins/routerSSR";

const SSR_ROUTE_STATE_KEY = "__SIBU_ROUTE_STATE__";

/**
 * Navigations settle on microtasks; hydrateRouter's dynamic import needs a
 * macrotask. Draining microtasks only therefore observes the state *while the
 * bootstrap is still pending* — which is exactly the race window under test.
 */
const drainMicrotasks = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

/** hydrateRouter loads `platform/ssr` via dynamic import — settles on a macrotask. */
const settle = async () => {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 0));
    for (let j = 0; j < 8; j++) await Promise.resolve();
  }
};

let instanceCounter = 0;
const cleanupsByInstance = new Map<number, number>();

/** A route component with an observable instance identity and cleanup count. */
function trackedPage(name: string) {
  return () => {
    const id = ++instanceCounter;
    cleanupsByInstance.set(id, 0);
    const el = document.createElement("div");
    el.className = "page";
    el.setAttribute("data-page", name);
    el.setAttribute("data-instance", String(id));
    el.textContent = `page:${name}`;
    onCleanup(() => {
      cleanupsByInstance.set(id, (cleanupsByInstance.get(id) ?? 0) + 1);
    }, el);
    return el;
  };
}

const ROUTES = [
  { path: "/a", component: trackedPage("a") },
  { path: "/b", component: trackedPage("b") },
  { path: "/c", component: trackedPage("c") },
  { path: "/d", component: trackedPage("d") },
  { path: "/search", component: trackedPage("search") },
];

function serverRendered(serverPath: string, browserUrl: string) {
  const container = document.createElement("div");
  container.id = "app";
  // Distinct class: `.page` must match ONLY real route components, otherwise
  // querySelector(".page") returns the inert server node and the assertions
  // silently measure the wrong element.
  container.innerHTML = `<div class="server-markup">server</div>`;
  document.body.appendChild(container);

  (window as unknown as Record<string, unknown>)[SSR_ROUTE_STATE_KEY] = {
    path: serverPath,
    params: {},
    query: {},
    hash: "",
    meta: {},
  };
  window.history.replaceState({}, "", browserUrl);
  return container;
}

const domInstance = (c: HTMLElement) => c.querySelector(".page")?.getAttribute("data-instance") ?? null;
const domPage = (c: HTMLElement) => c.querySelector(".page")?.getAttribute("data-page") ?? null;

describe("bootstrap ownership: generation-based supersession", () => {
  let container: HTMLElement;

  beforeEach(() => {
    instanceCounter = 0;
    cleanupsByInstance.clear();
    window.history.replaceState({}, "", "/");
  });

  afterEach(() => {
    destroyRouter();
    container?.remove();
    (window as unknown as Record<string, unknown>)[SSR_ROUTE_STATE_KEY] = undefined;
    vi.restoreAllMocks();
  });

  it("Case A — a bootstrap with no competing navigation hydrates normally", async () => {
    container = serverRendered("/a", "/b");

    hydrateRouter(ROUTES, { container });
    await settle();

    expect(route().path).toBe("/b");
    expect(window.location.pathname).toBe("/b");
    expect(domPage(container)).toBe("b");
    // The bootstrap really did take ownership — server markup is gone.
    expect(domInstance(container)).not.toBeNull();
  });

  it("shows the page a guard leads to, not the one of the address it refused", async () => {
    const guarded = [{ path: "/b", component: trackedPage("b"), beforeEnter: () => "/a" }, ROUTES[0]];
    container = serverRendered("/b", "/b");
    hydrateRouter(guarded, { container });
    await settle();
    expect([route().path, window.location.pathname, domPage(container)]).toEqual(["/a", "/a", "a"]);
  });

  it("waits for a guard, and shows the page it leads to or none", async () => {
    for (const [answer, shown] of [
      ["/a", "a"],
      [true, "b"],
      [false, null],
    ] as const) {
      let reply = () => {};
      const later = () => new Promise<typeof answer>((resolve) => (reply = () => resolve(answer)));
      const guarded = [{ path: "/b", component: trackedPage("b"), beforeEnter: later }, ROUTES[0]];
      container = serverRendered("/b", "/b");
      hydrateRouter(guarded, { container });
      await settle();
      // The server's, until the guard has answered.
      expect(container.textContent).toBe("server");
      reply();
      await settle();
      expect(domPage(container)).toBe(shown);
      expect(container.textContent).toBe(shown ? `page:${shown}` : "");
      destroyRouter();
      container.remove();
    }
  });

  it("shows the page a guard leads to with a navigation of its own", async () => {
    const leave = () => {
      void navigate("/a");
      return false;
    };
    container = serverRendered("/b", "/b");
    hydrateRouter([{ path: "/b", component: trackedPage("b"), beforeEnter: leave }, ROUTES[0]], { container });
    await settle();
    expect([route().path, domPage(container), container.textContent]).toEqual(["/a", "a", "page:a"]);
  });

  it("leaves a container that an outlet has been put into, after any navigation", async () => {
    container = serverRendered("/a", "/b");
    hydrateRouter(ROUTES, { container });
    const outlet = container.appendChild(Route());
    await navigate("/c");
    await navigate("/b");
    await settle();
    expect(container.contains(outlet)).toBe(true);
    expect(container.querySelector(".server-markup")).not.toBeNull();
  });

  it("renders into one that has something new in it, without a navigation", async () => {
    container = serverRendered("/b", "/b");
    hydrateRouter(ROUTES, { container });
    container.appendChild(document.createElement("hr"));
    await settle();
    expect(container.innerHTML).toContain("page:b");
    expect(container.children).toHaveLength(1);
  });

  it("leaves the container to the router that took its place", async () => {
    container = serverRendered("/b", "/b");
    hydrateRouter(ROUTES, { container });
    createRouter(ROUTES as never);
    await settle();
    expect(container.textContent).toBe("server");
  });

  it("leaves the server's markup when a guard fails, and tells", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const offline = new Error("offline");
    const failing = async () => {
      throw offline;
    };
    container = serverRendered("/b", "/b");
    hydrateRouter([{ path: "/b", component: trackedPage("b"), beforeEnter: failing }], { container });
    await settle();
    expect(container.textContent).toBe("server");
    expect(error.mock.calls.flat()).toContain(offline);
  });

  it("shows the page of an address with several slashes", async () => {
    container = serverRendered("/docs/intro", "/docs//intro");
    hydrateRouter([{ path: "/docs/intro", component: trackedPage("intro") }], { container });
    await settle();
    expect(domPage(container)).toBe("intro");
  });

  it("shows a page whose route a guard has added, and one that is lazy", async () => {
    for (const extra of [
      { path: "/late", component: trackedPage("late") },
      { path: "/late", lazy: async () => ({ default: trackedPage("late") }) },
    ]) {
      container = serverRendered("/late", "/late");
      hydrateRouter(ROUTES, { container });
      let added = false;
      beforeEachGuard((_to, _from, next) => {
        if (!added) addRoute(extra as never);
        added = true;
        next();
      });
      await settle();
      await settle();
      expect([route().path, domPage(container)]).toEqual(["/late", "late"]);
      destroyRouter();
      container.remove();
    }
  });

  it.each(["never arrives", "arrives", "fails"])(
    "shows the page of a navigation that is made while the first one is imported, which then %s",
    async (then) => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      let load = (_module: { default: () => Element }) => {};
      let fail = (_error: Error) => {};
      const late = {
        path: "/late",
        lazy: () =>
          new Promise<{ default: () => Element }>((resolve, reject) => {
            load = resolve;
            fail = reject;
          }),
      };
      container = serverRendered("/late", "/late");
      hydrateRouter([...ROUTES, late], { container });
      await settle();
      expect(container.textContent).toBe("server");
      if (then === "fails") {
        // In one go: the import fails before the page of the navigation is looked at.
        const gone = navigate("/a");
        fail(new Error("offline"));
        await gone;
      } else await navigate("/a");
      if (then === "arrives") load({ default: trackedPage("late") });
      await settle();
      expect([route().path, domPage(container)]).toEqual(["/a", "a"]);
      expect(error).not.toHaveBeenCalled();
      error.mockRestore();
    },
  );

  it("leaves a container that an outlet has been put into while the page is imported", async () => {
    let load = (_module: { default: () => Element }) => {};
    const late = { path: "/late", lazy: () => new Promise<{ default: () => Element }>((resolve) => (load = resolve)) };
    container = serverRendered("/late", "/late");
    hydrateRouter([...ROUTES, late], { container });
    await settle();
    const outlet = Route();
    container.replaceChildren(outlet);
    await navigate("/a");
    load({ default: trackedPage("late") });
    await settle();
    expect([route().path, domPage(container)]).toEqual(["/a", "a"]);
    expect(container.contains(outlet)).toBe(true);
  });

  it("reports an import that fails, unless its page has been left by then", async () => {
    let reported = 0;
    // How long before the navigation the import fails.
    for (let turns = 0; turns < 40; turns++) {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      let fail = (_error: Error) => {};
      const late = {
        path: "/late",
        lazy: () => new Promise<{ default: () => Element }>((_resolve, reject) => (fail = reject)),
      };
      container = serverRendered("/late", "/late");
      hydrateRouter([...ROUTES, late], { container });
      await settle();
      fail(new Error("offline"));
      for (let i = 0; i < turns; i++) await Promise.resolve();
      await navigate("/a");
      await settle();
      const reports = error.mock.calls.length;
      expect([reports, container.textContent]).toEqual(reports ? [1, "server"] : [0, "page:a"]);
      reported += reports;
      error.mockRestore();
      destroyRouter();
      container.remove();
    }
    expect(reported).toBeGreaterThan(0);
    expect(reported).toBeLessThan(40);
  });

  it("shows the page of a route that is added below the first one while that is imported", async () => {
    const late = { path: "/late", lazy: () => new Promise<{ default: () => Element }>(() => {}) };
    container = serverRendered("/late", "/late");
    hydrateRouter([...ROUTES, late], { container });
    await settle();
    addRoute({ path: "", component: trackedPage("index") as never }, "/late");
    await settle();
    expect([route().matched.length, domPage(container)]).toEqual([2, "index"]);
  });

  it("leaves the container alone when the router is destroyed while the page is imported", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const left = new Set<string | null>();
    // How long after the import has arrived.
    for (let turns = 0; turns < 40; turns++) {
      let load = (_module: { default: () => Element }) => {};
      const module = new Promise<{ default: () => Element }>((resolve) => (load = resolve));
      container = serverRendered("/late", "/late");
      hydrateRouter([...ROUTES, { path: "/late", lazy: () => module }], { container });
      await settle();
      load({ default: trackedPage("late") });
      for (let i = 0; i < turns; i++) await Promise.resolve();
      const shown = container.textContent;
      destroyRouter();
      await settle();
      expect(container.textContent).toBe(shown);
      left.add(shown);
      container.remove();
    }
    expect([...left]).toEqual(["server", "page:late"]);
    expect(error).not.toHaveBeenCalled();
  });

  it.each([
    ["an element", (made: () => Element) => made()],
    ["a module", (made: () => Element) => ({ default: made })],
    ["a component", (made: () => Element) => made],
  ])("waits for an async component that comes to %s", async (_name, result) => {
    let arrive = () => {};
    const component = () => new Promise((resolve) => (arrive = () => resolve(result(trackedPage("late")))));
    container = serverRendered("/late", "/late");
    hydrateRouter([...ROUTES, { path: "/late", component }] as never, { container });
    await settle();
    expect(container.textContent).toBe("server");
    arrive();
    await settle();
    expect([container.textContent, container.children.length]).toEqual(["page:late", 1]);
    expect(cleanupsByInstance.get(1)).toBe(0);
    container.replaceChildren();
  });

  it.each(["arrives", "fails", "never comes"])(
    "leaves an async component for the next page, and then it %s",
    async (then) => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      let arrive = (_page: Element) => {};
      let fail = (_error: Error) => {};
      const component = () =>
        new Promise((resolve, reject) => {
          arrive = resolve;
          fail = reject;
        });
      container = serverRendered("/late", "/late");
      hydrateRouter([...ROUTES, { path: "/late", component }] as never, { container });
      await settle();
      await navigate("/a");
      await settle();
      expect(domPage(container)).toBe("a");
      const owner = domInstance(container);
      if (then === "arrives") arrive(trackedPage("late")());
      if (then === "fails") fail(new Error("offline"));
      await settle();
      expect([domPage(container), domInstance(container)]).toEqual(["a", owner]);
      if (then === "arrives") expect(cleanupsByInstance.get(instanceCounter)).toBe(1);
      expect(error).not.toHaveBeenCalled();
    },
  );

  it.each(["async", "sync", "module"])("ends what a page has started with the page (%s)", async (kind) => {
    const [n, setN] = signal(0);
    let runs = 0;
    const element = () => {
      const scope = lifecycleScope();
      scope.effect(() => {
        n();
        runs++;
      });
      return trackedPage("p")();
    };
    const component = {
      async: async () => element(),
      sync: element,
      module: async () => ({ default: element }),
    }[kind];
    container = serverRendered("/p", "/p");
    hydrateRouter([...ROUTES, { path: "/p", component }] as never, { container });
    await settle();
    expect(domPage(container)).toBe("p");
    setN(1);
    expect(runs).toBe(2);
    dispose(container);
    setN(2);
    expect(runs).toBe(2);
  });

  it.each(["is left", "fails"])("ends what an async page has started when it %s", async (how) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const [n, setN] = signal(0);
    let runs = 0;
    let fail = (_error: Error) => {};
    const component = () => {
      lifecycleScope().effect(() => {
        n();
        runs++;
      });
      return new Promise((_resolve, reject) => (fail = reject));
    };
    container = serverRendered("/p", "/p");
    hydrateRouter([...ROUTES, { path: "/p", component }] as never, { container });
    await settle();
    if (how === "fails") fail(new Error("offline"));
    else await navigate("/a");
    await settle();
    setN(1);
    expect([runs, error.mock.calls.length]).toEqual([1, how === "fails" ? 1 : 0]);
  });

  it("keeps the server's markup when an async component fails, or comes to no element", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const component of [async () => 7, async () => Promise.reject(new Error("offline"))]) {
      container = serverRendered("/late", "/late");
      hydrateRouter([...ROUTES, { path: "/late", component }] as never, { container });
      await settle();
      expect(container.textContent).toBe("server");
      expect(error).toHaveBeenCalledTimes(1);
      error.mockClear();
      destroyRouter();
      container.remove();
    }
  });

  it("does not build the page of a module that comes when the reader has gone on", async () => {
    for (const leave of ["navigates", "destroys"]) {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const built = vi.fn(trackedPage("late"));
      let arrive = () => {};
      const component = () => new Promise((resolve) => (arrive = () => resolve({ default: built })));
      container = serverRendered("/late", "/late");
      hydrateRouter([...ROUTES, { path: "/late", component }] as never, { container });
      await settle();
      if (leave === "navigates") await navigate("/a");
      else destroyRouter();
      arrive();
      await settle();
      expect(built).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(container.textContent).toBe(leave === "navigates" ? "page:a" : "server");
      destroyRouter();
      container.remove();
    }
  });

  it.each([1, 3])("shows a lazy page when the routes are set again (%i times) while it is imported", async (times) => {
    const loads: (() => void)[] = [];
    const late = {
      path: "/late",
      lazy: () =>
        new Promise<{ default: () => Element }>((resolve) =>
          loads.push(() => resolve({ default: trackedPage("late") })),
        ),
    };
    container = serverRendered("/late", "/late");
    hydrateRouter([...ROUTES, late], { container });
    await settle();
    for (let i = 0; i < times; i++) {
      setRoutes([...ROUTES, late] as never);
      await settle();
    }
    for (const load of loads) load();
    await settle();
    expect(domPage(container)).toBe("late");
  });

  it("clears the container after a guard has failed, when the reader is at an address that has no page", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const beforeEnter = () => {
      throw new Error("offline");
    };
    container = serverRendered("/late", "/late");
    hydrateRouter([...ROUTES, { path: "/late", component: trackedPage("late"), beforeEnter }], { container });
    // Before the module that hydrates is there.
    await drainMicrotasks();
    await navigate("/nowhere");
    await settle();
    expect([route().path, container.childNodes.length]).toEqual(["/nowhere", 0]);
    expect(error.mock.calls.flat().join(" ")).not.toContain("failed to hydrate");
  });

  it("clears the container when the page is left for an address that has none", async () => {
    const late = { path: "/late", lazy: () => new Promise<{ default: () => Element }>(() => {}) };
    container = serverRendered("/late", "/late");
    hydrateRouter([...ROUTES, late], { container });
    await settle();
    await navigate("/nowhere");
    await settle();
    expect(container.childNodes).toHaveLength(0);
  });

  it("shows the page that the guard of a route added meanwhile leads to", async () => {
    container = serverRendered("/b", "/b");
    hydrateRouter(ROUTES, { container });
    while (route().matched.length === 0) await Promise.resolve();
    expect(container.textContent).toBe("server");
    addRoute({ path: "", component: trackedPage("index") as never, beforeEnter: () => "/a" }, "/b");
    await settle();
    expect([route().path, window.location.pathname, domPage(container)]).toEqual(["/a", "/a", "a"]);
  });

  it("Case B — a simple supersession leaves the newer route the owner", async () => {
    container = serverRendered("/a", "/b");

    hydrateRouter(ROUTES, { container });
    // Navigate away before the bootstrap chunk resolves.
    const nav = navigate("/c");
    container.appendChild(Route());
    await nav;
    await settle();

    expect(route().path).toBe("/c");
    // The stale /b bootstrap must not have committed.
    expect(domPage(container)).not.toBe("b");
  });

  it("Case C — ABA: /b → /c → /b, the NEW /b instance keeps ownership", async () => {
    container = serverRendered("/a", "/b");

    hydrateRouter(ROUTES, { container });
    // Outlet so navigations actually render into the container.
    container.appendChild(Route());

    // Supersede, then return to the very same URL the bootstrap targeted.
    await navigate("/c");
    await navigate("/b");
    // Still mid-race: the bootstrap import has not resolved yet.
    await drainMicrotasks();

    const ownerInstance = domInstance(container);
    expect(ownerInstance).not.toBeNull();
    expect(domPage(container)).toBe("b");
    const ownerId = Number(ownerInstance);

    // Now release the long-superseded bootstrap.
    await settle();
    await settle();

    // INVARIANT: the instance created by the NEW /b navigation still owns the
    // DOM. A URL-equality guard would have let the old bootstrap back in here,
    // since both generations are "/b".
    expect(domInstance(container)).toBe(String(ownerId));
    // And its lifecycle was never torn down by a stale replacement.
    expect(cleanupsByInstance.get(ownerId)).toBe(0);
  });

  it("Case D — multiple ABA transitions: /b → /c → /b → /d → /b", async () => {
    container = serverRendered("/a", "/b");

    hydrateRouter(ROUTES, { container });
    container.appendChild(Route());

    await navigate("/c");
    await navigate("/b");
    await navigate("/d");
    await navigate("/b");
    await drainMicrotasks();

    const ownerId = Number(domInstance(container));
    expect(domPage(container)).toBe("b");

    await settle();
    await settle();

    expect(domInstance(container)).toBe(String(ownerId));
    expect(cleanupsByInstance.get(ownerId)).toBe(0);
  });

  it("Case E — query ABA: ?q=a → ?q=b → ?q=a rejects the stale bootstrap", async () => {
    container = serverRendered("/search", "/search?q=a");

    hydrateRouter(ROUTES, { container });
    container.appendChild(Route());

    await navigate("/search?q=b");
    await navigate("/search?q=a");
    await drainMicrotasks();

    const ownerId = Number(domInstance(container));
    expect(route().query.q).toBe("a");

    await settle();
    await settle();

    expect(domInstance(container)).toBe(String(ownerId));
    expect(cleanupsByInstance.get(ownerId)).toBe(0);
  });

  it("Case F — a destroyed router invalidates a pending bootstrap", async () => {
    container = serverRendered("/a", "/b");

    hydrateRouter(ROUTES, { container });
    destroyRouter();
    const markupAtDestroy = container.innerHTML;

    await settle();
    await settle();

    // No commit into a torn-down router's container.
    expect(container.innerHTML).toBe(markupAtDestroy);
  });

  it("does not regress RM-001 — the live URL still beats the server route", async () => {
    container = serverRendered("/a", "/b");

    hydrateRouter(ROUTES, { container });
    await settle();

    expect(window.location.pathname).toBe("/b");
    expect(route().path).toBe("/b");
    expect(domPage(container)).toBe("b");
    expect(domPage(container)).not.toBe("a");
  });

  /** A promise that a test settles when it wants to. */
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  /** What a page starts before its first `await`: an effect, and what ends it. */
  function startedPage() {
    const [n, setN] = signal(0);
    const seen = { runs: 0, ended: 0 };
    const start = () => {
      lifecycleScope().effect((onCleanup) => {
        n();
        seen.runs++;
        onCleanup(() => seen.ended++);
      });
    };
    let value = 0;
    /** Whether the effect is still there: a write runs it once. */
    const isAlive = () => {
      const { runs } = seen;
      setN(++value);
      return seen.runs > runs;
    };
    return { start, isAlive, seen };
  }

  type PageModule = { default: () => Element };

  describe("a page that is left while it is awaited", () => {
    let unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    let error: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      unhandled = [];
      process.on("unhandledRejection", onUnhandled);
      error = vi.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(async () => {
      await settle();
      process.off("unhandledRejection", onUnhandled);
      expect(unhandled).toEqual([]);
    });

    /** An async page that has started its effect, and waits. */
    async function hydrateAsync() {
      const page = startedPage();
      const made = deferred<Element>();
      const component = () => {
        page.start();
        return made.promise;
      };
      container = serverRendered("/late", "/late");
      hydrateRouter([...ROUTES, { path: "/late", component }], { container });
      await settle();
      expect([container.textContent, page.seen.runs]).toEqual(["server", 1]);
      return { ...page, ...made };
    }

    it("ends what it has started when the router is destroyed, at once and once", async () => {
      const page = await hydrateAsync();
      destroyRouter();
      // It never comes: nothing that is waited for ends this.
      expect(page.isAlive()).toBe(false);
      expect(page.seen.ended).toBe(1);
      destroyRouter();
      await settle();
      expect(page.isAlive()).toBe(false);
      expect(page.seen).toEqual({ runs: 1, ended: 1 });
      expect(container.textContent).toBe("server");
    });

    it("is not built when its import arrives after the router was destroyed", async () => {
      const page = startedPage();
      const module = deferred<PageModule>();
      container = serverRendered("/late", "/late");
      hydrateRouter([...ROUTES, { path: "/late", lazy: () => module.promise }], { container });
      await settle();
      destroyRouter();
      const built = vi.fn(() => {
        page.start();
        return trackedPage("late")();
      });
      module.resolve({ default: built });
      await settle();
      expect(built).not.toHaveBeenCalled();
      expect(page.seen.runs).toBe(0);
      expect(container.textContent).toBe("server");
    });

    it("does not come into the container after the router was destroyed", async () => {
      const page = await hydrateAsync();
      destroyRouter();
      page.resolve(trackedPage("late")());
      await settle();
      expect(container.textContent).toBe("server");
      // Nor is what it came to kept.
      expect(cleanupsByInstance.get(instanceCounter)).toBe(1);
      expect(page.isAlive()).toBe(false);
      expect(page.seen.ended).toBe(1);
      expect(error).not.toHaveBeenCalled();
    });

    it.each(["async", "lazy"])("fails for nobody after the router was destroyed (%s)", async (kind) => {
      const page = deferred<never>();
      const late =
        kind === "lazy"
          ? { path: "/late", lazy: () => page.promise }
          : { path: "/late", component: () => page.promise };
      container = serverRendered("/a", "/late");
      hydrateRouter([...ROUTES, late], { container });
      await settle();
      destroyRouter();
      page.reject(new Error("offline"));
      await settle();
      expect(container.textContent).toBe("server");
      expect(error).not.toHaveBeenCalled();
    });

    it.each(["arrives", "fails"])("leaves the router that took its place alone, when it %s", async (then) => {
      const page = await hydrateAsync();
      const next = startedPage();
      const home = () => {
        next.start();
        return trackedPage("home")();
      };
      window.history.replaceState({}, "", "/home");
      createRouter([{ path: "/home", component: home }]);
      // The old one is destroyed with it.
      expect(page.isAlive()).toBe(false);
      container.replaceChildren(Route());
      await settle();
      const owner = domInstance(container);
      if (then === "arrives") page.resolve(trackedPage("late")());
      else page.reject(new Error("offline"));
      await settle();
      expect([domPage(container), domInstance(container)]).toEqual(["home", owner]);
      expect(cleanupsByInstance.get(Number(owner))).toBe(0);
      expect(next.isAlive()).toBe(true);
      expect(page.seen.ended).toBe(1);
      expect(error).not.toHaveBeenCalled();
    });

    it("is ended once by a navigation and the router's end after it", async () => {
      const page = await hydrateAsync();
      await navigate("/a");
      await settle();
      expect(page.isAlive()).toBe(false);
      expect([page.seen.ended, domPage(container)]).toEqual([1, "a"]);
      const owner = Number(domInstance(container));
      destroyRouter();
      page.resolve(trackedPage("late")());
      await settle();
      expect(page.seen.ended).toBe(1);
      // The page that was put on screen is the container's.
      expect([domInstance(container), cleanupsByInstance.get(owner)]).toEqual([String(owner), 0]);
    });

    it("keeps what it has started once it is on screen, until the container is disposed", async () => {
      const page = await hydrateAsync();
      page.resolve(trackedPage("late")());
      await settle();
      expect(domPage(container)).toBe("late");
      expect(page.isAlive()).toBe(true);
      const { ended } = page.seen;
      // One render, as without a router: it outlives that.
      destroyRouter();
      expect([page.isAlive(), domPage(container)]).toEqual([true, "late"]);
      dispose(container);
      expect(page.isAlive()).toBe(false);
      expect(page.seen.ended).toBe(ended + 2);
    });

    it("ends with the router also when what it does then throws", async () => {
      const component = () => {
        lifecycleScope().effect((onCleanup) => {
          onCleanup(() => {
            throw new Error("teardown");
          });
        });
        return new Promise<Element>(() => {});
      };
      container = serverRendered("/late", "/late");
      hydrateRouter([...ROUTES, { path: "/late", component }], { container });
      await settle();
      expect(() => destroyRouter()).not.toThrow();
      createRouter(ROUTES);
      await navigate("/a");
      expect(route().path).toBe("/a");
    });

    /** What takes the page's place while that is being built: `how` its router ends. */
    const takeOver = (how: string) => {
      if (how === "destroyed") destroyRouter();
      else createRouter(ROUTES);
      const owner = document.createElement("p");
      owner.textContent = "new owner";
      container.replaceChildren(owner);
      return owner;
    };

    it.each([
      ["a component", "destroyed"],
      ["a component", "replaced"],
      ["a lazy component", "destroyed"],
      ["a lazy component", "replaced"],
      ["an async component", "destroyed"],
      ["the module of an async component", "destroyed"],
    ])("does not come into the container when %s has its router %s while it is built", async (kind, how) => {
      const page = startedPage();
      const late = trackedPage("late");
      let owner: Element | undefined;
      const build = () => {
        page.start();
        const root = late();
        owner = takeOver(how);
        return root;
      };
      const records = {
        "a component": { path: "/late", component: build },
        "a lazy component": { path: "/late", lazy: async () => ({ default: build }) },
        "an async component": { path: "/late", component: async () => build() },
        "the module of an async component": { path: "/late", component: async () => ({ default: build }) },
      };
      container = serverRendered("/late", "/late");
      hydrateRouter([...ROUTES, records[kind as keyof typeof records]], { container });
      await settle();
      expect(owner).toBeDefined();
      expect([...container.childNodes]).toEqual([owner]);
      expect(container.hasAttribute("data-sibu-hydrated")).toBe(false);
      // Nor is what it has started kept.
      expect(page.isAlive()).toBe(false);
      expect(page.seen).toEqual({ runs: 1, ended: 1 });
      expect(cleanupsByInstance.get(instanceCounter)).toBe(1);
      expect(error).not.toHaveBeenCalled();
    });

    it("leaves the server's markup when it only ends its router while it is built", async () => {
      const component = () => {
        destroyRouter();
        return trackedPage("late")();
      };
      container = serverRendered("/late", "/late");
      const served = container.firstChild;
      hydrateRouter([{ path: "/late", component }], { container });
      await settle();
      expect([...container.childNodes]).toEqual([served]);
      expect(cleanupsByInstance.get(instanceCounter)).toBe(1);
    });
  });

  describe("a page that fails, and the server's markup", () => {
    let error: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      error = vi.spyOn(console, "error").mockImplementation(() => {});
    });
    const offline = new Error("offline");
    /** `/login`, that fails now or when the test wants it. */
    const failing = (kind: string, page: Promise<never> = Promise.reject(offline)) => {
      page.catch(() => {});
      if (kind === "lazy") return { path: "/login", lazy: () => page };
      if (kind === "async") return { path: "/login", component: () => page };
      const component = (): Element => {
        throw offline;
      };
      return { path: "/login", component };
    };
    const guarded = (to: string) => ({ path: "/private", component: trackedPage("private"), beforeEnter: () => to });
    const kinds = ["lazy", "async", "sync"];

    it.each(kinds)("is taken away when a guard has led to the page that fails (%s)", async (kind) => {
      container = serverRendered("/private", "/private");
      hydrateRouter([guarded("/login"), failing(kind)], { container });
      await settle();
      expect([route().path, window.location.pathname]).toEqual(["/login", "/login"]);
      expect(container.childNodes).toHaveLength(0);
      expect(error.mock.calls.flat()).toContain(offline);
      expect(error).toHaveBeenCalledTimes(1);
    });

    it.each(["beforeEach", "a chain", "a navigation"])("is taken away after %s, too", async (how) => {
      const start = { path: "/private", component: trackedPage("private") };
      const steps = how === "a chain" ? [guarded("/step"), { path: "/step", redirect: "/login" }] : [start];
      container = serverRendered("/private", "/private");
      hydrateRouter([...steps, failing("lazy")], { container });
      if (how === "beforeEach") beforeEachGuard((to, _from, next) => next(to.path === "/private" ? "/login" : true));
      if (how === "a navigation") await navigate("/login");
      await settle();
      expect([route().path, container.childNodes.length]).toEqual(["/login", 0]);
      expect(error.mock.calls.flat()).toContain(offline);
    });

    it("is taken away when it was of another address from the start", async () => {
      container = serverRendered("/private", "/login");
      hydrateRouter([failing("lazy")], { container });
      await settle();
      expect(container.childNodes).toHaveLength(0);
    });

    it("is taken away when it was of the same route, for another param", async () => {
      const record = { path: "/records/:id", lazy: () => Promise.reject(offline) };
      container = serverRendered("/records/1", "/records/2");
      (window as unknown as Record<string, { params: object }>)[SSR_ROUTE_STATE_KEY].params = { id: "1" };
      hydrateRouter([record], { container });
      await settle();
      expect(container.childNodes).toHaveLength(0);
    });

    it.each([
      ["/login", "server"],
      ["/private", ""],
    ])("when a guard fails, stays only at the address that it was of (%s)", async (served, left) => {
      const beforeEnter = () => {
        throw offline;
      };
      container = serverRendered(served, "/login");
      hydrateRouter(
        [
          { path: "/private", component: trackedPage("private") },
          { path: "/login", component: trackedPage("login"), beforeEnter },
        ],
        { container },
      );
      await settle();
      expect(container.textContent).toBe(left);
      expect(error.mock.calls.flat()).toContain(offline);
    });

    const refuse = () => {
      throw offline;
    };
    const login = { path: "/login", component: trackedPage("login") };

    it.each(["beforeEnter", "an async beforeEnter", "beforeEach", "beforeResolve", "a redirect", "a chain"])(
      "is taken away when the page a guard has led to fails before it is there (%s)",
      async (how) => {
        const records = {
          beforeEnter: [guarded("/login"), { ...login, beforeEnter: refuse }],
          "an async beforeEnter": [guarded("/login"), { ...login, beforeEnter: async () => refuse() }],
          beforeEach: [guarded("/login"), login],
          beforeResolve: [guarded("/login"), login],
          "a redirect": [guarded("/login"), { path: "/login", redirect: refuse }],
          "a chain": [
            guarded("/step"),
            { path: "/step", redirect: "/next" },
            { path: "/next", component: trackedPage("next"), beforeEnter: () => "/login" },
            { ...login, beforeEnter: refuse },
          ],
        };
        container = serverRendered("/private", "/private");
        hydrateRouter(records[how as keyof typeof records], { container });
        const failsAtLogin: Parameters<typeof beforeEachGuard>[0] = (to, _from, next) =>
          next(to.path === "/login" ? offline : true);
        if (how === "beforeEach") beforeEachGuard(failsAtLogin);
        if (how === "beforeResolve") beforeResolve(failsAtLogin);
        await settle();
        // The navigation has not gone through.
        expect(window.location.pathname).toBe("/private");
        expect(container.childNodes).toHaveLength(0);
        expect(error.mock.calls.flat()).toContain(offline);
        expect(error).toHaveBeenCalledTimes(1);
      },
    );

    it("is taken away when a guard of the page that another has led to never answers", async () => {
      vi.useFakeTimers();
      try {
        container = serverRendered("/private", "/private");
        const beforeEnter = () => new Promise<boolean>(() => {});
        hydrateRouter([guarded("/login"), { ...login, beforeEnter }], { container });
        await vi.advanceTimersByTimeAsync(4999);
        expect(container.textContent).toBe("server");
        await vi.advanceTimersByTimeAsync(1);
      } finally {
        vi.useRealTimers();
      }
      await settle();
      expect(container.childNodes).toHaveLength(0);
      expect(error.mock.calls.flat()).toContainEqual(new Error("Guard timeout"));
    });

    it("stays when it is of the page a guard has led to, and a guard of that one fails", async () => {
      container = serverRendered("/login", "/private");
      const served = container.firstChild;
      hydrateRouter([guarded("/login?from=private"), { ...login, beforeEnter: refuse }], { container });
      await settle();
      expect([...container.childNodes]).toEqual([served]);
      expect(error.mock.calls.flat()).toContain(offline);
    });

    it("stays when its own guard fails before it has led anywhere", async () => {
      container = serverRendered("/private", "/private");
      const served = container.firstChild;
      hydrateRouter([{ ...guarded("/login"), beforeEnter: refuse }, login], { container });
      await settle();
      expect([...container.childNodes]).toEqual([served]);
      expect(error.mock.calls.flat()).toContain(offline);
    });

    it.each(kinds)("stays when its own page fails (%s)", async (kind) => {
      container = serverRendered("/login", "/login");
      const served = container.firstChild;
      hydrateRouter([failing(kind)], { container });
      await settle();
      expect([container.childNodes.length, container.firstChild]).toEqual([1, served]);
      expect(error.mock.calls.flat()).toContain(offline);
      expect(error).toHaveBeenCalledTimes(1);
    });

    it.each([
      // The address the server had, and the one the reader opened.
      ["another query and a hash", "/caf%C3%A9", "/caf%C3%A9?utm=1#top"],
      ["another way to write the path", "/caf%C3%A9", "/café"],
      ["the decoded path", "/café", "/caf%C3%A9"],
      ["several slashes", "/café", "//café"],
      ["an alias", "/café", "/coffee"],
    ])("stays when its own page fails at %s", async (_name, served, opened) => {
      container = serverRendered(served, `http://localhost:3000${opened}`);
      hydrateRouter([{ path: "/café", alias: "/coffee", lazy: () => Promise.reject(offline) }], { container });
      await settle();
      expect(route().matched).toHaveLength(1);
      expect(container.textContent).toBe("server");
    });

    it("stays when a page inside a layout fails at its address, and not for the one next to it", async () => {
      for (const [at, left] of [
        ["/admin/users", "server"],
        ["/admin", ""],
      ]) {
        const children = [
          { path: "", lazy: () => Promise.reject(offline) },
          { path: "users", lazy: () => Promise.reject(offline) },
        ];
        container = serverRendered("/admin/users", at);
        hydrateRouter([{ path: "/admin", component: trackedPage("admin"), children }], { container });
        await settle();
        expect(container.textContent).toBe(left);
        destroyRouter();
        container.remove();
      }
    });

    it.each(["lazy", "async"])("leaves the page of a navigation made since alone (%s)", async (kind) => {
      const login = deferred<never>();
      const home = startedPage();
      const component = () => {
        home.start();
        return trackedPage("home")();
      };
      container = serverRendered("/private", "/private");
      hydrateRouter([guarded("/login"), failing(kind, login.promise), { path: "/home", component }], { container });
      await settle();
      expect(route().path).toBe("/login");
      await navigate("/home");
      await settle();
      const owner = domInstance(container);
      login.reject(offline);
      await settle();
      expect([domPage(container), domInstance(container)]).toEqual(["home", owner]);
      expect(cleanupsByInstance.get(Number(owner))).toBe(0);
      expect(home.isAlive()).toBe(true);
      expect(error).not.toHaveBeenCalled();
    });

    it("leaves the page alone that a second visit of the address has built (A, B, A)", async () => {
      const visits = [deferred<Element>(), deferred<Element>()];
      let visit = 0;
      const never = new Promise<Element>(() => {});
      container = serverRendered("/late", "/late");
      hydrateRouter(
        [
          { path: "/late", component: () => visits[visit++].promise },
          // Not on screen before the reader is back.
          { path: "/between", component: () => never },
        ],
        { container },
      );
      await settle();
      await navigate("/between");
      await settle();
      await navigate("/late");
      await settle();
      expect(visit).toBe(2);
      visits[1].resolve(trackedPage("late")());
      await settle();
      const owner = domInstance(container);
      expect(domPage(container)).toBe("late");
      visits[0].reject(offline);
      await settle();
      expect(domInstance(container)).toBe(owner);
      expect(cleanupsByInstance.get(Number(owner))).toBe(0);
      expect(error).not.toHaveBeenCalled();
    });

    it("leaves the page of the router that took its place alone", async () => {
      const login = deferred<never>();
      container = serverRendered("/private", "/private");
      hydrateRouter([guarded("/login"), failing("lazy", login.promise)], { container });
      await settle();
      createRouter(ROUTES);
      container.replaceChildren(Route());
      await navigate("/a");
      await settle();
      const owner = domInstance(container);
      login.reject(offline);
      await settle();
      expect([domPage(container), domInstance(container)]).toEqual(["a", owner]);
      expect(cleanupsByInstance.get(Number(owner))).toBe(0);
    });

    it("leaves what something else has rendered in its place alone, and takes away the rest", async () => {
      for (const keepsServed of [false, true]) {
        const login = deferred<never>();
        container = serverRendered("/private", "/private");
        hydrateRouter([guarded("/login"), failing("lazy", login.promise)], { container });
        await settle();
        const other = document.createElement("aside");
        if (keepsServed) container.append(other);
        else container.replaceChildren(other);
        login.reject(offline);
        await settle();
        expect([...container.childNodes]).toEqual([other]);
        destroyRouter();
        container.remove();
      }
    });

    it.each(["lazy", "async"])("gives way to the page a guard has led to, when that arrives (%s)", async (kind) => {
      const login = startedPage();
      const page = () => {
        login.start();
        return trackedPage("login")();
      };
      const record =
        kind === "lazy"
          ? { path: "/login", lazy: async () => ({ default: page }) }
          : { path: "/login", component: async () => page() };
      container = serverRendered("/private", "/private");
      hydrateRouter([guarded("/login"), record], { container });
      await settle();
      expect([route().path, domPage(container), container.childNodes.length]).toEqual(["/login", "login", 1]);
      expect(container.querySelector(".server-markup")).toBeNull();
      expect(login.isAlive()).toBe(true);
      dispose(container);
      expect(login.isAlive()).toBe(false);
      expect(error).not.toHaveBeenCalled();
    });
  });
});

/**
 * Direct proof of the ownership primitive.
 *
 * The end-to-end ABA window is timing-sensitive (hydrateRouter's dynamic import
 * is warm, so its continuation fires on the first macrotask). These tests prove
 * the property that actually matters, without depending on that timing: an
 * A→B→A round trip leaves the URL identical but the navigation generation
 * strictly advanced. Any guard built on URL equality is therefore structurally
 * incapable of rejecting superseded work; a generation-based one is not.
 */
describe("bootstrap ownership: why URL equality is insufficient", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    createRouter({ mode: "history", base: "" });
    setRoutes(ROUTES);
  });

  afterEach(() => {
    destroyRouter();
    vi.restoreAllMocks();
  });

  it("A→B→A returns to the same URL under a strictly newer generation", async () => {
    await navigate("/b");
    const urlAtStart = window.location.pathname;
    const epochAtStart = __getNavigationEpoch();

    await navigate("/c");
    await navigate("/b");

    // The URL guard cannot tell these two moments apart...
    expect(window.location.pathname).toBe(urlAtStart);
    // ...but the generation can.
    expect(__getNavigationEpoch()).toBeGreaterThan(epochAtStart);
  });

  it("advances the generation monotonically across repeated ABA cycles", async () => {
    await navigate("/b");
    let previous = __getNavigationEpoch();

    for (let i = 0; i < 5; i++) {
      await navigate("/c");
      await navigate("/b");
      const now = __getNavigationEpoch();
      expect(now).toBeGreaterThan(previous);
      expect(window.location.pathname).toBe("/b");
      previous = now;
    }
  });

  it("advances the generation for a query-only round trip", async () => {
    await navigate("/search?q=a");
    const epochAtStart = __getNavigationEpoch();
    const urlAtStart = window.location.pathname + window.location.search;

    await navigate("/search?q=b");
    await navigate("/search?q=a");

    expect(window.location.pathname + window.location.search).toBe(urlAtStart);
    expect(__getNavigationEpoch()).toBeGreaterThan(epochAtStart);
  });

  it("does not advance the generation when nothing navigates", async () => {
    await navigate("/b");
    const epoch = __getNavigationEpoch();

    await drainMicrotasks();
    await settle();

    // A quiet bootstrap must retain its commit permission.
    expect(__getNavigationEpoch()).toBe(epoch);
  });

  it("advances the generation on router teardown", async () => {
    await navigate("/b");
    const epoch = __getNavigationEpoch();

    destroyRouter();

    expect(__getNavigationEpoch()).not.toBe(epoch);
  });
});
