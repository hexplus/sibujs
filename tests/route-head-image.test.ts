import { afterEach, describe, expect, it } from "vitest";
import type { RouteDef, RouteHead, RouterHeadOptions } from "../plugins";
import { div, h1 } from "../src/core/rendering/html";
import { signal } from "../src/core/signals/signal";
import { renderRoute } from "../src/platform/renderRoute";
import { resolveRouteHead, routeHeadToHTML } from "../src/plugins/routeHead";
import { createRouter, destroyRouter, navigate, Route, routerReady } from "../src/plugins/router";
import { hydrateInTest } from "../src/testing/ssr";

// ---------------------------------------------------------------------------
// Open Graph image details (`og.image` as an object), `og.locale` and
// `twitter.imageAlt`: one result in resolveRouteHead(), a server render and the
// browser.
// ---------------------------------------------------------------------------

const Page = () => div([h1("page")]);
const IMAGE = {
  url: "https://x.test/og.png",
  width: 1200,
  height: 630,
  type: "image/png",
  alt: "The studio",
};
const IMAGE_TAGS = [
  ["og:image", "https://x.test/og.png"],
  ["og:image:type", "image/png"],
  ["og:image:width", "1200"],
  ["og:image:height", "630"],
  ["og:image:alt", "The studio"],
];

/** Every meta tag of a head, in order, as `[name or property, content]`. */
function metas(root: ParentNode): [string, string | null][] {
  return Array.from(root.querySelectorAll("meta"), (m) => [
    m.getAttribute("property") ?? m.getAttribute("name") ?? "",
    m.getAttribute("content"),
  ]);
}

function parse(html: string): HTMLElement {
  const el = document.createElement("div");
  el.innerHTML = html;
  return el;
}

/** The image tags a head publishes, `twitter:*` included. */
const images = (root: ParentNode) => metas(root).filter(([key]) => /^(og|twitter):image/.test(key));

/** The meta tags of nested records, the first being the outermost. */
async function render(heads: RouteHead[], defaults?: RouterHeadOptions): Promise<HTMLElement> {
  let record: RouteDef | undefined;
  for (const head of heads.slice().reverse()) {
    record = record ? { path: "/", component: Page, head, children: [record] } : { path: "/", component: Page, head };
  }
  const { head } = await renderRoute([record as RouteDef], "/", { router: { head: defaults } });
  return parse(head);
}

afterEach(() => {
  destroyRouter();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

describe("og.image details and og.locale", () => {
  it("are emitted right after og:image, in a fixed order whatever the authored one", async () => {
    const head = await render([
      {
        title: "T",
        og: {
          locale: "en_US",
          type: "website",
          image: { alt: IMAGE.alt, height: 630, width: "1200", type: IMAGE.type, url: IMAGE.url },
        },
      },
    ]);
    expect(metas(head)).toEqual([["og:title", "T"], ...IMAGE_TAGS, ["og:type", "website"], ["og:locale", "en_US"]]);
  });

  it("are the same from resolveRouteHead() and routeHeadToHTML()", async () => {
    const head: RouteHead = { title: "T", og: { image: IMAGE, locale: "en_US" }, twitter: { card: "summary" } };
    const record: RouteDef = { path: "/", component: Page, head };
    const context = { path: "/", params: {}, query: {}, queryAll: {}, hash: "", meta: {}, matched: [record] };
    const html = routeHeadToHTML(resolveRouteHead(context));
    const server = await renderRoute([record], "/");
    expect(metas(parse(html))).toEqual(metas(parse(server.head)));
    expect(images(parse(html))).toEqual([
      ...IMAGE_TAGS,
      ["twitter:image", IMAGE.url],
      ["twitter:image:alt", IMAGE.alt],
    ]);
  });

  it("takes getters in every field, and omits the ones that resolve to nothing", async () => {
    const routes: RouteDef[] = [
      {
        path: "/p/:id",
        component: Page,
        head: {
          og: {
            locale: (r) => `es_${r.params.id}`,
            image: {
              url: (r) => `https://x.test/${r.params.id}.png`,
              width: () => 10,
              height: () => null,
              type: () => undefined,
              alt: (r) => `Photo ${r.params.id}`,
            },
          },
        },
      },
    ];
    const { head } = await renderRoute(routes, "/p/MX");
    expect(metas(parse(head))).toEqual([
      ["og:image", "https://x.test/MX.png"],
      ["og:image:width", "10"],
      ["og:image:alt", "Photo MX"],
      ["og:locale", "es_MX"],
    ]);
  });

  it("are escaped like every other value", async () => {
    const { head } = await renderRoute(
      [{ path: "/", component: Page, head: { og: { image: { url: IMAGE.url, alt: '"><script>alert(1)</script>' } } } }],
      "/",
    );
    expect(head).not.toContain("<script>");
    expect(images(parse(head))[1]).toEqual(["og:image:alt", '"><script>alert(1)</script>']);
  });

  it("are omitted with the image when its URL is refused, empty or missing", async () => {
    for (const url of ["javascript:alert(1)", "data:image/png;base64,AA", "", null, () => null]) {
      const head = await render([{ og: { image: { ...IMAGE, url } }, twitter: { card: "summary" } }]);
      expect(images(head), String(url)).toEqual([]);
    }
  });
});

describe("twitter.imageAlt", () => {
  const alt = async (head: RouteHead) => {
    const el = await render([head]);
    return el.querySelector('meta[name="twitter:image:alt"]')?.getAttribute("content") ?? null;
  };

  it("defaults to the Open Graph alt only when both show the same image", async () => {
    expect(await alt({ og: { image: IMAGE }, twitter: { card: "summary" } })).toBe("The studio");
    expect(await alt({ og: { image: IMAGE }, twitter: { image: IMAGE.url } })).toBe("The studio");
    expect(await alt({ og: { image: IMAGE }, twitter: { image: "https://x.test/tw.png" } })).toBeNull();
    expect(
      await alt({
        og: { image: IMAGE },
        twitter: {},
        meta: [{ name: "twitter:image", content: "https://x.test/m.png" }],
      }),
    ).toBeNull();
    // Without a `twitter` section nothing is added.
    expect(await alt({ og: { image: IMAGE } })).toBeNull();
  });

  it("can be set, cleared, and is dropped without an image", async () => {
    expect(await alt({ og: { image: IMAGE.url }, twitter: { imageAlt: () => "Mine" } })).toBe("Mine");
    expect(await alt({ og: { image: IMAGE }, twitter: { imageAlt: null } })).toBeNull();
    expect(await alt({ twitter: { card: "summary", imageAlt: "Mine" } })).toBeNull();
    expect(await alt({ og: { image: IMAGE }, twitter: { image: "javascript:alert(1)", imageAlt: "Mine" } })).toBeNull();
  });
});

describe("nested records", () => {
  it("replace the image as a whole", async () => {
    const parent: RouteHead = { og: { image: IMAGE }, twitter: { card: "summary" } };
    expect(images(await render([parent, { og: { image: { url: "https://x.test/2.png", width: 5 } } }]))).toEqual([
      ["og:image", "https://x.test/2.png"],
      ["og:image:width", "5"],
      ["twitter:image", "https://x.test/2.png"],
    ]);
    expect(images(await render([parent, { og: { image: "https://x.test/3.png" } }]))).toEqual([
      ["og:image", "https://x.test/3.png"],
      ["twitter:image", "https://x.test/3.png"],
    ]);
    expect(images(await render([parent, { og: { image: null } }]))).toEqual([]);
    expect(images(await render([{}, { og: { type: "article" } }], parent))).toEqual([
      ...IMAGE_TAGS,
      ["twitter:image", IMAGE.url],
      ["twitter:image:alt", IMAGE.alt],
    ]);
  });

  it("do not pass an imageAlt on to another image", async () => {
    const parent: RouteHead = { og: { image: IMAGE }, twitter: { imageAlt: "Parent" } };
    const alts = async (child: RouteHead) =>
      images(await render([parent, child])).filter(([key]) => key === "twitter:image:alt");
    expect(await alts({ og: { type: "article" } })).toEqual([["twitter:image:alt", "Parent"]]);
    expect(await alts({ twitter: { image: "https://x.test/2.png" } })).toEqual([]);
    expect(await alts({ og: { image: "https://x.test/2.png" } })).toEqual([]);
    expect(await alts({ og: { image: { url: "https://x.test/2.png", alt: "Child" } } })).toEqual([
      ["twitter:image:alt", "Child"],
    ]);
  });
});

describe("with explicit meta entries", () => {
  it("the entry wins, once, and keeps its place next to og:image", async () => {
    const head = await render([
      {
        og: { image: IMAGE, type: "website" },
        twitter: { card: "summary" },
        meta: [
          { property: "og:image:width", content: "800" },
          { property: "og:image:alt", content: "From meta" },
          { name: "twitter:image:alt", content: "Twitter meta" },
        ],
      },
    ]);
    expect(metas(head).slice(0, 6)).toEqual([
      ["og:image", IMAGE.url],
      ["og:image:type", "image/png"],
      ["og:image:width", "800"],
      ["og:image:height", "630"],
      ["og:image:alt", "From meta"],
      ["og:type", "website"],
    ]);
    const keys = metas(head).map(([key]) => key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(images(head)).toContainEqual(["twitter:image:alt", "Twitter meta"]);
  });

  it("another og:image from meta does not get the details of the replaced one", async () => {
    const other = { property: "og:image", content: "https://x.test/other.png" };
    expect(images(await render([{ og: { image: IMAGE }, meta: [other] }]))).toEqual([["og:image", other.content]]);
    // The same URL is the same image.
    expect(images(await render([{ og: { image: IMAGE }, meta: [{ ...other, content: IMAGE.url }] }]))).toEqual(
      IMAGE_TAGS,
    );
  });

  it("details a parent set through meta do not describe a child's image object", async () => {
    const parent: RouteHead = {
      og: { image: "https://x.test/parent.png" },
      meta: [
        { property: "og:image:width", content: "1" },
        { property: "og:image:alt", content: "Parent" },
        { name: "author", content: "Ada" },
      ],
    };
    const head = await render([parent, { og: { image: { url: "https://x.test/child.png", height: 9 } } }]);
    expect(metas(head)).toEqual([
      ["og:image", "https://x.test/child.png"],
      ["og:image:height", "9"],
      ["author", "Ada"],
    ]);
  });

  it("a route without the new fields renders exactly what it did", async () => {
    const { head } = await renderRoute(
      [
        {
          path: "/",
          component: Page,
          head: {
            title: "T",
            description: "D",
            canonical: "https://x.test/",
            og: { image: "https://x.test/a.png", siteName: "S" },
            twitter: { card: "summary" },
            alternates: [{ hreflang: "es", href: "https://x.test/es" }],
            meta: [
              { property: "og:image:width", content: "1200" },
              { property: "og:image", content: "https://x.test/b.png" },
            ],
          },
        },
      ],
      "/",
    );
    const m = 'data-sibu-head="" />';
    expect(head.split("\n").map((line) => line.trim())).toEqual([
      "<title>T</title>",
      `<meta name="description" content="D" ${m}`,
      `<link rel="canonical" href="https://x.test/" ${m}`,
      `<link rel="alternate" hreflang="es" href="https://x.test/es" ${m}`,
      `<meta property="og:title" content="T" ${m}`,
      `<meta property="og:description" content="D" ${m}`,
      `<meta property="og:url" content="https://x.test/" ${m}`,
      `<meta property="og:site_name" content="S" ${m}`,
      `<meta name="twitter:card" content="summary" ${m}`,
      `<meta name="twitter:title" content="T" ${m}`,
      `<meta name="twitter:description" content="D" ${m}`,
      `<meta name="twitter:image" content="https://x.test/a.png" ${m}`,
      `<meta property="og:image:width" content="1200" ${m}`,
      `<meta property="og:image" content="https://x.test/b.png" ${m}`,
    ]);
  });
});

describe("in the browser", () => {
  const [lang, setLang] = signal("en");
  const routes: RouteDef[] = [
    {
      path: "/",
      component: Page,
      head: {
        og: { locale: () => (lang() === "en" ? "en_US" : "es_ES"), image: { ...IMAGE, alt: () => `alt ${lang()}` } },
        twitter: { card: "summary" },
      },
    },
    { path: "/other", component: Page, head: { og: { image: "https://x.test/other.png" } } },
    { path: "/plain", component: Page },
  ];
  const home = (code: string, locale: string) => [
    ...IMAGE_TAGS.slice(0, 4),
    ["og:image:alt", `alt ${code}`],
    ["og:locale", locale],
    ["twitter:card", "summary"],
    ["twitter:image", IMAGE.url],
    ["twitter:image:alt", `alt ${code}`],
  ];

  it("adopts the server's tags, follows navigation and back, and updates getters in place", async () => {
    setLang("en");
    const server = await renderRoute(routes, "/", { hydration: "adopt" });
    document.head.innerHTML = server.head;
    createRouter(routes, { mode: "memory", url: "/" });
    await routerReady();
    const takeover = await hydrateInTest(server.html, () => Route(), { strategy: "adopt", state: server.state });
    expect(takeover.mismatches).toEqual([]);
    expect(takeover.created).toBe(0);
    expect(metas(document.head)).toEqual(home("en", "en_US"));

    setLang("es");
    expect(metas(document.head)).toEqual(home("es", "es_ES"));

    await navigate("/other");
    expect(metas(document.head)).toEqual([["og:image", "https://x.test/other.png"]]);
    await navigate("/plain");
    expect(metas(document.head)).toEqual([]);
    await navigate("/");
    expect(metas(document.head)).toEqual(home("es", "es_ES"));
    takeover.cleanup();
  });

  it("puts details added later right after og:image, with other tags mounted", async () => {
    const [detailed, setDetailed] = signal(false);
    const routes = [
      {
        path: "/",
        component: Page,
        head: {
          title: "T",
          description: "D",
          og: {
            type: "website",
            image: {
              url: IMAGE.url,
              width: () => (detailed() ? 1200 : null),
              alt: () => (detailed() ? "The studio" : null),
            },
          },
          meta: [{ name: "author", content: "Ada" }],
        },
      },
      {
        path: "/plain-image",
        component: Page,
        head: { title: "T", description: "D", og: { image: IMAGE.url, type: "website" } },
      },
    ];
    createRouter(routes, { mode: "memory", url: "/plain-image" });
    await routerReady();
    const keys = () => metas(document.head).map(([key]) => key);
    const plain = ["description", "og:title", "og:description", "og:image", "og:type"];
    const full = [...plain.slice(0, 4), "og:image:width", "og:image:alt", "og:type", "author"];
    expect(keys()).toEqual(plain);
    setDetailed(true);
    await navigate("/");
    expect(keys()).toEqual(full);
    setDetailed(false);
    expect(keys()).toEqual([...plain, "author"]);
    setDetailed(true);
    expect(keys()).toEqual(full);
  });
});
