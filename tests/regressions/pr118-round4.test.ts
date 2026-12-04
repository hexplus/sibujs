// Fourth round of the PR #118 review: a route factory that returns a module,
// an outer render that fails while a route child is pending, and owners that
// end while their async content is still pending.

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
import { createRouter, destroyRouter, navigate, Route, Suspense } from "../../src/plugins/router";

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
