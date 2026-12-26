// Compile-time contract of the route `head`, checked by `npm run typecheck:tests`.
//
// The negative cases put `@ts-expect-error` on ONE line. An error reported on
// any other line of the same record (its `component`, say) is not covered by
// it, so the file stops compiling when an error lands in the wrong place.
import { describe, expect, it } from "vitest";
import {
  type AsyncRoute,
  type ComponentRoute,
  type JsonLd,
  jsonLdScript,
  type PageRoute,
  type RouteDef,
  type RouteHead,
  type RouteHeadImage,
  type RouteHeadLink,
  serializeJsonLd,
} from "../../plugins";
import { div } from "../../src/core/rendering/html";
import { renderRoute } from "../../src/platform/renderRoute";

const Page = () => div("x");

describe("an invalid route head is reported on `head` only", () => {
  it("for every kind of route record", () => {
    const routes: RouteDef[] = [
      {
        path: "/component",
        component: Page,
        // @ts-expect-error: not JSON-LD
        head: { jsonLd: 5 },
      },
      {
        path: "/async",
        component: async () => Page(),
        // @ts-expect-error: not JSON-LD
        head: { jsonLd: 5 },
      },
      {
        path: "/lazy-component",
        component: async () => ({ default: Page }),
        // @ts-expect-error: not JSON-LD
        head: { jsonLd: 5 },
      },
      {
        path: "/lazy",
        lazy: async () => ({ default: Page }),
        // @ts-expect-error: not JSON-LD
        head: { jsonLd: 5 },
      },
      {
        path: "/redirect",
        redirect: "/component",
        // @ts-expect-error: not JSON-LD
        head: { jsonLd: 5 },
      },
      {
        path: "/name",
        component: Page,
        // @ts-expect-error: any other wrong field is reported where it is, too
        name: 5,
      },
    ];
    expect(routes).toHaveLength(6);
  });

  it("while a record without a target, or with a wrong component, is still rejected", () => {
    const routes: RouteDef[] = [
      // @ts-expect-error: neither component, lazy nor redirect
      { path: "/nothing" },
      // @ts-expect-error: not a component
      { path: "/number", component: 5 },
      // @ts-expect-error: resolves to neither an element nor a module
      { path: "/promise", component: async () => 5 },
      // @ts-expect-error: the module has no default export
      { path: "/lazy", lazy: async () => ({ Page }) },
    ];
    expect(routes).toHaveLength(4);
  });
});

describe("code that uses the route types", () => {
  it("narrows a RouteDef, picks its page member, and passes on the older types", () => {
    const page: ComponentRoute = { path: "/", component: Page };
    const split: AsyncRoute = { path: "/split", component: async () => ({ default: Page }) };
    // Both older types are still route records, alone, in a list and in a tree.
    const routes: RouteDef[] = [page, split, { path: "/in", component: Page, children: [page, split] }];
    const pages: PageRoute[] = [page, split];

    // Narrowing by field gives the same members as before.
    const components = routes.flatMap((r) => ("component" in r && r.component ? [r.component] : []));
    expect(components).toHaveLength(3);
    const targets = (r: RouteDef): string => ("redirect" in r ? "redirect" : "lazy" in r ? "lazy" : "page");
    expect(routes.map(targets)).toEqual(["page", "page", "page"]);

    // `Extract` selects MEMBERS of the union, and the one with a `component`
    // is `PageRoute` now: this is the documented replacement.
    type IsNever<T> = [T] extends [never] ? true : false;
    const byName: IsNever<Extract<RouteDef, PageRoute>> = false;
    const byShape: IsNever<Extract<RouteDef, { component: unknown }>> = false;
    const older: IsNever<Extract<RouteDef, ComponentRoute>> = true;
    expect([byName, byShape, older]).toEqual([false, false, true]);
    expect(pages).toHaveLength(2);
  });
});

describe("jsonLd accepts objects of different shapes", () => {
  // TypeScript widens this array: each element gets the other's keys as
  // `b?: undefined`.
  const mixed = [
    { "@type": "A", a: "1" },
    { "@type": "B", b: "2", nested: { c: 3 } },
  ];

  it("as an array, from a getter, nested, and in the serializers", async () => {
    const routes: RouteDef[] = [
      { path: "/", component: Page, head: { jsonLd: mixed } },
      { path: "/getter", component: Page, head: { jsonLd: () => mixed } },
      { path: "/nested", component: Page, head: { jsonLd: { "@graph": mixed } } },
    ];
    const { head } = await renderRoute(routes, "/");
    expect(head).toContain('data-sibu-ld="0" data-sibu-head="">{"@type":"A","a":"1"}</script>');
    expect(head).toContain('data-sibu-ld="1" data-sibu-head="">{"@type":"B","b":"2","nested":{"c":3}}</script>');
    expect(serializeJsonLd(mixed)).toBe('[{"@type":"A","a":"1"},{"@type":"B","b":"2","nested":{"c":3}}]');
  });

  it("an undefined property leaves the output as if it were not there", () => {
    const sku: string | undefined = undefined;
    const product: JsonLd = { "@type": "Product", sku, offers: { price: 5, url: undefined } };
    expect(serializeJsonLd(product)).toBe('{"@type":"Product","offers":{"price":5}}');
    expect(jsonLdScript(product)).toBe(
      '<script type="application/ld+json">{"@type":"Product","offers":{"price":5}}</script>',
    );
  });

  it("but not undefined INSIDE an array, which JSON turns into null", () => {
    const image: string | undefined = undefined as string | undefined;
    // @ts-expect-error: `[undefined]` serializes as `[null]`; filter it out first
    const wrong: JsonLd = { "@type": "Product", image: ["https://x.test/a.png", image] };
    expect(serializeJsonLd(wrong)).toBe('{"@type":"Product","image":["https://x.test/a.png",null]}');
    // @ts-expect-error: a list of blocks has no holes either
    const list: JsonLd[] = [{ "@type": "A" }, undefined];
    expect(list).toHaveLength(2);
    // @ts-expect-error: still not JSON
    const fn: JsonLd = { "@type": "A", run: () => 1 };
    expect(serializeJsonLd(fn)).toBe('{"@type":"A"}');
  });
});

describe("og.image", () => {
  it("is a URL, null, a getter, or an object whose fields take the same", () => {
    const image: RouteHeadImage = { url: (r) => `/${r.params.id}.png`, width: 1200, height: "630", type: null };
    const heads: RouteHead[] = [
      { og: { image: "https://x.test/a.png", locale: "en_US" } },
      { og: { image: null, locale: (r) => r.params.locale } },
      { og: { image: (r) => r.params.image } },
      { og: { image } },
      { og: { image: { url: "/a.png", width: () => 1, height: () => "2", alt: () => undefined } } },
      { twitter: { imageAlt: () => "A photo" } },
      // @ts-expect-error: the details need the image they describe
      { og: { image: { width: 1200 } } },
      // @ts-expect-error: not a field of the image
      { og: { image: { url: "/a.png", size: 1 } } },
      // @ts-expect-error: text, not a number
      { og: { image: { url: "/a.png", alt: 5 } } },
    ];
    expect(heads).toHaveLength(9);
  });
});

describe("link", () => {
  it("is a list, or a getter, of attributes that are values or getters", () => {
    const feed: RouteHeadLink = { rel: "alternate", type: "application/rss+xml", title: () => "Blog", href: "/feed" };
    const heads: RouteHead[] = [
      { link: [feed, { rel: "icon", sizes: "32x32", href: null }] },
      { link: (r) => [{ ...feed, href: `/${r.params.lang}/feed` }] },
      { link: () => null },
      // @ts-expect-error: a link needs a rel
      { link: [{ href: "/feed" }] },
      // @ts-expect-error: a list, even for one link
      { link: feed },
      // @ts-expect-error: attribute values are strings
      { link: [{ rel: "icon", sizes: 32 }] },
    ];
    expect(heads).toHaveLength(6);
  });
});
