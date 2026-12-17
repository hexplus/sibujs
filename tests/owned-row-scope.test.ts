/**
 * A row's captured lifecycle (`lifecycleScope()` in an `each()` row's render)
 * is one lifecycle everywhere it is read: its state, `pendingContent(scope)`
 * and `owned()` all end with the row. An explicitly captured scope keeps its
 * own lifetime when it is used inside another row's render.
 */
import { afterEach, describe, expect, it } from "vitest";
import { when } from "../src/core/rendering/directives";
import { dispose } from "../src/core/rendering/dispose";
import { each } from "../src/core/rendering/each";
import { div, li, span, ul } from "../src/core/rendering/html";
import { mount } from "../src/core/rendering/mount";
import { type PendingContent, pendingContent } from "../src/core/rendering/pendingContent";
import { pendingCount } from "../src/core/rendering/range";
import { effect } from "../src/core/signals/effect";
import { type LifecycleScope, lifecycleScope } from "../src/core/signals/lifecycleScope";
import { owned } from "../src/core/signals/owned";
import { signal } from "../src/core/signals/signal";
import { hydrate } from "../src/platform/ssr";
import { renderToStringAsync } from "../src/platform/ssrAsync";
import { structuralBinding } from "../src/reactivity/track";
import { heldListenerCount } from "../src/reactivity/track-core";

const wait = (ms = 0) => new Promise((r) => setTimeout(r, ms));

const mounted: Array<() => void> = [];
function mountHere(build: () => Node): void {
  const el = document.createElement("div");
  document.body.appendChild(el);
  mounted.push(() => {
    dispose(el);
    el.remove();
  });
  mounted.push(mount(build, el).unmount);
}
afterEach(() => {
  for (const undo of mounted.splice(0).reverse()) undo();
});

describe("pendingContent on a row's captured lifecycle", () => {
  function rowsInBranch() {
    const [on, setOn] = signal(true);
    const [rows, setRows] = signal(["a", "b"]);
    const scopes = new Map<string, LifecycleScope>();
    const pending = new Map<string, PendingContent>();
    mountHere(() =>
      div(
        when(on, () =>
          ul(
            each(
              rows,
              (k) => {
                const id = k.peek();
                const scope = lifecycleScope();
                scopes.set(id, scope);
                pending.set(id, pendingContent(scope));
                return li(id);
              },
              { key: (k) => k },
            ),
          ),
        ),
      ),
    );
    return { setOn, setRows, scopes, pending };
  }

  it("removing the row cancels its registration, and a new one is inert", async () => {
    const { setRows, scopes, pending } = rowsInBranch();
    await wait();
    const before = pendingCount();
    setRows(["b"]);
    expect(scopes.get("a")?.state()).toBe("ended");
    expect(pending.get("a")?.settled).toBe(true);
    expect(pendingCount()).toBe(before - 1);
    const late = pendingContent(scopes.get("a") as LifecycleScope);
    expect(late.settled).toBe(true);
    expect(pendingCount()).toBe(before - 1);
  });

  it("removing one row leaves another row's registration pending", async () => {
    const { setRows, pending } = rowsInBranch();
    await wait();
    setRows(["b"]);
    expect(pending.get("b")?.settled).toBe(false);
    pending.get("b")?.done();
    expect(pending.get("b")?.settled).toBe(true);
  });

  it("done() and cancel() stay idempotent; a late done() after removal revives nothing", async () => {
    const { setRows, pending } = rowsInBranch();
    await wait();
    const a = pending.get("a") as PendingContent;
    const before = pendingCount();
    setRows(["b"]);
    a.done();
    a.cancel();
    a.done();
    expect(a.settled).toBe(true);
    expect(pendingCount()).toBe(before - 1);
  });

  it("ending the enclosing branch settles every remaining row once, and drops its watches", async () => {
    const listeners = heldListenerCount();
    const { setOn, setRows, pending } = rowsInBranch();
    await wait();
    setRows(["b"]);
    setOn(false);
    await wait();
    expect([...pending.values()].every((p) => p.settled)).toBe(true);
    expect(pendingCount()).toBe(0);
    expect(heldListenerCount()).toBe(listeners);
  });

  it("a removed row does not hold an entering branch open", async () => {
    // The rows render after the switch (an `each()` builds once its anchor is
    // attached), so they join an enter that other content already holds.
    const [on, setOn] = signal(false);
    const [rows, setRows] = signal(["a", "b"]);
    const pending = new Map<string, PendingContent>();
    let region!: PendingContent;
    let entered = 0;
    mountHere(() =>
      div(
        when(
          on,
          () => {
            const list = ul(
              each(
                rows,
                (k) => {
                  pending.set(k.peek(), pendingContent(lifecycleScope()));
                  return li(k.peek());
                },
                { key: (k) => k },
              ),
            );
            region = pendingContent(list);
            return list;
          },
          {
            transition: {
              enter: () => {
                entered++;
              },
              waitForContent: 2000,
            },
          },
        ),
      ),
    );
    await wait();
    setOn(true);
    await wait(10);
    expect(pending.get("a")?.settled).toBe(false);
    region.done();
    pending.get("b")?.done();
    await wait(10);
    expect(entered).toBe(0);
    setRows(["b"]);
    await wait(10);
    expect(entered).toBe(1);
  });
});

describe("an explicitly captured scope keeps its own lifetime inside a row", () => {
  it("a scope captured outside any owner does not end with the row it is used in", async () => {
    const outer = lifecycleScope();
    const [rows, setRows] = signal(["a"]);
    let stops = 0;
    const dropOuter: Array<() => void> = [];
    mountHere(() =>
      ul(
        each(
          rows,
          (k) => {
            dropOuter.push(
              outer.own(() => {
                owned(() => stops++);
                return () => {};
              }),
            );
            return li(k.peek());
          },
          { key: (k) => k },
        ),
      ),
    );
    await wait();
    setRows([]);
    expect(stops).toBe(0);
    for (const drop of dropOuter) drop();
  });

  it("nor with the branch around the row's list", async () => {
    const outer = lifecycleScope();
    const [on, setOn] = signal(true);
    let stops = 0;
    let runs = 0;
    const [tick, setTick] = signal(0);
    const drops: Array<() => void> = [];
    mountHere(() =>
      div(
        when(on, () =>
          ul(
            each(
              () => ["a"],
              (k) => {
                drops.push(
                  outer.own(() => {
                    owned(() => stops++);
                    return effect(() => {
                      tick();
                      runs++;
                    });
                  }),
                );
                return li(k.peek());
              },
              { key: (k) => k },
            ),
          ),
        ),
      ),
    );
    await wait();
    setOn(false);
    await wait();
    expect(stops).toBe(0);
    const before = runs;
    setTick(1);
    expect(runs).toBe(before + 1);
    for (const drop of drops) drop();
    setTick(2);
    expect(runs).toBe(before + 1);
  });

  it("a scope captured in a parent branch keeps that branch's lifetime", async () => {
    const [on, setOn] = signal(true);
    const [rows, setRows] = signal(["a"]);
    let stops = 0;
    mountHere(() =>
      div(
        when(on, () => {
          const branch = lifecycleScope();
          return ul(
            each(
              rows,
              (k) => {
                branch.own(() => {
                  owned(() => stops++);
                  return () => {};
                });
                return li(k.peek());
              },
              { key: (k) => k },
            ),
          );
        }),
      ),
    );
    await wait();
    setRows([]);
    expect(stops).toBe(0);
    setOn(false);
    expect(stops).toBe(1);
  });

  it("a scope captured in another row keeps that row's lifetime", async () => {
    const [rows, setRows] = signal(["a", "b"]);
    const scopes = new Map<string, LifecycleScope>();
    const ends: string[] = [];
    mountHere(() =>
      ul(
        each(
          rows,
          (k) => {
            const id = k.peek();
            scopes.set(id, lifecycleScope());
            const other = scopes.get("a");
            if (id === "b" && other) {
              other.own(() => {
                owned(() => ends.push("in-a-from-b"));
                return () => {};
              });
            }
            return li(id);
          },
          { key: (k) => k },
        ),
      ),
    );
    await wait();
    setRows(["a"]);
    expect(ends).toEqual([]);
    setRows([]);
    expect(ends).toEqual(["in-a-from-b"]);
  });

  it("works after an await, and restores the row it interrupted even when it throws", async () => {
    const outer = lifecycleScope();
    const [rows, setRows] = signal(["a"]);
    const ends: string[] = [];
    mountHere(() =>
      ul(
        each(
          rows,
          (k) => {
            expect(() =>
              outer.own(() => {
                throw new Error("boom");
              }),
            ).toThrow("boom");
            owned(() => ends.push(`row:${k.peek()}`));
            return li(k.peek());
          },
          { key: (k) => k },
        ),
      ),
    );
    await wait();
    const drop = outer.own(() => {
      owned(() => ends.push("outer-late"));
      return () => {};
    });
    setRows([]);
    expect(ends).toEqual(["row:a"]);
    drop();
  });
});

describe("unaffected", () => {
  it("a row's own owned() still ends with the row; a kept key is not released by a reorder", async () => {
    const [rows, setRows] = signal(["a", "b"]);
    const ends: string[] = [];
    mountHere(() =>
      ul(
        each(
          rows,
          (k) => {
            owned(() => ends.push(k.peek()));
            return li(span(k.peek()));
          },
          { key: (k) => k },
        ),
      ),
    );
    await wait();
    setRows(["b", "a"]);
    expect(ends).toEqual([]);
    setRows(["b"]);
    expect(ends).toEqual(["a"]);
  });
});

describe("siblings: pauses, nesting, failures", () => {
  function pausedList() {
    const [on, setOn] = signal(true);
    const [rows, setRows] = signal(["a"]);
    let finishLeave: (() => void) | undefined;
    const scopes = new Map<string, LifecycleScope>();
    mountHere(() =>
      div(
        when(
          on,
          () =>
            ul(
              each(
                rows,
                (k) => {
                  scopes.set(k.peek(), lifecycleScope());
                  return li(k.peek());
                },
                { key: (k) => k },
              ),
            ),
          {
            transition: {
              leave: () =>
                new Promise<void>((resolve) => {
                  finishLeave = resolve;
                }),
            },
          },
        ),
      ),
    );
    return { setOn, setRows, scopes, leave: () => finishLeave?.() };
  }

  it("a registration made while the row's owner is paused starts on resume, and is dropped with the row", async () => {
    const owner = structuralBinding(() => {});
    const [rows, setRows] = signal(["a"]);
    let scope!: LifecycleScope;
    owner.run(() =>
      mountHere(() =>
        ul(
          each(
            rows,
            (k) => {
              scope = lifecycleScope();
              return li(k.peek());
            },
            { key: (k) => k },
          ),
        ),
      ),
    );
    await wait();
    owner.freeze?.();
    expect(scope.state()).toBe("paused");
    let started = 0;
    let stopped = 0;
    const resumed: string[] = [];
    scope.own(() => {
      started++;
      return () => stopped++;
    });
    scope.onResume(() => resumed.push("resume"));
    expect(started).toBe(0);
    owner.thaw?.();
    await wait();
    expect(scope.state()).toBe("active");
    expect(started).toBe(1);
    expect(resumed).toEqual(["resume"]);
    owner.freeze?.();
    let late = 0;
    scope.own(() => {
      late++;
      return () => {};
    });
    // The list does not update while its owner is paused: the row goes at the
    // resume, before the waiting registration could start.
    setRows([]);
    expect(scope.state()).toBe("paused");
    owner.thaw?.();
    await wait();
    expect(scope.state()).toBe("ended");
    expect(stopped).toBe(1);
    expect(late).toBe(0);
    expect(resumed).toEqual(["resume"]);
    owner.stop();
  });

  it("registering on a removed row's scope while its owner is paused keeps nothing", async () => {
    const owner = structuralBinding(() => {});
    const [rows, setRows] = signal(["a", "b"]);
    const scopes = new Map<string, LifecycleScope>();
    owner.run(() =>
      mountHere(() =>
        ul(
          each(
            rows,
            (k) => {
              scopes.set(k.peek(), lifecycleScope());
              return li(k.peek());
            },
            { key: (k) => k },
          ),
        ),
      ),
    );
    await wait();
    const scope = scopes.get("a") as LifecycleScope;
    setRows(["b"]);
    expect(scope.state()).toBe("ended");
    owner.freeze?.();
    expect(scopes.get("b")?.state()).toBe("paused");
    const listeners = heldListenerCount();
    let started = 0;
    let hooks = 0;
    scope.own(() => {
      started++;
      return () => {};
    });
    scope.effect(() => {
      started++;
    });
    scope.onResume(() => hooks++);
    const pending = pendingContent(scope);
    expect(pending.settled).toBe(true);
    expect(heldListenerCount()).toBe(listeners);
    owner.thaw?.();
    await wait();
    expect(started).toBe(0);
    expect(hooks).toBe(0);
    expect(scopes.get("b")?.state()).toBe("active");
    owner.stop();
  });

  it("a paused row that ends with its list drops its waiting registrations and listeners", async () => {
    const listeners = heldListenerCount();
    const { setOn, scopes, leave } = pausedList();
    await wait();
    const scope = scopes.get("a") as LifecycleScope;
    setOn(false);
    await wait();
    let started = 0;
    let paused = 0;
    scope.own(() => {
      started++;
      return () => {};
    });
    scope.onPause(() => paused++);
    const pending = pendingContent(scope);
    leave();
    await wait();
    expect(scope.state()).toBe("ended");
    expect(started).toBe(0);
    expect(pending.settled).toBe(true);
    expect(heldListenerCount()).toBe(listeners);
  });

  it("hooks and watches registered on a row scope are dropped when the row is removed", async () => {
    const listeners = heldListenerCount();
    const [rows, setRows] = signal(["a"]);
    let scope!: LifecycleScope;
    mountHere(() =>
      ul(
        each(
          rows,
          (k) => {
            scope = lifecycleScope();
            scope.onPause(() => {});
            scope.onResume(() => {});
            scope.effect(() => {});
            pendingContent(scope);
            return li(k.peek());
          },
          { key: (k) => k },
        ),
      ),
    );
    await wait();
    setRows([]);
    await wait();
    expect(scope.state()).toBe("ended");
    scope.onPause(() => {});
    expect(pendingContent(scope).settled).toBe(true);
    expect(heldListenerCount()).toBe(listeners);
  });

  it("a row scope of a list placed outside its branch ends with the branch; owned() ends with the list", async () => {
    const [on, setOn] = signal(true);
    const [rows] = signal(["a"]);
    const host = document.createElement("div");
    document.body.appendChild(host);
    mounted.push(() => {
      dispose(host);
      host.remove();
    });
    let scope!: LifecycleScope;
    let pending!: PendingContent;
    let runs = 0;
    let stops = 0;
    const [tick, setTick] = signal(0);
    mountHere(() =>
      div(
        when(on, () => {
          // Built in the branch, so owned by it, but placed elsewhere: the
          // branch's end does not dispose the list's nodes.
          host.appendChild(
            ul(
              each(
                rows,
                (k) => {
                  scope = lifecycleScope();
                  pending = pendingContent(scope);
                  scope.effect(() => {
                    tick();
                    runs++;
                  });
                  owned(() => stops++);
                  return li(k.peek());
                },
                { key: (k) => k },
              ),
            ),
          );
          return span("branch");
        }),
      ),
    );
    await wait();
    expect(runs).toBe(1);
    expect(pending.settled).toBe(false);
    setOn(false);
    await wait();
    expect(scope.state()).toBe("ended");
    expect(pending.settled).toBe(true);
    const listeners = heldListenerCount();
    setTick(1);
    expect(runs).toBe(1);
    expect(heldListenerCount()).toBe(listeners);
    // `owned()` follows the row alone (no watch per row on the owner): the
    // list moved out of the branch is released with its new parent.
    expect(stops).toBe(0);
    dispose(host);
    expect(stops).toBe(1);
  });

  it("an owner that ends while a row registers disposes the registration as soon as it returns", async () => {
    const [on, setOn] = signal(true);
    const [rows] = signal(["a"]);
    let created = 0;
    let stops = 0;
    let registered = false;
    mountHere(() =>
      div(
        when(on, () =>
          ul(
            each(
              rows,
              (k) => {
                lifecycleScope().own(() => {
                  created++;
                  // Ends the branch (and the list) while the row is rendering.
                  setOn(false);
                  return () => stops++;
                });
                registered = true;
                expect(stops).toBe(created);
                return li(k.peek());
              },
              { key: (k) => k },
            ),
          ),
        ),
      ),
    );
    await wait();
    expect(registered).toBe(true);
    expect(created).toBe(1);
    expect(stops).toBe(1);
  });

  it("a nested row's scope ends with its own row, and with the outer row", async () => {
    const [outer, setOuter] = signal(["x"]);
    const [inner, setInner] = signal(["1", "2"]);
    const scopes = new Map<string, LifecycleScope>();
    mountHere(() =>
      ul(
        each(
          outer,
          (o) =>
            li(
              ul(
                each(
                  inner,
                  (i) => {
                    scopes.set(`${o.peek()}${i.peek()}`, lifecycleScope());
                    return li(i.peek());
                  },
                  { key: (k) => k },
                ),
              ),
            ),
          { key: (k) => k },
        ),
      ),
    );
    await wait(5);
    setInner(["2"]);
    expect(scopes.get("x1")?.state()).toBe("ended");
    expect(scopes.get("x2")?.state()).toBe("active");
    setOuter([]);
    expect(scopes.get("x2")?.state()).toBe("ended");
  });

  it("a row whose render throws ends the scope it captured, and its registration", async () => {
    const [rows, setRows] = signal<string[]>([]);
    let scope!: LifecycleScope;
    let pending!: PendingContent;
    const errors: unknown[] = [];
    mountHere(() =>
      ul(
        each(
          rows,
          (k) => {
            scope = lifecycleScope();
            pending = pendingContent(scope);
            if (k.peek() === "bad") throw new Error("row failed");
            return li(k.peek());
          },
          { key: (k) => k },
        ),
      ),
    );
    await wait();
    try {
      setRows(["bad"]);
    } catch (err) {
      errors.push(err);
    }
    await wait();
    expect(scope.state()).toBe("ended");
    expect(pending.settled).toBe(true);
  });
});

describe("adopt hydration", () => {
  it("adopts rows that capture a lifecycle, and a removed row cancels its registration", async () => {
    const pending = new Map<string, PendingContent>();
    const List = (items: () => string[]) =>
      ul(
        each(
          items,
          (k) => {
            pending.set(k.peek(), pendingContent(lifecycleScope()));
            return li(k.peek());
          },
          { key: (k) => k },
        ),
      );
    const server = await renderToStringAsync(() => List(() => ["a", "b"]), { hydration: "adopt" });
    const container = document.createElement("div");
    document.body.appendChild(container);
    mounted.push(() => {
      dispose(container);
      container.remove();
    });
    container.innerHTML = server.html;
    pending.clear();
    const [rows, setRows] = signal(["a", "b"]);
    const result = await hydrate(() => List(rows), container, { strategy: "adopt" });
    expect(result.mismatches).toEqual([]);
    expect(pending.get("a")?.settled).toBe(false);
    setRows(["b"]);
    expect(pending.get("a")?.settled).toBe(true);
    expect(pending.get("b")?.settled).toBe(false);
    pending.get("b")?.cancel();
  });
});
