/**
 * `owned()`: a primitive created during a component's setup is released when
 * the lifecycle it was created in ends (an `each()` row, a `when()` branch, a
 * route instance, `Suspense` content), and keeps living outside any.
 * Server rendering: `owned.node.test.ts`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { match, when } from "../src/core/rendering/directives";
import { dispose } from "../src/core/rendering/dispose";
import { each } from "../src/core/rendering/each";
import { div, li, span, ul } from "../src/core/rendering/html";
import { mount } from "../src/core/rendering/mount";
import { asyncDerived } from "../src/core/signals/asyncDerived";
import { derived } from "../src/core/signals/derived";
import { effect } from "../src/core/signals/effect";
import { lifecycleScope } from "../src/core/signals/lifecycleScope";
import { owned } from "../src/core/signals/owned";
import { signal } from "../src/core/signals/signal";
import { watch } from "../src/core/signals/watch";
import { infiniteQuery } from "../src/data/infiniteQuery";
import { mutation } from "../src/data/mutation";
import { __resetQueryCache, query } from "../src/data/query";
import { resource } from "../src/data/resource";
import { hydrate } from "../src/platform/ssr";
import { renderToStringAsync } from "../src/platform/ssrAsync";
import { createRouter, destroyRouter, navigate, Route, routerReady } from "../src/plugins/router";
import { heldListenerCount } from "../src/reactivity/track-core";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Mounted trees are unmounted after each test, so no lifecycle outlives it.
const mounted: Array<() => void> = [];
function mountHere(build: () => Node): void {
  const el = document.createElement("div");
  document.body.appendChild(el);
  mounted.push(mount(build, el).unmount);
}

afterEach(() => {
  for (const unmount of mounted.splice(0)) unmount();
  __resetQueryCache();
  destroyRouter();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function host(): HTMLElement {
  const el = document.createElement("div");
  document.body.appendChild(el);
  return el;
}

/** Every primitive `owned()` documents, each counting what it still does. */
function probe() {
  const [dep, setDep] = signal(0);
  const n = { effect: 0, watch: 0, interval: 0, infinite: 0, resource: 0, asyncDerived: 0, aborted: 0 };
  const Component = (id: string) => {
    owned(
      effect(() => {
        dep();
        n.effect++;
      }),
    );
    owned(watch(dep, () => n.watch++));
    const d = owned(derived(() => dep() * 2));
    d();
    owned(query(`interval-${id}`, async () => ++n.interval, { refetchInterval: 10, retry: { maxRetries: 0 } }));
    owned(
      infiniteQuery(
        () => `inf-${id}-${dep()}`,
        async () => {
          n.infinite++;
          return { items: [] as number[] };
        },
        { initialPageParam: 0, getNextPageParam: () => undefined, retry: { maxRetries: 0 } },
      ),
    );
    owned(resource(dep, async () => ++n.resource, { retry: { maxRetries: 0 } }));
    owned(
      asyncDerived(async () => {
        dep();
        return ++n.asyncDerived;
      }, 0),
    );
    const m = owned(
      mutation(
        (_v: unknown, signal?: AbortSignal) =>
          new Promise((_resolve, reject) =>
            signal?.addEventListener("abort", () => {
              n.aborted++;
              reject(new DOMException("aborted", "AbortError"));
            }),
          ),
        { retry: { maxRetries: 0 } },
      ),
    );
    m.mutate(undefined);
    return span(id);
  };
  /** Counts after a pause long enough for intervals, plus a dependency change. */
  const activityAfter = async () => {
    const before = { ...n };
    await wait(60);
    setDep((v) => v + 1);
    await wait(60);
    return {
      effect: n.effect - before.effect,
      watch: n.watch - before.watch,
      interval: n.interval - before.interval,
      infinite: n.infinite - before.infinite,
      resource: n.resource - before.resource,
      asyncDerived: n.asyncDerived - before.asyncDerived,
      aborted: n.aborted,
      depSubscribers: n,
    };
  };
  return { dep, setDep, n, Component, activityAfter };
}

const released = {
  effect: 0,
  watch: 0,
  interval: 0,
  infinite: 0,
  resource: 0,
  asyncDerived: 0,
  aborted: 1,
};

describe("owned() releases with the lifecycle it was created in", () => {
  it("a when() branch: every primitive stops when the branch is replaced", async () => {
    const p = probe();
    const [on, setOn] = signal(true);
    mountHere(() => div(when(on, () => p.Component("w"))));
    await wait(30);
    setOn(false);
    expect(await p.activityAfter()).toMatchObject(released);
  });

  it("an each() row: released when its key leaves the list, the other rows keep running", async () => {
    const [rows, setRows] = signal(["a", "b"]);
    const ends: string[] = [];
    let ticks = { a: 0, b: 0 } as Record<string, number>;
    mountHere(() =>
      ul(
        each(
          rows,
          (key) => {
            const id = key.peek();
            owned(() => ends.push(id));
            owned(query(`row-${id}`, async () => ++ticks[id], { refetchInterval: 10, retry: { maxRetries: 0 } }));
            return li(id);
          },
          { key: (k) => k },
        ),
      ),
    );
    await wait(30);
    setRows(["b"]);
    expect(ends).toEqual(["a"]);
    ticks = { a: 0, b: 0 };
    await wait(60);
    expect(ticks.a).toBe(0);
    expect(ticks.b).toBeGreaterThan(0);
  });

  it("an each() row: released when the whole list is disposed", async () => {
    const ends: string[] = [];
    const list = ul(
      each(
        () => ["x", "y"],
        (k) => {
          owned(() => ends.push(k.peek()));
          return li(k.peek());
        },
        { key: (k) => k },
      ),
    );
    host().appendChild(list);
    await wait(0);
    expect(list.children.length).toBe(2);
    dispose(list);
    expect(ends.sort()).toEqual(["x", "y"]);
  });

  it("an each() row whose render throws: what it owned is released at once", async () => {
    const ends: string[] = [];
    vi.spyOn(console, "error").mockImplementation(() => {});
    mountHere(() =>
      ul(
        each(
          () => ["ok", "bad"],
          (k) => {
            owned(() => ends.push(k.peek()));
            if (k.peek() === "bad") throw new Error("row failed");
            return li(k.peek());
          },
          { key: (k) => k },
        ),
      ),
    );
    await wait(0);
    expect(ends).toEqual(["bad"]);
  });

  it("a branch inside a row ends on its own, a row inside a branch with the row", async () => {
    const ends: string[] = [];
    const [show, setShow] = signal(true);
    const [rows, setRows] = signal(["r"]);
    mountHere(() =>
      ul(
        each(
          rows,
          () => {
            owned(() => ends.push("row"));
            return li(
              when(show, () => {
                owned(() => ends.push("branch"));
                return ul(
                  each(
                    () => ["inner"],
                    () => {
                      owned(() => ends.push("inner-row"));
                      return li("i");
                    },
                    { key: (k) => k },
                  ),
                );
              }),
            );
          },
          { key: (k) => k },
        ),
      ),
    );
    await wait(0);
    expect(ends).toEqual([]);
    setShow(false);
    expect(ends.sort()).toEqual(["branch", "inner-row"]);
    setRows([]);
    expect(ends.sort()).toEqual(["branch", "inner-row", "row"]);
  });

  it("match() cases end with their branch", async () => {
    const ends: string[] = [];
    const [tone, setTone] = signal<"ok" | "warn">("ok");
    mountHere(() =>
      div(
        match(tone, {
          ok: () => {
            owned(() => ends.push("ok"));
            return span("ok");
          },
          warn: () => {
            owned(() => ends.push("warn"));
            return span("warn");
          },
        }),
      ),
    );
    await wait(0);
    setTone("warn");
    expect(ends).toEqual(["ok"]);
  });

  it("a route instance: released when the outlet replaces it", async () => {
    const p = probe();
    history.replaceState(null, "", "/a");
    createRouter(
      [
        { path: "/a", component: () => p.Component("r") },
        { path: "/b", component: () => div("b") },
      ],
      { mode: "history" },
    );
    await routerReady();
    mountHere(() => div(Route()));
    await wait(30);
    await navigate("/b");
    expect(await p.activityAfter()).toMatchObject(released);
  });

  it("outside any lifecycle the primitive keeps living, as without owned()", async () => {
    let ticks = 0;
    const q = owned(query("module-level", async () => ++ticks, { refetchInterval: 10, retry: { maxRetries: 0 } }));
    const listeners = heldListenerCount();
    await wait(60);
    expect(ticks).toBeGreaterThan(1);
    expect(heldListenerCount()).toBe(listeners);
    q.dispose();
  });

  it("releases a derived through dispose(), not by calling its getter", async () => {
    const [on, setOn] = signal(true);
    const [src, setSrc] = signal(1);
    let disposes = 0;
    let runs = 0;
    mountHere(() =>
      div(
        when(on, () => {
          const d = derived(() => {
            runs++;
            return src() * 2;
          });
          const original = d.dispose;
          d.dispose = () => {
            disposes++;
            original();
          };
          owned(d);
          d();
          return span("x");
        }),
      ),
    );
    await wait(0);
    setOn(false);
    expect(disposes).toBe(1);
    const before = runs;
    setSrc(2);
    expect(runs).toBe(before);
  });

  it("in a row, work a lifecycleScope registers after an await ends with the row", async () => {
    const [rows, setRows] = signal(["a", "b"]);
    const ends: string[] = [];
    mountHere(() =>
      ul(
        each(
          rows,
          (k) => {
            const id = k.peek();
            const scope = lifecycleScope();
            queueMicrotask(() => {
              scope.own(() => {
                owned(() => ends.push(`own-inner:${id}`));
                return () => ends.push(`own-stop:${id}`);
              });
              scope.effect(() => {
                owned(() => ends.push(`effect-inner:${id}`));
              });
            });
            return li(id);
          },
          { key: (k) => k },
        ),
      ),
    );
    await wait(0);
    expect(ends).toEqual([]);
    setRows(["b"]);
    expect(ends.sort()).toEqual(["effect-inner:a", "own-inner:a", "own-stop:a"]);
  });

  it("returns the resource itself and tolerates an earlier manual dispose", async () => {
    const [on, setOn] = signal(true);
    let stops = 0;
    let made: ReturnType<typeof derived<number>> | null = null;
    mountHere(() =>
      div(
        when(on, () => {
          const d = derived(() => 1);
          made = owned(d);
          expect(made).toBe(d);
          const stop = () => void stops++;
          expect(owned(stop)).toBe(stop);
          stop();
          return span("x");
        }),
      ),
    );
    await wait(0);
    made!.dispose();
    setOn(false);
    expect(stops).toBe(2);
  });

  it("the end watch is dropped with the lifecycle: nothing is retained", async () => {
    const [on, setOn] = signal(true);
    const before = heldListenerCount();
    mountHere(() =>
      div(
        when(on, () => {
          owned(() => {});
          return span("x");
        }),
      ),
    );
    await wait(0);
    expect(heldListenerCount()).toBe(before + 1);
    setOn(false);
    expect(heldListenerCount()).toBe(before);
  });
});

describe("lifecycleScope() in an each() row follows the row", () => {
  it("scope.own() work ends when the row is removed (it lived until the list ended)", async () => {
    const ends: string[] = [];
    const scopes: ReturnType<typeof lifecycleScope>[] = [];
    const [rows, setRows] = signal(["a", "b"]);
    mountHere(() =>
      ul(
        each(
          rows,
          (k) => {
            const scope = lifecycleScope();
            scopes.push(scope);
            scope.own(() => () => ends.push(k.peek()));
            return li(k.peek());
          },
          { key: (k) => k },
        ),
      ),
    );
    await wait(0);
    setRows(["b"]);
    expect(ends).toEqual(["a"]);
    expect(scopes.map((s) => s.state())).toEqual(["ended", "active"]);
    // A registration after the row ended does nothing.
    let late = false;
    scopes[0].own(() => {
      late = true;
      return () => {};
    });
    expect(late).toBe(false);
  });
});

describe("adopt hydration of rows that own their work", () => {
  it("adopts the server markup unchanged, and a removed row releases what it owns", async () => {
    const ends: string[] = [];
    const List = (items: () => string[]) =>
      ul(
        each(
          items,
          (k) => {
            owned(() => ends.push(k.peek()));
            return li(k.peek());
          },
          { key: (k) => k },
        ),
      );
    const server = await renderToStringAsync(() => List(() => ["a", "b"]), { hydration: "adopt" });
    const plain = await renderToStringAsync(
      () =>
        ul(
          each(
            () => ["a", "b"],
            (k) => li(k.peek()),
            { key: (k) => k },
          ),
        ),
      { hydration: "adopt" },
    );
    expect(server.html).toBe(plain.html);
    ends.length = 0;

    const container = host();
    container.innerHTML = server.html;
    const firstLi = container.querySelector("li");
    const [rows, setRows] = signal(["a", "b"]);
    const result = await hydrate(() => List(rows), container, { strategy: "adopt" });
    expect(result.mismatches).toEqual([]);
    expect(container.querySelector("li")).toBe(firstLi);
    setRows(["b"]);
    expect(ends).toEqual(["a"]);
  });
});
