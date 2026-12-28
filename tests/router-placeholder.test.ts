/**
 * What an outlet shows before the first navigation is through. The router starts
 * with a route at `/` that no guard has seen: a page there must not be built
 * for it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispose } from "../src/core/rendering/dispose";
import {
  type Component,
  createMemoryRouter,
  createRouter,
  destroyRouter,
  KeepAliveRoute,
  type NavigationGuard,
  Route,
  RouterLink,
  type SibuRouter,
} from "../src/plugins/router";

const wait = (ms = 10) => new Promise((r) => setTimeout(r, ms));

const page = (text = ""): HTMLElement => {
  const el = document.createElement("div");
  el.textContent = text;
  return el;
};

describe.each([
  ["Route()", Route],
  ["KeepAliveRoute()", KeepAliveRoute],
])("%s before the first navigation is through", (_name, outlet) => {
  let host: HTMLElement;
  let build: ReturnType<typeof vi.fn<() => HTMLElement>>;
  let router: SibuRouter;

  beforeEach(() => {
    window.history.replaceState(null, "", "/");
    host = document.body.appendChild(document.createElement("div"));
    build = vi.fn(() => page("dashboard"));
  });

  afterEach(() => {
    dispose(host);
    host.remove();
    destroyRouter();
  });

  const routes = () => [
    { path: "/", component: build as Component },
    { path: "/login", component: (() => document.createElement("form")) as Component },
    { path: "/about", component: (() => page("about")) as Component },
  ];
  const start = (guard: NavigationGuard) => {
    router = createRouter(routes());
    router.beforeEach(guard);
    host.appendChild(outlet());
  };

  it("shows nothing while the guards decide", async () => {
    let allow = () => {};
    start((_to, _from, next) => {
      allow = () => next();
    });
    await wait();
    expect(build).not.toHaveBeenCalled();
    allow();
    await wait();
    expect(host.textContent).toBe("dashboard");
    expect(build).toHaveBeenCalledTimes(1);
  });

  it("nor once they have refused it, until it is allowed", async () => {
    let allowed = false;
    start((_to, _from, next) => next(allowed ? undefined : false));
    await wait();
    expect(build).not.toHaveBeenCalled();
    // Another outlet, of that time.
    const second = document.body.appendChild(document.createElement("div"));
    second.appendChild(outlet());
    await wait();
    expect(build).not.toHaveBeenCalled();
    dispose(second);
    second.remove();
    allowed = true;
    await router.replace("/");
    await wait();
    expect(host.textContent).toBe("dashboard");
  });

  it("nor when they lead elsewhere", async () => {
    start((to, _from, next) => next(to.path === "/" ? "/login" : undefined));
    await wait();
    expect(host.querySelector("form")).not.toBeNull();
    expect(build).not.toHaveBeenCalled();
  });

  it.each([
    ["/", "dashboard"],
    ["/about", "about"],
  ])("shows the page at %s when a navigation made at startup comes to nothing", async (path, text) => {
    window.history.replaceState(null, "", path);
    const seen: string[] = [];
    router = createRouter(routes());
    router.beforeEach((to, _from, next) => {
      seen.push(to.path);
      setTimeout(() => next(to.path !== "/login"));
    });
    host.appendChild(outlet());
    const refused = router.push("/login");
    await expect(refused).resolves.toMatchObject({ success: false, reason: "guard" });
    await router.whenNavigated();
    expect(router.initialOutcome?.result).toMatchObject({ success: true, route: { path } });
    await wait();
    expect(host.textContent).toBe(text);
    expect(seen).toEqual(["/login", path]);
    // Only at startup.
    await router.push("/login");
    expect(seen).toEqual(["/login", path, "/login"]);
  });

  it("also when it took the place of the location while a guard decided about that", async () => {
    let asked = 0;
    start((to, _from, next) => {
      if (to.path === "/login") next(false);
      else if (++asked > 1) next();
    });
    await wait();
    await router.push("/login");
    await wait();
    expect(host.textContent).toBe("dashboard");
  });

  it("asks the guards once when they refuse the location too", async () => {
    const seen: string[] = [];
    start((to, _from, next) => {
      seen.push(to.path);
      next(false);
    });
    await router.push("/login");
    await router.whenNavigated();
    await wait();
    expect(seen).toEqual(["/login", "/"]);
    expect(router.initialOutcome?.result).toMatchObject({ success: false, reason: "guard" });
    await router.push("/login");
    expect(seen).toEqual(["/login", "/", "/login"]);
  });

  it("asks the guards once when it is a navigation to the location that they refuse", async () => {
    window.history.replaceState(null, "", "/about?a=1");
    const seen: string[] = [];
    start((to, _from, next) => {
      seen.push(to.path);
      next(false);
    });
    await router.push("/about?a=1");
    await router.whenNavigated();
    await wait();
    expect(seen).toEqual(["/about"]);
    expect(router.initialOutcome?.result).toMatchObject({ success: false, reason: "guard" });
    expect(host.textContent).toBe("");
  });

  it("asks for the location when a name that no route has led nowhere", async () => {
    start((_to, _from, next) => next());
    await expect(router.push({ name: "typo" })).resolves.toMatchObject({ success: false, reason: "error" });
    await wait();
    expect(host.textContent).toBe("dashboard");
  });

  it("asks for the location when no address can be built for the target", async () => {
    start((_to, _from, next) => next());
    router.addRoute({ path: "/files/:path*", name: "files", component: (() => page("files")) as Component });
    await expect(router.push({ name: "files", params: { path: "a/../b" } })).resolves.toMatchObject({
      success: false,
      reason: "error",
    });
    await wait();
    expect(host.textContent).toBe("dashboard");
  });

  it("ends when a guard of the location starts what is refused", async () => {
    const seen: string[] = [];
    start((to, _from, next) => {
      seen.push(to.path);
      // Not without end if the router does not stop it.
      if (to.path === "/" && seen.length < 100) void router.push("/login");
      next(false);
    });
    await router.whenNavigated();
    await wait();
    // As many rounds as a redirect may have hops.
    expect(seen.slice(0, 4)).toEqual(["/", "/login", "/", "/login"]);
    expect(seen).toHaveLength(22);
    expect(router.isNavigating).toBe(false);
    expect(router.initialOutcome?.result).toMatchObject({ success: false });
  });

  it("marks no link as the current page until then", async () => {
    window.history.replaceState(null, "", "/about");
    let allow = () => {};
    start((_to, _from, next) => {
      allow = () => next();
    });
    const links = ["/", "/about"].map((to) => host.appendChild(RouterLink({ to }, to)));
    const current = () => links.map((link) => link.getAttribute("aria-current"));
    await wait();
    expect(current()).toEqual([null, null]);
    expect(links[0].className).toBe("");
    allow();
    await wait();
    expect(current()).toEqual([null, "page"]);
  });

  it.each(["updateRoutes()", "addRoute()"])("shows a page at / that comes later, by %s", async (by) => {
    router = createRouter([{ path: "/login", component: (() => page()) as Component }]);
    await wait();
    expect(router.initialOutcome?.result).toMatchObject({ success: true, route: { matched: [] } });
    if (by === "addRoute()") router.addRoute(routes()[0]);
    else router.updateRoutes(routes());
    host.appendChild(outlet());
    await wait();
    expect(host.textContent).toBe("dashboard");
  });

  it("shows the page it was opened with after any number of refused navigations", async () => {
    router = createRouter([...routes(), { path: "/no", component: build as Component, beforeEnter: () => false }]);
    host.appendChild(outlet());
    for (let i = 0; i < 4; i++) await router.navigate(i % 2 ? "/no?a=1" : "/no");
    await wait();
    expect(host.textContent).toBe("dashboard");
  });

  it("shows the first page of a memory router after a refused navigation, also without a URL", async () => {
    router = createRouter([...routes(), { path: "/no", component: build as Component, beforeEnter: () => false }], {
      mode: "memory",
    });
    host.appendChild(outlet());
    await expect(router.navigate("/no")).resolves.toMatchObject({ success: false });
    await wait();
    expect(host.textContent).toBe("dashboard");
    expect(build).toHaveBeenCalledTimes(1);
  });

  it("shows the page of a memory router", async () => {
    createMemoryRouter(routes());
    host.appendChild(outlet());
    await wait();
    expect(host.textContent).toBe("dashboard");
    expect(build).toHaveBeenCalledTimes(1);
  });
});
