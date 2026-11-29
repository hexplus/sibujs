import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetIdCounter } from "../../src/core/rendering/createId";
import { button, div, img, input, p, span } from "../../src/core/rendering/html";
import { signal } from "../../src/core/signals/signal";
import { hydrate } from "../../src/platform/ssr";
import { renderToStringAsync } from "../../src/platform/ssrAsync";

// A claim strips the server element's adoption id and attributes at once, and
// placement swaps server text for the client's. When the component then threw,
// adoption only removed its instance overrides and ended the session: the
// promise rejected with the server markup half-adopted — attributes gone, text
// swapped — the bindings and listeners attached to claimed elements still live,
// and the adoption ids a retry needs lost.

let container: HTMLElement;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  __resetIdCounter();
});

afterEach(() => {
  container.remove();
  vi.restoreAllMocks();
});

async function serverRender(app: () => Node): Promise<string> {
  return (await renderToStringAsync(app, { hydration: "adopt" })).html;
}

/** A last child that throws while it is built (not inside a reactive getter, whose errors the binding reports). */
function failingTail(fail: boolean): Element {
  if (fail) throw new Error("render failed");
  return span("tail");
}

describe("a failed adopting hydration", () => {
  function App(options: { fail: boolean; onClick?: () => void; label?: () => string }) {
    return div({ class: "card", id: "card" }, [
      p({ class: "title" }, options.label ?? (() => "title")),
      button({ type: "button", on: { click: () => options.onClick?.() } }, "go"),
      failingTail(options.fail),
    ]);
  }

  it("leaves the server markup exactly as it was", async () => {
    const html = await serverRender(() => App({ fail: false }));
    container.innerHTML = html;
    const serverNodes = Array.from(container.querySelectorAll("*"));

    await expect(hydrate(() => App({ fail: true }), container, { strategy: "adopt" })).rejects.toThrow("render failed");

    expect(container.innerHTML).toBe(html);
    // The same nodes, not copies of them.
    expect(Array.from(container.querySelectorAll("*"))).toEqual(serverNodes);
    expect(container.hasAttribute("data-sibu-hydrated")).toBe(false);
  });

  it("releases the bindings and listeners it attached to claimed elements", async () => {
    container.innerHTML = await serverRender(() => App({ fail: false }));
    const [label, setLabel] = signal("title");
    const onClick = vi.fn();

    await expect(
      hydrate(() => App({ fail: true, onClick, label }), container, { strategy: "adopt" }),
    ).rejects.toThrow();

    (container.querySelector("button") as HTMLButtonElement).click();
    expect(onClick).not.toHaveBeenCalled();
    setLabel("changed");
    expect(container.querySelector("p")?.textContent).toBe("title");
  });

  it("can be retried, and the retry adopts every element", async () => {
    container.innerHTML = await serverRender(() => App({ fail: false }));
    const serverButton = container.querySelector("button");
    await expect(hydrate(() => App({ fail: true }), container, { strategy: "adopt" })).rejects.toThrow();

    __resetIdCounter();
    const onClick = vi.fn();
    const result = await hydrate(() => App({ fail: false, onClick }), container, { strategy: "adopt" });
    expect(result.created).toBe(0);
    expect(result.mismatches).toEqual([]);
    expect(container.querySelector("button")).toBe(serverButton);
    (serverButton as HTMLButtonElement).click();
    expect(onClick).toHaveBeenCalledOnce();
    expect(container.querySelector("span")?.textContent).toBe("tail");
  });

  it("puts back a server text node the session split apart", async () => {
    // Two adjacent text children: the parser merges them into one node, which
    // adoption splits back apart for the client's two.
    const Split = (fail: boolean) => div([p(["Hello, ", "world"]), failingTail(fail)]);
    const html = await serverRender(() => Split(false));
    container.innerHTML = html;
    const text = container.querySelector("p")!.firstChild as Text;

    await expect(hydrate(() => Split(true), container, { strategy: "adopt" })).rejects.toThrow();
    expect(container.innerHTML).toBe(html);
    expect(container.querySelector("p")!.firstChild).toBe(text);
  });

  it("restores the sticky attributes it rewrote and the live state of form controls", async () => {
    const Form = (fail: boolean) =>
      div([
        img({ src: "/a.png", alt: "a" }),
        input({ type: "checkbox", checked: false }),
        input({ value: "server" }),
        failingTail(fail),
      ]);
    container.innerHTML = await serverRender(() => Form(false));
    const [box, field] = Array.from(container.querySelectorAll("input"));
    const image = container.querySelector("img")!;
    const before = Array.from(container.querySelectorAll("*"), (el) =>
      Array.from(el.attributes, (a) => `${a.name}=${a.value}`).sort(),
    );

    // The client writes different state before it fails.
    const Client = () => {
      const tree = Form(false) as HTMLElement;
      (tree.querySelector('input[type="checkbox"]') as HTMLInputElement).checked = true;
      (tree.querySelectorAll("input")[1] as HTMLInputElement).value = "client";
      throw new Error("render failed");
    };
    await expect(hydrate(Client, container, { strategy: "adopt" })).rejects.toThrow();

    const after = Array.from(container.querySelectorAll("*"), (el) =>
      Array.from(el.attributes, (a) => `${a.name}=${a.value}`).sort(),
    );
    expect(after).toEqual(before);
    expect(container.querySelector("img")).toBe(image);
    expect(box.checked).toBe(false);
    expect(field.value).toBe("server");
  });

  it("rolls back a hydration that failed after the build, in an onMismatch callback", async () => {
    const html = await serverRender(() => div([p("kept"), span("server only")]));
    container.innerHTML = html;
    const [label, setLabel] = signal("kept");

    await expect(
      hydrate(() => div([p(label)]), container, {
        strategy: "adopt",
        onMismatch: () => {
          throw new Error("mismatch handler failed");
        },
      }),
    ).rejects.toThrow("mismatch handler failed");

    expect(container.innerHTML).toBe(html);
    setLabel("changed");
    expect(container.querySelector("p")?.textContent).toBe("kept");
  });
});
