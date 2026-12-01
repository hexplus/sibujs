/**
 * Derived ownership is explicit.
 *
 * A `derived()` subscribes to its sources when it is created and stays
 * subscribed until `dispose()` is called. Nothing disposes it implicitly: not
 * the component that created it, not the row or branch it was created in, not
 * removing its nodes. Code that creates a derived for something short-lived
 * owns it and ties it to that lifetime, usually with
 * `onCleanup(d.dispose, node)`.
 *
 * These tests pin both halves of that contract: an owned derived is released
 * exactly when its owner is, and an unowned one keeps working (and keeps its
 * subscriptions) after everything around it is gone.
 */
import { describe, expect, it } from "vitest";
import { when } from "../src/core/rendering/directives";
import { dispose } from "../src/core/rendering/dispose";
import { each } from "../src/core/rendering/each";
import { onCleanup } from "../src/core/rendering/lifecycle";
import { type DerivedAccessor, derived } from "../src/core/signals/derived";
import { signal } from "../src/core/signals/signal";
import { getSubscriberCount } from "../src/devtools/introspect";

const flush = () => Promise.resolve();

interface Row {
  id: number;
  qty: number;
}

describe("keyed-row removal", () => {
  it("releases a row-owned derived when its row is removed, and only that one", async () => {
    const [price, setPrice] = signal(10);
    const [rows, setRows] = signal<Row[]>([
      { id: 1, qty: 1 },
      { id: 2, qty: 2 },
      { id: 3, qty: 3 },
    ]);
    const totals = new Map<number, DerivedAccessor<number>>();
    const container = document.createElement("div");
    container.appendChild(
      each(
        rows,
        (row) => {
          const el = document.createElement("div");
          const qty = row.peek().qty;
          const total = derived(() => price() * qty);
          // The row owns its derived: released with the row's node.
          onCleanup(total.dispose, el);
          totals.set(row.peek().id, total);
          return el;
        },
        { key: (r) => r.id },
      ),
    );
    await flush();
    expect(getSubscriberCount(price)).toBe(3);

    const removed = totals.get(2) as DerivedAccessor<number>;
    setRows([
      { id: 1, qty: 1 },
      { id: 3, qty: 3 },
    ]);
    await flush();
    expect(getSubscriberCount(price)).toBe(2);

    // The surviving rows still recompute; the removed one is inert and keeps
    // its last value.
    setPrice(20);
    expect(totals.get(1)?.()).toBe(20);
    expect(totals.get(3)?.()).toBe(60);
    expect(removed()).toBe(20);
    expect(getSubscriberCount(price)).toBe(2);

    setRows([]);
    await flush();
    expect(getSubscriberCount(price)).toBe(0);
  });

  it("keeps a derived the row does not own subscribed after the row is gone", async () => {
    const [price] = signal(10);
    const [rows, setRows] = signal<Row[]>([{ id: 1, qty: 1 }]);
    let orphan: DerivedAccessor<number> | undefined;
    const container = document.createElement("div");
    container.appendChild(
      each(
        rows,
        (row) => {
          const qty = row.peek().qty;
          // Not tied to the row: removing the row does not dispose it.
          orphan = derived(() => price() * qty);
          return document.createElement("div");
        },
        { key: (r) => r.id },
      ),
    );
    await flush();
    setRows([]);
    await flush();
    expect(getSubscriberCount(price)).toBe(1);

    // Its owner (here, the test) releases it explicitly.
    orphan?.dispose();
    expect(getSubscriberCount(price)).toBe(0);
  });
});

describe("nested scopes", () => {
  it("releases a child's derived with the child and the parent's with the parent", () => {
    const [source] = signal(1);
    const parent = document.createElement("section");
    const child = document.createElement("div");
    parent.appendChild(child);
    const parentTotal = derived(() => source() + 1);
    const childTotal = derived(() => source() + 2);
    onCleanup(parentTotal.dispose, parent);
    onCleanup(childTotal.dispose, child);
    expect(getSubscriberCount(source)).toBe(2);

    dispose(child);
    expect(getSubscriberCount(source)).toBe(1);
    expect(parentTotal()).toBe(2);

    // Disposing the parent walks its subtree; the child's teardown already ran
    // and is not run again.
    dispose(parent);
    expect(getSubscriberCount(source)).toBe(0);
  });

  it("releases a derived owned by a when() branch when the branch is replaced, keeping the outer one", async () => {
    const [source, setSource] = signal(1);
    const [open, setOpen] = signal(true);
    const host = document.createElement("div");
    const outer = derived(() => source() * 10);
    onCleanup(outer.dispose, host);
    let inner: DerivedAccessor<number> | undefined;
    host.appendChild(
      when(open, () => {
        const panel = document.createElement("p");
        inner = derived(() => source() * 100);
        onCleanup(inner.dispose, panel);
        return panel;
      }),
    );
    await flush();
    expect(getSubscriberCount(source)).toBe(2);

    setOpen(false);
    await flush();
    expect(getSubscriberCount(source)).toBe(1);
    setSource(2);
    expect(outer()).toBe(20);
    expect(inner?.()).toBe(100);

    // Reopening creates a new branch with its own derived.
    setOpen(true);
    await flush();
    expect(getSubscriberCount(source)).toBe(2);
    expect(inner?.()).toBe(200);

    dispose(host);
    expect(getSubscriberCount(source)).toBe(0);
  });
});

describe("double disposal", () => {
  it("is a no-op on the accessor, through its node, and in either order", () => {
    const [source, setSource] = signal(1);
    const el = document.createElement("div");
    const d = derived(() => source() * 2);
    onCleanup(d.dispose, el);

    d.dispose();
    expect(getSubscriberCount(source)).toBe(0);
    expect(() => d.dispose()).not.toThrow();
    // The node's teardown calls dispose() a third time.
    expect(() => dispose(el)).not.toThrow();
    expect(() => dispose(el)).not.toThrow();
    expect(getSubscriberCount(source)).toBe(0);

    setSource(5);
    expect(d()).toBe(2);
    expect(getSubscriberCount(source)).toBe(0);
  });

  it("is a no-op when the derived disposes itself and is disposed again", () => {
    const [source, setSource] = signal(1);
    let self: DerivedAccessor<number> | undefined;
    self = derived(() => {
      const v = source();
      if (v > 1) self?.dispose();
      return v;
    });
    setSource(2);
    expect(self()).toBe(2);
    expect(getSubscriberCount(source)).toBe(0);
    expect(() => self?.dispose()).not.toThrow();
    setSource(3);
    expect(self()).toBe(2);
  });
});

describe("long-lived deriveds", () => {
  it("keeps an app-wide derived alive through the teardown of every component that read it", async () => {
    const [user, setUser] = signal("ada");
    // Created outside any component: lives as long as the application.
    const greeting = derived(() => `hello ${user()}`);
    const [rows, setRows] = signal<Row[]>([
      { id: 1, qty: 1 },
      { id: 2, qty: 2 },
    ]);
    const host = document.createElement("div");
    const seen: string[] = [];
    host.appendChild(
      each(
        rows,
        () => {
          const el = document.createElement("div");
          seen.push(greeting());
          return el;
        },
        { key: (r) => r.id },
      ),
    );
    await flush();
    setRows([]);
    await flush();
    dispose(host);

    expect(getSubscriberCount(user)).toBe(1);
    setUser("grace");
    expect(greeting()).toBe("hello grace");
    expect(seen).toEqual(["hello ada", "hello ada"]);
    greeting.dispose();
    expect(getSubscriberCount(user)).toBe(0);
  });

  it("keeps a derived created during a render alive after that render's root is disposed", () => {
    const [count, setCount] = signal(1);
    let kept: DerivedAccessor<number> | undefined;
    function Widget(): HTMLElement {
      const root = document.createElement("div");
      // Created while rendering, but handed out rather than tied to `root`.
      kept = derived(() => count() * 3);
      return root;
    }
    const root = Widget();
    dispose(root);
    setCount(2);
    expect(kept?.()).toBe(6);
    expect(getSubscriberCount(count)).toBe(1);
    kept?.dispose();
  });
});
