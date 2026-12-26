// Compile-time contract of the route `head`, checked by `npm run typecheck:tests`.
//
// The negative cases put `@ts-expect-error` on ONE line. An error reported on
// any other line of the same record (its `component`, say) is not covered by
// it, so the file stops compiling when an error lands in the wrong place.
import { describe, expect, it } from "vitest";
import type { RouteDef } from "../../plugins";
import { div } from "../../src/core/rendering/html";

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
