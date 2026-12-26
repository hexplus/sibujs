/**
 * Every runtime `style` write goes through CSSOM. A policy such as
 * `style-src 'self'` blocks `setAttribute("style", …)`, and jsdom does not
 * enforce policies, so here the write itself is checked; the effect under a
 * real policy is in tests-browser/style-csp.spec.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { show } from "../../src/core/rendering/directives";
import { html } from "../../src/core/rendering/htm";
import { div, form, input, svg } from "../../src/core/rendering/html";
import { tagFactory } from "../../src/core/rendering/tagFactory";
import { signal } from "../../src/core/signals/signal";
import { bindAttrs } from "../../src/performance/reactiveAttr";
import { componentIsland } from "../../src/platform/componentIsland";
import { bindAttribute, bindDynamic } from "../../src/reactivity/bindAttribute";
import { setSafeAttribute } from "../../src/utils/setSafeAttribute";

let writes: string[];
beforeEach(() => {
  writes = [];
  const native = Element.prototype.setAttribute;
  vi.spyOn(Element.prototype, "setAttribute").mockImplementation(function (this: Element, name, value) {
    if (name.toLowerCase() === "style") writes.push(value);
    native.call(this, name, value);
  });
});
afterEach(() => vi.restoreAllMocks());

const css = "display: none; color: red";
const el = () => document.createElement("div");
const writers: Record<string, () => Element> = {
  "tag, text": () => div({ style: css }),
  "tag, text getter": () => div({ style: () => css }),
  "svg tag, text": () => svg({ style: css }),
  "html expression": () => html`<div style=${css}></div>`,
  "html getter": () => html`<div style=${() => css}></div>`,
  "html mixed": () => html`<div style="display: none; ${"color: red"}"></div>`,
  setSafeAttribute: () => {
    const e = el();
    setSafeAttribute(e, "style", css);
    return e;
  },
  "setSafeAttribute, other case": () => {
    const e = el();
    setSafeAttribute(e, "STYLE", css);
    return e;
  },
  bindAttribute: () => {
    const e = el();
    bindAttribute(e, "style", () => css);
    return e;
  },
  bindDynamic: () => {
    const e = el();
    bindDynamic(e, "style", css);
    return e;
  },
  bindAttrs: () => {
    const e = el();
    bindAttrs(e, { style: css });
    return e;
  },
};

describe("style text is written through CSSOM", () => {
  it.each(Object.keys(writers))("%s", (name) => {
    const { style } = writers[name]() as HTMLElement;
    expect(style.display).toBe("none");
    expect(style.color).toBe("red");
    expect(writes).toEqual([]);
  });

  it("the wrapper of a component island", () => {
    const wrapper = componentIsland("x", () => div("hi"), {});
    expect(wrapper.style.display).toBe("contents");
    expect(writes).toEqual([]);
  });

  it("a text getter replaces what it wrote, and an equal value writes nothing", async () => {
    const [text, setText] = signal("color: red; margin-top: 1px");
    const [other, setOther] = signal(0);
    const node = div({
      style: () => {
        other();
        return text();
      },
    });
    const records = new MutationObserver(() => {});
    records.observe(node, { attributes: true });
    setOther(1);
    expect(records.takeRecords()).toEqual([]);
    setText("color: blue");
    expect(node.style.color).toBe("blue");
    expect(node.style.marginTop).toBe("");
    records.disconnect();
  });

  // The browser reads these back in another form than the text written.
  it.each(["margin: 4px", "background: red", "border: 1px solid red", ""])("an equal %j writes nothing", (text) => {
    const [other, setOther] = signal(0);
    const node = el();
    const stop = bindDynamic(node, "style", () => {
      other();
      return text;
    });
    const written = node.getAttribute("style");
    const records = new MutationObserver(() => {});
    records.observe(node, { attributes: true });
    setOther(1);
    setOther(2);
    expect(records.takeRecords()).toEqual([]);
    // Changed from outside in between: written again.
    node.style.cssText = "color: green";
    setOther(3);
    expect(node.getAttribute("style")).toBe(written);
    records.disconnect();
    stop();
  });

  it("keeps !important, and still drops blocked declarations", () => {
    const node = div({ style: "color: red !important; background: url(https://attacker.example/x)" });
    expect(node.style.getPropertyPriority("color")).toBe("important");
    expect(node.getAttribute("style")).not.toContain("attacker.example");
  });
});

describe("elements whose `style` property is not their declaration", () => {
  it("a form with a field named style is written through the native getter", () => {
    const field = input({ name: "style" });
    const node = form([field]);
    // What browsers do for a named field; jsdom does not.
    Object.defineProperty(node, "style", { configurable: true, value: field });
    setSafeAttribute(node, "style", "color: red");
    expect(node.getAttribute("style")).toBe("color: red;");
    expect(writes).toEqual([]);
  });

  it("show() hides and shows that form", () => {
    const field = input({ name: "style" });
    const node = form([field]);
    Object.defineProperty(node, "style", { configurable: true, value: field });
    const [visible, setVisible] = signal(false);
    show(visible, node);
    expect(node.getAttribute("style")).toBe("display: none;");
    setVisible(true);
    expect(node.getAttribute("style")).toBeFalsy();
  });

  it("an element of another namespace has none, and gets the attribute", () => {
    const node = tagFactory("thing", "urn:example")({ style: "color: red" });
    expect(node.getAttribute("style")).toBe("color: red");
    expect(writes).toEqual(["color: red"]);
  });
});
