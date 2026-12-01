import { afterEach, describe, expect, it, vi } from "vitest";
import { signal } from "../src/core/signals/signal";
import { reducedMotion } from "../src/motion/reducedMotion";
import { bindBoolAttr } from "../src/performance/reactiveAttr";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

function mockMatchMedia(matches: boolean) {
  let handler: ((e: { matches: boolean }) => void) | null = null;
  const mql = {
    matches,
    media: "",
    addEventListener: (_e: string, h: (e: { matches: boolean }) => void) => {
      handler = h;
    },
    removeEventListener: vi.fn(),
  };
  return { mql, fire: (m: boolean) => handler?.({ matches: m }) };
}

describe("reducedMotion", () => {
  it("reacts to the media query and disposes", () => {
    const { mql, fire } = mockMatchMedia(false);
    vi.stubGlobal("window", { matchMedia: () => mql });
    const { reduced, dispose } = reducedMotion();
    expect(reduced()).toBe(false);
    fire(true);
    expect(reduced()).toBe(true);
    dispose();
    expect(mql.removeEventListener).toHaveBeenCalled();
  });
});

describe("reactiveAttr bindBoolAttr", () => {
  it("applies a static boolean and swallows a throwing reactive getter", () => {
    const el = document.createElement("div");
    bindBoolAttr(el, "hidden", true);
    expect(el.hasAttribute("hidden")).toBe(true);
    bindBoolAttr(el, "hidden", false);
    expect(el.hasAttribute("hidden")).toBe(false);

    // Throwing reactive getter → caught, attribute left as-is (no crash).
    expect(() =>
      bindBoolAttr(el, "data-x", () => {
        throw new Error("boom");
      }),
    ).not.toThrow();
  });

  it("updates reactively from a getter", () => {
    const el = document.createElement("div");
    const [on, setOn] = signal(false);
    bindBoolAttr(el, "hidden", () => on());
    expect(el.hasAttribute("hidden")).toBe(false);
    setOn(true);
    expect(el.hasAttribute("hidden")).toBe(true);
  });
});
