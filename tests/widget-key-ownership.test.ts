import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fileUpload } from "../src/widgets/FileUpload";
import { claimWidgetKey, isWidgetKeyEvent, widgetKeyOwner } from "../src/widgets/keyOwnership";

// ---------------------------------------------------------------------------
// Keyboard ownership: a key a widget acts on is CLAIMED, so a page-level
// shortcut handler can tell it apart (`isWidgetKeyEvent`), and an enclosing
// widget does not act on it a second time.
// ---------------------------------------------------------------------------

let seenByPage: string[];
const pageHandler = (e: KeyboardEvent) => {
  if (!isWidgetKeyEvent(e)) seenByPage.push(e.key);
};

beforeEach(() => {
  document.body.innerHTML = "";
  seenByPage = [];
  document.addEventListener("keydown", pageHandler);
});

afterEach(() => {
  document.removeEventListener("keydown", pageHandler);
  document.body.innerHTML = "";
});

function press(target: Element, key: string): KeyboardEvent {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  target.dispatchEvent(e);
  return e;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, parent: Element = document.body): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  parent.appendChild(node);
  return node;
}

function bindUpload(): { dropZone: HTMLElement; input: HTMLInputElement; clicks: () => number; dispose: () => void } {
  const input = el("input");
  input.type = "file";
  const dropZone = el("div");
  let count = 0;
  input.click = () => {
    count++;
  };
  const dispose = fileUpload().bind({ input, dropZone });
  return { dropZone, input, clicks: () => count, dispose };
}

describe("fileUpload claims the keys it handles", () => {
  it("Enter and Space on the drop zone open the picker and are claimed", () => {
    const { dropZone, clicks, dispose } = bindUpload();
    for (const key of ["Enter", " "]) {
      const e = press(dropZone, key);
      expect(isWidgetKeyEvent(e)).toBe(true);
      expect(widgetKeyOwner(e)).toBe("fileUpload");
      expect(e.defaultPrevented).toBe(true);
    }
    expect(clicks()).toBe(2);
    expect(seenByPage).toEqual([]);
    dispose();
  });

  it("leaves keys it does not handle to the page", () => {
    const { dropZone, clicks, dispose } = bindUpload();
    const e = press(dropZone, "ArrowLeft");
    expect(isWidgetKeyEvent(e)).toBe(false);
    expect(widgetKeyOwner(e)).toBeNull();
    expect(clicks()).toBe(0);
    expect(seenByPage).toEqual(["ArrowLeft"]);
    dispose();
  });

  it("ignores a key a nested widget already claimed", () => {
    const { dropZone, clicks, dispose } = bindUpload();
    const inner = el("button", dropZone);
    inner.addEventListener("keydown", (e) => claimWidgetKey(e, "inner"));
    const e = press(inner, "Enter");
    expect(widgetKeyOwner(e)).toBe("inner");
    expect(clicks()).toBe(0);
    dispose();
  });
});
