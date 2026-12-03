// Review 5.0.1, F17: a focus trap wraps at the real first and last Tab stops.
import { afterEach, describe, expect, it } from "vitest";
import { FocusTrap } from "../../src/browser/a11y";
import { action, trapFocus } from "../../src/core/rendering/action";
import { dispose } from "../../src/core/rendering/dispose";
import { tabStops } from "../../src/utils/tabbable";

let root: HTMLElement | null = null;
afterEach(() => {
  if (root) dispose(root);
  root?.remove();
  root = null;
});

function tab(shiftKey = false): boolean {
  const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true });
  (document.activeElement as HTMLElement).dispatchEvent(event);
  return event.defaultPrevented;
}
const id = (name: string) => document.getElementById(name) as HTMLElement;

describe.each(["FocusTrap", "trapFocus"])("%s", (kind) => {
  function trap(html: string): HTMLElement {
    const inner = document.createElement("div");
    inner.innerHTML = html;
    root = kind === "FocusTrap" ? FocusTrap(inner, { autoFocus: false }) : inner;
    document.body.append(root);
    if (kind === "trapFocus") action(inner, trapFocus);
    return inner;
  }

  /** Focus `from`, press Tab, and expect focus on `to` (wrapped by the trap). */
  function wraps(from: string, shift: boolean, to: string): void {
    id(from).focus();
    expect(document.activeElement?.id).toBe(from);
    expect(tab(shift)).toBe(true);
    expect(document.activeElement?.id).toBe(to);
  }

  it.each(["-1", "-5"])("skips controls with tabindex %s at both ends", (index) => {
    trap(
      `<button id="pre" tabindex="${index}">x</button><button id="a">a</button>` +
        `<input id="b"><button id="post" tabindex="${index}">x</button>`,
    );
    wraps("b", false, "a");
    wraps("a", true, "b");
    // Focused from code, past the last stop: nothing is left ahead.
    wraps("post", false, "a");
    wraps("pre", true, "b");
    id("pre").focus();
    expect(tab(false)).toBe(false);
  });

  it.each([
    ["disabled", "<button disabled>x</button>"],
    ["a disabled fieldset", "<fieldset disabled><input></fieldset>"],
    ["hidden", "<button hidden>x</button>"],
    ["inside hidden", "<div hidden><button>x</button></div>"],
    ["inert", "<div inert><button>x</button></div>"],
    ["display: none", '<div style="display: none"><button>x</button></div>'],
    ["visibility: hidden", '<button style="visibility: hidden">x</button>'],
    ["a hidden input", '<input type="hidden">'],
    ["a closed details", "<details><summary tabindex='-1'>s</summary><button>x</button></details>"],
    ["an unchecked radio", '<input type="radio" name="r">'],
    ["not editable", '<div contenteditable="false">x</div>'],
  ])("ignores %s", (_name, skipped) => {
    const radio = skipped.includes("radio") ? '<input type="radio" name="r" checked>' : "";
    trap(`${skipped}<button id="a">a</button>${radio}<button id="b">b</button>${skipped}`);
    wraps("b", false, "a");
    wraps("a", true, "b");
  });

  // What Chromium's Tab key does with each of these, inside an editor.
  it.each([
    ["an editable part", '<div contenteditable="true">x</div>'],
    ["a plaintext-only part", '<div contenteditable="plaintext-only">x</div>'],
    ["an editable part further down", "<p><span contenteditable>x</span></p>"],
    ["an editable part below an unknown value", '<p contenteditable="banana"><b contenteditable>x</b></p>'],
    ["a link", '<a href="#x">x</a>'],
    ["an editable link", '<a href="#x" contenteditable>x</a>'],
  ])("in an editor, skips %s", (_name, inside) => {
    trap(`<button id="a">a</button><div id="ed" contenteditable="true" tabindex="0">${inside}</div>`);
    wraps("ed", false, "a");
    wraps("a", true, "ed");
  });

  it.each([
    ["an editable part with tabindex 0", '<div id="x" contenteditable="true" tabindex="0">x</div>'],
    ["a link with tabindex 0", '<a id="x" href="#x" tabindex="0">x</a>'],
    ["a link that is not editable", '<a id="x" href="#x" contenteditable="false">x</a>'],
    ["a link in a part that is not editable", '<p contenteditable="false"><a id="x" href="#x">x</a></p>'],
    ["a button", '<button id="x">x</button>'],
    ["an input", '<input id="x">'],
  ])("in an editor, stops at %s", (_name, inside) => {
    trap(`<button id="a">a</button><div id="ed" contenteditable="true" tabindex="0">${inside}</div>`);
    wraps("x", false, "a");
    wraps("a", true, "x");
  });

  it.each(["banana", "inherit"])("does not take contenteditable=%s for an editor", (value) => {
    trap(`<button id="a">a</button><button id="b">b</button><div contenteditable="${value}">x</div>`);
    wraps("b", false, "a");
  });

  it("orders a positive tabindex first", () => {
    trap('<button id="a">a</button><button id="two" tabindex="2">b</button><button id="one" tabindex="1">c</button>');
    wraps("a", false, "one");
    wraps("one", true, "a");
  });

  it("counts an element with tabindex 0, a link and a summary", () => {
    trap(
      '<details><summary id="s">s</summary></details><a>no</a><a id="l" href="#x">l</a><p id="p" tabindex="0">p</p>',
    );
    wraps("p", false, "s");
    wraps("s", true, "p");
  });

  it("stops wrapping once disposed", () => {
    trap('<button id="a">a</button>');
    dispose(root as HTMLElement);
    id("a").focus();
    expect(tab()).toBe(false);
  });
});

it("stops at an editor, and at one inside a part of it that is not editable", () => {
  root = document.createElement("div");
  root.innerHTML = `<div id="one" contenteditable><p contenteditable="false"><b id="two" contenteditable="TRUE">x</b></p></div>`;
  document.body.append(root);
  expect(tabStops(root).map((el) => el.id)).toEqual(["one", "two"]);
});
