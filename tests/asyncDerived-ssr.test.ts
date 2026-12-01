// @vitest-environment jsdom
//
// asyncDerived during an async server render: the computation runs once on
// the server, the render waits for it, and the resolved value is serialized.

import { describe, expect, it } from "vitest";
import { div } from "../src/core/rendering/html";
import { asyncDerived } from "../src/core/signals/asyncDerived";
import { renderToStringAsync } from "../src/platform/ssrAsync";

const later = <T>(value: T, ms = 5) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

describe("asyncDerived under renderToStringAsync", () => {
  it("computes on the server and the render waits for the value", async () => {
    let runs = 0;
    const { html } = await renderToStringAsync(() => {
      const total = asyncDerived(() => {
        runs++;
        return later(42);
      }, 0);
      return div({ class: "total" }, () => String(total.value()));
    });
    expect(runs).toBe(1);
    expect(html).toContain(">42<");
  });

  it("serializes the error state when the computation rejects", async () => {
    const { html } = await renderToStringAsync(() => {
      const d = asyncDerived(async () => {
        await later(null);
        throw new Error("nope");
      }, "init");
      return div(() => (d.error() ? "failed" : d.value()));
    });
    expect(html).toContain(">failed<");
  });
});
