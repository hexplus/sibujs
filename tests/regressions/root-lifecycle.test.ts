/**
 * Every API that renders a root makes it a lifecycle: `owned()` and a captured
 * `lifecycleScope()` end with it, as they do with a branch, a row or a route.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispose } from "../../src/core/rendering/dispose";
import { DynamicComponent, registerComponent } from "../../src/core/rendering/dynamic";
import { Fragment } from "../../src/core/rendering/fragment";
import { div, span } from "../../src/core/rendering/html";
import { onCleanup } from "../../src/core/rendering/lifecycle";
import { mount } from "../../src/core/rendering/mount";
import { effect } from "../../src/core/signals/effect";
import { lifecycleScope } from "../../src/core/signals/lifecycleScope";
import { owned } from "../../src/core/signals/owned";
import { signal } from "../../src/core/signals/signal";
import { __resetQueryCache, query } from "../../src/data/query";
import { defineElement } from "../../src/platform/customElement";
import { createMicroApp } from "../../src/platform/microfrontend";
import { hydrate, renderToDocument } from "../../src/platform/ssr";
import { renderToStringAsync } from "../../src/platform/ssrAsync";
import {
  createCypressAdapter,
  createJestAdapter,
  createUniversalAdapter,
  render,
  snapshotComponent,
  testComponent,
  unmountAll,
} from "../../src/testing";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function host(): HTMLElement {
  const el = document.createElement("div");
  document.body.appendChild(el);
  return el;
}

/** A root component whose `owned()` release is counted. */
function page() {
  const released = vi.fn();
  return {
    released,
    Page: () => {
      owned(released);
      return div("page");
    },
  };
}

afterEach(() => {
  unmountAll();
  __resetQueryCache();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("mount()", () => {
  it("releases what the root component owns on unmount, once", () => {
    const { Page, released } = page();
    const app = mount(Page, host());
    expect(released).not.toHaveBeenCalled();
    app.unmount();
    app.unmount();
    expect(released).toHaveBeenCalledTimes(1);
  });

  it("stops an owned query's polling", async () => {
    let calls = 0;
    const app = mount(() => {
      const status = owned(query("root-status", async () => ++calls, { refetchInterval: 10 }));
      return span(() => String(status.data() ?? ""));
    }, host());
    await wait(40);
    expect(calls).toBeGreaterThan(1);
    app.unmount();
    const after = calls;
    await wait(40);
    expect(calls).toBe(after);
  });

  it("a fragment root: releases it after its nodes' own cleanup", () => {
    const order: string[] = [];
    const app = mount(() => {
      owned(() => order.push("owned"));
      const child = span("a");
      onCleanup(() => order.push("node"), child);
      return Fragment([child, span("b")]);
    }, host());
    app.unmount();
    expect(order).toEqual(["node", "owned"]);
  });

  it("disposing the root node releases it too", () => {
    const { Page, released } = page();
    const app = mount(Page, host());
    dispose(app.node);
    expect(released).toHaveBeenCalledTimes(1);
    app.unmount();
    expect(released).toHaveBeenCalledTimes(1);
  });

  it("a component that throws releases what it owned", () => {
    const released = vi.fn();
    expect(() =>
      mount(() => {
        owned(released);
        throw new Error("boom");
      }, host()),
    ).toThrow("boom");
    expect(released).toHaveBeenCalledTimes(1);
  });

  it("a lifecycleScope() captured in the root ends at unmount", async () => {
    const [dep, setDep] = signal(0);
    let runs = 0;
    let scope!: ReturnType<typeof lifecycleScope>;
    const app = mount(() => {
      scope = lifecycleScope();
      return div();
    }, host());
    await wait(0);
    scope.effect(() => {
      dep();
      runs++;
    });
    expect(scope.state()).toBe("active");
    app.unmount();
    setDep(1);
    expect(runs).toBe(1);
    expect(scope.state()).toBe("ended");
    scope.effect(() => {
      runs++;
    });
    expect(runs).toBe(1);
  });

  it("reaches a view DynamicComponent swapped in later", async () => {
    const released = vi.fn();
    registerComponent("root-lifecycle-b", () => {
      owned(released);
      return span("b");
    });
    const [view, setView] = signal<string | (() => HTMLElement)>(() => span("a"));
    const app = mount(() => div([DynamicComponent(view as never)]), host());
    setView("root-lifecycle-b");
    expect(released).not.toHaveBeenCalled();
    app.unmount();
    expect(released).toHaveBeenCalledTimes(1);
  });

  it("a node built before the call is no lifecycle", () => {
    const { Page, released } = page();
    const app = mount(Page(), host());
    app.unmount();
    expect(released).not.toHaveBeenCalled();
  });

  it("a root mounted inside another ends with whichever goes first", () => {
    const inner = vi.fn();
    const aside = host();
    const app = mount(() => {
      mount(() => {
        owned(inner);
        return div("inner");
      }, aside);
      return div("outer");
    }, host());
    app.unmount();
    expect(inner).toHaveBeenCalledTimes(1);
  });

  it("an effect without owned() is not tied to the root", () => {
    const [dep, setDep] = signal(0);
    let runs = 0;
    let stop = () => {};
    const app = mount(() => {
      stop = effect(() => {
        dep();
        runs++;
      });
      return div();
    }, host());
    app.unmount();
    setDep(1);
    expect(runs).toBe(2);
    stop();
  });
});

describe("sibujs/testing", () => {
  it("render(): unmount() and unmountAll()", () => {
    const a = page();
    render(a.Page).unmount();
    expect(a.released).toHaveBeenCalledTimes(1);
    const b = page();
    render(b.Page);
    unmountAll();
    expect(b.released).toHaveBeenCalledTimes(1);
  });

  it("the adapters, testComponent() and snapshotComponent()", () => {
    const jest = page();
    const j = createJestAdapter();
    j.render(jest.Page);
    j.teardown();
    expect(jest.released).toHaveBeenCalledTimes(1);
    const cypress = page();
    createCypressAdapter().mount(cypress.Page).unmount();
    expect(cypress.released).toHaveBeenCalledTimes(1);
    const universal = page();
    const u = createUniversalAdapter();
    u.render(universal.Page);
    u.teardown();
    expect(universal.released).toHaveBeenCalledTimes(1);
    const component = page();
    testComponent(component.Page).destroy();
    expect(component.released).toHaveBeenCalledTimes(1);
    const snapshot = page();
    expect(snapshotComponent(snapshot.Page)).toContain("page");
    expect(snapshot.released).toHaveBeenCalledTimes(1);
  });
});

describe("the other roots", () => {
  it("hydrate() (replace): released by a re-hydration or a disposal of the container", () => {
    const { Page, released } = page();
    const el = host();
    hydrate(Page, el);
    hydrate(() => div("next"), el);
    expect(released).toHaveBeenCalledTimes(1);
  });

  it("hydrate() (adopt)", async () => {
    const { Page, released } = page();
    const { html } = await renderToStringAsync(Page, { hydration: "adopt" });
    // The server render released its own.
    expect(released).toHaveBeenCalledTimes(1);
    const el = host();
    el.innerHTML = html;
    const result = await hydrate(Page as () => Node, el, { strategy: "adopt" });
    expect(result.adopted).toBe(1);
    expect(released).toHaveBeenCalledTimes(1);
    dispose(el);
    expect(released).toHaveBeenCalledTimes(2);
  });

  it("a synchronous server document", () => {
    const { Page, released } = page();
    expect(renderToDocument(Page)).toContain("page");
    expect(released).toHaveBeenCalledTimes(1);
  });

  it("a micro app and a custom element", () => {
    const micro = page();
    const app = createMicroApp({ name: "root-lifecycle" });
    app.mount(micro.Page);
    app.unmount();
    expect(micro.released).toHaveBeenCalledTimes(1);
    const custom = page();
    defineElement("root-lifecycle-el", () => custom.Page());
    const el = document.createElement("root-lifecycle-el");
    document.body.appendChild(el);
    expect(custom.released).not.toHaveBeenCalled();
    el.remove();
    expect(custom.released).toHaveBeenCalledTimes(1);
  });
});

describe("a root that returns an empty fragment", () => {
  // Inserting a fragment empties it, so the fragment object is left behind:
  // the root's end must be carried by something the container keeps.
  function empty() {
    const released = vi.fn();
    return {
      released,
      Page: () => {
        owned(released);
        return document.createDocumentFragment() as unknown as HTMLElement;
      },
    };
  }

  it("mount() and render()", () => {
    const a = empty();
    mount(a.Page, host()).unmount();
    expect(a.released).toHaveBeenCalledTimes(1);
    const b = empty();
    render(b.Page).unmount();
    expect(b.released).toHaveBeenCalledTimes(1);
  });

  it("the adapters and testComponent()", () => {
    const jest = empty();
    const j = createJestAdapter();
    j.render(jest.Page);
    j.teardown();
    expect(jest.released).toHaveBeenCalledTimes(1);
    const cypress = empty();
    createCypressAdapter().mount(cypress.Page).unmount();
    expect(cypress.released).toHaveBeenCalledTimes(1);
    const universal = empty();
    const u = createUniversalAdapter();
    u.render(universal.Page);
    u.teardown();
    expect(universal.released).toHaveBeenCalledTimes(1);
    const component = empty();
    testComponent(component.Page).destroy();
    expect(component.released).toHaveBeenCalledTimes(1);
  });

  it("the Cypress adapter removes a fragment root's nodes, and disposes them", () => {
    const gone = vi.fn();
    const container = host();
    const { unmount } = createCypressAdapter().mount(
      () => {
        const a = span("a");
        onCleanup(gone, a);
        return Fragment([a, span("b")]) as unknown as HTMLElement;
      },
      { container },
    );
    expect(container.textContent).toBe("ab");
    unmount();
    expect(gone).toHaveBeenCalledTimes(1);
    expect(container.childNodes.length).toBe(0);
  });

  it("hydrate() (adopt): disposing the container releases it, once", async () => {
    const server = empty();
    const { html } = await renderToStringAsync(server.Page, { hydration: "adopt" });
    expect(server.released).toHaveBeenCalledTimes(1);
    const { Page, released } = empty();
    const el = host();
    el.innerHTML = html;
    await hydrate(Page as () => Node, el, { strategy: "adopt" });
    expect(released).not.toHaveBeenCalled();
    dispose(el);
    expect(released).toHaveBeenCalledTimes(1);
    dispose(el);
    expect(released).toHaveBeenCalledTimes(1);
  });

  it("hydrate() (replace), a synchronous server document, a micro app and a custom element", () => {
    const replaced = empty();
    const el = host();
    hydrate(replaced.Page, el);
    dispose(el);
    expect(replaced.released).toHaveBeenCalledTimes(1);
    const server = empty();
    renderToDocument(server.Page);
    expect(server.released).toHaveBeenCalledTimes(1);
    const micro = empty();
    const app = createMicroApp({ name: "root-lifecycle-empty" });
    app.mount(micro.Page);
    app.unmount();
    expect(micro.released).toHaveBeenCalledTimes(1);
    const custom = empty();
    defineElement("root-lifecycle-empty-el", () => custom.Page());
    const ce = document.createElement("root-lifecycle-empty-el");
    document.body.appendChild(ce);
    ce.remove();
    expect(custom.released).toHaveBeenCalledTimes(1);
  });
});
