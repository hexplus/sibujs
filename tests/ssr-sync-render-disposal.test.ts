/**
 * The synchronous SSR helpers that build a tree from a factory dispose it once
 * it is serialized, so a long-lived server does not retain one set of
 * reactive subscriptions per render. A node the caller built and handed to
 * `renderToString` stays the caller's: it is not disposed.
 */
import { afterEach, describe, expect, it } from "vitest";
import { div } from "../src/core/rendering/html";
import { signal } from "../src/core/signals/signal";
import { renderToDocument, renderToString } from "../src/platform/ssr";
import { destroyRouter } from "../src/plugins/router";
import { renderRouteToString } from "../src/plugins/routerSSR";
import { prerenderRoutes } from "../src/plugins/startup";
import type { ReactiveSignal } from "../src/reactivity/signal";
import { getSubscriberCount } from "../src/reactivity/track-core";

const subscribers = (accessor: unknown): number =>
  getSubscriberCount((accessor as { __signal: ReactiveSignal }).__signal);

afterEach(() => {
  try {
    destroyRouter();
  } catch {}
});

describe("synchronous SSR helpers dispose the trees they build", () => {
  it("renderToDocument", () => {
    const [label] = signal("hello");
    const html = renderToDocument(() => div({ class: () => label() }, () => label()));
    expect(html).toContain("hello");
    expect(subscribers(label)).toBe(0);
  });

  it("renderRouteToString", () => {
    const [label] = signal("route");
    const { html } = renderRouteToString("/", [{ path: "/", component: () => div(() => label()) }]);
    expect(html).toContain("route");
    expect(subscribers(label)).toBe(0);
  });

  it("prerenderRoutes", () => {
    const [label] = signal("cached");
    const pre = prerenderRoutes([{ path: "/", component: () => div(() => label()) }]);
    expect(pre.get("/")).toContain("cached");
    expect(subscribers(label)).toBe(0);
  });

  it("disposes the tree even when serialization fails", () => {
    const [label] = signal("x");
    const html = renderToDocument(() => {
      const el = div(() => label());
      Object.defineProperty(el, "attributes", {
        get() {
          throw new Error("serialize failed");
        },
      });
      return el;
    });
    expect(html).toContain("<!--");
    expect(subscribers(label)).toBe(0);
  });

  it("leaves a caller-owned node passed to renderToString alone", () => {
    const [label, setLabel] = signal("live");
    const el = div(() => label());
    renderToString(el);
    expect(subscribers(label)).toBe(1);
    setLabel("still live");
    expect(el.textContent).toBe("still live");
  });
});
