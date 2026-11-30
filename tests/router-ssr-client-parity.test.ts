/**
 * The SSR router and the browser router resolve one URL to the same params
 * and query, so hydration never changes what the page was rendered with.
 *
 *  - Query values: both decode with `URLSearchParams` semantics; `+` is a
 *    space (`?q=hello+world`), `%2B` a literal plus. SSR used to keep the `+`.
 *  - Named rest params (`/files/:path*`): both capture the rest of the path,
 *    zero or more segments. The browser used to match one segment under the
 *    key "path*".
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
});
