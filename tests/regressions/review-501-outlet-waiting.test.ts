// Review of the 5.0.1 fixes: an outlet that waits for an unfinished route
// instance lets go of it when the outlet is disposed or stops waiting, even if
// that instance never finishes.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { dispose } from "../../src/core/rendering/dispose";
import { div, span } from "../../src/core/rendering/html";
import { outletCount } from "../../src/plugins/outletRegistry";
import { createRouter, destroyRouter, KeepAliveRoute, Outlet, Route, type SibuRouter } from "../../src/plugins/router";

const settle = () => new Promise((r) => setTimeout(r, 20));
const OUTLETS = [
  ["Outlet", Outlet],
  ["KeepAliveRoute", KeepAliveRoute],
] as const;

let finish: (el: HTMLElement) => void;
let router: SibuRouter;
let lists: Set<Set<unknown>>;
let joins: number;
const waiting = () => [...lists].reduce((total, list) => total + list.size, 0);

beforeEach(async () => {
  router = createRouter(
    [
      { path: "/slow", component: () => new Promise<HTMLElement>((resolve) => void (finish = resolve)) },
      { path: "/page", component: () => span("page"), children: [{ path: "child", component: () => span("child") }] },
    ],
    { mode: "memory", url: "/slow" },
  );
  document.body.append(div([Route()]));
  await router.whenNavigated();
  await settle();
  // The lists outlets wait on are private: see which ones `outletDepth` adds to.
  lists = new Set();
  joins = 0;
  const add = Set.prototype.add;
  vi.spyOn(Set.prototype, "add").mockImplementation(function (this: Set<unknown>, value: unknown) {
    if (new Error().stack?.includes("outletDepth")) {
      add.call(lists, this);
      joins++;
    }
    return add.call(this, value);
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  finish(span("done"));
  await settle();
  for (const el of [...document.body.children]) dispose(el);
  destroyRouter();
  document.body.replaceChildren();
});

it.each(OUTLETS)("a disposed %s is not kept", (_name, outlet) => {
  for (let i = 0; i < 10; i++) {
    const shell = div([outlet()]);
    expect(waiting()).toBe(1);
    dispose(shell);
    expect(waiting()).toBe(0);
  }
  expect(joins).toBe(10);
  expect(outletCount()).toBe(1);
});

it.each(OUTLETS)("a %s that found its level on a later pass waits no more", async (_name, outlet) => {
  const shell = div([outlet()]);
  expect(waiting()).toBe(1);
  // In the document it is in no unfinished instance, so its next pass goes on.
  document.body.append(shell);
  await router.navigate("/page/child");
  await settle();
  expect(shell.textContent).toBe(outlet === Outlet ? "child" : "page");
  expect(waiting()).toBe(0);
});

it.each(OUTLETS)("a %s that is still waiting runs when the instance is finished", async (_name, outlet) => {
  const kept = div([outlet()]);
  const gone = div([outlet()]);
  expect(waiting()).toBe(2);
  dispose(gone);
  expect(waiting()).toBe(1);
  finish(span("done"));
  await settle();
  expect(waiting()).toBe(0);
  document.body.append(kept);
  await router.navigate("/page/child");
  await settle();
  expect(kept.textContent).toBe(outlet === Outlet ? "child" : "page");
});
