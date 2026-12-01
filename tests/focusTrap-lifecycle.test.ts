import { afterEach, describe, expect, it } from "vitest";
import { FocusTrap } from "../src/browser/a11y";
import { dispose } from "../src/core/rendering/dispose";

// FocusTrap follows the element's lifecycle: it takes focus when it becomes
// connected (however late) and gives focus back when it leaves the page,
// whether it is disposed or removed natively.

const flush = async () => {
  for (let i = 0; i < 4; i++) await Promise.resolve();
};

/** Let a MutationObserver callback (a macrotask-adjacent delivery) run. */
const settle = () => new Promise<void>((r) => setTimeout(r, 0));

function visibleButton(label: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.textContent = label;
  Object.defineProperty(b, "offsetParent", { get: () => document.body, configurable: true });
  b.getClientRects = () => [{}] as unknown as DOMRectList;
  return b;
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("FocusTrap lifecycle", () => {
  it("autofocuses when inserted after its first microtask", async () => {
    const outside = visibleButton("outside");
    document.body.appendChild(outside);
    outside.focus();

    const inner = document.createElement("div");
    const inside = visibleButton("inside");
    inner.appendChild(inside);
    const trap = FocusTrap(inner);
    await settle();
    expect(document.activeElement).toBe(outside);

    document.body.appendChild(trap);
    await settle();
    await flush();
    expect(document.activeElement).toBe(inside);
    dispose(trap);
  });

  it("restores focus when removed from the page without being disposed", async () => {
    const outside = visibleButton("outside");
    document.body.appendChild(outside);
    outside.focus();

    const inner = document.createElement("div");
    const inside = visibleButton("inside");
    inner.appendChild(inside);
    const trap = FocusTrap(inner);
    document.body.appendChild(trap);
    await flush();
    expect(document.activeElement).toBe(inside);

    trap.remove();
    await settle();
    await flush();
    expect(document.activeElement).toBe(outside);
    dispose(trap);
  });

  it("restores focus to the element focused when the trap mounted", async () => {
    const early = visibleButton("early");
    const opener = visibleButton("opener");
    document.body.append(early, opener);
    early.focus();

    const inner = document.createElement("div");
    inner.appendChild(visibleButton("inside"));
    const trap = FocusTrap(inner);
    await settle();
    opener.focus();
    document.body.appendChild(trap);
    await settle();
    await flush();

    dispose(trap);
    expect(document.activeElement).toBe(opener);
  });
});
