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
    expect(links(document.head)).toEqual(home(ES));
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

const css = (href: string): RouteHeadLink => ({ rel: "stylesheet", href });
const hrefs = () => Array.from(document.head.querySelectorAll("link"), (el) => el.getAttribute("href"));
const at = async (routes: RouteDef[], url: string) => {
  createRouter(routes, { mode: "memory", url });
  await routerReady();
};

describe("document order after a navigation", () => {
  it("is the declared one, as on a direct load, and moves as little as possible", async () => {
    const routes: RouteDef[] = [
      { path: "/a", component: Page, head: { title: "A", link: [css("/a.css"), css("/b.css")] } },
      { path: "/b", component: Page, head: { title: "B", link: [css("/b.css"), css("/a.css")] } },
      {
        path: "/c",
        component: Page,
        head: { title: "C", link: [css("/0.css"), css("/b.css"), css("/x.css"), css("/a.css"), css("/z.css")] },
      },
    ];
    for (const url of ["/b", "/c"]) {
      const server = parse((await renderRoute(routes, url)).head);
      await at(routes, "/a");
      expect(hrefs()).toEqual(["/a.css", "/b.css"]);
      const before = Array.from(document.head.querySelectorAll("link"));
      await navigate(url);
      expect(links(document.head), url).toEqual(links(server));
      // The same elements, not equal ones.
      expect(before.every((el) => el.isConnected)).toBe(true);
      await navigate("/a");
      expect(hrefs()).toEqual(["/a.css", "/b.css"]);
      destroyRouter();
      document.head.innerHTML = "";
    }
  });

  it("moves a meta tag rather than a stylesheet", async () => {
    const entry = { name: "x", content: "1" };
    const [first, setFirst] = signal(true);
    await at(
      [
        {
          path: "/",
          component: Page,
          head: { link: () => (first() ? [MD, css("/a.css")] : [css("/a.css"), MD]), meta: [entry] },
        },
      ],
      "/",
    );
    const sheet = document.head.querySelector('link[rel="stylesheet"]') as Element;
    const removed: Node[] = [];
    const observer = new MutationObserver((records) => {
      for (const r of records) removed.push(...Array.from(r.removedNodes));
    });
    observer.observe(document.head, { childList: true });
    setFirst(false);
    for (const r of observer.takeRecords()) removed.push(...Array.from(r.removedNodes));
    observer.disconnect();
    expect(hrefs()).toEqual(["/a.css", MD.href]);
    expect(removed).not.toContain(sheet);
  });

  it("leaves what others put in the head where it is", async () => {
    const routes: RouteDef[] = [
      { path: "/a", component: Page, head: { link: [css("/a.css"), css("/b.css")] } },
      { path: "/b", component: Page, head: { link: [css("/b.css"), css("/a.css")] } },
    ];
    document.head.innerHTML = '<link rel="stylesheet" href="/app.css">';
    await at(routes, "/a");
    document.head.insertAdjacentHTML("beforeend", '<link rel="stylesheet" href="/late.css">');
    await navigate("/b");
    expect(hrefs().filter((h) => h === "/a.css" || h === "/b.css")).toEqual(["/b.css", "/a.css"]);
    expect(hrefs()[0]).toBe("/app.css");
    expect(hrefs()).toContain("/late.css");
  });
});

describe("a resource the template already links", () => {
  const TEMPLATE =
    '<link rel="stylesheet" href="/app.css" integrity="sha384-x" crossorigin="anonymous"><link rel="preconnect" href="https://a.test">';
  const routes: RouteDef[] = [
    {
      path: "/",
      component: Page,
      head: { link: [css("/app.css"), { rel: "preconnect", href: "https://a.test" }, css("/own.css")] },
    },
    { path: "/plain", component: Page },
  ];

  it("is used as it is, survives navigation, and is never the router's to remove", async () => {
    document.head.innerHTML = TEMPLATE;
    const [sheet, hint] = Array.from(document.head.children);
    await at(routes, "/");
    expect(hrefs()).toEqual(["/app.css", "https://a.test", "/own.css"]);
    expect(document.head.children[0]).toBe(sheet);
    expect(sheet.getAttribute("integrity")).toBe("sha384-x");
    expect(sheet.hasAttribute("data-sibu-head")).toBe(false);

    await navigate("/plain");
    expect(Array.from(document.head.querySelectorAll("link"))).toEqual([sheet, hint]);
    await navigate("/");
    expect(hrefs()).toEqual(["/app.css", "https://a.test", "/own.css"]);
    expect(document.head.children[0]).toBe(sheet);
    destroyRouter();
    expect(Array.from(document.head.querySelectorAll("link"))).toEqual([sheet, hint]);
  });

  it("is also kept on a pre-rendered page, which has the server's copy too", async () => {
    document.head.innerHTML = TEMPLATE + (await renderRoute(routes, "/")).head;
    const sheet = document.head.children[0];
    await at(routes, "/");
    expect(hrefs()).toEqual(["/app.css", "https://a.test", "/own.css"]);
    await navigate("/plain");
    expect(hrefs()).toEqual(["/app.css", "https://a.test"]);
    expect(document.head.children[0]).toBe(sheet);
  });

  it("published by the router when it is gone from the document", async () => {
    document.head.innerHTML = TEMPLATE;
    await at(routes, "/plain");
    document.head.children[0].remove();
    await navigate("/");
    expect(hrefs()).toContain("/app.css");
  });

  it("an icon or a manifest replaced by a route comes back when no route sets it", async () => {
    document.head.innerHTML = '<link rel="icon" href="/site.ico"><link rel="manifest" href="/site.json">';
    const template = Array.from(document.head.children);
    const [name, setName] = signal("one");
    await at(
      [
        {
          path: "/",
          component: Page,
          head: {
            link: () => [
              { rel: "icon", href: `/${name()}.ico` },
              { rel: "manifest", href: "/route.json" },
            ],
          },
        },
        { path: "/plain", component: Page },
        { path: "/titled", component: Page, head: { link: [{ rel: "icon", title: "Other", href: "/other.ico" }] } },
      ],
      "/",
    );
    expect(hrefs()).toEqual(["/one.ico", "/route.json"]);
    setName("two");
    expect(hrefs()).toEqual(["/two.ico", "/route.json"]);
    await navigate("/plain");
    expect(new Set(document.head.querySelectorAll("link"))).toEqual(new Set(template));
    await navigate("/titled");
    expect(hrefs().sort()).toEqual(["/other.ico", "/site.ico", "/site.json"]);
    await navigate("/");
    expect(hrefs().sort()).toEqual(["/route.json", "/two.ico"]);
    destroyRouter();
    expect(new Set(document.head.querySelectorAll("link"))).toEqual(new Set(template));
  });
});

describe("og:url when `link` sets the canonical URL", () => {
  const ogUrl = async (heads: RouteHead[], defaults?: RouterHeadOptions) => {
    const records = heads.map((head): RouteDef => ({ path: "/", component: Page, head }));
    const context = { path: "/", params: {}, query: {}, queryAll: {}, hash: "", meta: {}, matched: records };
    return resolveRouteHead(context, defaults).tags.find((t) => t.key === "meta:property:og:url")?.attrs.content;
  };
  const canonical = (href: string | null) => ({ link: [{ rel: "canonical", href }] });
  const old = { canonical: "https://x.test/old" };

  it("follows the canonical link the page ends up with", async () => {
    expect(await ogUrl([old])).toBe("https://x.test/old");
    expect(await ogUrl([canonical("https://x.test/new")], old)).toBe("https://x.test/new");
    expect(await ogUrl([canonical("https://x.test/new")])).toBe("https://x.test/new");
    expect(await ogUrl([canonical(null)], old)).toBeUndefined();
    expect(await ogUrl([canonical("javascript:alert(1)")], old)).toBeUndefined();
  });

  it("keeps an og.url of its own", async () => {
    const own = { og: { url: "https://x.test/own" } };
    expect(await ogUrl([{ ...own, ...canonical("https://x.test/new") }], old)).toBe("https://x.test/own");
    expect(await ogUrl([{ ...own, ...canonical(null) }], old)).toBe("https://x.test/own");
    expect(await ogUrl([{ og: { url: null }, ...canonical("https://x.test/new") }])).toBeUndefined();
  });
});

describe("the cascade when the template links a route's stylesheet", () => {
  /** The sheets that decide the cascade: each one's last position. */
  const cascade = (root: ParentNode = document.head) => {
    const all = Array.from(root.querySelectorAll('style, link[rel="stylesheet"]'), (el) =>
      el.localName === "style" ? "style" : (el.getAttribute("href") as string),
    );
    return all.filter((name, i) => all.lastIndexOf(name) === i);
  };
  const app = '<link rel="stylesheet" href="/app.css" integrity="sha384-x" crossorigin="anonymous">';
  const other = '<link rel="stylesheet" href="/other.css">';
  const cases: [name: string, template: string, link: RouteHeadLink[], order: string[], copies: number][] = [
    ["declared last", app, [css("/own.css"), css("/app.css")], ["/own.css", "/app.css"], 1],
    ["declared first", app, [css("/app.css"), css("/own.css")], ["/app.css", "/own.css"], 0],
    ["declared between two", app, [css("/a.css"), css("/app.css"), css("/b.css")], ["/a.css", "/app.css", "/b.css"], 1],
    ["before another template sheet", app + other, [css("/app.css")], ["/other.css", "/app.css"], 1],
    ["before a template <style>", `${app}<style>a{}</style>`, [css("/app.css")], ["style", "/app.css"], 1],
    ["two, in the template's order", app + other, [css("/app.css"), css("/other.css")], ["/app.css", "/other.css"], 0],
    ["two, reversed", app + other, [css("/other.css"), css("/app.css")], ["/other.css", "/app.css"], 1],
  ];

  it.each(cases)(
    "%s: is the server's, on a pre-rendered page and in the browser",
    async (_n, html, link, order, copies) => {
      const routes: RouteDef[] = [
        { path: "/", component: Page, head: { title: "Home", link } },
        { path: "/plain", component: Page },
      ];
      const prerendered = html + (await renderRoute(routes, "/")).head;
      expect(cascade(parse(prerendered))).toEqual(order);

      for (const source of [prerendered, html]) {
        document.head.innerHTML = source;
        const before = Array.from(document.head.querySelectorAll("link"));
        const template = Array.from(
          document.head.querySelectorAll('[href="/app.css"], [href="/other.css"], style'),
        ).filter((el) => !el.hasAttribute("data-sibu-head"));
        const own = before.filter((el) => /^\/(own|a|b)\.css$/.test(el.getAttribute("href") as string));
        const moved: Node[] = [];
        const record = (records: MutationRecord[]) => {
          for (const r of records) moved.push(...Array.from(r.removedNodes));
        };
        const observer = new MutationObserver(record);
        observer.observe(document.head, { childList: true });
        await at(routes, "/");
        record(observer.takeRecords());
        observer.disconnect();
        const published = () =>
          Array.from(document.head.querySelectorAll("link[data-sibu-head]")).filter((el) =>
            template.some((t) => t.getAttribute("href") === el.getAttribute("href")),
          );

        expect(cascade()).toEqual(order);
        expect(published()).toHaveLength(copies);
        // Hydration reloads nothing that was already right.
        for (const el of [...template, ...own]) expect(moved).not.toContain(el);

        await navigate("/plain");
        expect(Array.from(document.head.querySelectorAll("link, style"))).toEqual(template);
        await navigate("/");
        expect(cascade()).toEqual(order);
        expect(published()).toHaveLength(copies);
        destroyRouter();
        expect(Array.from(document.head.querySelectorAll("link, style"))).toEqual(template);
      }
    },
  );
});

describe("a template link with an hreflang", () => {
  const es = { rel: "alternate", hreflang: "es", href: "/es" };
  const FEED = '<link rel="alternate" type="application/rss+xml" hreflang="es" href="/feed">';
  const MOBILE = '<link rel="alternate" media="only screen and (max-width: 640px)" hreflang="es" href="/m">';

  it.each([
    ["link", { link: [es] }],
    ["alternates", { alternates: [{ hreflang: "es", href: "/es" }] }],
  ] as [string, RouteHead][])("is left alone when it is not the translation `%s` sets", async (_name, head) => {
    const routes: RouteDef[] = [
      { path: "/", component: Page, head },
      { path: "/plain", component: Page },
    ];
    for (const extra of ["", (await renderRoute(routes, "/")).head]) {
      document.head.innerHTML = FEED + MOBILE + extra;
      const template = Array.from(document.head.children).slice(0, 2);
      await at(routes, "/");
      expect(hrefs()).toEqual(["/feed", "/m", "/es"]);
      expect(Array.from(document.head.children).slice(0, 2)).toEqual(template);
      await navigate("/plain");
      expect(hrefs()).toEqual(["/feed", "/m"]);
      destroyRouter();
      expect(hrefs()).toEqual(["/feed", "/m"]);
    }
  });

  it.each([
    ["as the router writes it", ""],
    ["with a title", 'title="Español"'],
    ["with the type of a page", 'type="text/html"'],
  ])("is replaced when it is that translation (%s), and comes back", async (_name, attrs) => {
    document.head.innerHTML = `<link rel="alternate" hreflang="ES" ${attrs} href="/old-es">`;
    const own = document.head.children[0];
    await at(
      [
        { path: "/", component: Page, head: { alternates: [{ hreflang: "es", href: "/es" }] } },
        { path: "/plain", component: Page },
      ],
      "/",
    );
    expect(hrefs()).toEqual(["/es"]);
    await navigate("/plain");
    expect(Array.from(document.head.querySelectorAll("link"))).toEqual([own]);
    await navigate("/");
    expect(hrefs()).toEqual(["/es"]);
    destroyRouter();
    expect(Array.from(document.head.querySelectorAll("link"))).toEqual([own]);
  });
});

describe("a template stylesheet that is turned off", () => {
  const theme = '<link rel="stylesheet" href="/theme.css">';
  const off = '<link rel="stylesheet" href="/theme.css" disabled>';
  const own = () => Array.from(document.head.querySelectorAll('link[data-sibu-head][href="/theme.css"]'));
  const routes = (entry: RouteHeadLink = css("/theme.css")): RouteDef[] => [
    { path: "/", component: Page, head: { link: [entry] } },
    { path: "/plain", component: Page },
  ];

  it.each([
    ["by its attribute", off, false],
    ["by a script, which leaves no attribute", theme, true],
  ])("%s does not stand in for the route's", async (_name, html, byScript) => {
    for (const extra of ["", (await renderRoute(routes(), "/")).head]) {
      document.head.innerHTML = html + extra;
      const [template, copy] = Array.from(document.head.querySelectorAll("link"));
      if (byScript) Object.defineProperty(template, "sheet", { value: { disabled: true } });
      await at(routes(), "/");
      expect(own()).toHaveLength(1);
      expect(own()[0].hasAttribute("disabled")).toBe(false);
      // The server's own link is kept, not replaced.
      if (extra) expect(own()[0]).toBe(copy);

      await navigate("/plain");
      expect(Array.from(document.head.querySelectorAll("link"))).toEqual([template]);
      expect(template.hasAttribute("disabled")).toBe(!byScript);
      await navigate("/");
      expect(own()).toHaveLength(1);
      destroyRouter();
      expect(Array.from(document.head.querySelectorAll("link"))).toEqual([template]);
    }
  });

  it("does not hide another one of the template that is on", async () => {
    for (const html of [off + theme, theme + off]) {
      document.head.innerHTML = html;
      await at(routes(), "/");
      expect(own()).toHaveLength(0);
      expect(document.head.querySelectorAll("link")).toHaveLength(2);
      destroyRouter();
    }
  });

  it("is enough for a route that declares it off too", async () => {
    document.head.innerHTML = off;
    await at(routes({ ...css("/theme.css"), disabled: "" }), "/");
    expect(own()).toHaveLength(0);
  });
});
