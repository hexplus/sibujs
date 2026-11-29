/**
 * Nodes built in another realm (an iframe) are legitimate input to `mount()`
 * and to the SSR serializers, and are recognized by `nodeType` / namespace,
 * not by this realm's constructors.
 *
 *  - `mount()` accepted a foreign node only in production: the development
 *    check `instanceof Node` rejected it.
 *  - `mount()` did not recognize a foreign `DocumentFragment` as a fragment, so
 *    it appended it without range markers and `unmount()` — seeing the emptied
 *    fragment — left its former children mounted.
 *  - `renderToString()` / `renderToStream()` reduced a foreign HTML element to
 *    its escaped text, and a foreign fragment likewise, losing tags and
 *    attributes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerDisposer } from "../../src/core/rendering/dispose";
import { mount } from "../../src/core/rendering/mount";
import { renderToStream, renderToString } from "../../src/platform/ssr";

async function collect(stream: AsyncIterable<string>): Promise<string> {
  let out = "";
  for await (const chunk of stream) out += chunk;
  return out;
}

describe("foreign-realm nodes", () => {
  let frame: HTMLIFrameElement;
  let fd: Document;
  let container: HTMLElement;

  beforeEach(() => {
    frame = document.createElement("iframe");
    document.body.appendChild(frame);
    fd = frame.contentDocument as Document;
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(() => {
    frame.remove();
    container.remove();
  });

  it("the fixture is a second realm", () => {
    expect(fd.createElement("div") instanceof Node).toBe(false);
    expect(fd.createDocumentFragment() instanceof DocumentFragment).toBe(false);
  });

  describe("mount()", () => {
    it("accepts a foreign element", () => {
      const el = fd.createElement("section");
      el.textContent = "hi";
      const { node, unmount } = mount(el, container);
      expect(node).toBe(el);
      expect(container.textContent).toBe("hi");
      unmount();
      expect(container.childNodes.length).toBe(0);
    });

    it("tracks a foreign fragment as a range and unmounts all of it", () => {
      const frag = fd.createDocumentFragment();
      const first = fd.createElement("span");
      const second = fd.createElement("span");
      first.textContent = "a";
      second.textContent = "b";
      frag.append(first, second);
      const disposed = vi.fn();
      registerDisposer(first, disposed);

      const before = document.createElement("p");
      container.appendChild(before);
      const { unmount } = mount(() => frag as unknown as Node, container);
      expect(container.textContent).toBe("ab");
      // Markers bracket the fragment's children.
      expect(container.childNodes.length).toBe(5);

      unmount();
      expect(first.isConnected).toBe(false);
      expect(second.isConnected).toBe(false);
      expect(disposed).toHaveBeenCalledOnce();
      expect(Array.from(container.childNodes)).toEqual([before]);
    });

    it("still rejects a non-node in development", () => {
      expect(() => mount({ nodeType: "1" } as unknown as Node, container)).toThrow(/first argument/);
    });
  });

  describe("SSR serialization", () => {
    function foreignTree(): HTMLElement {
      const div = fd.createElement("div");
      div.setAttribute("class", "box");
      const b = fd.createElement("b");
      b.textContent = "Hi";
      div.appendChild(b);
      return div;
    }

    it("renderToString keeps a foreign element's tags and attributes", () => {
      expect(renderToString(foreignTree())).toMatch(/^<div class="box"[^>]*><b[^>]*>Hi<\/b><\/div>$/);
    });

    it("renderToString serializes a foreign fragment's children as markup", () => {
      const frag = fd.createDocumentFragment();
      frag.append(foreignTree(), fd.createTextNode(" & more"));
      expect(renderToString(frag)).toMatch(/^<div class="box"[^>]*><b[^>]*>Hi<\/b><\/div> &amp; more$/);
    });

    it("renderToStream matches renderToString for foreign nodes", async () => {
      const frag = fd.createDocumentFragment();
      frag.append(foreignTree());
      expect(await collect(renderToStream(foreignTree()))).toBe(renderToString(foreignTree()));
      expect(await collect(renderToStream(frag))).toMatch(/^<div class="box"[^>]*><b[^>]*>Hi<\/b><\/div>$/);
    });

    it("keeps a foreign SVG element and still drops a foreign script", () => {
      const svg = fd.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.appendChild(fd.createElementNS("http://www.w3.org/2000/svg", "path"));
      expect(renderToString(svg)).toMatch(/^<svg[^>]*><path[^>]*\/><\/svg>$/);

      const div = fd.createElement("div");
      const script = fd.createElement("script");
      script.textContent = "alert(1)";
      div.appendChild(script);
      expect(renderToString(div)).not.toContain("alert");
    });
  });
});
