// @vitest-environment node
//
// `RouterLink` in markup rendered on the built-in server DOM, which has no
// `href` / `target` / `rel` properties that reflect to attributes. The link must
// be followable before (or without) hydration.

import { describe, expect, it } from "vitest";
import { nav } from "../src/core/rendering/html";
import { renderRoute } from "../src/platform/renderRoute";
import { RouterLink } from "../src/plugins/router";

type LinkProps = Parameters<typeof RouterLink>[0];

/** The opening tag of a `RouterLink` rendered by `renderRoute()` at `/`. */
async function serverLink(props: LinkProps, router?: { base?: string }): Promise<string> {
  const routes = [
    { path: "/", component: () => nav([RouterLink(props, "Link")]) },
    { path: "/users/:id", name: "user", component: () => nav([]) },
  ];
  const result = await renderRoute(routes, `${router?.base ?? ""}/`, { router });
  expect(result.status).toBe(200);
  const tag = /<a\b[^>]*>/.exec((result as { html: string }).html)?.[0];
  expect(tag).toBeDefined();
  return tag as string;
}

describe("RouterLink in server markup", () => {
  it("has no DOM library registered (guards the test's own premise)", () => {
    expect(typeof window).toBe("undefined");
  });

  it("writes the href of a path, with its query and hash", async () => {
    expect(await serverLink({ to: "/about" })).toBe('<a href="/about">');
    expect(await serverLink({ to: "/about?tab=team#top" })).toBe('<a href="/about?tab=team#top">');
  });

  it("writes the href of a named route", async () => {
    expect(await serverLink({ to: { name: "user", params: { id: "42" } } })).toBe('<a href="/users/42">');
  });

  it("includes the router's base", async () => {
    expect(await serverLink({ to: "/about" }, { base: "/app" })).toBe('<a href="/app/about">');
  });

  it("writes target and rel, with noopener noreferrer for _blank", async () => {
    const blank = await serverLink({ to: "https://example.com/", target: "_blank" });
    expect(blank).toContain('href="https://example.com/"');
    expect(blank).toContain('target="_blank"');
    expect(blank).toContain('rel="noopener noreferrer"');

    expect(await serverLink({ to: "/a", target: "_blank", rel: "nofollow" })).toContain(
      'rel="nofollow noopener noreferrer"',
    );
    const framed = await serverLink({ to: "/a", target: "_top", rel: "next" });
    expect(framed).toContain('target="_top"');
    expect(framed).toContain('rel="next"');
    expect(await serverLink({ to: "/a", rel: "next" })).toBe('<a href="/a" rel="next">');
  });

  it("still collapses an unsafe target to #", async () => {
    expect(await serverLink({ to: "javascript:alert(1)" })).toBe('<a href="#">');
  });
});
