/**
 * A `when()` / `match()` factory that returns a node built outside it
 * (`() => field`) treats that node as a bare element branch does: detached on
 * a switch, never disposed. Only what the factory itself creates is disposed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { match, when } from "../../src/core/rendering/directives";
import { dispose, registerDisposer } from "../../src/core/rendering/dispose";
import { each } from "../../src/core/rendering/each";
import { Fragment } from "../../src/core/rendering/fragment";
import { div, input, label, span } from "../../src/core/rendering/html";
import { mount } from "../../src/core/rendering/mount";
import { effect } from "../../src/core/signals/effect";
import { owned } from "../../src/core/signals/owned";
import { signal } from "../../src/core/signals/signal";

const tick = () => new Promise((r) => setTimeout(r, 0));

let root: HTMLElement;
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  root = document.createElement("div");
  document.body.appendChild(root);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  dispose(root);
  root.remove();
  vi.restoreAllMocks();
});
const warnings = () => warn.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");

describe("a factory that returns a node built outside it", () => {
  it("when(): the node's bindings survive the switch", async () => {
    const [show, setShow] = signal(true);
    const [value, setValue] = signal("a");
    const field = input({ value: () => value() }) as HTMLInputElement;
    mount(() => div([when(show, () => field)]), root);
    await tick();
    setShow(false);
    await tick();
    expect(field.isConnected).toBe(false);
    setShow(true);
    await tick();
    setValue("b");
    expect(field.isConnected).toBe(true);
    expect(field.value).toBe("b");
    expect(warnings()).toContain("left intact");
  });

  it("match(): switching between two outside nodes keeps both alive", async () => {
    const [kind, setKind] = signal<"limit" | "flag">("limit");
    const [value, setValue] = signal("a");
    const limit = input({ value: () => value() }) as HTMLInputElement;
    const flag = span(() => value());
    mount(() => div([match(kind, { limit: () => limit, flag: () => flag })]), root);
    await tick();
    for (const next of ["flag", "limit", "flag", "limit"] as const) setKind(next);
    setValue("b");
    expect(limit.value).toBe("b");
    expect(flag.textContent).toBe("b");
  });

  it("a static wrapper whose bindings are further down is recognised too", async () => {
    const [show, setShow] = signal(true);
    const [value, setValue] = signal("a");
    const inner = input({ value: () => value() }) as HTMLInputElement;
    const field = div([label("Limit"), div([inner])]);
    mount(() => div([when(show, () => field)]), root);
    await tick();
    setShow(false);
    setShow(true);
    setValue("b");
    expect(inner.isConnected).toBe(true);
    expect(inner.value).toBe("b");
  });

  it("a fragment and an each() built outside come back whole", async () => {
    const [mode, setMode] = signal("frag");
    const [value, setValue] = signal("a");
    const [items, setItems] = signal([1, 2]);
    const frag = Fragment([span(() => value()), span(() => `${value()}!`)]);
    const list = each(items, (item) => span(() => String(item())), { key: (n) => n });
    mount(() => div([match(mode, { frag: () => frag, list: () => list })]), root);
    await tick();
    expect(root.textContent).toBe("aa!");
    setMode("list");
    await tick();
    expect(root.textContent).toBe("12");
    setMode("frag");
    setValue("b");
    expect(root.textContent).toBe("bb!");
    setItems([1, 2, 3]);
    setMode("list");
    expect(root.textContent).toBe("123");
    dispose(list);
  });

  it("disposing the directive leaves the node to whoever built it, as for a bare element", async () => {
    const [value, setValue] = signal("a");
    const gone = vi.fn();
    const field = span(() => value());
    registerDisposer(field, gone);
    const app = mount(
      () =>
        when(
          () => true,
          () => field,
        ),
      root,
    );
    await tick();
    expect(root.textContent).toBe("a");
    app.unmount();
    expect(root.textContent).toBe("");
    setValue("b");
    expect(gone).not.toHaveBeenCalled();
    expect(field.textContent).toBe("b");
    dispose(field);
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it("what the factory call ties to the branch still ends at the switch", async () => {
    const [show, setShow] = signal(true);
    const [dep, setDep] = signal(0);
    let runs = 0;
    const field = span(() => dep());
    mount(
      () =>
        div([
          when(show, () => {
            owned(
              effect(() => {
                dep();
                runs++;
              }),
            );
            return field;
          }),
        ]),
      root,
    );
    await tick();
    expect(runs).toBe(1);
    setDep(1);
    expect(runs).toBe(2); // alive while the branch is shown
    setShow(false);
    setDep(2);
    expect(runs).toBe(2);
    setShow(true);
    expect(runs).toBe(3); // the next call's own
    setDep(3);
    expect(runs).toBe(4);
    expect(field.textContent).toBe("3");
  });

  it("with a transition: shows its last state while leaving, and is taken back alive", async () => {
    const [show, setShow] = signal(true);
    const [dep, setDep] = signal(0);
    const released = vi.fn();
    let finish: () => void = () => {};
    const field = span(() => dep());
    mount(
      () =>
        div([
          when(
            show,
            () => {
              owned(released);
              return field;
            },
            { transition: { leave: () => new Promise<void>((r) => (finish = r)) } },
          ),
        ]),
      root,
    );
    await tick();
    setShow(false);
    setDep(1);
    expect(field.isConnected).toBe(true);
    expect(field.textContent).toBe("0");
    setShow(true); // reclaimed mid-leave
    expect(field.textContent).toBe("1");
    expect(field.hasAttribute("inert")).toBe(false);
    expect(released).toHaveBeenCalledTimes(1); // the first call's lifecycle is over
    setDep(2);
    expect(field.textContent).toBe("2");
    setShow(false);
    finish();
    await tick();
    expect(field.isConnected).toBe(false);
    expect(released).toHaveBeenCalledTimes(2);
    setDep(3);
    expect(field.textContent).toBe("3");
  });
  it("cleanup the factory registers on an outside wrapper does not make the wrapper its own", async () => {
    const [show, setShow] = signal(true);
    const [value, setValue] = signal("a");
    const gone = vi.fn();
    const child = span(() => value());
    registerDisposer(child, gone);
    const wrapper = div([child]);
    mount(
      () =>
        div([
          when(show, () => {
            registerDisposer(wrapper, () => {});
            return wrapper;
          }),
        ]),
      root,
    );
    await tick();
    setShow(false);
    expect(gone).not.toHaveBeenCalled();
    setShow(true);
    setValue("b");
    expect(child.isConnected).toBe(true);
    expect(child.textContent).toBe("b");
  });

  it("an older binding anywhere in the node wins over cleanup the factory registered further down", async () => {
    const [show, setShow] = signal(true);
    const gone = vi.fn();
    const kept = span("kept");
    registerDisposer(kept, gone);
    const added = span("added");
    const wrapper = div([added, kept]);
    mount(
      () =>
        div([
          when(show, () => {
            registerDisposer(added, () => {});
            return wrapper;
          }),
        ]),
      root,
    );
    await tick();
    setShow(false);
    expect(gone).not.toHaveBeenCalled();
  });

  it("registering the node's own first teardown again does not make the node the factory's", async () => {
    const [show, setShow] = signal(true);
    const teardown = vi.fn();
    // Nothing else in the node says it is older than the factory call.
    const field = span("x");
    registerDisposer(field, teardown);
    mount(
      () =>
        div([
          when(show, () => {
            registerDisposer(field, teardown);
            return field;
          }),
        ]),
      root,
    );
    await tick();
    setShow(false);
    expect(teardown).not.toHaveBeenCalled();
  });
});

describe("what the factory creates is still its own", () => {
  it("a fresh node is disposed, also as a static wrapper around an outside node", async () => {
    const [show, setShow] = signal(true);
    const gone = vi.fn();
    const inner = span("x");
    registerDisposer(inner, gone);
    mount(() => div([when(show, () => div([inner]))]), root);
    await tick();
    setShow(false);
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it("a fresh node made without a tag factory is disposed", async () => {
    const [show, setShow] = signal(true);
    const gone = vi.fn();
    mount(
      () =>
        div([
          when(show, () => {
            const el = document.createElement("p");
            const child = document.createElement("i");
            el.append(child);
            registerDisposer(child, gone);
            return el;
          }),
        ]),
      root,
    );
    await tick();
    setShow(false);
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it("a node whose first teardown came from a nested transaction is disposed", async () => {
    const [show, setShow] = signal(true);
    const gone = vi.fn();
    mount(
      () =>
        div([
          when(show, () => {
            const el = document.createElement("p");
            const row = document.createElement("i");
            // The row's render is a transaction inside the branch's own.
            const list = each(
              () => [1],
              () => {
                registerDisposer(row, gone);
                return row;
              },
              { key: (n) => n },
            );
            el.append(list);
            return el;
          }),
        ]),
      root,
    );
    await tick();
    setShow(false);
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it("a node the factory caches is disposed at the first switch, and the warning says so", async () => {
    const [show, setShow] = signal(true);
    const [value, setValue] = signal("a");
    let cached: HTMLElement | undefined;
    mount(() => div([when(show, () => (cached ??= span(() => value())))]), root);
    await tick();
    setShow(false);
    setShow(true);
    setValue("b");
    expect(cached?.textContent).toBe("a");
    expect(warnings()).toContain("DISPOSED");
    expect(warnings()).not.toContain("left intact");
  });
});
