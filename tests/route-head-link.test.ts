import { afterEach, describe, expect, it, vi } from "vitest";
import type { RouteDef, RouteHead, RouteHeadLink, RouterHeadOptions } from "../plugins";
import { div, h1 } from "../src/core/rendering/html";
import { signal } from "../src/core/signals/signal";
import { Head } from "../src/platform/head";
import { renderRoute } from "../src/platform/renderRoute";
import { resolveRouteHead, routeHeadToHTML } from "../src/plugins/routeHead";
import { createRouter, destroyRouter, navigate, Route, routerReady } from "../src/plugins/router";
import { hydrateInTest } from "../src/testing/ssr";

// ---------------------------------------------------------------------------
// Generic `<link>` entries of a route `head`: identity, overrides, policy, and
// the same result on the server and in the browser.
// ---------------------------------------------------------------------------

const Page = () => div([h1("page")]);
const MD: RouteHeadLink = { rel: "alternate", type: "text/markdown", href: "https://x.test/guide.md" };
const RSS: RouteHeadLink = {
  rel: "alternate",
  type: "application/rss+xml",
  title: "Blog",
  href: "https://x.test/feed.xml",
};

/** `rel|distinguishing attributes|href` of every link, in order. */
function links(root: ParentNode): string[] {
  return Array.from(root.querySelectorAll("link"), (el) =>
    Array.from(el.attributes)
      .filter((a) => a.name !== "data-sibu-head")
      .map((a) => `${a.name}=${a.value}`)
      .join(" "),
  );
}

function parse(html: string): HTMLElement {
  const el = document.createElement("div");
  el.innerHTML = html;
  return el;
}

/** The links of nested records, the first being the outermost. */
async function render(heads: RouteHead[], defaults?: RouterHeadOptions): Promise<string[]> {
  let record: RouteDef | undefined;
  for (const head of heads.slice().reverse()) {
    record = record ? { path: "/", component: Page, head, children: [record] } : { path: "/", component: Page, head };
  }
  const { head } = await renderRoute([record as RouteDef], "/", { router: { head: defaults } });
  return links(parse(head));
}

afterEach(() => {
  destroyRouter();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("link entries", () => {
  it("render every attribute, marked, and several alternates coexist", async () => {
    const { head } = await renderRoute([{ path: "/", component: Page, head: { link: [MD, RSS] } }], "/");
    expect(head.split("\n").map((l) => l.trim())).toEqual([
      '<link rel="alternate" type="text/markdown" href="https://x.test/guide.md" data-sibu-head="" />',
      '<link rel="alternate" type="application/rss+xml" title="Blog" href="https://x.test/feed.xml" data-sibu-head="" />',
    ]);
  });

  it("are the same from resolveRouteHead() and routeHeadToHTML()", async () => {
    const record: RouteDef = {
      path: "/",
      component: Page,
      head: { canonical: "https://x.test/", link: () => [MD, RSS] },
    };
    const context = { path: "/", params: {}, query: {}, queryAll: {}, hash: "", meta: {}, matched: [record] };
    const resolved = resolveRouteHead(context);
    const keys = resolved.tags.filter((t) => t.tag === "link").map((t) => t.key);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(3);
    expect(links(parse(routeHeadToHTML(resolved)))).toEqual(links(parse((await renderRoute([record], "/")).head)));
  });

  it("are told apart by type, hreflang, media, sizes and title", async () => {
    const icon = { rel: "icon", href: "/i.png" };
    const list = [
      icon,
      { ...icon, sizes: "32x32" },
      { ...icon, sizes: "16x16" },
      { ...icon, type: "image/svg+xml" },
      { ...icon, media: "(prefers-color-scheme: dark)" },
      { rel: "alternate", hreflang: "es", type: "application/rss+xml", href: "/es.xml" },
      { rel: "alternate", hreflang: "en", type: "application/rss+xml", href: "/en.xml" },
      { rel: "alternate", hreflang: "en", type: "application/rss+xml", title: "News", href: "/news.xml" },
      { rel: "apple-touch-icon", href: "/a.png" },
    ];
    expect(await render([{ link: list }])).toHaveLength(list.length);
  });

  it("take getters in the list and in every attribute", async () => {
    const routes: RouteDef[] = [
      {
        path: "/docs/:slug",
        component: Page,
        head: {
          link: (r) => [
            { ...MD, href: `https://x.test/${r.params.slug}.md` },
            {
              rel: () => "alternate",
              type: "text/plain",
              title: () => undefined,
              href: (to) => `/${to.params.slug}.txt`,
            },
          ],
        },
      },
      { path: "/none", component: Page, head: { link: () => null } },
    ];
    expect(links(parse((await renderRoute(routes, "/docs/intro")).head))).toEqual([
      "rel=alternate type=text/markdown href=https://x.test/intro.md",
      "rel=alternate type=text/plain href=/intro.txt",
    ]);
    expect((await renderRoute(routes, "/none")).head).toBe("");
  });
});

describe("the head policy", () => {
  it("leaves out a link whose URL is refused, missing or empty, and one without a rel", async () => {
    const list: RouteHeadLink[] = [
      { ...MD, href: "javascript:alert(1)" },
      { ...RSS, HREF: "data:text/css,x", href: undefined },
      { rel: "icon", href: null },
      { rel: "manifest", href: "" },
      { rel: "search" },
      { rel: null, href: "/x" },
      // The fallback `imagesrcset` does not save a refused URL.
      { rel: "preload", as: "image", href: "javascript:alert(2)", imagesrcset: "/a.png 1x" },
    ];
    expect(await render([{ link: list }])).toEqual([]);
  });

  it("is the one of Head({ link })", async () => {
    const entry = {
      rel: "alternate",
      type: "text/markdown",
      HREF: "/guide.md",
      onload: "alert(1)",
      title: '"><script>alert(1)</script>',
    };
    const component = () => div([Head({ link: [entry] })]);
    const viaHead = await renderRoute([{ path: "/", component }], "/");
    const viaRoute = await renderRoute([{ path: "/", component: Page, head: { link: [entry] } }], "/");
    expect(viaRoute.head.replace(' data-sibu-head=""', "")).toBe(viaHead.head);
    expect(viaRoute.head).not.toMatch(/onload|<script/);
  });

  it("keeps a preload that only has imagesrcset", async () => {
    const preload = { rel: "preload", as: "image", imagesrcset: "/a.png 1x, /b.png 2x" };
    expect(await render([{ link: [preload] }])).toEqual(["rel=preload as=image imagesrcset=/a.png 1x, /b.png 2x"]);
  });
});

describe("nested records", () => {
  it("override the same link, add others, and clear one with a null href", async () => {
    const parent: RouteHead = { link: [MD, RSS] };
    const child = { ...MD, type: "Text/Markdown", href: "https://x.test/child.md" };
    expect(await render([parent, { link: [child, { rel: "license", href: "/license" }] }])).toEqual([
      "rel=alternate type=Text/Markdown href=https://x.test/child.md",
      "rel=alternate type=application/rss+xml title=Blog href=https://x.test/feed.xml",
      "rel=license href=/license",
    ]);
    expect(await render([{}, { link: [{ ...RSS, href: null }] }], parent)).toEqual([
      "rel=alternate type=text/markdown href=https://x.test/guide.md",
    ]);
    // A refused override does not bring the parent's back.
    expect(await render([parent, { link: [{ ...MD, href: "javascript:alert(1)" }] }])).toEqual([
      "rel=alternate type=application/rss+xml title=Blog href=https://x.test/feed.xml",
    ]);
  });

  it("add their stylesheets and resource hints: those are told apart by URL", async () => {
    const css = (href: string) => ({ rel: "stylesheet", href });
    const hint = (href: string) => ({ rel: "preconnect", href });
    expect(
      await render([
        { link: [css("/a.css"), hint("https://a.test"), hint("https://b.test")] },
        { link: [css("/b.css"), css("/a.css"), hint("https://c.test")] },
      ]),
    ).toEqual([
      "rel=stylesheet href=/a.css",
      "rel=preconnect href=https://a.test",
      "rel=preconnect href=https://b.test",
      "rel=stylesheet href=/b.css",
      "rel=preconnect href=https://c.test",
    ]);
  });
});

describe("a link that repeats canonical or alternates", () => {
  const fields: RouteHead = {
    canonical: "https://x.test/field",
    alternates: [
      { hreflang: "es", href: "https://x.test/es" },
      { hreflang: "fr", href: "https://x.test/fr" },
    ],
  };
  const linked: RouteHead = {
    link: [
      { rel: "Canonical", href: "https://x.test/link" },
      { rel: "alternate", hreflang: "ES", href: "https://x.test/link-es" },
    ],
  };

  it("wins over the field in the same record, in its place", async () => {
    expect(await render([{ ...fields, ...linked }])).toEqual([
      "rel=Canonical href=https://x.test/link",
      "rel=alternate hreflang=ES href=https://x.test/link-es",
      "rel=alternate hreflang=fr href=https://x.test/fr",
    ]);
  });

  it("wins from a deeper record, and loses to a deeper field", async () => {
    expect(await render([fields, linked])).toEqual([
      "rel=Canonical href=https://x.test/link",
      "rel=alternate hreflang=ES href=https://x.test/link-es",
      "rel=alternate hreflang=fr href=https://x.test/fr",
    ]);
    expect(await render([linked, fields])).toEqual([
      "rel=canonical href=https://x.test/field",
      "rel=alternate hreflang=es href=https://x.test/es",
      "rel=alternate hreflang=fr href=https://x.test/fr",
    ]);
    // `null` and `[]` clear, whichever way the outer record set them.
    expect(await render([linked, { canonical: null, alternates: [] }])).toEqual([]);
  });

  it("is a different link when another attribute tells it apart", async () => {
    const feed = { rel: "alternate", hreflang: "es", type: "application/rss+xml", href: "/es.xml" };
    expect(await render([{ ...fields, link: [feed] }])).toHaveLength(4);
  });

  it("shares its key with Head() on the server", async () => {
    const component = () => div([Head({ link: [{ rel: "canonical", href: "https://x.test/head" }] })]);
    const { head } = await renderRoute([{ path: "/", component, head: linked }], "/");
    expect(links(parse(head)).filter((l) => /canonical/i.test(l))).toEqual(["rel=canonical href=https://x.test/head"]);
  });
});

it("warns in development when one list declares the same link twice; the last one stays", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  expect(await render([{ link: [MD, { ...MD, href: "/second.md" }] }])).toEqual([
    "rel=alternate type=text/markdown href=/second.md",
  ]);
  expect(warn.mock.calls.map((c) => String(c[0])).join()).toMatch(/route head: .*same link.*alternate/);
  warn.mockClear();
  await render([{ link: [MD, RSS] }, { link: [MD] }]);
  expect(warn).not.toHaveBeenCalled();
});

describe("in the browser", () => {
  const [lang, setLang] = signal("en");
  const routes: RouteDef[] = [
    {
      path: "/",
      component: Page,
      head: {
        canonical: "https://x.test/",
        alternates: [{ hreflang: "es", href: "https://x.test/es" }],
        link: [
          MD,
          { ...RSS, title: () => (lang() === "en" ? "Blog" : "Bitácora"), href: () => `https://x.test/${lang()}.xml` },
          { rel: "alternate", hreflang: "es", type: "application/rss+xml", href: "/es.xml" },
          { rel: "stylesheet", href: "/route.css" },
        ],
      },
    },
    { path: "/other", component: Page, head: { link: [{ ...MD, href: "https://x.test/other.md" }] } },
    { path: "/plain", component: Page },
  ];
  const home = (feed: string) => [
    "rel=canonical href=https://x.test/",
    "rel=alternate hreflang=es href=https://x.test/es",
    "rel=alternate type=text/markdown href=https://x.test/guide.md",
    feed,
    "rel=alternate hreflang=es type=application/rss+xml href=/es.xml",
    "rel=stylesheet href=/route.css",
  ];
  const EN = "rel=alternate type=application/rss+xml title=Blog href=https://x.test/en.xml";
  const ES = "rel=alternate type=application/rss+xml title=Bitácora href=https://x.test/es.xml";

  it("adopts the server's elements, follows navigation and back, and updates getters in place", async () => {
    setLang("en");
    const server = await renderRoute(routes, "/", { hydration: "adopt" });
    document.head.innerHTML = server.head;
    const before = Array.from(document.head.querySelectorAll("link"));
    createRouter(routes, { mode: "memory", url: "/" });
    await routerReady();
    const takeover = await hydrateInTest(server.html, () => Route(), { strategy: "adopt", state: server.state });
    expect(takeover.mismatches).toEqual([]);
    expect(takeover.created).toBe(0);
    expect(links(document.head)).toEqual(home(EN));
    // The very elements: a stylesheet or a preload is not fetched again.
    expect(Array.from(document.head.querySelectorAll("link"))).toEqual(before);
    expect(document.head.querySelector('link[rel="stylesheet"]')).toBe(before[5]);

    // The title is part of the identity; the link still changes where it is.
    setLang("es");
    expect(links(document.head)).toEqual(home(ES));

    await navigate("/other");
    expect(links(document.head)).toEqual(["rel=alternate type=text/markdown href=https://x.test/other.md"]);
    await navigate("/plain");
    expect(links(document.head)).toEqual([]);
    await navigate("/");
    expect(links(document.head).sort()).toEqual(home(ES).sort());
    destroyRouter();
    expect(links(document.head)).toEqual([]);
    takeover.cleanup();
  });

  it("drops the server's links the first client route does not set", async () => {
    document.head.innerHTML = (await renderRoute(routes, "/")).head;
    createRouter(routes, { mode: "memory", url: "/other" });
    await routerReady();
    expect(links(document.head)).toEqual(["rel=alternate type=text/markdown href=https://x.test/other.md"]);
  });

  it("replaces the template's link for the same thing, and never its stylesheets", async () => {
    document.head.innerHTML =
      '<link rel="stylesheet" href="/app.css"><link rel="icon" href="/old.ico"><link rel="icon" sizes="32x32" href="/32.png">';
    const link = [
      { rel: "icon", href: "/new.ico" },
      { rel: "stylesheet", href: "/route.css" },
    ];
    createRouter([{ path: "/", component: Page, head: { link } }], { mode: "memory", url: "/" });
    await routerReady();
    expect(links(document.head)).toEqual([
      "rel=stylesheet href=/app.css",
      "rel=icon sizes=32x32 href=/32.png",
      "rel=icon href=/new.ico",
      "rel=stylesheet href=/route.css",
    ]);
  });
});
