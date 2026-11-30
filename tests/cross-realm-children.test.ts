/**
 * Child-rendering paths recognise a node from another realm (an iframe) by
 * `nodeType`, not by this realm's `instanceof Node`. The check used to fail
 * for such nodes, which were then stringified as "[object HTMLSpanElement]".
 *
 * Covered: tag factories (single child, arrays, nested arrays, children-only
 * shorthand), `Fragment`, reactive children (`bindChildNode`, including a
 * foreign fragment) and `each` rows.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { each } from "../src/core/rendering/each";
import { Fragment } from "../src/core/rendering/fragment";
import { div } from "../src/core/rendering/html";
import { signal } from "../src/core/signals/signal";
import { isDocumentFragment, isNode } from "../src/utils/isNode";

describe("cross-realm children", () => {
  let frame: HTMLIFrameElement;
  let fd: Document;

  beforeEach(() => {
    frame = document.createElement("iframe");
    document.body.appendChild(frame);
    fd = frame.contentDocument as Document;
  });

  afterEach(() => {
    frame.remove();
  });

  const foreignSpan = (text: string): HTMLElement => {
    const el = fd.createElement("span");
    el.textContent = text;
    return el;
  };

  it("the fixture is a second realm", () => {
    expect(foreignSpan("x") instanceof Node).toBe(false);
    expect(isNode(foreignSpan("x"))).toBe(true);
    expect(isDocumentFragment(fd.createDocumentFragment())).toBe(true);
    expect(isNode({ nodeType: 1 })).toBe(false);
  });

  it("tag factories insert foreign nodes in every child position", () => {
    expect(div(foreignSpan("only")).innerHTML).toBe("<span>only</span>");
    expect(div({}, foreignSpan("prop-child")).innerHTML).toBe("<span>prop-child</span>");
    expect(div([foreignSpan("a"), [foreignSpan("b")] as never]).innerHTML).toBe("<span>a</span><span>b</span>");
  });

  it("Fragment inserts a foreign node", () => {
    const host = div();
    host.appendChild(Fragment([foreignSpan("frag"), "text"]));
    expect(host.innerHTML).toBe("<span>frag</span>text");
  });

  it("a reactive child renders foreign nodes and a foreign fragment", () => {
    const [which, setWhich] = signal<"node" | "fragment">("node");
    const host = div(() => {
      if (which() === "node") return foreignSpan("reactive");
      const frag = fd.createDocumentFragment();
      frag.append(foreignSpan("one"), foreignSpan("two"));
      return frag;
    });
    expect(host.textContent).toBe("reactive");
    expect(host.innerHTML).not.toContain("[object");

    setWhich("fragment");
    expect(host.querySelectorAll("span")).toHaveLength(2);
    expect(host.textContent).toBe("onetwo");

    setWhich("node");
    expect(host.querySelectorAll("span")).toHaveLength(1);
    expect(host.textContent).toBe("reactive");
  });

  it("each renders foreign nodes as rows", async () => {
    const [items, setItems] = signal(["a", "b"]);
    const host = div();
    host.appendChild(each(items, (item) => foreignSpan(item()), { key: (item) => item }));
    await Promise.resolve();
    expect(host.textContent).toBe("ab");
    expect(host.innerHTML).not.toContain("[object");
    setItems(["b", "c"]);
    await Promise.resolve();
    expect(host.textContent).toBe("bc");
  });
});
