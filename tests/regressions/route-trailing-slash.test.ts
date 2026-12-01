import { afterEach, describe, expect, it } from "vitest";
import { joinRoutePath } from "../../src/plugins/routePattern";
import { createRouter, destroyRouter, type RouteDef } from "../../src/plugins/router";
import { createSSRRouter, resolveServerRoute, type SSRRouteDef } from "../../src/plugins/routerSSR";

// `joinRoutePath()` dropped every trailing slash, so a nested route declared
// `"profile/"` was indexed as `/settings/profile` and strict matching (the
// default) could not tell it from `/settings/profile/`. The SSR resolver also
// dropped the trailing slash of every route and URL, so it rendered a route for
// a URL the browser router (strict) left unmatched. Both now honor
// `trailingSlash`, strict by default, and agree. An index child (`""`, `"/"`)
// keeps its parent's trailing slash, so under `/account/` it is `/account/`.

const page = () => document.createElement("div");

const routes = [
  { path: "/about/", name: "about", component: page },
  { path: "/contact", name: "contact", component: page },
  { path: "/files/*", name: "files", component: page },
  {
    path: "/settings",
    name: "settings",
    component: page,
    children: [
      { path: "profile/", name: "profile", component: page },
      { path: "billing", name: "billing", component: page },
    ],
  },
  {
    path: "/account/",
    name: "account",
    component: page,
    children: [
      { path: "", name: "account-home", component: page },
      { path: "orders", name: "orders", component: page },
    ],
  },
  {
    path: "/team/",
    name: "team",
    component: page,
    children: [{ path: "/", name: "team-home", component: page }],
  },
];

const urls = [
  "/about",
  "/about/",
  "/contact",
  "/contact/",
  "/files",
  "/files/",
  "/settings",
  "/settings/",
  "/settings/profile",
  "/settings/profile/",
  "/settings/billing",
  "/settings/billing/",
  "/account",
  "/account/",
  "/account/orders",
  "/account/orders/",
  "/team",
  "/team/",
];

const settle = () => new Promise((r) => setTimeout(r, 0));

/** The name of the route the browser router lands on for `url`, or null. */
async function browserMatch(url: string, trailingSlash: "strict" | "ignore"): Promise<string | null> {
  const router = createRouter(routes as RouteDef[], { mode: "memory", url, trailingSlash });
  await settle();
  const matched = router.currentRoute.matched;
  const name = matched.length ? ((matched[matched.length - 1] as { name?: string }).name ?? null) : null;
  destroyRouter();
  return name;
}

function serverMatch(url: string, trailingSlash: "strict" | "ignore"): string | null {
  const { route, component } = resolveServerRoute(url, routes as SSRRouteDef[], { trailingSlash });
  return component ? (route.name ?? null) : null;
}

afterEach(() => destroyRouter());

describe("joinRoutePath trailing slash", () => {
  it("drops it by default and for an index child", () => {
    expect(joinRoutePath("/settings", "profile/")).toBe("/settings/profile");
    expect(joinRoutePath("/settings", "/", true)).toBe("/settings");
    expect(joinRoutePath("/settings", "", true)).toBe("/settings");
  });

  it("keeps the child's own trailing slash when asked", () => {
    expect(joinRoutePath("/settings", "profile/", true)).toBe("/settings/profile/");
    expect(joinRoutePath("/settings/", "profile", true)).toBe("/settings/profile");
    expect(joinRoutePath("", "/about/", true)).toBe("/about/");
  });

  it("keeps the parent's trailing slash for an index child when asked", () => {
    expect(joinRoutePath("/settings/", "", true)).toBe("/settings/");
    expect(joinRoutePath("/settings/", "/", true)).toBe("/settings/");
    expect(joinRoutePath("/settings/", "", false)).toBe("/settings");
    expect(joinRoutePath("/", "", true)).toBe("/");
  });
});

describe("trailing slash: browser router", () => {
  it("strict: a nested `profile/` matches only the URL with the slash", async () => {
    expect(await browserMatch("/settings/profile/", "strict")).toBe("profile");
    expect(await browserMatch("/settings/profile", "strict")).toBeNull();
  });

  it("strict: an index child under `/account/` matches `/account/`", async () => {
    expect(await browserMatch("/account/", "strict")).toBe("account-home");
    expect(await browserMatch("/team/", "strict")).toBe("team-home");
    expect(await browserMatch("/account", "strict")).toBeNull();
  });

  it("ignore: route and URL slashes are both dropped, at any depth", async () => {
    expect(await browserMatch("/settings/profile", "ignore")).toBe("profile");
    expect(await browserMatch("/settings/profile/", "ignore")).toBe("profile");
    expect(await browserMatch("/about", "ignore")).toBe("about");
    expect(await browserMatch("/about/", "ignore")).toBe("about");
  });
});

describe("trailing slash: server resolver", () => {
  it("strict by default: a URL without the route's slash is unmatched", () => {
    expect(resolveServerRoute("/about", routes as SSRRouteDef[]).component).toBeNull();
    expect(resolveServerRoute("/about/", routes as SSRRouteDef[]).component).not.toBeNull();
    expect(resolveServerRoute("/contact/", routes as SSRRouteDef[]).component).toBeNull();
  });

  it("createSSRRouter passes trailingSlash to every method", () => {
    const ssr = createSSRRouter(routes as SSRRouteDef[], { trailingSlash: "ignore" });
    expect(ssr.resolve("/contact/").route.name).toBe("contact");
    expect(ssr.renderToString("/contact/").state.name).toBe("contact");
    expect(ssr.renderToDocument("/contact/")).toContain('"name":"contact"');
  });

  for (const mode of ["strict", "ignore"] as const) {
    it(`${mode}: selects the route the browser router selects, for every URL`, async () => {
      for (const url of urls) {
        expect([url, serverMatch(url, mode)]).toEqual([url, await browserMatch(url, mode)]);
      }
    });
  }
});
