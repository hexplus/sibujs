// @vitest-environment jsdom
// Review 5.0.1, F02: a row of `each()` may be several nodes (a fragment) or a
// nested directive whose content changes later. The whole row must be placed,
// moved and removed together.
import { afterEach, describe, expect, it } from "vitest";
import { when } from "../../src/core/rendering/directives";
import { dispose, registerDisposer } from "../../src/core/rendering/dispose";
import { each } from "../../src/core/rendering/each";
import { Fragment } from "../../src/core/rendering/fragment";
import { div, span } from "../../src/core/rendering/html";
import { signal } from "../../src/core/signals/signal";
import { getSubscriberCount } from "../../src/reactivity/track";

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 10));
const subscribers = (getter: any) => getSubscriberCount(getter.__signal);

afterEach(() => {
  document.body.replaceChildren();
});

async function mounted(host: HTMLElement): Promise<HTMLElement> {
  document.body.append(host);
  await settle();
  return host;
}

describe("each() rows made of fragments", () => {
  const list = (initial: number[]) => {
    const [items, setItems] = signal(initial);
    const host = div([
      span("["),
      each(items, (item) => Fragment([span(() => String(item())), span("!")]), { key: (item) => item }),
      span("]"),
    ]);
    return { host, setItems };
  };

  it("shows, reorders, removes and replaces complete rows", async () => {
    const { host, setItems } = list([1, 2]);
    await mounted(host);
    expect(host.textContent).toBe("[1!2!]");
    setItems([2]);
    expect(host.textContent).toBe("[2!]");
    setItems([3, 2, 4]);
    expect(host.textContent).toBe("[3!2!4!]");
    const kept = Array.from(host.querySelectorAll("span")).map((el) => el);
    setItems([4, 2, 3]);
    expect(host.textContent).toBe("[4!2!3!]");
    // The same elements, moved rather than rebuilt.
    expect(new Set(host.querySelectorAll("span"))).toEqual(new Set(kept));
    setItems([]);
    expect(host.textContent).toBe("[]");
    setItems([7, 8]);
    expect(host.textContent).toBe("[7!8!]");
  });

  it("works when the list is created by a later update", async () => {
    const { host, setItems } = list([]);
    await mounted(host);
    setItems([1, 2, 3]);
    expect(host.textContent).toBe("[1!2!3!]");
  });

  it("keeps the place of a row whose fragment is empty", async () => {
    const [items, setItems] = signal([1, 2, 3]);
    const host = div([
      each(items, (item) => (item.peek() === 2 ? Fragment([]) : span(String(item.peek()))), { key: (item) => item }),
    ]);
    await mounted(host);
    expect(host.textContent).toBe("13");
    setItems([3, 2, 1]);
    expect(host.textContent).toBe("31");
    setItems([2]);
    expect(host.textContent).toBe("");
    setItems([1, 2]);
    expect(host.textContent).toBe("1");
  });

  it("moves what a fragment's reactive child shows now", async () => {
    const [items, setItems] = signal([1, 2]);
    const [extra, setExtra] = signal<string[]>([]);
    const host = div([
      each(items, (item) => Fragment([span(() => String(item())), () => extra().map((text) => span(text))]), {
        key: (item) => item,
      }),
    ]);
    await mounted(host);
    setExtra(["a", "b"]);
    expect(host.textContent).toBe("1ab2ab");
    setItems([2, 1]);
    expect(host.textContent).toBe("2ab1ab");
    setExtra(["c"]);
    expect(host.textContent).toBe("2c1c");
    setItems([1]);
    expect(host.textContent).toBe("1c");
  });

  it("runs the cleanup of the fragment and of its nodes once, on removal", async () => {
    const [items, setItems] = signal([1]);
    const [source] = signal("x");
    let fragmentCleanups = 0;
    const host = div([
      each(
        items,
        () => {
          const frag = Fragment([span(source), span(() => source())]);
          registerDisposer(frag, () => fragmentCleanups++);
          return frag;
        },
        { key: (item) => item },
      ),
    ]);
    await mounted(host);
    expect(subscribers(source)).toBe(2);
    setItems([]);
    expect(subscribers(source)).toBe(0);
    expect(fragmentCleanups).toBe(1);
    setItems([2, 3]);
    expect(subscribers(source)).toBe(4);
    dispose(host);
    expect(subscribers(source)).toBe(0);
    expect(fragmentCleanups).toBe(3);
  });
});

describe("each() rows made of directives", () => {
  it("moves and removes what a when() row shows", async () => {
    const [items, setItems] = signal([1, 2]);
    const [show, setShow] = signal(true);
    const [source] = signal("");
    const host = div([
      each(
        items,
        (item) =>
          when(
            show,
            () => span(() => String(item()) + source()),
            () => span("-"),
          ),
        { key: (item) => item },
      ),
    ]);
    await mounted(host);
    expect(host.textContent).toBe("12");
    setItems([2, 1]);
    expect(host.textContent).toBe("21");
    setShow(false);
    expect(host.textContent).toBe("--");
    setItems([1, 3, 2]);
    await settle();
    setShow(true);
    expect(host.textContent).toBe("132");
    setItems([2, 3, 1]);
    expect(host.textContent).toBe("231");
    expect(subscribers(source)).toBe(3);
    setItems([3]);
    expect(host.textContent).toBe("3");
    expect(subscribers(source)).toBe(1);
    dispose(host);
    expect(subscribers(source)).toBe(0);
    expect(host.querySelectorAll("span")).toHaveLength(0);
  });

  it("moves a nested list that grew after it was inserted", async () => {
    const [groups, setGroups] = signal(["a", "b"]);
    const [nums, setNums] = signal([1]);
    const host = div([
      each(groups, (group) => each(nums, (n) => span(() => group() + n()), { key: (n) => n }), { key: (g) => g }),
    ]);
    await mounted(host);
    expect(host.textContent).toBe("a1b1");
    setNums([1, 2, 3]);
    expect(host.textContent).toBe("a1a2a3b1b2b3");
    setGroups(["b", "a"]);
    expect(host.textContent).toBe("b1b2b3a1a2a3");
    setNums([3]);
    expect(host.textContent).toBe("b3a3");
    setGroups(["a"]);
    expect(host.textContent).toBe("a3");
  });

  it("mixes plain, fragment and directive rows in any order", async () => {
    const [items, setItems] = signal(["p", "f", "w", "q"]);
    const [on, setOn] = signal(true);
    const host = div([
      each(
        items,
        (item) => {
          const id = item.peek();
          if (id === "f") return Fragment([span("f"), span("f")]);
          if (id === "w") return Fragment([when(on, () => Fragment([span("w"), span("w")]))]);
          return span(id);
        },
        { key: (item) => item },
      ),
    ]);
    await mounted(host);
    expect(host.textContent).toBe("pffwwq");
    const orders = [
      ["w", "f", "q", "p"],
      ["q", "w", "p", "f"],
      ["f", "w"],
      ["p", "w", "f", "q"],
    ];
    for (const order of orders) {
      setItems(order);
      await settle();
      expect(host.textContent).toBe(order.map((id) => (id === "f" || id === "w" ? id + id : id)).join(""));
    }
    setOn(false);
    setItems(["w", "p"]);
    expect(host.textContent).toBe("p");
    setOn(true);
    expect(host.textContent).toBe("wwp");
  });

  it("renders a directive that was created, unattached, before its row", async () => {
    const [items, setItems] = signal<number[]>([]);
    const early = when(
      () => true,
      () => span("early"),
    );
    const host = div([each(items, () => early, { key: (item) => item })]);
    await mounted(host);
    setItems([1]);
    expect(host.textContent).toBe("early");
  });
});
