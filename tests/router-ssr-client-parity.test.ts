/**
 * The SSR router and the browser router resolve one URL to the same params
 * and query, so hydration never changes what the page was rendered with.
 *
 *  - Query values: both decode with `URLSearchParams` semantics; `+` is a
 *    space (`?q=hello+world`), `%2B` a literal plus. SSR used to keep the `+`.
 *  - Named rest params (`/files/:path*`): both capture the rest of the path,
 *    zero or more segments. The browser used to match one segment under the
 *    key "path*".
 *  - Route selection: both try an exact path first, then pattern routes
 *    most-specific-first, nested and alias paths included. SSR used to take
 *    the first match in declaration order, so `/:slug` declared before
 *    `/settings` won `/settings` on the server only.
 *  - Bare wildcards (`*`, `/files/*`): both capture `pathMatch` with its
 *    leading slash, and `/files/*` matches `/files`. SSR used to drop the slash
 *    and miss the base path.
 */
import { afterEach, describe, expect, it } from "vitest";
import { buildURL, createRouter, destroyRouter, navigate, route } from "../src/plugins/router";
import { resolveServerRoute, type SSRRouteDef } from "../src/plugins/routerSSR";

const comp = () => () => document.createElement("div");

const defs = (): SSRRouteDef[] => [
  { path: "/", component: comp() },
  { path: "/search", component: comp() },
  { path: "/files/:path*", name: "files", component: comp() },
  { path: "/users/:id", component: comp() },
  { path: "/users/:id/:tab?", component: comp() },
];

async function client(url: string) {
  createRouter(defs() as never, { mode: "history" });
  await navigate(url);
  const r = route();
  return { params: { ...r.params }, query: { ...r.query } };
}

function server(url: string) {
  const { route: r } = resolveServerRoute(url, defs());
  return { params: { ...r.params }, query: { ...r.query } };
}

afterEach(() => {
  destroyRouter();
});

describe("SSR / client route parity", () => {
  const urls = [
    "/search?q=hello+world",
    "/search?q=1%2B1&lang=en",
    "/search?q=a&q=b",
    "/search?q=%E0%A4%A",
    "/files/a/b/c.txt",
    "/files/one",
    "/files",
    "/files/a%20b/c%2Fd",
    "/users/42",
    "/users/42/posts",
  ];

  for (const url of urls) {
    it(`resolves ${url} identically`, async () => {
      const onServer = server(url);
      const onClient = await client(url);
      expect(onClient).toEqual(onServer);
    });
  }

  it("decodes + as a space and %2B as a plus", () => {
    expect(server("/search?q=hello+world").query.q).toBe("hello world");
    expect(server("/search?q=1%2B1").query.q).toBe("1+1");
  });

  it("captures zero or more segments for :path*", async () => {
    expect(server("/files/a/b/c.txt").params).toEqual({ path: "a/b/c.txt" });
    expect(server("/files").params).toEqual({ path: "" });
    expect((await client("/files/a/b/c.txt")).params).toEqual({ path: "a/b/c.txt" });
  });

  it("builds a URL for a named rest route, keeping its slashes", async () => {
    createRouter(defs() as never, { mode: "history" });
    expect(buildURL({ name: "files", params: { path: "docs/read me.md" } })).toBe("/files/docs/read%20me.md");
  });

  it("builds a URL without an omitted optional or rest param", async () => {
    createRouter(
      [
        { path: "/users/:id?", name: "users", component: comp() },
        { path: "/files/:path*", name: "files", component: comp() },
        { path: "/a/:x?/b", name: "mid", component: comp() },
        { path: "/:lang?", name: "root", component: comp() },
      ] as never,
      { mode: "history" },
    );
    expect(buildURL({ name: "users" })).toBe("/users");
    expect(buildURL({ name: "users", params: {} })).toBe("/users");
    expect(buildURL({ name: "users", params: { id: "" } })).toBe("/users");
    expect(buildURL({ name: "users", params: { id: "7" } })).toBe("/users/7");
    expect(buildURL({ name: "files" })).toBe("/files");
    expect(buildURL({ name: "files", params: { path: "" } })).toBe("/files");
    expect(buildURL({ name: "files", query: { q: "x" } })).toBe("/files?q=x");
    expect(buildURL({ name: "mid" })).toBe("/a/b");
    expect(buildURL({ name: "root" })).toBe("/");
    expect(buildURL({ name: "root", params: { lang: "en" } })).toBe("/en");
  });

  it("refuses to build a URL whose param holds a . or .. path segment", async () => {
    createRouter(
      [
        { path: "/files/:path*", name: "files", component: comp() },
        { path: "/users/:id", name: "user", component: comp() },
      ] as never,
      { mode: "history" },
    );
    // `/files/../secret` would resolve to `/secret`.
    expect(() => buildURL({ name: "files", params: { path: "../secret" } })).toThrow(
      /route "files": param "path" has the path segment "\.\."/,
    );
    expect(() => buildURL({ name: "files", params: { path: "a/./b" } })).toThrow(/path segment "\."/);
    expect(() => buildURL({ name: "user", params: { id: ".." } })).toThrow(/param "id"/);
    // Dots inside a segment are ordinary text.
    expect(buildURL({ name: "files", params: { path: "a/..b/.c/d.." } })).toBe("/files/a/..b/.c/d..");
    // Navigating reports the refusal as a failure instead of throwing.
    const r = await navigate({ name: "files", params: { path: "../secret" } });
    if (r.success) throw new Error("expected the navigation to fail");
    expect(r.failure.error?.message).toMatch(/path segment "\.\."/);
  });
});

/** Route selection: the same route (by name) and params on both sides. */
describe("SSR / client route selection parity", () => {
  async function selectOnClient(table: SSRRouteDef[], url: string) {
    createRouter(table as never, { mode: "history" });
    await navigate(url);
    const r = route();
    return { name: r.matched[r.matched.length - 1]?.name, params: { ...r.params } };
  }

  function selectOnServer(table: SSRRouteDef[], url: string) {
    const { route: r } = resolveServerRoute(url, table);
    return { name: r.name, params: { ...r.params } };
  }

  const cases: Array<{ title: string; table: () => SSRRouteDef[]; expected: Record<string, string> }> = [
    {
      title: "competing patterns, broad routes declared first",
      table: () => [
        { path: "/:slug", name: "slug", component: comp() },
        { path: "/settings", name: "settings", component: comp() },
        { path: "/:a/:b", name: "pair", component: comp() },
        { path: "/users/:id", name: "user", component: comp() },
        { path: "/users/new", name: "user-new", component: comp() },
        { path: "/docs/*", name: "docs", component: comp() },
        { path: "/docs/:page", name: "doc-page", component: comp() },
      ],
      expected: {
        "/settings": "settings",
        "/hello": "slug",
        "/users/new": "user-new",
        "/users/7": "user",
        "/x/y": "pair",
        "/docs/intro": "doc-page",
        "/docs/a/b": "docs",
        "/docs": "docs",
      },
    },
    {
      title: "nested routes, param child declared before static child",
      table: () => [
        {
          path: "/account",
          name: "account",
          component: comp(),
          children: [
            { path: "/:section", name: "section", component: comp() },
            { path: "/profile", name: "profile", component: comp() },
          ],
        },
        { path: "/:slug/:rest", name: "two", component: comp() },
      ],
      expected: {
        "/account": "account",
        "/account/profile": "profile",
        "/account/billing": "section",
        "/other/page": "two",
      },
    },
    {
      title: "aliases",
      table: () => [
        { path: "/:slug", name: "slug", component: comp() },
        { path: "/home", alias: ["/start", "/begin"], name: "home", component: comp() },
      ],
      expected: { "/home": "home", "/start": "home", "/begin": "home", "/else": "slug" },
    },
    {
      title: "trailing wildcards after a param",
      table: () => [
        { path: "/users/:id/*", name: "user-tail", component: comp() },
        { path: "/users/:id/settings", name: "user-settings", component: comp() },
        { path: "/:org/:repo?/*", name: "repo-tail", component: comp() },
      ],
      expected: {
        "/users/42/posts": "user-tail",
        "/users/42/a/b": "user-tail",
        "/users/42": "user-tail",
        "/users/42/settings": "user-settings",
        "/acme/site/blob/x": "repo-tail",
      },
    },
    {
      title: "bare wildcards",
      table: () => [
        { path: "*", name: "all", component: comp() },
        { path: "/files/*", name: "files", component: comp() },
      ],
      expected: { "/files": "files", "/files/a/b": "files", "/filesystem": "all", "/x/y": "all" },
    },
  ];

  for (const { title, table, expected } of cases) {
    for (const [url, name] of Object.entries(expected)) {
      it(`${title}: ${url} selects "${name}" on both sides`, async () => {
        const onServer = selectOnServer(table(), url);
        const onClient = await selectOnClient(table(), url);
        expect(onServer.name).toBe(name);
        expect(onClient).toEqual(onServer);
      });
    }
  }

  it("captures bare-wildcard pathMatch the same way", async () => {
    const table = (): SSRRouteDef[] => [
      { path: "*", name: "all", component: comp() },
      { path: "/files/*", name: "files", component: comp() },
    ];
    expect(selectOnServer(table(), "/x/y").params).toEqual({ pathMatch: "/x/y" });
    expect(selectOnServer(table(), "/files/a/b").params).toEqual({ pathMatch: "/a/b" });
    expect(selectOnServer(table(), "/files").params).toEqual({ pathMatch: "" });
    expect((await selectOnClient(table(), "/files")).params).toEqual({ pathMatch: "" });
  });

  it("captures a param before a trailing wildcard the same way", async () => {
    const table = (): SSRRouteDef[] => [{ path: "/users/:id/*", name: "user-tail", component: comp() }];
    expect(selectOnServer(table(), "/users/42/posts").params).toEqual({ id: "42", pathMatch: "/posts" });
    expect(selectOnServer(table(), "/users/42").params).toEqual({ id: "42", pathMatch: "" });
    expect(selectOnServer(table(), "/users/a%20b/x%20y").params).toEqual({ id: "a b", pathMatch: "/x%20y" });
    expect(selectOnServer(table(), "/users").name).toBeUndefined();
    expect((await selectOnClient(table(), "/users/42/posts")).params).toEqual({ id: "42", pathMatch: "/posts" });
  });
});
