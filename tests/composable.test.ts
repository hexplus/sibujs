import { describe, expect, it } from "vitest";
import { dispose, registerDisposer } from "../src/core/rendering/dispose";
import { signal } from "../src/core/signals/signal";
import { createSlots, RenderProp, withBoundary } from "../src/patterns/composable";

// composable() was removed in 1.4.0 — it was an identity wrapper that added
// nothing over calling the setup function directly. Plain functions are
// already composables in SibuJS.

describe("RenderProp", () => {
  it("should render using function-as-nodes pattern", () => {
    const el = RenderProp({
      data: () => "Hello",
      render: (data) => {
        const div = document.createElement("div");
        div.textContent = data;
        return div;
      },
    });

    expect(el.textContent).toBe("Hello");
  });
});

describe("RenderProp reactivity", () => {
  it("re-renders when the data getter changes", () => {
    const [name, setName] = signal("Ada");
    const el = RenderProp({
      data: () => name(),
      render: (data) => {
        const span = document.createElement("span");
        span.textContent = data;
        return span;
      },
    });
    expect(el.textContent).toBe("Ada");
    setName("Grace");
    expect(el.textContent).toBe("Grace");
  });

  it("disposes the previous output on re-render and everything on dispose", () => {
    const [count, setCount] = signal(0);
    const disposed: number[] = [];
    let renders = 0;
    const el = RenderProp({
      data: () => count(),
      render: (n) => {
        renders++;
        const span = document.createElement("span");
        span.textContent = String(n);
        registerDisposer(span, () => disposed.push(n));
        return span;
      },
    });
    setCount(1);
    expect(disposed).toEqual([0]);
    expect(el.children).toHaveLength(1);
    dispose(el);
    expect(disposed).toEqual([0, 1]);
    setCount(2);
    expect(renders).toBe(2);
  });

  it("does not track signals read inside render", () => {
    const [count] = signal(0);
    const [other, setOther] = signal("x");
    let renders = 0;
    RenderProp({
      data: () => count(),
      render: () => {
        renders++;
        const span = document.createElement("span");
        span.textContent = other();
        return span;
      },
    });
    setOther("y");
    expect(renders).toBe(1);
  });
});

describe("withBoundary", () => {
  it("should wrap component in a boundary", () => {
    const Inner = () => {
      const el = document.createElement("span");
      el.textContent = "content";
      return el;
    };

    const Bounded = withBoundary("MyComponent", Inner);
    const el = Bounded();

    expect(el.getAttribute("data-sibu-boundary")).toBe("MyComponent");
    expect(el.textContent).toBe("content");
  });

  it("should catch errors in boundary", () => {
    const Broken = () => {
      throw new Error("Boom");
    };

    const Bounded = withBoundary("Broken", Broken);
    const el = Bounded();

    expect(el.getAttribute("data-sibu-boundary")).toBe("Broken");
    expect(el.textContent).toContain("Boom");
  });
});

describe("createSlots", () => {
  it("should render named slots", () => {
    const { renderSlot, hasSlot } = createSlots({
      header: () => {
        const el = document.createElement("h1");
        el.textContent = "Title";
        return el;
      },
    });

    expect(hasSlot("header")).toBe(true);
    expect(hasSlot("footer")).toBe(false);

    const headerEl = renderSlot("header");
    expect(headerEl?.textContent).toBe("Title");
  });

  it("should use fallback for missing slots", () => {
    const { renderSlot } = createSlots({});

    const result = renderSlot("missing", () => {
      const el = document.createElement("div");
      el.textContent = "fallback";
      return el;
    });

    expect(result?.textContent).toBe("fallback");
  });
});

describe("createSlots — prototype-chain safety (regression)", () => {
  it("hasSlot returns false for inherited Object.prototype keys", () => {
    const { hasSlot } = createSlots({ header: () => document.createElement("h1") });
    expect(hasSlot("header")).toBe(true);
    expect(hasSlot("toString")).toBe(false);
    expect(hasSlot("constructor")).toBe(false);
    expect(hasSlot("__proto__")).toBe(false);
    expect(hasSlot("hasOwnProperty")).toBe(false);
  });

  it("renderSlot uses the fallback for inherited keys instead of invoking a prototype member", () => {
    const fallback = document.createElement("div");
    fallback.textContent = "fallback";
    const { renderSlot } = createSlots({ header: () => document.createElement("h1") });
    const out = renderSlot("toString", () => fallback);
    expect(out).toBe(fallback);
  });
});
