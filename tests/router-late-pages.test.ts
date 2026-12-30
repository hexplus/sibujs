/**
 * A route added for the address the router is at already, which had no page. The
 * guards of that page have not been asked: the router asks them, and the outlets
 * show nothing before they have answered.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispose } from "../src/core/rendering/dispose";
import { effect } from "../src/core/signals/effect";
import { signal } from "../src/core/signals/signal";
import {
  type Component,
  createMemoryRouter,
  createRouter,
  destroyRouter,
  type Guard,
  KeepAliveRoute,
  type NavigationGuard,
  navigate,
  Outlet,
  Route,
  type RouteDef,
  type RouterOptions,
  route,
  type SibuRouter,
} from "../src/plugins/router";

const wait = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const page = (name: string): Component =>
  (() => {
    const el = document.createElement("div");
    el.dataset.page = name;
    el.id = name;
    return el;
  }) as Component;

let host: HTMLElement;
let router: SibuRouter;
const shown = () => [...host.querySelectorAll<HTMLElement>("[data-page]")].map((el) => el.dataset.page).join(" ");

const BASE: RouteDef[] = [
  { path: "/", component: page("home") },
  { path: "/login", component: page("login") },
  { path: "/refused", component: page("refused"), beforeEnter: () => false },
];

beforeEach(() => {
  window.history.replaceState({ mine: 1 }, "", "/late?a=1#part");
  host = document.body.appendChild(document.createElement("div"));
});

afterEach(() => {
  dispose(host);
  host.remove();
  destroyRouter();
  vi.unstubAllGlobals();
});

describe.each([
  ["Route()", Route],
  ["KeepAliveRoute()", KeepAliveRoute],
])("%s and a page that is added for the current address", (_name, outlet) => {
  const start = async (options: RouterOptions = {}) => {
    router = createRouter(BASE, options);
    await wait();
    expect(route().matched).toEqual([]);
  };
  const add = (beforeEnter?: Guard) => {
    router.addRoute({ path: "/late", component: page("late"), beforeEnter });
    host.appendChild(outlet());
  };

  it("asks the guards of the page first, once for all outlets", async () => {
    await start();
    const each = vi.fn<NavigationGuard>((_to, _from, next) => next());
    router.beforeEach(each);
    let allow = () => {};
    const enter = vi.fn<Guard>(
      () =>
        new Promise((resolve) => {
          allow = () => resolve(true);
        }),
    );
    add(enter);
    host.appendChild(outlet());
    await wait();
    expect(shown()).toBe("");
    allow();
    await wait();
    expect(shown()).toBe("late late");
    expect(each).toHaveBeenCalledTimes(1);
    expect(enter).toHaveBeenCalledTimes(1);
    expect(route().matched).toHaveLength(1);
  });

  it.each(["addRoute()", "updateRoutes()"])("shows it in an outlet that is there already, after %s", async (by) => {
    await start();
    host.appendChild(outlet());
    await wait();
    expect(shown()).toBe("");
    let allowed = false;
    const late: RouteDef = { path: "/late", component: page("late"), beforeEnter: () => allowed };
    router.addRoute({ path: "/more", component: page("more") });
    if (by === "addRoute()") router.addRoute(late);
    else router.updateRoutes([...BASE, late]);
    await wait();
    expect(shown()).toBe("");
    allowed = true;
    // They have answered for this page: another change is no reason to ask again.
    router.removeRoute("/more");
    await wait();
    expect(shown()).toBe("");
    router.addRoute({ ...late });
    await wait();
    expect(shown()).toBe("late");
    const page1 = host.querySelector("#late");
    router.addRoute({ path: "/more", component: page("more") });
    await wait();
    expect(host.querySelector("#late")).toBe(page1);
  });

  it.each([
    ["Outlet()", Outlet],
    ["KeepAliveRoute()", KeepAliveRoute],
  ])("shows one inside the layout that is there, in its %s", async (_inner, inner) => {
    const built = vi.fn(() => {
      const el = document.createElement("section");
      el.appendChild(inner());
      return el;
    });
    window.history.replaceState(null, "", "/layout");
    router = createRouter([
      ...BASE,
      { path: "/layout", component: built, children: [{ path: "other", component: page("other") }] },
    ]);
    host.appendChild(outlet());
    await wait();
    expect(built).toHaveBeenCalledTimes(1);
    const enter = vi.fn<Guard>(() => true);
    router.addRoute({ path: "", component: page("index"), beforeEnter: enter }, "/layout");
    await wait();
    expect(shown()).toBe("index");
    expect(route().matched).toHaveLength(2);
    expect(enter).toHaveBeenCalledTimes(1);
    expect(built).toHaveBeenCalledTimes(1);
  });

  it("leaves a page that is on screen where it is until the next navigation", async () => {
    router = createRouter([...BASE, { path: "*", component: page("not found") }]);
    host.appendChild(outlet());
    await wait();
    router.addRoute({ path: "/late", component: page("late") });
    await wait();
    expect(shown()).toBe("not found");
    await navigate("/late?a=1#part");
    await wait();
    expect(shown()).toBe("late");
    const each = vi.fn<NavigationGuard>((_to, _from, next) => next());
    router.beforeEach(each);
    router.addRoute({ path: "/more", component: page("more") });
    // Also if there is a layout with an index route at the address now.
    router.addRoute({
      path: "/late",
      component: Outlet as Component,
      children: [{ path: "", component: page("index") }],
    });
    await wait();
    expect(shown()).toBe("late");
    expect(each).not.toHaveBeenCalled();
  });

  it("does not take the place of an address that was refused at the start", async () => {
    window.history.replaceState(null, "", "/refused");
    router = createRouter(BASE.slice(1));
    host.appendChild(outlet());
    await wait();
    const each = vi.fn<NavigationGuard>((_to, _from, next) => next());
    router.beforeEach(each);
    router.addRoute(BASE[0]);
    await wait();
    expect(shown()).toBe("");
    expect(each).not.toHaveBeenCalled();
  });

  it("does not scroll the layout that is there for a page their redirect leads to", async () => {
    vi.stubGlobal("scrollTo", () => {});
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb));
    window.history.replaceState(null, "", "/layout");
    let arrive = () => {};
    const layout = (() => {
      const el = document.createElement("section");
      el.dataset.page = "layout";
      el.appendChild(Outlet());
      return el;
    }) as Component;
    const seen: string[] = [];
    router = createRouter(
      [
        { path: "/layout", component: layout, children: [{ path: "other", component: page("other") }] },
        {
          path: "/slow",
          lazy: () =>
            new Promise<{ default: Component }>((resolve) => {
              arrive = () => resolve({ default: page("slow") });
            }),
        },
      ],
      {
        loading: false,
        scrollBehavior: () => {
          seen.push(shown());
          return null;
        },
      },
    );
    host.appendChild(outlet());
    await wait();
    seen.length = 0;
    router.addRoute({ path: "", component: page("index"), beforeEnter: () => "/slow" }, "/layout");
    await wait();
    expect(route().path).toBe("/slow");
    expect([shown(), ...seen]).toEqual(["layout"]);
    arrive();
    await wait(30);
    expect([shown(), ...seen]).toEqual(["slow", "slow"]);
  });

  it("goes where the application goes right after it has added routes", async () => {
    await start();
    host.appendChild(outlet());
    await wait();
    const enter = vi.fn<Guard>(() => true);
    router.addRoute({ path: "/late", component: page("late"), beforeEnter: enter });
    await expect(navigate("/login")).resolves.toMatchObject({ success: true });
    await wait();
    expect(shown()).toBe("login");
    expect(enter).not.toHaveBeenCalled();
  });

  it("keeps the address, the history and its state", async () => {
    await start();
    const { length } = window.history;
    add();
    await wait();
    expect(shown()).toBe("late");
    expect(window.location.href).toMatch(/\/late\?a=1#part$/);
    expect(window.history).toHaveLength(length);
    expect(window.history.state).toEqual({ mine: 1 });
  });

  it("shows nothing if they refuse, and asks again for a navigation", async () => {
    await start();
    let allowed = false;
    const enter = vi.fn<Guard>(() => allowed);
    add(enter);
    await wait(30);
    expect(shown()).toBe("");
    expect(enter).toHaveBeenCalledTimes(1);
    allowed = true;
    host.appendChild(outlet());
    await wait();
    // Nor after a navigation to somewhere else that is refused too.
    await navigate("/refused");
    for (const path of ["/more", "/and", "/more"]) router.addRoute({ path, component: page(path) });
    await wait();
    expect(shown()).toBe("");
    expect(enter).toHaveBeenCalledTimes(1);
    await navigate("/late");
    await wait();
    expect(shown()).toBe("late late");
    expect(enter).toHaveBeenCalledTimes(2);
  });

  it("follows their redirect, in the same history entry", async () => {
    await start();
    const { length } = window.history;
    add(() => "/login");
    await wait();
    expect(shown()).toBe("login");
    expect(window.location.pathname).toBe("/login");
    expect(window.history).toHaveLength(length);
  });

  it("asks about a page that takes its place while the guards of the first one decide", async () => {
    await start();
    host.appendChild(outlet());
    let answer: (ok: boolean) => void = () => {};
    const first = vi.fn<Guard>(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    add(first);
    await wait();
    const second = vi.fn<Guard>(() => true);
    router.addRoute({ path: "/late", component: page("late 2"), beforeEnter: second });
    answer(false);
    await wait();
    expect(shown()).toBe("late 2 late 2");
    expect([first, second].map((guard) => guard.mock.calls.length)).toEqual([1, 1]);
  });

  it.each([
    ["at once", queueMicrotask],
    ["later", (run: () => void) => setTimeout(run, 1)],
  ])("pauses when a guard that refuses adds a page each time, %s", async (_when, soon) => {
    await start();
    const each = vi.fn<NavigationGuard>((_to, _from, next) => {
      next(false);
      soon(() => router.addRoute({ path: "/late", component: page("late") }));
    });
    const stop = router.beforeEach(each);
    add();
    await wait(300);
    const { length } = each.mock.calls;
    expect(length).toBeGreaterThan(1);
    expect(length).toBeLessThan(15);
    await wait(100);
    expect(each).toHaveBeenCalledTimes(length);
    // It is about that visit: the next one starts again.
    stop();
    router.removeRoute("/late");
    await navigate("/login");
    await navigate("/late");
    expect(route().matched).toEqual([]);
    add();
    await wait();
    expect(shown()).toBe("late late");
  });

  it("asks about the pages that an application adds now and then, any number of times", async () => {
    await start();
    host.appendChild(outlet());
    const now = vi.spyOn(Date, "now");
    let time = 1_000_000;
    now.mockImplementation(() => time);
    let allowed = false;
    const enter = vi.fn<Guard>(() => allowed);
    for (let i = 1; i <= 14; i++) {
      time += 30_000;
      allowed = i === 14;
      router.addRoute({ path: "/late", component: page(`late ${i}`), beforeEnter: enter });
      await wait();
      expect(enter).toHaveBeenCalledTimes(i);
    }
    now.mockRestore();
    expect(shown()).toBe("late 14");
  });

  it.each(["an error", "another navigation"])("asks again after %s, which is no refusal", async (end) => {
    await start();
    const answers: ((result: boolean | Error) => void)[] = [];
    const stop = router.beforeEach((to, _from, next) => {
      if (to.path === "/late") answers.push(next as (result: boolean | Error) => void);
      else next();
    });
    router.addRoute({ path: "/late", component: page("late") });
    await wait();
    if (end === "an error") {
      answers[0](new Error("net"));
      await wait();
      expect(answers).toHaveLength(1);
      stop();
      router.addRoute({ path: "/more", component: page("more") });
    } else {
      stop();
      await navigate("/refused");
    }
    host.appendChild(outlet());
    await wait();
    expect(shown()).toBe("late");
  });

  it("asks about the last of many pages that are added in a short time, a little later", async () => {
    await start();
    host.appendChild(outlet());
    await wait();
    vi.useFakeTimers();
    try {
      const enter = vi.fn<Guard>(() => false);
      for (let i = 0; i < 14; i++) {
        router.addRoute({ path: "/late", component: page(`late ${i}`), beforeEnter: enter });
        await vi.advanceTimersByTimeAsync(10);
      }
      const { length } = enter.mock.calls;
      expect(length).toBeLessThan(14);
      router.addRoute({ path: "/late", component: page("last") });
      await vi.advanceTimersByTimeAsync(100);
      expect(shown()).toBe("");
      // Also after navigations that lead nowhere in the meantime.
      for (let i = 0; i < 2; i++) await navigate("/refused");
      await vi.advanceTimersByTimeAsync(10);
      expect(vi.getTimerCount()).toBe(1);
      expect(shown()).toBe("");
      await vi.advanceTimersByTimeAsync(300);
      expect(shown()).toBe("last");
      expect(enter).toHaveBeenCalledTimes(length);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["the router is destroyed", "the reader is elsewhere"])("does not ask later if %s", async (then) => {
    await start();
    vi.useFakeTimers();
    try {
      const enter = vi.fn<Guard>(() => false);
      const add = () => router.addRoute({ path: "/late", component: page("late"), beforeEnter: enter });
      for (let i = 0; i < 14; i++) {
        add();
        await vi.advanceTimersByTimeAsync(10);
      }
      const { length } = enter.mock.calls;
      if (then === "the router is destroyed") {
        destroyRouter();
        expect(vi.getTimerCount()).toBe(0);
      } else await navigate("/login");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(enter).toHaveBeenCalledTimes(length);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks about a page that is there again on another visit", async () => {
    await start();
    let allowed = false;
    const late: RouteDef = { path: "/late", component: page("late"), beforeEnter: () => allowed };
    router.addRoute(late);
    await wait();
    router.removeRoute("/late");
    await navigate("/login");
    await navigate("/late");
    allowed = true;
    router.addRoute(late);
    host.appendChild(outlet());
    await wait();
    expect(shown()).toBe("late");
  });

  it("asks about a page that comes after any number of other changes", async () => {
    await start();
    host.appendChild(outlet());
    router.addRoute({ path: "/late", component: page("late"), beforeEnter: () => false });
    for (let i = 0; i < 20; i++) router.addRoute({ path: `/more-${i}`, component: page("more") });
    await wait();
    router.addRoute({ path: "/late", component: page("late 2") });
    await wait();
    expect(shown()).toBe("late 2");
  });

  it("does not hold an outlet that is gone", async () => {
    await start();
    add();
    await wait();
    expect(router.showing.size).toBe(1);
    for (const node of [...host.childNodes]) dispose(node);
    expect(router.showing.size).toBe(0);
  });

  it("asks nobody when the page is gone before they were asked", async () => {
    await start();
    const each = vi.fn<NavigationGuard>((_to, _from, next) => next());
    router.beforeEach(each);
    add();
    router.removeRoute("/late");
    await wait();
    expect(shown()).toBe("");
    expect(each).not.toHaveBeenCalled();
    add();
    await wait();
    expect(shown()).toBe("late late");
  });

  it("follows a redirect that is added", async () => {
    await start();
    router.addRoute({ path: "/late", redirect: "/login" });
    host.appendChild(outlet());
    await wait();
    expect(shown()).toBe("login");
    expect(window.location.pathname).toBe("/login");
  });

  it("leaves it to a navigation that is under way", async () => {
    await start();
    const enter = vi.fn<Guard>(() => true);
    let answer: (ok: boolean) => void = () => {};
    router.beforeEach((to, _from, next) => {
      if (to.path === "/login") answer = next;
      else next();
    });
    void navigate("/login");
    add(enter);
    await wait();
    expect(shown()).toBe("");
    answer(true);
    await wait();
    expect(shown()).toBe("login");
    expect(enter).not.toHaveBeenCalled();
  });

  it.each(["before", "while"])(
    "comes back to it after a navigation that is refused, started %s they are asked",
    async (when) => {
      await start();
      const answers: Array<(ok: boolean) => void> = [];
      router.beforeEach((_to, _from, next) => {
        answers.push(next as (ok: boolean) => void);
      });
      if (when === "before") void navigate("/refused");
      add();
      await wait();
      if (when === "while") void navigate("/refused");
      await wait();
      for (let i = 0; i < 4; i++) {
        for (const next of answers.splice(0)) next(true);
        await wait();
      }
      expect(shown()).toBe("late");
      expect(route().path).toBe("/late");
    },
  );

  it("comes back to it after any number of them", async () => {
    await start();
    host.appendChild(outlet());
    router.addRoute({ path: "/late", component: page("late") });
    for (let i = 0; i < 4; i++) await navigate("/refused");
    await wait();
    expect(shown()).toBe("late");
  });

  it("works in a memory router, whose address is its own", async () => {
    ({ router } = createMemoryRouter(BASE));
    await wait();
    await navigate("/late?b=2");
    const enter = vi.fn<Guard>(() => true);
    add(enter);
    await wait();
    expect(shown()).toBe("late");
    expect(route()).toMatchObject({ path: "/late", query: { b: "2" } });
    expect(enter).toHaveBeenCalledTimes(1);
    router.back();
    await wait();
    expect(shown()).toBe("home");
  });

  it("does so without an address of the browser, each time they are asked", async () => {
    router = createRouter(BASE, { mode: "memory" });
    await wait();
    await navigate("/late");
    let answer: (ok: boolean) => void = () => {};
    const enter = vi.fn<Guard>(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    add(enter);
    for (let i = 1; i <= 2; i++) {
      await wait();
      expect(enter).toHaveBeenCalledTimes(2 * i - 1);
      await navigate("/refused");
      await wait();
      expect(enter).toHaveBeenCalledTimes(2 * i);
      answer(i === 2);
      await wait();
      expect(shown()).toBe(i === 2 ? "late" : "");
      if (i === 1) router.addRoute({ path: "/late", component: page("late"), beforeEnter: enter });
    }
  });

  it("comes back to it after a Back that is refused", async () => {
    window.history.replaceState(null, "", "/refused");
    router = createRouter(BASE);
    await wait();
    await navigate("/late");
    const answers: Array<(ok: boolean) => void> = [];
    add(
      () =>
        new Promise((resolve) => {
          answers.push(resolve);
        }),
    );
    await wait();
    window.history.back();
    await wait(50);
    for (const answer of answers) answer(true);
    await wait(30);
    expect(shown()).toBe("late");
    expect(window.location.pathname).toBe("/late");
  });

  it("asks nobody once the router is destroyed or elsewhere", async () => {
    await start();
    const enter = vi.fn<Guard>(() => true);
    add(enter);
    destroyRouter();
    await wait();
    expect(enter).not.toHaveBeenCalled();
  });

  it("makes the scroll of the address for the page, and no other", async () => {
    const scrolls: number[] = [];
    vi.stubGlobal("scrollTo", (_x: number, y: number) => scrolls.push(y));
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb));
    const hook = vi.fn(() => ({ x: 0, y: document.getElementById("late") ? 70 : 0 }));
    await start({ scrollBehavior: hook });
    await navigate("/late");
    await wait();
    const asked = hook.mock.calls.length;
    scrolls.length = 0;
    add();
    await wait(30);
    expect(shown()).toBe("late");
    expect(hook).toHaveBeenCalledTimes(asked);
    expect(scrolls).toEqual([]);
  });

  it("scrolls for the page their redirect leads to", async () => {
    vi.stubGlobal("scrollTo", () => {});
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb));
    const hook = vi.fn(() => null);
    await start({ scrollBehavior: hook });
    hook.mockClear();
    add(() => "/login");
    await wait(30);
    expect(shown()).toBe("login");
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith(expect.objectContaining({ path: "/login" }), expect.anything(), null);
  });

  it("scrolls to the element of the hash, which comes with the page", async () => {
    window.history.replaceState(null, "", "/late#late");
    const scrolls: number[] = [];
    vi.stubGlobal("scrollTo", (_x: number, y: number) => scrolls.push(y));
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb));
    const asked: unknown[] = [];
    await start({
      scrollBehavior: (to) => {
        asked.push(to.matched.length);
        return document.getElementById(to.hash) ? { x: 0, y: 70 } : null;
      },
    });
    add();
    await wait(30);
    expect(shown()).toBe("late");
    expect(scrolls).toEqual([70]);
    // The second time with the page that is there then.
    expect(asked).toEqual([0, 1]);
  });
});

describe("navigate() in an effect", () => {
  it("does not run the effect again for what the navigation reads", async () => {
    window.history.replaceState(null, "", "/");
    router = createRouter([...BASE, { path: "/a", component: page("a") }]);
    await wait();
    const [allowed, setAllowed] = signal(true);
    router.beforeEach((_to, _from, next) => next(allowed()));
    const [target, setTarget] = signal("/a");
    const run = vi.fn(() => void navigate(target()));
    const stop = effect(run);
    await wait();
    expect(route().path).toBe("/a");
    expect(run).toHaveBeenCalledTimes(1);
    await navigate("/login");
    await wait();
    expect(route().path).toBe("/login");
    setAllowed(false);
    setAllowed(true);
    await wait();
    expect(run).toHaveBeenCalledTimes(1);
    setTarget("/");
    await wait();
    expect(route().path).toBe("/");
    expect(run).toHaveBeenCalledTimes(2);
    stop();
  });
});

describe.each([
  ["Route()", Route],
  ["KeepAliveRoute()", KeepAliveRoute],
])("%s mounted after the table has another page for the current address", (_name, outlet) => {
  const NOT_FOUND: RouteDef = { path: "*", component: page("not found") };
  const mount = () => {
    host.appendChild(outlet());
  };
  /** The router is at `/late`, with the page `was`. */
  const start = async (was: RouteDef[]) => {
    router = createRouter([...BASE, ...was]);
    await wait();
    expect(route().matched).toHaveLength(1);
  };

  const CHANGES: [string, RouteDef[], (late: RouteDef) => void][] = [
    ["a page is added over a wildcard", [NOT_FOUND], (late) => router.addRoute(late)],
    ["updateRoutes() has a page for it", [NOT_FOUND], (late) => router.updateRoutes([...BASE, late, NOT_FOUND])],
    ["its page is replaced", [{ path: "/late", component: page("old") }], (late) => router.addRoute(late)],
    [
      "its page is removed, over a pattern",
      [{ path: "/late", component: page("old") }],
      (late) => {
        router.addRoute({ ...late, path: "/:any" } as RouteDef);
        router.removeRoute("/late");
      },
    ],
  ];

  it.each(CHANGES)("asks the guards of the new one when %s, and shows it", async (_change, was, change) => {
    await start(was);
    let answer: (ok: boolean) => void = () => {};
    const enter = vi.fn<Guard>(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    change({ path: "/late", component: page("late"), beforeEnter: enter });
    mount();
    mount();
    await wait();
    expect(shown()).toBe("");
    expect(enter).toHaveBeenCalledTimes(1);
    answer(true);
    await wait();
    expect(shown()).toBe("late late");
    mount();
    await wait();
    expect(shown()).toBe("late late late");
    expect(enter).toHaveBeenCalledTimes(1);
    expect(window.location.href).toMatch(/\/late\?a=1#part$/);
    expect(window.history.state).toEqual({ mine: 1 });
  });

  it.each(CHANGES)("shows nothing if they refuse when %s, until a navigation", async (_c, was, change) => {
    await start(was);
    let allowed = false;
    const enter = vi.fn<Guard>(() => allowed);
    change({ path: "/late", component: page("late"), beforeEnter: enter });
    mount();
    await wait();
    expect(shown()).toBe("");
    expect(enter).toHaveBeenCalledTimes(1);
    allowed = true;
    mount();
    await wait();
    expect(shown()).toBe("");
    expect(enter).toHaveBeenCalledTimes(1);
    await navigate("/late?a=1#part");
    await wait();
    expect(shown()).toBe("late late");
    expect(enter).toHaveBeenCalledTimes(2);
  });

  it("follows their redirect", async () => {
    await start([NOT_FOUND]);
    router.addRoute({ path: "/late", component: page("late"), beforeEnter: () => "/login" });
    mount();
    await wait();
    expect(shown()).toBe("login");
  });

  it.each(["fails", "is replaced"])("asks when a navigation to it %s before it is mounted", async (how) => {
    const old: RouteDef = { path: "/late", component: page("old") };
    await start([old]);
    router.updateRoutes([...BASE, { path: "/late", component: page("late") }]);
    let answer: (result: Error) => void = () => {};
    const stop = router.beforeEach((to, _from, next) => {
      if (to.path === "/late") answer = next;
      else next();
    });
    const going = navigate("/late?a=1#part");
    await wait();
    if (how === "fails") answer(new Error("net"));
    else await navigate("/refused");
    expect((await going).success).toBe(false);
    stop();
    mount();
    await wait();
    expect(shown()).toBe("late");
  });

  it.each(["replaced", "removed"])(
    "shows the page that was %s if it is back, at once or after a refusal",
    async (how) => {
      const old: RouteDef = { path: "/late", component: page("old") };
      await start([old]);
      const leave = () => {
        if (how === "removed") router.removeRoute("/late");
        else router.updateRoutes([...BASE, { path: "/late", component: page("late") }]);
      };
      const comeBack = () => router.updateRoutes([...BASE, old]);
      leave();
      mount();
      comeBack();
      await wait();
      expect(shown()).toBe("old");
      for (const node of [...host.childNodes]) dispose(node);
      host.replaceChildren();
      const stop = router.beforeEach((_to, _from, next) => next(false));
      leave();
      mount();
      await wait();
      expect(shown()).toBe("");
      expect(router.held.size).toBe(1);
      const reads = vi.fn(comeBack);
      const end = effect(reads);
      await wait();
      expect(shown()).toBe("old");
      expect(router.held.size).toBe(0);
      // An effect that changes the table does not depend on what the outlets read.
      stop();
      await navigate("/login");
      await wait();
      expect(shown()).toBe("login");
      expect(reads).toHaveBeenCalledTimes(1);
      end();
    },
  );

  it("is forgotten when it is gone while it shows nothing", async () => {
    await start([{ path: "/late", component: page("old") }]);
    router.beforeEach((_to, _from, next) => next(false));
    router.addRoute({ path: "/late", component: page("late") });
    mount();
    await wait();
    expect(router.held.size).toBe(1);
    for (const node of [...host.childNodes]) dispose(node);
    expect(router.held.size).toBe(0);
  });

  it("shows nothing of a page that is gone", async () => {
    await start([{ path: "/late", component: page("late") }]);
    router.removeRoute("/late");
    mount();
    await wait();
    expect(shown()).toBe("");
    expect(route()).toMatchObject({ path: "/late", matched: [] });
  });

  it("asks nobody when the table has the same page, also written again", async () => {
    const late = page("late");
    await start([{ path: "/late", component: late }]);
    const each = vi.fn<NavigationGuard>((_to, _from, next) => next());
    router.beforeEach(each);
    router.addRoute({ path: "/more", component: page("more") });
    mount();
    await wait();
    expect(shown()).toBe("late");
    router.updateRoutes([...BASE, { path: "/late", component: late }]);
    mount();
    await wait();
    expect(shown()).toBe("late late");
    expect(each).not.toHaveBeenCalled();
  });

  it("asks the guards of a record with another path that has the same component", async () => {
    const component = page("late");
    await start([{ path: "/late", component }]);
    const enter = vi.fn<Guard>(() => true);
    router.addRoute({ path: "/:any", component, beforeEnter: enter });
    router.removeRoute("/late");
    mount();
    await wait();
    expect(enter).toHaveBeenCalledTimes(1);
    expect(shown()).toBe("late");
    expect(route().params).toEqual({ any: "late" });
  });

  it("shows what an outlet shows that was there before, whose page is not built again", async () => {
    await start([NOT_FOUND]);
    mount();
    await wait();
    const [before] = host.children;
    router.addRoute({ path: "/late", component: page("late") });
    mount();
    await wait();
    expect(shown()).toBe("not found not found");
    expect(host.children[0]).toBe(before);
    await navigate("/late?a=1#part");
    await wait();
    expect(shown()).toBe("late late");
  });

  it.each(["disposed", "only removed"])("asks when the outlet that was there before is %s", async (how) => {
    await start([NOT_FOUND]);
    mount();
    await wait();
    router.addRoute({ path: "/late", component: page("late") });
    if (how === "disposed") {
      const kept = [...host.childNodes];
      for (const node of kept) dispose(node);
    }
    host.replaceChildren();
    mount();
    await wait();
    expect(shown()).toBe("late");
  });

  it("goes where a navigation under way leads, and to the page if it is refused", async () => {
    await start([NOT_FOUND]);
    const answers: Array<(ok: boolean) => void> = [];
    router.beforeEach((to, _from, next) => {
      if (to.path === "/login") answers.push(next as (ok: boolean) => void);
      else next();
    });
    void navigate("/login");
    await wait();
    router.addRoute({ path: "/late", component: page("late") });
    mount();
    await wait();
    expect(shown()).toBe("");
    answers.pop()?.(false);
    await wait();
    expect(shown()).toBe("late");
  });
});

it.each(["the same", "a lazy"])(
  "shows a page that updateRoutes() adds inside the layout, with %s child",
  async (kind) => {
    window.history.replaceState(null, "", "/app");
    const layout = (() => {
      const el = document.createElement("section");
      el.appendChild(Outlet());
      return el;
    }) as Component;
    const enter = vi.fn<Guard>(() => true);
    const other: RouteDef =
      kind === "a lazy"
        ? { path: "other", lazy: () => Promise.resolve({ default: page("other") }) }
        : { path: "other", component: page("other") };
    const app = (children: RouteDef[]): RouteDef[] => [{ path: "/app", component: layout, children }];
    router = createRouter(app([other]));
    host.appendChild(Route());
    await wait();
    expect([shown(), route().matched.length]).toEqual(["", 1]);
    router.updateRoutes(app([other, { path: "", component: page("index"), beforeEnter: enter }]));
    await wait();
    expect([shown(), route().matched.length]).toEqual(["index", 2]);
    expect(enter).toHaveBeenCalledTimes(1);
  },
);

it("shows the page the guards let in, in an outlet of a layout that arrives after the table has changed", async () => {
  window.history.replaceState(null, "", "/layout/in");
  let arrive = () => {};
  const layout = (() => {
    const el = document.createElement("section");
    el.appendChild(KeepAliveRoute());
    return el;
  }) as Component;
  router = createRouter(
    [
      {
        path: "/layout",
        lazy: () =>
          new Promise<{ default: Component }>((resolve) => {
            arrive = () => resolve({ default: layout });
          }),
        children: [{ path: "in", component: page("in") }],
      },
    ],
    { loading: false },
  );
  host.appendChild(KeepAliveRoute());
  await wait();
  router.addRoute({ path: "in", component: page("in 2") }, "/layout");
  arrive();
  await wait();
  expect(shown()).toBe("in");
});

describe.each([
  ["no page", []],
  ["the page for all others", [{ path: "*", component: page("none") }]],
])("at an address with repeated slashes that had %s", (_name, others) => {
  const table = () => [{ path: "/", component: page("home") }, ...others] as RouteDef[];
  const before = others.length ? "none" : "";

  beforeEach(() => window.history.replaceState(null, "", "/docs//intro"));

  it("shows a page that is added for it, and keeps it when the table changes", async () => {
    router = createRouter(table());
    host.appendChild(Route());
    await wait();
    expect(shown()).toBe(before);
    const beforeEnter = vi.fn(() => true);
    router.addRoute({ path: "/docs/intro", component: page("intro"), beforeEnter });
    await wait();
    // The page for all others is on screen, and stays until the next navigation.
    if (before) await navigate("/docs//intro");
    await wait();
    expect([shown(), route().path]).toEqual(["intro", "/docs/intro"]);
    router.addRoute({ path: "/other", component: page("other") });
    await wait();
    expect([shown(), beforeEnter.mock.calls.length]).toEqual(["intro", 1]);
  });

  it("does not ask a guard that has refused the page again for another change of the table", async () => {
    router = createRouter(table());
    if (!before) host.appendChild(Route());
    await wait();
    const beforeEnter = vi.fn(() => false);
    router.addRoute({ path: "/docs/intro", component: page("intro"), beforeEnter });
    if (before) host.appendChild(Route());
    await wait();
    router.addRoute({ path: "/other", component: page("other") });
    await wait();
    expect([shown(), beforeEnter.mock.calls.length]).toEqual(["", 1]);
  });

  it("makes no other history entry for the page that is added", async () => {
    router = createRouter(table());
    host.appendChild(Route());
    await wait();
    router.addRoute({ path: "/docs/intro", component: page("intro") });
    const push = vi.spyOn(window.history, "pushState");
    await navigate("/docs//intro");
    await wait();
    expect([shown(), push.mock.calls.length]).toEqual(["intro", 0]);
    push.mockRestore();
  });

  it("shows a page that a guard adds while it is asked", async () => {
    router = createRouter(table(), { mode: "memory", url: "/" } as never);
    host.appendChild(Route());
    await wait();
    const stop = router.beforeEach((_to, _from, next) => {
      stop();
      router.addRoute({ path: "/docs/intro", component: page("intro") });
      next();
    });
    await navigate("/docs//intro");
    await wait();
    expect([shown(), route().path, route().matched.length]).toEqual(["intro", "/docs/intro", 1]);
  });
});

it("makes a history entry for a path whose param has one slash less", async () => {
  router = createRouter([{ path: "/proxy/:url*", component: page("proxy") }]);
  await navigate("/proxy/a//b");
  const push = vi.spyOn(window.history, "pushState");
  await navigate("/proxy/a/b");
  expect(push).toHaveBeenCalledTimes(1);
  push.mockRestore();
});

describe.each([
  ["Route()", Route],
  ["KeepAliveRoute()", KeepAliveRoute],
])("%s and a guard that writes the table anew each time", (_name, outlet) => {
  it.each(["at once", "with a change before"])("shows the page in an outlet that is mounted again, %s", async (how) => {
    window.history.replaceState(null, "", "/");
    const routes = () => [{ path: "/", component: page("home") }];
    router = createRouter(routes());
    const guard = vi.fn<NavigationGuard>((_to, _from, next) => {
      router.updateRoutes(routes());
      next();
    });
    router.beforeEach(guard);
    const first = outlet();
    host.appendChild(first);
    await wait();
    expect(shown()).toBe("home");
    dispose(host);
    host.replaceChildren();
    if (how !== "at once") router.addRoute({ path: "/other", component: page("other") });
    await wait();
    guard.mockClear();
    host.appendChild(outlet());
    await wait(100);
    expect(shown()).toBe("home");
    const { length } = guard.mock.calls;
    expect(length).toBeLessThan(5);
    await wait(700);
    expect(guard).toHaveBeenCalledTimes(length);
    await expect(navigate("/")).resolves.toMatchObject({ reason: "duplicate" });
  });
});

it("asks a guard that adds a page and refuses it less and less often", async () => {
  vi.useFakeTimers();
  try {
    router = createRouter(BASE);
    await vi.advanceTimersByTimeAsync(10);
    const guard = vi.fn<NavigationGuard>((_to, _from, next) => {
      router.addRoute({ path: "/late", component: page("late") });
      next(false);
    });
    const stop = router.beforeEach(guard);
    router.addRoute({ path: "/late", component: page("late") });
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(guard.mock.calls.length).toBeLessThan(200);
    guard.mockClear();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(guard.mock.calls.length).toBeLessThan(20);
    // The reader is not held up by that.
    stop();
    await expect(navigate("/late")).resolves.toMatchObject({ success: true });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
