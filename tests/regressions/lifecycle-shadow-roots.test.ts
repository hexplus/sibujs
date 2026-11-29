// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dispose } from "../../src/core/rendering/dispose";
import { onMount, onUnmount } from "../../src/core/rendering/lifecycle";

// The shared lifecycle observer watched only `document.body`, and its subtree
// walks stopped at shadow boundaries. An element inserted later into a
// connected shadow root never got its `onMount()`, and one removed from a
// shadow root never ran its `onUnmount()` (or the cleanup its `onMount()`
// returned), unless a full sweep happened to run after 256 body mutations.

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const settle = async () => {
  await tick();
  await tick();
};

/** A mount callback that records `label` in `order`. */
const record = (order: string[], label: string) => (): void => {
  order.push(label);
};

/** A connected host with an open (or closed) shadow root. */
function shadowHost(mode: ShadowRootMode = "open", parent: ParentNode = document.body): ShadowRoot {
  const host = document.createElement("div");
  const shadow = host.attachShadow({ mode });
  parent.appendChild(host);
  return shadow;
}

beforeEach(async () => {
  await tick();
});

afterEach(async () => {
  document.body.replaceChildren();
  await settle();
});

describe("onMount inside shadow roots", () => {
  it("runs for an element inserted later into a connected shadow root", async () => {
    const shadow = shadowHost();
    const order: string[] = [];
    const el = document.createElement("span");
    onMount(() => {
      order.push("mounted");
    }, el);
    await tick();
    expect(order).toEqual([]);

    shadow.appendChild(el);
    await settle();
    expect(order).toEqual(["mounted"]);
  });

  it("runs for an element inside a subtree inserted into a nested shadow root", async () => {
    const outer = shadowHost();
    const inner = shadowHost("open", outer);
    const order: string[] = [];
    const a = document.createElement("i");
    const b = document.createElement("i");
    const tree = document.createElement("section");
    tree.append(a, document.createElement("div"));
    (tree.lastElementChild as Element).appendChild(b);
    onMount(record(order, "a"), a);
    onMount(record(order, "b"), b);
    await tick();

    inner.appendChild(tree);
    await settle();
    expect(order).toEqual(["a", "b"]);
  });

  it("runs for an element in a detached host's shadow root once the host is inserted", async () => {
    const host = document.createElement("div");
    const shadow = host.attachShadow({ mode: "open" });
    const el = document.createElement("span");
    shadow.appendChild(el);
    const order: string[] = [];
    onMount(record(order, "mounted"), el);
    await tick();
    expect(order).toEqual([]);

    document.body.appendChild(host);
    await settle();
    expect(order).toEqual(["mounted"]);
  });

  it("runs for an element in a detached host's closed shadow root once the host is inserted", async () => {
    // `host.shadowRoot` is null: the walk of the inserted host must still
    // reach the closed root its watched element was registered in.
    const host = document.createElement("div");
    const shadow = host.attachShadow({ mode: "closed" });
    const el = document.createElement("span");
    shadow.appendChild(el);
    const order: string[] = [];
    onMount(record(order, "mounted"), el);
    await tick();
    expect(order).toEqual([]);

    const wrapper = document.createElement("article");
    wrapper.appendChild(host);
    document.body.appendChild(wrapper);
    await settle();
    expect(order).toEqual(["mounted"]);
  });

  it("runs for an element in a shadow root whose host joins a subtree later inserted", async () => {
    const host = document.createElement("div");
    const shadow = host.attachShadow({ mode: "open" });
    const el = document.createElement("span");
    shadow.appendChild(el);
    const order: string[] = [];
    onMount(record(order, "mounted"), el);
    await tick();

    const wrapper = document.createElement("article");
    wrapper.appendChild(host);
    document.body.appendChild(wrapper);
    await settle();
    expect(order).toEqual(["mounted"]);
  });

  it("runs for an element inserted into a shadow root attached while other hooks were pending", async () => {
    const order: string[] = [];
    const first = document.createElement("span");
    onMount(record(order, "first"), first);
    await tick();

    // Attached and connected after the observer started.
    const shadow = shadowHost();
    await settle();
    const second = document.createElement("span");
    onMount(record(order, "second"), second);
    await tick();

    shadow.appendChild(second);
    await settle();
    expect(order).toEqual(["second"]);
    document.body.appendChild(first);
    await settle();
    expect(order).toEqual(["second", "first"]);
  });
});

describe("onUnmount inside shadow roots", () => {
  it("runs when an element is removed from a shadow root", async () => {
    const shadow = shadowHost();
    const el = document.createElement("span");
    shadow.appendChild(el);
    const order: string[] = [];
    onUnmount(() => order.push("unmounted"), el);
    await tick();

    el.remove();
    await settle();
    expect(order).toEqual(["unmounted"]);
  });

  it("runs when an element is removed from a closed shadow root", async () => {
    const shadow = shadowHost("closed");
    const el = document.createElement("span");
    shadow.appendChild(el);
    const order: string[] = [];
    onUnmount(() => order.push("unmounted"), el);
    await tick();

    el.remove();
    await settle();
    expect(order).toEqual(["unmounted"]);
  });

  it("runs for an element in a closed shadow root when its host is removed", async () => {
    // The host has no light-DOM children and `host.shadowRoot` is null: the
    // walk of the removed host must still reach the closed root.
    const shadow = shadowHost("closed");
    const el = document.createElement("span");
    shadow.appendChild(el);
    const order: string[] = [];
    onUnmount(() => order.push("unmounted"), el);
    onMount(() => () => order.push("mount cleanup"), el);
    await settle();

    shadow.host.remove();
    await settle();
    expect(order.sort()).toEqual(["mount cleanup", "unmounted"]);
  });

  it("runs for an element in a closed shadow root when an ancestor of its host is removed", async () => {
    const wrapper = document.createElement("article");
    document.body.appendChild(wrapper);
    const shadow = shadowHost("closed", wrapper);
    const inner = shadowHost("closed", shadow);
    const el = document.createElement("span");
    inner.appendChild(el);
    const order: string[] = [];
    onUnmount(() => order.push("unmounted"), el);
    await tick();

    wrapper.remove();
    await settle();
    expect(order).toEqual(["unmounted"]);
  });

  it("runs the cleanup an onMount callback returned when the element leaves a shadow root", async () => {
    const shadow = shadowHost();
    const el = document.createElement("span");
    const order: string[] = [];
    onMount(() => {
      order.push("mounted");
      return () => order.push("cleaned up");
    }, el);
    await tick();
    shadow.appendChild(el);
    await settle();

    el.remove();
    await settle();
    expect(order).toEqual(["mounted", "cleaned up"]);
  });

  it("runs for elements in a shadow root when an ancestor of its host is removed", async () => {
    const wrapper = document.createElement("article");
    document.body.appendChild(wrapper);
    const outer = shadowHost("open", wrapper);
    const inner = shadowHost("open", outer);
    const a = document.createElement("span");
    const b = document.createElement("span");
    outer.appendChild(a);
    inner.appendChild(b);
    const order: string[] = [];
    onUnmount(() => order.push("a"), a);
    onUnmount(() => order.push("b"), b);
    await tick();

    wrapper.remove();
    await settle();
    expect(order).toEqual(["a", "b"]);
  });

  it("runs for an element moved into another shadow root and removed there", async () => {
    const el = document.createElement("span");
    document.body.appendChild(el);
    const order: string[] = [];
    onUnmount(() => order.push("unmounted"), el);
    await tick();

    const shadow = shadowHost();
    shadow.appendChild(el);
    await settle();
    expect(order).toEqual([]);

    el.remove();
    await settle();
    expect(order).toEqual(["unmounted"]);
  });

  it("does not run for an element moved between shadow roots", async () => {
    const from = shadowHost();
    const to = shadowHost();
    const el = document.createElement("span");
    from.appendChild(el);
    const order: string[] = [];
    onUnmount(() => order.push("unmounted"), el);
    await tick();

    to.appendChild(el);
    await settle();
    expect(order).toEqual([]);

    dispose(el);
    expect(order).toEqual(["unmounted"]);
  });
});
