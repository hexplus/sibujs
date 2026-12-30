/**
 * What `Route()` shows while a page is on its way (`RouterOptions.loading`):
 * nothing when the page is already available, nothing for a wait shorter than
 * the delay, then the app's own element or the default one, disposed as soon as
 * the wait is over, however it ends.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispose, registerDisposer } from "../src/core/rendering/dispose";
import { div } from "../src/core/rendering/html";
import { beginHydration, type HydrationSession, inHydration } from "../src/core/rendering/hydrationHooks";
import { signal } from "../src/core/signals/signal";
import { disableSSR, enableSSR } from "../src/core/ssr-context";
import {
  type Component,
  createRouter,
  destroyRouter,
  lazy,
  navigate,
  preloadRoute,
  Route,
  type RouteDef,
  type RouterOptions,
  route,
} from "../src/plugins/router";

const wait = (ms = 10) => new Promise((r) => setTimeout(r, ms));

const page = (name: string): Component =>
  (() => {
    const el = document.createElement("div");
    el.dataset.page = name;
    return el;
  }) as Component;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** A loader whose source reads like the `import()` an application writes. */
const importing = <T>(promise: Promise<T>) =>
  Object.assign(() => promise, { toString: () => '() => import("./Page")' });

describe("RouterOptions.loading", () => {
  let host: HTMLElement;
  /** Every `.route-loading` or custom view ever inserted under `host`. */
  let inserted: Element[];
  let observer: MutationObserver;

  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    host = document.createElement("div");
    document.body.appendChild(host);
    inserted = [];
    observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node instanceof Element && node.matches(".route-loading, .custom-loading")) inserted.push(node);
        }
      }
    });
    observer.observe(host, { childList: true, subtree: true });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    destroyRouter();
    observer.disconnect();
    host.remove();
    vi.restoreAllMocks();
  });

  /** A home page and a lazy `/late` whose import the test settles. */
  async function setup(options: RouterOptions = {}, more: RouteDef[] = []) {
    const late = deferred<{ default: Component }>();
    const other = deferred<{ default: Component }>();
    const router = createRouter(
      [
        { path: "/", component: page("home") },
        { path: "/late", lazy: importing(late.promise) },
        { path: "/other", lazy: importing(other.promise) },
        ...more,
      ],
      options,
    );
    const outlet = Route();
    host.appendChild(outlet);
    await wait();
    return { late, other, outlet, router };
  }

  const view = () => host.querySelector(".route-loading, .custom-loading");
  const shows = (name: string) => host.querySelector(`[data-page="${name}"]`) !== null;

  /** A custom view that counts how often it is built and disposed. */
  function custom() {
    const counts = { built: 0, disposed: 0 };
    const render = () => {
      counts.built++;
      const el = div({ class: "custom-loading" }, "wait");
      registerDisposer(el, () => {
        counts.disposed++;
      });
      return el;
    };
    return { counts, render };
  }

  describe("a page that is available", () => {
    it("inserts nothing for a page loaded before", async () => {
      const { late } = await setup({ loading: { delay: 0 } });
      late.resolve({ default: page("late") });
      await navigate("/late");
      await wait();
      await navigate("/");
      await wait();
      inserted.length = 0;

      await navigate("/late");
      await wait();
      expect(shows("late")).toBe(true);
      expect(inserted).toEqual([]);
    });

    it("inserts nothing for a preloaded page", async () => {
      const { late } = await setup({ loading: { delay: 0 } });
      late.resolve({ default: page("late") });
      await preloadRoute("/late");
      await navigate("/late");
      await wait();
      expect(shows("late")).toBe(true);
      expect(inserted).toEqual([]);
    });

    it("inserts nothing for a component whose source only mentions import()", async () => {
      const Mentions = () => {
        const el = document.createElement("div");
        el.dataset.page = "mentions";
        el.title = 'import("./x")';
        return el;
      };
      await setup({ loading: { delay: 0 } }, [{ path: "/mentions", component: Mentions }]);
      await navigate("/mentions");
      await wait();
      expect(shows("mentions")).toBe(true);
      expect(inserted).toEqual([]);
    });
  });

  describe("the delay", () => {
    it("is 200 ms by default, so a short wait shows nothing", async () => {
      const { late } = await setup();
      await navigate("/late");
      await wait(60);
      expect(view()).toBeNull();
      late.resolve({ default: page("late") });
      await wait(250);
      expect(shows("late")).toBe(true);
      expect(inserted).toEqual([]);
    });

    it("shows the view once it has passed, and removes it with the wait", async () => {
      const { late } = await setup({ loading: { delay: 40 } });
      await navigate("/late");
      await wait(10);
      expect(view()).toBeNull();
      await wait(60);
      expect(view()).not.toBeNull();
      // The outgoing page stays until the new one is in hand.
      expect(shows("home")).toBe(true);
      late.resolve({ default: page("late") });
      await wait();
      expect(view()).toBeNull();
      expect(shows("home")).toBe(false);
      expect(shows("late")).toBe(true);
    });

    it("shows the view at once with 0", async () => {
      await setup({ loading: { delay: 0 } });
      await navigate("/late");
      expect(view()).not.toBeNull();
    });
  });

  describe("while a page of the server is being adopted", () => {
    let session: HydrationSession;
    beforeEach(() => {
      session = beginHydration();
    });
    afterEach(() => session.end());

    it("shows no view for the page the server has rendered", async () => {
      createRouter([{ path: "/", lazy: () => new Promise(() => {}) }], { loading: { delay: 0 } });
      inHydration(session, () => host.appendChild(Route()));
      await wait();
      expect(view()).toBeNull();
    });

    it("shows it for the pages after that one", async () => {
      const { late } = await inHydration(session, () => setup({ loading: { delay: 0 } }));
      expect(shows("home")).toBe(true);
      await navigate("/late");
      await wait();
      expect(view()).not.toBeNull();
      late.resolve({ default: page("late") });
    });
  });

  it("shows the view while another part of the page is being adopted", async () => {
    createRouter([{ path: "/", lazy: () => new Promise(() => {}) }], { loading: { delay: 0 } });
    const outlet = Route();
    const island = beginHydration();
    host.appendChild(outlet);
    await wait();
    expect(view()).not.toBeNull();
    island.end();
  });

  it("shows the view for an outlet that is put in place while its pass starts", async () => {
    for (let steps = 0; steps < 10; steps++) {
      createRouter([{ path: "/", lazy: () => new Promise(() => {}) }], { loading: { delay: 0 } });
      await wait();
      host.replaceChildren();
      const outlet = Route();
      for (let i = 0; i < steps; i++) await Promise.resolve();
      host.append(outlet);
      await wait();
      expect(host.querySelectorAll(".route-loading"), `${steps} steps`).toHaveLength(1);
      destroyRouter();
    }
  });

  it.each([Number.POSITIVE_INFINITY, 2 ** 40])("a delay of %d never ends", async (delay) => {
    const { late } = await setup({ loading: { delay } });
    await navigate("/late");
    await wait(30);
    expect(host.querySelector(".route-loading")).toBeNull();
    late.resolve({ default: page("late") });
  });

  it("does not wait for the delay on a server, which has no later", async () => {
    await setup();
    enableSSR();
    try {
      await navigate("/late");
      expect(view()).not.toBeNull();
    } finally {
      disableSSR();
    }
  });

  it("keeps the class names and a status message on the default element", async () => {
    await setup({ loading: { delay: 0 } });
    await navigate("/late");
    const el = view() as HTMLElement;
    expect(el.className).toBe("route-loading");
    expect(el.getAttribute("role")).toBe("status");
    expect(el.getAttribute("aria-label")).toBe("Loading route");
    expect(el.querySelector(".route-loading-spinner")?.getAttribute("aria-hidden")).toBe("true");
    expect(el.querySelector(".route-loading-text")?.textContent).toBe("Loading...");
  });

  it("shows nothing at all with `false`", async () => {
    const { late } = await setup({ loading: false });
    await navigate("/late");
    await wait(250);
    expect(inserted).toEqual([]);
    expect(shows("home")).toBe(true);
    late.resolve({ default: page("late") });
    await wait();
    expect(shows("late")).toBe(true);
  });

  describe("an outlet that is out of the document", () => {
    const moved = async (between?: () => void) => {
      const chunk = deferred<{ default: Component }>();
      createRouter([{ path: "/", lazy: () => chunk.promise }], { loading: { delay: 30 } });
      const box = host.appendChild(document.createElement("div"));
      box.appendChild(Route());
      await wait();
      const nodes = [...box.childNodes];
      box.replaceChildren();
      await wait(40);
      between?.();
      box.append(...nodes);
      await wait();
      return chunk;
    };

    it("when the delay ends shows the view once it is back", async () => {
      const chunk = await moved();
      expect(host.querySelectorAll(".route-loading")).toHaveLength(1);
      chunk.resolve({ default: page("late") });
      await wait();
      expect(host.querySelector(".route-loading")).toBeNull();
      expect(host.querySelector('[data-page="late"]')).not.toBeNull();
    });

    it("shows the page if that has come meanwhile, however long ago the delay ended", async () => {
      const chunk = deferred<{ default: Component }>();
      createRouter([{ path: "/", lazy: () => chunk.promise }], { loading: { delay: 30 } });
      host.appendChild(Route());
      await wait();
      const nodes = [...host.childNodes];
      host.replaceChildren();
      chunk.resolve({ default: page("late") });
      await wait(50);
      host.append(...nodes);
      await wait();
      expect(host.querySelector('[data-page="late"]')).not.toBeNull();
      expect(host.querySelector(".route-loading")).toBeNull();
    });

    it("shows none if the wait is over by then", async () => {
      const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
      await moved(() => {
        expect(disconnect).not.toHaveBeenCalled();
        destroyRouter();
        // Nothing looks for the outlet's return any more.
        expect(disconnect).toHaveBeenCalledTimes(1);
      });
      expect(inserted).toHaveLength(0);
    });
  });

  describe("components that are not lazy()", () => {
    for (const [name, make] of [
      ["an async component", (p: Promise<Element>) => async () => await p],
      ["a component returning a promise", (p: Promise<Element>) => () => p],
    ] as const) {
      it(`shows the view while ${name} builds its page, on every visit`, async () => {
        let current = deferred<Element>();
        await setup({ loading: { delay: 0 } }, [
          { path: "/async", component: (() => make(current.promise)()) as unknown as Component },
        ]);
        for (let visit = 0; visit < 2; visit++) {
          current = deferred<Element>();
          await navigate("/async");
          await wait();
          expect(view()).not.toBeNull();
          current.resolve(page("async")() as Element);
          await wait();
          expect(view()).toBeNull();
          expect(shows("async")).toBe(true);
          await navigate("/");
          await wait();
        }
      });
    }

    it("shows the view for an unmarked `() => import()` only until its module is known", async () => {
      const module = deferred<{ default: Component }>();
      await setup({ loading: { delay: 0 } }, [
        { path: "/plain", component: (() => module.promise) as unknown as Component },
      ]);
      await navigate("/plain");
      await wait();
      expect(view()).not.toBeNull();
      module.resolve({ default: page("plain") });
      await wait();
      expect(shows("plain")).toBe(true);
      await navigate("/");
      await wait();
      inserted.length = 0;
      await navigate("/plain");
      await wait();
      expect(inserted).toEqual([]);
    });

    it("shows one view when a lazy() module exports an async component", async () => {
      const module = deferred<{ default: Component }>();
      const built = deferred<Element>();
      const { counts, render } = custom();
      await setup({ loading: { delay: 0, render } }, [{ path: "/both", component: lazy(() => module.promise) }]);
      await navigate("/both");
      module.resolve({ default: (() => built.promise) as unknown as Component });
      await wait();
      expect(view()).not.toBeNull();
      built.resolve(page("both")() as Element);
      await wait();
      expect(shows("both")).toBe(true);
      expect(counts).toEqual({ built: 1, disposed: 1 });
    });
  });

  describe("a custom element", () => {
    it("is disposed when the page is shown", async () => {
      const { counts, render } = custom();
      const { late } = await setup({ loading: { delay: 0, render } });
      await navigate("/late");
      expect(view()?.className).toBe("custom-loading");
      late.resolve({ default: page("late") });
      await wait();
      expect(view()).toBeNull();
      expect(counts).toEqual({ built: 1, disposed: 1 });
    });

    it("is disposed when the page fails", async () => {
      const { counts, render } = custom();
      const { late } = await setup({ loading: { delay: 0, render } });
      await navigate("/late");
      late.reject(new Error("down"));
      await wait();
      expect(view()).toBeNull();
      expect(host.querySelector(".route-error")).not.toBeNull();
      expect(counts).toEqual({ built: 1, disposed: 1 });
    });

    for (const to of ["/other", "/late?tab=2"]) {
      it(`stays when a newer navigation (${to}) has to wait as well`, async () => {
        const { counts, render } = custom();
        const { late, other } = await setup({ loading: { delay: 30, render } });
        await navigate("/late");
        await wait(60);
        const shown = view();
        expect(shown).not.toBeNull();
        await navigate(to);
        expect(view()).toBe(shown);
        await wait(60);
        expect(view()).toBe(shown);
        expect(inserted).toEqual([shown]);
        late.resolve({ default: page("late") });
        other.resolve({ default: page("other") });
        await wait();
        expect(shows(to === "/other" ? "other" : "late")).toBe(true);
        expect(view()).toBeNull();
        expect(counts).toEqual({ built: 1, disposed: 1 });
      });
    }

    it("follows the route being loaded when it stays", async () => {
      await setup({ loading: { delay: 0, render: () => div({ class: "custom-loading" }, () => route().path) } });
      await navigate("/late");
      await navigate("/other");
      expect(view()?.textContent).toBe("/other");
    });

    it("is disposed when a newer navigation has nothing to wait for", async () => {
      const { counts, render } = custom();
      const { late } = await setup({ loading: { delay: 0, render } }, [{ path: "/ready", component: page("ready") }]);
      await navigate("/late");
      await navigate("/ready");
      await wait();
      expect(shows("ready")).toBe(true);
      expect(counts).toEqual({ built: 1, disposed: 1 });
      late.resolve({ default: page("late") });
      await wait();
      expect(shows("ready")).toBe(true);
    });

    it("is disposed when a newer navigation matches no route", async () => {
      const { counts, render } = custom();
      await setup({ loading: { delay: 0, render } });
      await navigate("/late");
      await navigate("/nowhere");
      await wait();
      expect(view()).toBeNull();
      expect(counts).toEqual({ built: 1, disposed: 1 });
    });

    it("that is not on screen yet waits for the whole delay of the newer navigation", async () => {
      const { counts, render } = custom();
      const { other } = await setup({ loading: { delay: 120, render } });
      await navigate("/late");
      await wait(80);
      await navigate("/other");
      await wait(80);
      expect(counts.built).toBe(0);
      other.resolve({ default: page("other") });
      await wait();
      expect(shows("other")).toBe(true);
      expect(inserted).toEqual([]);
    });

    it("is disposed when the reader goes back to the page still on screen", async () => {
      const { counts, render } = custom();
      const { late } = await setup({ loading: { delay: 0, render } });
      await navigate("/late");
      expect(view()).not.toBeNull();
      await navigate("/");
      await wait();
      expect(view()).toBeNull();
      expect(shows("home")).toBe(true);
      expect(counts).toEqual({ built: 1, disposed: 1 });
      late.resolve({ default: page("late") });
      await wait();
      expect(shows("home")).toBe(true);
    });

    it("stays when a guard refuses the newer navigation", async () => {
      const { counts, render } = custom();
      const { late, router } = await setup({ loading: { delay: 0, render } });
      await navigate("/late");
      const shown = view();
      router.beforeEach((to, _from, next) => next(to.path !== "/other"));
      await expect(navigate("/other")).resolves.toMatchObject({ reason: "guard" });
      await wait();
      expect(view()).toBe(shown);
      late.resolve({ default: page("late") });
      await wait();
      expect(shows("late")).toBe(true);
      expect(counts).toEqual({ built: 1, disposed: 1 });
    });

    it("may navigate as it is disposed on the way back", async () => {
      let navigated = false;
      await setup(
        {
          loading: {
            delay: 0,
            render: () => {
              const el = div({ class: "custom-loading" }, "wait");
              registerDisposer(el, () => {
                if (navigated) return;
                navigated = true;
                void navigate("/ready");
              });
              return el;
            },
          },
        },
        [{ path: "/ready", component: page("ready") }],
      );
      await navigate("/late");
      await navigate("/");
      await wait();
      expect(route().path).toBe("/ready");
      expect(shows("ready")).toBe(true);
      expect(shows("home")).toBe(false);
      expect(view()).toBeNull();
    });

    it("is not built any more once the reader went back within the delay", async () => {
      const { counts, render } = custom();
      await setup({ loading: { delay: 30, render } });
      await navigate("/late");
      await navigate("/");
      await wait(60);
      expect(counts.built).toBe(0);
    });

    for (const [when, delay] of [
      ["shown", 0],
      ["still delayed", 30],
    ] as const) {
      it(`goes with the outlet (${when})`, async () => {
        const { counts, render } = custom();
        const { outlet } = await setup({ loading: { delay, render } });
        await navigate("/late");
        dispose(outlet);
        outlet.parentNode?.removeChild(outlet);
        await wait(60);
        expect(view()).toBeNull();
        expect(counts.disposed).toBe(counts.built);
        expect(counts.built).toBe(delay === 0 ? 1 : 0);
      });
    }

    it("sees the route being loaded and stays reactive until it is disposed", async () => {
      const [percent, setPercent] = signal(0);
      let runs = 0;
      const { late } = await setup({
        loading: {
          delay: 0,
          render: () =>
            div({ class: "custom-loading" }, () => {
              runs++;
              return `${route().path} ${percent()}%`;
            }),
        },
      });
      await navigate("/late");
      expect(view()?.textContent).toBe("/late 0%");
      setPercent(50);
      expect(view()?.textContent).toBe("/late 50%");
      late.resolve({ default: page("late") });
      await wait();
      const before = runs;
      setPercent(100);
      expect(runs).toBe(before);
    });

    it("does not make the outlet depend on what render() reads", async () => {
      const [tick, setTick] = signal(0);
      const { counts, render } = custom();
      await setup({
        loading: {
          delay: 0,
          render: () => {
            tick();
            return render();
          },
        },
      });
      await navigate("/late");
      setTick(1);
      await wait();
      expect(counts).toEqual({ built: 1, disposed: 0 });
    });

    it("that throws, or is no element, is reported and the page still loads", async () => {
      for (const render of [
        () => {
          throw new Error("bad view");
        },
        () => "text" as unknown as Element,
      ]) {
        vi.mocked(console.error).mockClear();
        const { late, outlet } = await setup({ loading: { delay: 0, render } });
        await navigate("/late");
        expect(console.error).toHaveBeenCalledTimes(1);
        late.resolve({ default: page("late") });
        await wait();
        expect(shows("late")).toBe(true);
        dispose(outlet);
        await navigate("/");
        host.replaceChildren();
      }
    });

    it("that takes the outlet down while it is built is dropped", async () => {
      const { counts, render } = custom();
      const { outlet } = await setup({
        loading: {
          delay: 0,
          render: () => {
            const el = render();
            dispose(outlet_());
            return el;
          },
        },
      });
      const outlet_ = () => outlet;
      await navigate("/late");
      await wait();
      expect(view()).toBeNull();
      expect(counts).toEqual({ built: 1, disposed: 1 });
    });
  });
});
