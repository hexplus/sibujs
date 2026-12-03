// Review of the 5.0.1 fixes: an outlet that waits for the router's first
// navigation lets go of it when the outlet is disposed, when it runs again and
// when the router is destroyed, even if that navigation never ends. The same for
// an outlet that waits for a lazy module.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { when } from "../../src/core/rendering/directives";
import { dispose } from "../../src/core/rendering/dispose";
import { div, span } from "../../src/core/rendering/html";
import { signal } from "../../src/core/signals/signal";
import * as routing from "../../src/plugins/router";

const settle = () => new Promise((r) => setTimeout(r, 20));
const OUTLETS = [
  ["Route", routing.Route],
  ["Outlet", routing.Outlet],
  ["KeepAliveRoute", () => routing.KeepAliveRoute()],
] as const;

type Waiters = { bootstrapWaiters: WeakMap<routing.RouteContext, Set<unknown>> };
/** How many outlets wait for the first navigation that `placeholder` stands in for. */
const waiting = (placeholder: routing.RouteContext) =>
  (globalThis as unknown as Record<symbol, Waiters>)[Symbol.for("sibujs.router.bootstrap.v1")].bootstrapWaiters.get(
    placeholder,
  )?.size ?? 0;

/** A router whose first navigation waits for `answer`. */
async function start(name = "page") {
  const router = routing.createRouter(
    [
      {
        path: `/${name}`,
        component: () => span(name),
        children: [{ path: "child", component: () => span(name) }],
      } as unknown as routing.RouteDef,
    ],
    { mode: "memory", url: `/${name}/child` },
  );
  let answer!: routing.NavigationNext;
  const asked = new Promise<void>((resolve) => {
    routing.beforeEach((_to, _from, next) => {
      answer = next;
      resolve();
    });
  });
  await asked;
  return { router, placeholder: router.currentRoute, answer: (go: boolean) => (go ? answer() : answer(false)) };
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  for (const el of [...document.body.children]) dispose(el);
  routing.destroyRouter();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

describe.each(OUTLETS)("%s during the first navigation", (kind, outlet) => {
  it("is not kept once disposed", async () => {
    const { placeholder } = await start();
    for (let i = 0; i < 10; i++) {
      const shell = div([outlet()]);
      expect(waiting(placeholder)).toBe(1);
      dispose(shell);
      expect(waiting(placeholder)).toBe(0);
    }
  });

  it("is not kept by a destroyed router, however it is destroyed", async () => {
    const { router, placeholder } = await start();
    const shell = div([outlet(), outlet()]);
    expect(waiting(placeholder)).toBe(2);
    routing.destroyRouter();
    expect(waiting(placeholder)).toBe(0);
    expect(router.currentRoute).toBe(placeholder);
    dispose(shell);

    const next = await start();
    const other = div([outlet()]);
    expect(waiting(next.placeholder)).toBe(1);
    next.router.destroy();
    expect(waiting(next.placeholder)).toBe(0);
    dispose(other);
  });

  it("waits once, however often it runs", async () => {
    const { placeholder } = await start();
    // Its first pass runs unattached; being attached runs it again.
    const host = div([outlet()]);
    document.body.append(host);
    await settle();
    expect(waiting(placeholder)).toBe(1);
  });

  it("follows a router that replaces the one it waited for", async () => {
    const first = await start("first");
    const host = div([outlet()]);
    document.body.append(host);
    await settle();
    expect(waiting(first.placeholder)).toBe(1);
    const second = await start("second");
    expect(waiting(first.placeholder)).toBe(0);
    expect(waiting(second.placeholder)).toBe(1);
    second.answer(true);
    await settle();
    expect(host.textContent).toBe("second");
    expect(waiting(second.placeholder)).toBe(0);
  });

  it("still waits for the answer when it stays on the page", async () => {
    const { placeholder, answer } = await start();
    const enter = vi.fn();
    const [on] = signal(true);
    document.body.append(
      div([when(on, () => div([outlet()]), { transition: { enter, appear: true, waitForContent: 2000 } })]),
    );
    const gone = div([outlet()]);
    await settle();
    expect(waiting(placeholder)).toBe(2);
    dispose(gone);
    expect(enter).not.toHaveBeenCalled();
    answer(false);
    await settle();
    expect(enter).toHaveBeenCalledTimes(1);
    expect(waiting(placeholder)).toBe(0);
  });

  it("stops waiting for a lazy module once disposed, and leaves it to the others", async () => {
    let load!: (module: { default: () => HTMLElement }) => void;
    const loader = vi.fn(() => new Promise<{ default: () => HTMLElement }>((resolve) => void (load = resolve)));
    const component = routing.lazy(loader);
    const path = "/page";
    const record = { path, component: () => span("page"), children: [{ path: "child", component }] };
    const router = routing.createRouter([(kind === "Outlet" ? record : { path, component }) as routing.RouteDef], {
      mode: "memory",
      url: kind === "Outlet" ? "/page/child" : path,
    });
    await router.whenNavigated();
    const ended: string[] = [];
    const build = router.instantiateComponent.bind(router);
    vi.spyOn(router, "instantiateComponent").mockImplementation(async (...args) => {
      try {
        const node = await build(...args);
        ended.push("built");
        return node;
      } catch (error) {
        ended.push((error as Error).name);
        throw error;
      }
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const gone = div([outlet()]);
    const kept = div([outlet()]);
    document.body.append(gone, kept);
    await settle();
    expect(ended).toEqual([]);
    dispose(gone);
    await settle();
    expect(ended).toEqual(["AbortError"]);
    load({ default: () => span("lazy") });
    await settle();
    expect(ended).toEqual(["AbortError", "built"]);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(kept.textContent).toBe("lazy");
    expect(gone.textContent).toBe("");
    expect(error).not.toHaveBeenCalled();
  });

  describe.each([
    ["while the module starts loading", (remove: () => void) => remove()],
    ["right after the module starts loading", (remove: () => void) => queueMicrotask(remove)],
  ])("removed %s", (_when, removeBy) => {
    it.each([
      [
        "throws",
        () => {
          throw new Error("module failed");
        },
      ],
      ["rejects", () => Promise.reject(new Error("module failed"))],
      ["rejects later", () => settle().then(() => Promise.reject(new Error("module failed")))],
    ])("leaves no failure unhandled when the module %s", async (_how, fail) => {
      const unhandled: unknown[] = [];
      const listeners = process.listeners("unhandledRejection");
      process.removeAllListeners("unhandledRejection");
      process.on("unhandledRejection", (reason) => unhandled.push(reason));
      try {
        let gone!: HTMLElement;
        const loader = vi.fn(() => {
          removeBy(() => dispose(gone));
          return fail();
        });
        const component = routing.lazy(loader as unknown as Parameters<typeof routing.lazy>[0]);
        const path = "/page";
        const record = { path, component: () => span("page"), children: [{ path: "child", component }] };
        const router = routing.createRouter([(kind === "Outlet" ? record : { path, component }) as routing.RouteDef], {
          mode: "memory",
          url: kind === "Outlet" ? "/page/child" : path,
        });
        await router.whenNavigated();
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        gone = div([outlet()]);
        document.body.append(gone);
        await settle();
        await settle();
        await settle();
        expect(loader).toHaveBeenCalledTimes(1);
        expect(unhandled).toEqual([]);
        expect(error).not.toHaveBeenCalled();
      } finally {
        process.removeAllListeners("unhandledRejection");
        for (const listener of listeners) process.on("unhandledRejection", listener);
      }
    });
  });
});
