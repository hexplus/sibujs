// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { onMount, onUnmount } from "../../src/core/rendering/lifecycle";

// Perf F4: the shared lifecycle observer copied and scanned every watched
// element for each removed (or added) subtree it visited. A keyed reorder
// reports every moved row as removed, so moving N watched rows cost N copies
// of an N-entry set. These tests pin the work to the rows actually touched,
// and the firing semantics the scan used to provide.

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Counts `Node.isConnected` reads, the per-watcher check the scan performed. */
function countConnectivityReads() {
  const descriptor = Object.getOwnPropertyDescriptor(Node.prototype, "isConnected")!;
  let reads = 0;
  Object.defineProperty(Node.prototype, "isConnected", {
    configurable: true,
    get(this: Node) {
      reads++;
      return descriptor.get!.call(this);
    },
  });
  return {
    get reads() {
      return reads;
    },
    restore: () => Object.defineProperty(Node.prototype, "isConnected", descriptor),
  };
}

/** A connected list of `count` rows, each with a child element and an onUnmount hook. */
function watchedRows(count: number, unmounted: string[] = []) {
  const list = document.createElement("ul");
  document.body.appendChild(list);
  const rows: HTMLElement[] = [];
  for (let i = 0; i < count; i++) {
    const row = document.createElement("li");
    row.appendChild(document.createElement("span"));
    list.appendChild(row);
    onUnmount(() => unmounted.push(`row${i}`), row);
    rows.push(row);
  }
  return { list, rows };
}

/** `tag` with `children`, as a detached element. */
function el(tag: string, ...children: Element[]): HTMLElement {
  const node = document.createElement(tag);
  for (const child of children) node.appendChild(child);
  return node;
}

let probe: ReturnType<typeof countConnectivityReads> | null = null;

beforeEach(async () => {
  // Start every test with a quiet observer and empty watcher sets.
  await tick();
});

afterEach(async () => {
  probe?.restore();
  probe = null;
  document.body.replaceChildren();
  await tick();
  await tick();
});

describe("lifecycle observer work during bulk moves", () => {
  it("does not visit every watcher for each moved row", async () => {
    const N = 2000;
    const unmounted: string[] = [];
    const { list, rows } = watchedRows(N, unmounted);
    await tick();

    probe = countConnectivityReads();
    for (let i = N - 1; i >= 0; i--) list.appendChild(rows[i]!);
    await tick();
    await tick();
    const reads = probe.reads;
    probe.restore();
    probe = null;

    // One check per moved row plus one periodic sweep over the watched set.
    // The per-row scan read the flag for every watcher: about N × N times.
    expect(reads).toBeLessThanOrEqual(3 * N);
    expect(unmounted).toEqual([]);
    expect(list.firstElementChild).toBe(rows[N - 1]);
  });

  it("does not visit every watcher for each removed row", async () => {
    const N = 2000;
    const unmounted: string[] = [];
    const { rows } = watchedRows(N, unmounted);
    await tick();

    probe = countConnectivityReads();
    for (const row of rows) row.remove();
    await tick();
    await tick();
    const reads = probe.reads;
    probe.restore();
    probe = null;

    expect(reads).toBeLessThanOrEqual(5 * N);
    expect(unmounted).toHaveLength(N);
  });

  it("does not visit every pending mount watcher for each inserted row", async () => {
    const N = 2000;
    const list = document.createElement("ul");
    document.body.appendChild(list);
    const rows: HTMLElement[] = [];
    let mounted = 0;
    for (let i = 0; i < N; i++) {
      const child = el("span");
      rows.push(el("li", child));
      onMount(() => {
        mounted++;
        // A text change inserts no element, so it can't hide a watcher.
        child.textContent = "ready";
      }, child);
    }
    await tick();

    probe = countConnectivityReads();
    for (const row of rows) list.appendChild(row);
    await tick();
    await tick();
    const reads = probe.reads;
    probe.restore();
    probe = null;

    // Scanning the remaining watchers after each row's callback read the
    // flag about N × N / 2 times.
    expect(reads).toBeLessThanOrEqual(3 * N);
    expect(mounted).toBe(N);
  });

  it("queues one unmount check per watcher when a subtree is moved many times, then removed", async () => {
    const K = 200;
    const unmounted: string[] = [];
    const { list } = watchedRows(K, unmounted);
    const elsewhere = document.createElement("div");
    document.body.appendChild(elsewhere);
    await tick();

    const original = globalThis.queueMicrotask;
    let queued = 0;
    globalThis.queueMicrotask = (cb: VoidFunction) => {
      queued++;
      original(cb);
    };
    try {
      for (let i = 0; i < K; i++) (i % 2 ? document.body : elsewhere).appendChild(list);
      list.remove();
      await tick();
      await tick();
    } finally {
      globalThis.queueMicrotask = original;
    }

    // One per removal record per watcher before: about K × K.
    expect(queued).toBeLessThanOrEqual(K);
    expect(unmounted).toHaveLength(K);
    expect(new Set(unmounted).size).toBe(K);
  });

  it("still unmounts a moved row once it is really removed", async () => {
    const unmounted: string[] = [];
    const { list, rows } = watchedRows(3, unmounted);
    await tick();

    list.appendChild(rows[0]!);
    await tick();
    await tick();
    expect(unmounted).toEqual([]);

    rows[0]!.remove();
    await tick();
    await tick();
    expect(unmounted).toEqual(["row0"]);
  });
});

describe("watched descendants of a removed subtree", () => {
  /**
   * A connected `root` holding `inner` elements registered in reverse document
   * order, plus `extra` unrelated watched elements elsewhere in the document.
   * More extras than subtree elements selects the subtree walk; none selects
   * the scan of the watched set.
   */
  async function nested(inner: number, extra: number) {
    const order: string[] = [];
    const leaves = Array.from({ length: inner }, () => el("i"));
    const root = el("section", el("div", ...leaves.slice(0, inner >> 1)), el("div", ...leaves.slice(inner >> 1)));
    document.body.appendChild(root);
    for (let i = 0; i < extra; i++) {
      const other = el("p");
      document.body.appendChild(other);
      onUnmount(() => order.push("extra"), other);
    }
    for (let i = inner - 1; i >= 0; i--) {
      onUnmount(() => order.push(`leaf${i}`), leaves[i]!);
    }
    await tick();
    return { root, leaves, order };
  }

  const registrationOrder = (inner: number) => Array.from({ length: inner }, (_, i) => `leaf${inner - 1 - i}`);

  it("unmounts them in registration order when the subtree is walked", async () => {
    const { root, order } = await nested(6, 20);
    root.remove();
    await tick();
    await tick();
    expect(order).toEqual(registrationOrder(6));
  });

  it("unmounts them in registration order when the watched set is scanned", async () => {
    const { root, order } = await nested(6, 0);
    root.remove();
    await tick();
    await tick();
    expect(order).toEqual(registrationOrder(6));
  });

  it("skips a descendant moved back into the document before the observer runs", async () => {
    const { root, leaves, order } = await nested(4, 0);
    root.remove();
    document.body.appendChild(leaves[1]!);
    await tick();
    await tick();
    expect(order).toEqual(["leaf3", "leaf2", "leaf0"]);
    expect(leaves[1]!.isConnected).toBe(true);
  });

  it("searches a removed subtree again after a mount callback moved a watcher into it", async () => {
    const unmounted: string[] = [];
    const a = el("div", el("span"));
    const child = el("i");
    const b = el("div", child);
    document.body.append(a, b);
    onUnmount(() => unmounted.push("child"), child);
    const trigger = el("p");
    onMount(() => {
      a.append(child);
    }, trigger);
    await tick();

    a.remove();
    document.body.append(trigger);
    document.body.append(a);
    a.remove();
    b.remove();
    await tick();
    await tick();

    // a was searched before the callback moved child out of b, already
    // detached, and into a; the later record for a has to search it again.
    expect(child.parentNode).toBe(a);
    expect(unmounted).toEqual(["child"]);
  });

  it("skips a removed subtree that is connected again before the observer runs", async () => {
    const { root, order } = await nested(4, 0);
    root.remove();
    document.body.appendChild(root);
    await tick();
    await tick();
    expect(order).toEqual([]);
  });
});

describe("watched descendants of an added subtree", () => {
  it("mounts them in registration order", async () => {
    const order: string[] = [];
    const leaves = [el("i"), el("i"), el("i"), el("i")];
    const root = el("section", el("div", leaves[0]!, leaves[1]!), el("div", leaves[2]!, leaves[3]!));
    for (const i of [2, 0, 3, 1]) {
      onMount(() => {
        order.push(`leaf${i}`);
      }, leaves[i]!);
    }
    await tick();

    document.body.appendChild(root);
    await tick();
    expect(order).toEqual(["leaf2", "leaf0", "leaf3", "leaf1"]);
  });

  it("does not mount a subtree that left the document before the observer ran", async () => {
    const order: string[] = [];
    const leaf = el("i");
    const root = el("section", el("div", leaf));
    onMount(() => {
      order.push("leaf");
    }, leaf);
    await tick();

    document.body.appendChild(root);
    root.remove();
    await tick();
    expect(order).toEqual([]);

    document.body.appendChild(root);
    await tick();
    expect(order).toEqual(["leaf"]);
  });

  it("does not mount a match that an earlier mount callback detached", async () => {
    const order: string[] = [];
    const first = el("i");
    const second = el("i");
    const root = el("section", el("div", first, second));
    onMount(() => {
      order.push("first");
      second.remove();
    }, first);
    onMount(() => {
      order.push("second");
    }, second);
    await tick();

    document.body.appendChild(root);
    await tick();
    expect(order).toEqual(["first"]);
  });

  it("waits for reinsertion when the subtree root's mount callback detaches it", async () => {
    const order: string[] = [];
    const child = el("i");
    const root = el("section", el("div", child));
    onMount(() => {
      order.push("root");
      root.remove();
    }, root);
    onMount(() => {
      order.push(`child connected=${child.isConnected}`);
    }, child);
    await tick();

    document.body.appendChild(root);
    await tick();
    await tick();
    expect(order).toEqual(["root"]);

    document.body.appendChild(root);
    await tick();
    await tick();
    expect(order).toEqual(["root", "child connected=true"]);
  });

  it("handles the DOM changes a mount callback makes while the observer runs", async () => {
    const order: string[] = [];
    const doomed = el("p");
    document.body.appendChild(doomed);
    onUnmount(() => order.push("doomed unmounted"), doomed);
    const child = el("i");
    const root = el("section", child);
    const late = el("b");
    const lateRoot = el("div", late);
    onMount(() => {
      order.push("child");
      doomed.remove();
      document.body.appendChild(lateRoot);
    }, child);
    onMount(() => {
      order.push("late");
    }, late);
    await tick();

    document.body.appendChild(root);
    await tick();
    await tick();
    expect(order).toEqual(["child", "late", "doomed unmounted"]);
  });

  it("runs the microtasks a mount callback queued before an element it inserted mounts", async () => {
    const order: string[] = [];
    let ready = false;
    const a = el("i");
    const root = el("section", el("div", a));
    const b = el("b");
    onMount(() => {
      queueMicrotask(() => {
        ready = true;
      });
      document.body.append(b);
    }, a);
    onMount(() => {
      order.push(`b ready=${ready}`);
    }, b);
    await tick();

    document.body.appendChild(root);
    await tick();
    await tick();
    // The insertion reaches the observer in a later delivery, as it natively
    // would, after the microtask queued ahead of it.
    expect(order).toEqual(["b ready=true"]);
  });

  it("keeps the unmount hook of an element a mount callback removed and a later microtask reinserted", async () => {
    const order: string[] = [];
    const x = el("p");
    document.body.appendChild(x);
    onUnmount(() => order.push("x unmounted"), x);
    const a = el("i");
    const root = el("section", el("div", a));
    onMount(() => {
      queueMicrotask(() => queueMicrotask(() => document.body.appendChild(x)));
      x.remove();
    }, a);
    await tick();

    document.body.appendChild(root);
    await tick();
    await tick();
    expect(x.isConnected).toBe(true);
    expect(order).toEqual([]);
  });

  it("mounts an element a callback moved into a subtree now in a shadow root in registration order", async () => {
    const order: string[] = [];
    const host = el("div");
    document.body.appendChild(host);
    const shadow = host.attachShadow({ mode: "open" });
    const a = el("i");
    const b = el("i");
    const c = el("i");
    const root = el("section", el("div", a), el("div", c));
    onMount(() => {
      order.push("a");
      root.appendChild(b);
    }, a);
    onMount(() => {
      order.push("b");
    }, b);
    onMount(() => {
      order.push("c");
    }, c);
    await tick();

    // Reported as inserted into the body, but under a shadow root, which the
    // body's observer can't see into, by the time it is delivered.
    document.body.appendChild(root);
    shadow.appendChild(root);
    await tick();
    await tick();
    expect(order).toEqual(["a", "b", "c"]);
    expect(b.isConnected).toBe(true);
  });

  it("mounts an element an earlier callback moved into the subtree in registration order", async () => {
    const order: string[] = [];
    const a = el("i");
    const b = el("i");
    const c = el("i");
    const root = el("section", el("div", a), el("div", c));
    onMount(() => {
      order.push("a");
      root.appendChild(b);
    }, a);
    onMount(() => {
      order.push("b");
    }, b);
    onMount(() => {
      order.push("c");
    }, c);
    await tick();

    document.body.appendChild(root);
    await tick();
    await tick();
    expect(order).toEqual(["a", "b", "c"]);
  });

  it("mounts a match an earlier callback moved into another subtree after its new parent", async () => {
    const order: string[] = [];
    const first = el("i");
    const second = el("i");
    const root = el("section", el("div", first, second));
    const destination = el("aside");
    onMount(() => {
      order.push("first");
      destination.appendChild(second);
      document.body.appendChild(destination);
    }, first);
    onMount(() => {
      order.push("second");
    }, second);
    onMount(() => {
      order.push("destination");
    }, destination);
    await tick();

    document.body.appendChild(root);
    await tick();
    await tick();
    expect(order).toEqual(["first", "destination", "second"]);
  });
});
