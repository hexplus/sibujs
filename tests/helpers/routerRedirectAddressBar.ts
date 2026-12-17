/**
 * Shared cases for a navigation that resolves the URL the browser is already
 * on (the initial location, a back/forward entry, a hashchange) and that a
 * guard or a `redirect` record moves elsewhere. The address bar must show the
 * route that commits: that entry is REPLACED (no entry pushed) and its
 * `history.state` is kept, the router's scroll key included.
 *
 * Run under jsdom and happy-dom with their real `history` implementations.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  createRouter,
  destroyRouter,
  navigate,
  type RouteContext,
  type RouteDef,
  route,
  beforeEach as routerBeforeEach,
  beforeResolve as routerBeforeResolve,
  routerReady,
} from "../../src/plugins/router";

const comp = () => () => document.createElement("div");
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

let signedIn = false;
const only = (access: "app" | "sign-in") => (to: RouteContext) => {
  if (access === "app") return signedIn ? true : `/sign-in?next=${encodeURIComponent(to.path)}`;
  return signedIn ? "/tenants" : true;
};

export const appRoutes = (): RouteDef[] => [
  { path: "/", redirect: "/tenants" },
  { path: "/sign-in", component: comp(), beforeEnter: only("sign-in") },
  { path: "/tenants", component: comp(), beforeEnter: only("app") },
  { path: "/other", component: comp() },
  { path: "/multi", redirect: "/tenants?x=1&x=2#frag" },
  { path: "*", component: comp(), beforeEnter: only("app") },
];

/** The route location the address bar holds. */
function addressBar(mode: "history" | "hash", base = ""): string {
  if (mode === "hash") return location.hash.slice(1) || "/";
  let p = location.pathname;
  if (base && (p === base || p.startsWith(`${base}/`))) p = p.slice(base.length) || "/";
  return p + location.search + location.hash;
}

/** The committed route as a location, every value of a repeated key included. */
function routeLocation(r: RouteContext): string {
  const qs = new URLSearchParams();
  for (const [k, vs] of Object.entries(r.queryAll)) for (const v of vs) qs.append(k, v);
  const s = qs.toString();
  return r.path + (s ? `?${s}` : "") + (r.hash ? `#${r.hash}` : "");
}

function startAt(url: string, state: unknown = { app: "kept" }): void {
  history.replaceState(state, "", url);
}

export function defineRedirectAddressBarCases(env: string, opts: { exactTraversalLength: boolean }): void {
  afterEach(() => {
    destroyRouter();
    signedIn = false;
    history.replaceState(null, "", "/");
  });

  describe(`[${env}] a redirected initial navigation updates the address bar`, () => {
    it("history mode: a beforeEnter redirect replaces the entry and keeps its state", async () => {
      startAt("/tenants");
      const len = history.length;
      createRouter(appRoutes(), { mode: "history" });
      await routerReady();
      expect(route().path).toBe("/sign-in");
      expect(addressBar("history")).toBe("/sign-in?next=%2Ftenants");
      expect(addressBar("history")).toBe(routeLocation(route()));
      expect(history.length).toBe(len);
      expect(history.state).toEqual({ app: "kept" });
    });

    it("history mode: a redirect record, then a guard (/ -> /tenants -> /sign-in)", async () => {
      startAt("/");
      const len = history.length;
      createRouter(appRoutes(), { mode: "history" });
      await routerReady();
      expect(addressBar("history")).toBe("/sign-in?next=%2Ftenants");
      expect(history.length).toBe(len);
    });

    it("history mode: a redirect record alone (/ -> /tenants)", async () => {
      signedIn = true;
      startAt("/");
      createRouter(appRoutes(), { mode: "history" });
      await routerReady();
      expect(route().path).toBe("/tenants");
      expect(addressBar("history")).toBe("/tenants");
    });

    it("history mode: repeated query keys and the hash of the target are written", async () => {
      signedIn = true;
      startAt("/multi");
      createRouter(appRoutes(), { mode: "history" });
      await routerReady();
      expect(routeLocation(route())).toBe("/tenants?x=1&x=2#frag");
      expect(addressBar("history")).toBe("/tenants?x=1&x=2#frag");
    });

    it("history mode under a base", async () => {
      startAt("/app/tenants");
      const len = history.length;
      createRouter(appRoutes(), { mode: "history", base: "/app" });
      await routerReady();
      expect(location.pathname).toBe("/app/sign-in");
      expect(addressBar("history", "/app")).toBe("/sign-in?next=%2Ftenants");
      expect(history.length).toBe(len);
    });

    it("hash mode: the fragment is rewritten, the document URL kept", async () => {
      startAt("/index.html?v=1#/tenants");
      const len = history.length;
      createRouter(appRoutes(), { mode: "hash" });
      await routerReady();
      expect(route().path).toBe("/sign-in");
      expect(addressBar("hash")).toBe("/sign-in?next=%2Ftenants");
      expect(location.pathname + location.search).toBe("/index.html?v=1");
      expect(history.length).toBe(len);
    });

    it("the entry keeps the router's scroll key", async () => {
      startAt("/tenants");
      createRouter(appRoutes(), { mode: "history", scrollBehavior: () => ({ x: 0, y: 0 }) });
      // The router tagged the starting entry when it was created.
      const tagged = { ...(history.state as Record<string, unknown>) };
      expect(Object.keys(tagged)).toContain("__sibuRouterScrollKey");
      await routerReady();
      expect(location.pathname).toBe("/sign-in");
      expect(history.state).toEqual(tagged);
    });

    it("a router beforeEach redirect", async () => {
      startAt("/other");
      createRouter(appRoutes(), { mode: "history" });
      routerBeforeEach((to, _from, next) => next(to.path === "/other" ? "/sign-in" : undefined));
      await routerReady();
      expect(addressBar("history")).toBe("/sign-in");
    });

    it("a router beforeResolve redirect", async () => {
      startAt("/other");
      createRouter(appRoutes(), { mode: "history" });
      routerBeforeResolve((to, _from, next) => next(to.path === "/other" ? "/sign-in" : undefined));
      await routerReady();
      expect(addressBar("history")).toBe("/sign-in");
    });

    it("an initial location that is not redirected is not written", async () => {
      signedIn = true;
      startAt("/tenants?b=2&a=1#x", { app: "kept" });
      const writes: string[] = [];
      const replace = history.replaceState.bind(history);
      history.replaceState = (...args: Parameters<History["replaceState"]>) => {
        writes.push(String(args[2]));
        replace(...args);
      };
      try {
        createRouter(appRoutes(), { mode: "history" });
        await routerReady();
      } finally {
        history.replaceState = replace;
      }
      expect(writes).toEqual([]);
      expect(addressBar("history")).toBe("/tenants?b=2&a=1#x");
    });
  });

  describe(`[${env}] a redirected back/forward traversal updates the address bar`, () => {
    it("Back onto a guarded page after signing out shows the redirect target", async () => {
      signedIn = true;
      startAt("/tenants");
      createRouter(appRoutes(), { mode: "history" });
      await routerReady();
      await navigate("/other");
      const len = history.length;
      signedIn = false;
      history.back();
      await settle();
      expect(route().path).toBe("/sign-in");
      expect(addressBar("history")).toBe("/sign-in?next=%2Ftenants");
      // happy-dom drops the forward entries on any replaceState after a
      // traversal (a browser keeps them), so the length is exact only in jsdom
      // and the browser suite.
      if (opts.exactTraversalLength) expect(history.length).toBe(len);
    });

    it("hash mode: a hashchange whose guard redirects rewrites the fragment", async () => {
      signedIn = true;
      startAt("/index.html#/other");
      createRouter(appRoutes(), { mode: "hash" });
      await routerReady();
      signedIn = false;
      location.hash = "#/tenants";
      await settle();
      expect(route().path).toBe("/sign-in");
      expect(addressBar("hash")).toBe("/sign-in?next=%2Ftenants");
    });
  });

  describe(`[${env}] navigations the app starts keep their own history write`, () => {
    it("a push whose guard redirects pushes one entry, at the target", async () => {
      signedIn = true;
      startAt("/other");
      createRouter(appRoutes(), { mode: "history" });
      await routerReady();
      const len = history.length;
      signedIn = false;
      await navigate("/tenants");
      expect(addressBar("history")).toBe("/sign-in?next=%2Ftenants");
      expect(history.length).toBe(len + 1);
    });

    it("a replace whose guard redirects replaces", async () => {
      signedIn = true;
      startAt("/other");
      createRouter(appRoutes(), { mode: "history" });
      await routerReady();
      const len = history.length;
      signedIn = false;
      await navigate("/tenants", { replace: true });
      expect(addressBar("history")).toBe("/sign-in?next=%2Ftenants");
      expect(history.length).toBe(len);
    });
  });
}
