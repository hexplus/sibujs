// Fourth and fifth rounds of the PR #118 review: a route factory that returns
// a module, an outer render that fails while a route child is pending, owners
// that end while their async content is still pending, and what the teardown
// of an abandoned page may do while the outlet's update runs.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorBoundary } from "../../src/components/ErrorBoundary";
import {
  dispose,
  openDisposerTransaction,
  registerDisposer,
  withDisposerRollback,
} from "../../src/core/rendering/dispose";
import { div, span } from "../../src/core/rendering/html";
import { signal } from "../../src/core/signals/signal";
import { getSubscriberCount } from "../../src/devtools/introspect";
import { withBoundary } from "../../src/patterns/composable";
import {
  createRouter,
  destroyRouter,
  KeepAliveRoute,
  navigate,
  Outlet,
  Route,
  Suspense,
} from "../../src/plugins/router";

const tick = () => new Promise((r) => setTimeout(r, 0));
const settleAll = async () => {
  for (let i = 0; i < 8; i++) await tick();
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let host: HTMLElement;
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  window.history.replaceState({}, "", "/");
  host = document.createElement("div");
  document.body.appendChild(host);
});
afterEach(() => {
  dispose(host);
  host.remove();
  destroyRouter();
  vi.restoreAllMocks();
});

async function visit(component: () => unknown) {
  createRouter([
    { path: "/", component: () => div("home") as HTMLElement },
    { path: "/page", component: component as never },
  ]);
  host.appendChild(Route());
  await settleAll();
  const done = navigate("/page");
  await settleAll();
  return done;
}

describe("router: a factory that returns a module keeps what its export mounts", () => {
  for (const variant of ["synchronous", "Promise-returning"] as const) {
    it(`${variant}`, async () => {
      const [value, setValue] = signal("first");
      await visit(() => {
        const view = span(value);
        const module = { default: () => view };
        return variant === "synchronous" ? module : Promise.resolve(module);
      });
      expect(host.textContent).toContain("first");
      expect(getSubscriberCount(value)).toBe(1);
      setValue("second");
      expect(host.textContent).toContain("second");
      await navigate("/");
      await settleAll();
      expect(getSubscriberCount(value)).toBe(0);
    });
  }

  const failures = [
    ["throws", "export failed"],
    ["returns no element", "must return Element"],
  ] as const;
  for (const [name, text] of failures) {
    it(`and gives it all back when the export ${name}`, async () => {
      const [value] = signal("a");
      await visit(() => {
        span(value);
        return {
          default: () => {
            span(value);
            if (name === "throws") throw new Error("export failed");
            return null;
          },
        };
      });
      expect(host.textContent).toContain(text);
      expect(getSubscriberCount(value)).toBe(0);
    });
  }
});

describe("render transactions: a pending child follows its enclosing transaction", () => {
  it("an outer failed render rolls back its pending route child", async () => {
    const [value] = signal("child");
    const gate = deferred<void>();
    const childRoute = {
      path: "/child",
      component: async () => {
        const node = span(value);
        await gate.promise;
        return node;
      },
    };
    const router = createRouter([childRoute as never], { mode: "memory" } as never);
    const plan = await router.loadPlan(childRoute as never, "/child");
    let pending!: Promise<Element>;
    const Parent = withBoundary("outer", () => {
      pending = router.instantiateComponent(plan, childRoute as never, "/child");
      throw new Error("outer failed");
    });
    const fallback = Parent();
    expect(fallback.textContent).toContain("outer failed");
    expect(getSubscriberCount(value)).toBe(0);
    gate.resolve();
    const child = await pending;
    expect(getSubscriberCount(value)).toBe(0);
    dispose(child);
    dispose(fallback);
  });

  it("a parent that succeeds first keeps what its child goes on to mount", async () => {
    const [value] = signal("child");
    const gate = deferred<void>();
    const childRoute = {
      path: "/child",
      component: async () => {
        const node = span(value);
        await gate.promise;
        return node;
      },
    };
    const router = createRouter([childRoute as never], { mode: "memory" } as never);
    const plan = await router.loadPlan(childRoute as never, "/child");
    let pending!: Promise<Element>;
    const parent = withDisposerRollback(() => {
      pending = router.instantiateComponent(plan, childRoute as never, "/child");
      return div("parent");
    });
    gate.resolve();
    const child = await pending;
    expect(getSubscriberCount(value)).toBe(1);
    dispose(child);
    dispose(parent);
    expect(getSubscriberCount(value)).toBe(0);
  });

  it("a child that ends later cannot keep what the rollback gave back", () => {
    const [value] = signal("a");
    let end!: (ok: boolean) => void;
    expect(() =>
      withDisposerRollback(() => {
        [, end] = openDisposerTransaction(() => span(value));
        throw new Error("outer failed");
      }),
    ).toThrow("outer failed");
    expect(getSubscriberCount(value)).toBe(0);
    end(true);
    expect(getSubscriberCount(value)).toBe(0);
  });

  it("a child the rollback ended runs its teardowns once", () => {
    let runs = 0;
    let end!: (ok: boolean) => void;
    expect(() =>
      withDisposerRollback(() => {
        [, end] = openDisposerTransaction(() => registerDisposer(document.createElement("i"), () => runs++));
        throw new Error("outer failed");
      }),
    ).toThrow("outer failed");
    expect(runs).toBe(1);
    end(false);
    end(true);
    expect(runs).toBe(1);
  });

  it("a child that ends first is not rolled back again by its enclosing rollback", () => {
    let runs = 0;
    expect(() =>
      withDisposerRollback(() => {
        const [, end] = openDisposerTransaction(() => registerDisposer(document.createElement("i"), () => runs++));
        end(false);
        throw new Error("outer failed");
      }),
    ).toThrow("outer failed");
    expect(runs).toBe(1);
  });
});

describe("owners that end while their async content is pending", () => {
  type Owner = "ErrorBoundary" | "Suspense" | "route";

  async function mount(owner: Owner, factory: () => Promise<HTMLElement>): Promise<() => Promise<void>> {
    if (owner === "route") {
      await visit(factory);
      return async () => {
        await navigate("/");
        await settleAll();
      };
    }
    const boundary =
      owner === "ErrorBoundary"
        ? ErrorBoundary({ fallback: () => div("failed") as HTMLElement }, factory as never)
        : Suspense({ nodes: factory });
    host.appendChild(boundary);
    await settleAll();
    return async () => {
      dispose(boundary);
      (boundary as ChildNode).remove();
      await settleAll();
    };
  }

  for (const owner of ["ErrorBoundary", "Suspense", "route"] as const) {
    for (const late of ["resolves", "rejects", "never settles"] as const) {
      it(`${owner}: released at once, and the content later ${late}`, async () => {
        const [value] = signal("bound");
        const gate = deferred<void>();
        const end = await mount(owner, async () => {
          const node = span(value) as HTMLElement;
          await gate.promise;
          if (late === "rejects") throw new Error("late failure");
          return node;
        });
        expect(getSubscriberCount(value)).toBe(1);
        await end();
        expect(getSubscriberCount(value)).toBe(0);
        if (late === "resolves") gate.resolve();
        if (late === "rejects") gate.resolve();
        await settleAll();
        expect(getSubscriberCount(value)).toBe(0);
      });
    }

    it(`${owner}: content that settled first is released with its owner`, async () => {
      const [value] = signal("bound");
      const end = await mount(owner, async () => {
        const node = span(value) as HTMLElement;
        await Promise.resolve();
        return node;
      });
      expect(host.textContent).toContain("bound");
      expect(getSubscriberCount(value)).toBe(1);
      await end();
      expect(getSubscriberCount(value)).toBe(0);
    });
  }
});

describe("an abandoned page's teardown runs outside the outlet's update", () => {
  const outlets = [
    ["Route", () => Route(), ""],
    ["KeepAliveRoute", () => KeepAliveRoute(), ""],
    ["Outlet", () => Route(), "/layout"],
  ] as const;

  /**
   * Visit `/old`, whose async page registers `teardown` before its first
   * `await`, then leave it for `/next` while it is still pending.
   */
  async function leavePending(
    make: () => Node,
    prefix: string,
    teardown: () => void,
    next: () => HTMLElement | Promise<HTMLElement>,
  ) {
    const old = deferred<void>();
    let built = false;
    const pages = [
      {
        path: "old",
        component: async () => {
          const node = span("old") as HTMLElement;
          registerDisposer(node, teardown);
          built = true;
          await old.promise;
          return node;
        },
      },
      { path: "next", component: next },
    ];
    createRouter([
      { path: "/", component: () => div("home") as HTMLElement },
      ...(prefix
        ? [{ path: prefix, component: () => div(Outlet()) as HTMLElement, children: pages }]
        : pages.map((page) => ({ ...page, path: `/${page.path}` }))),
    ] as never);
    host.appendChild(make());
    await settleAll();
    await navigate(`${prefix}/old`);
    await settleAll();
    expect(built).toBe(true);
    await navigate(`${prefix}/next`);
    await settleAll();
    return old;
  }

  for (const [name, make, prefix] of outlets) {
    for (const reads of [true, false]) {
      it(`${name}: a signal the teardown ${reads ? "reads" : "does not read"} does not restart the next page`, async () => {
        const [aux, setAux] = signal(0);
        let runs = 0;
        let calls = 0;
        const current = deferred<void>();
        const old = await leavePending(
          make,
          prefix,
          () => {
            runs++;
            if (reads) aux();
          },
          async () => {
            calls++;
            await current.promise;
            return span("next") as HTMLElement;
          },
        );
        expect(runs).toBe(1);
        expect(calls).toBe(1);
        setAux(1);
        await settleAll();
        expect(calls).toBe(1);
        current.resolve();
        old.resolve();
        await settleAll();
        expect(host.textContent).toContain("next");
        expect(runs).toBe(1);
      });
    }

    for (const destroys of [true, false]) {
      it(`${name}: a teardown that ${destroys ? "destroys" : "does not destroy"} the router stops the update`, async () => {
        const rejections: unknown[] = [];
        const nodeListener = (reason: unknown) => rejections.push(reason);
        process.on("unhandledRejection", nodeListener);
        try {
          let runs = 0;
          const old = await leavePending(
            make,
            prefix,
            () => {
              runs++;
              if (destroys) destroyRouter();
            },
            () => span("next") as HTMLElement,
          );
          old.resolve();
          await settleAll();
          expect(runs).toBe(1);
          expect(rejections).toEqual([]);
          if (destroys) expect(host.textContent).not.toContain("next");
          else expect(host.textContent).toContain("next");
        } finally {
          process.off("unhandledRejection", nodeListener);
        }
      });
    }

    it(`${name}: a teardown that replaces the router leaves the old router's pass`, async () => {
      const rejections: unknown[] = [];
      const nodeListener = (reason: unknown) => rejections.push(reason);
      process.on("unhandledRejection", nodeListener);
      try {
        let calls = 0;
        const old = await leavePending(
          make,
          prefix,
          () => {
            createRouter([{ path: "/", component: () => div("replaced") as HTMLElement }]);
          },
          () => {
            calls++;
            return span("next") as HTMLElement;
          },
        );
        old.resolve();
        await settleAll();
        expect(rejections).toEqual([]);
        expect(calls).toBe(0);
        expect(host.textContent).not.toContain("next");
      } finally {
        process.off("unhandledRejection", nodeListener);
      }
    });

    it(`${name}: a teardown that navigates hands the outlet to the newer pass`, async () => {
      let calls = 0;
      const old = await leavePending(
        make,
        prefix,
        () => void navigate("/"),
        () => {
          calls++;
          return span("next") as HTMLElement;
        },
      );
      await settleAll();
      old.resolve();
      await settleAll();
      expect(host.textContent).toContain("home");
      expect(host.textContent).not.toContain("next");
      expect(calls).toBeLessThanOrEqual(1);
    });
  }
});
