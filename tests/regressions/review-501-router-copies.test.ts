// Review of the 5.0.1 fixes: a page can hold two copies of the router (an app's
// and one bundled into a component library). An outlet of either copy must know
// which record the instance around it renders, whichever copy rendered that, and
// must follow the router the copies share, whichever copy creates or destroys it.
import { afterEach, describe, expect, it, vi } from "vitest";
import { when } from "../../src/core/rendering/directives";
import { dispose, registerDisposer } from "../../src/core/rendering/dispose";
import { div, span } from "../../src/core/rendering/html";
import { signal } from "../../src/core/signals/signal";
import * as one from "../../src/plugins/router";
import { getSubscriberCount } from "../../src/reactivity/track";

vi.resetModules();
const two = await import("../../src/plugins/router");

type Copy = Pick<typeof one, "Outlet" | "KeepAliveRoute" | "route">;
const A: Copy = one;
const B: Copy = two;
const settle = () => new Promise((r) => setTimeout(r, 30));

afterEach(async () => {
  for (const el of [...document.body.children]) dispose(el);
  one.destroyRouter();
  document.body.replaceChildren();
  await settle();
});

const LETTERS = "ABCDE";

/**
 * Mounts one nested record for each letter. `copies[i]` is the copy whose outlet
 * record `i` uses to show the next one.
 */
async function show(
  copies: Copy[],
  { wait = [] as number[], outlet = "Outlet" as "Outlet" | "KeepAliveRoute", top = one.Route } = {},
) {
  const built: string[] = [];
  const depth = copies.length + 1;
  const record = (i: number): one.RouteDef => {
    const letter = LETTERS[i];
    const build = () => {
      built.push(letter);
      // Stops a runaway outlet, so a failure is a failed assertion and not a hang.
      if (built.length > depth * 3) throw new Error("built too often");
      return div(i < copies.length ? [letter, copies[i][outlet]()] : letter);
    };
    const component = wait.includes(i)
      ? async () => {
          await new Promise((r) => setTimeout(r, 5));
          return build();
        }
      : build;
    const path = i === 0 ? "/a" : LETTERS[i].toLowerCase();
    return (i + 1 < depth
      ? { path, component, children: [record(i + 1)] }
      : { path, component }) as unknown as one.RouteDef;
  };
  const url = `/${[...LETTERS.slice(0, depth).toLowerCase()].join("/")}`;
  const router = one.createRouter([record(0)], { mode: "memory", url });
  document.body.append(div([top()]));
  await router.whenNavigated();
  // Async layouts wait one after the other, so the whole page may take a while. If
  // it never shows, the caller's assertion says what did.
  const complete = () => expect(document.body.textContent).toContain(LETTERS[depth - 1]);
  await vi.waitFor(complete, { timeout: 2000, interval: 5 }).catch(() => {});
  // Long enough for an outlet that would go on building.
  await settle();
  await settle();
  return { text: document.body.textContent, built: built.join("") };
}

it("really has two copies that share one router", () => {
  expect(two.Outlet).not.toBe(one.Outlet);
  one.createRouter([{ path: "/here", component: () => div() }], { mode: "memory", url: "/here" });
  expect(two.route().path).toBe(one.route().path);
});

describe("nested layouts across two copies of the router", () => {
  const cases: [string, Copy[], string][] = [
    ["one copy", [A, A], "ABC"],
    ["the other copy in the middle layout", [A, B], "ABC"],
    ["the other copy in the first layout", [B, A], "ABC"],
    ["four levels, alternating", [A, B, A], "ABCD"],
    ["four levels, alternating the other way", [B, A, B], "ABCD"],
    ["five levels", [A, B, B, A], "ABCDE"],
  ];
  for (const outlet of ["Outlet", "KeepAliveRoute"] as const) {
    it.each(cases)(`${outlet}: %s`, async (_name, copies, expected) => {
      expect(await show(copies, { outlet })).toEqual({ text: expected, built: expected });
    });

    it.each(cases)(`${outlet}, every layout async: %s`, async (_name, copies, expected) => {
      const wait = copies.map((_c, i) => i);
      expect(await show(copies, { outlet, wait })).toEqual({ text: expected, built: expected });
    });

    it.each(cases)(`${outlet}, one async layout: %s`, async (_name, copies, expected) => {
      expect(await show(copies, { outlet, wait: [1] })).toEqual({ text: expected, built: expected });
    });
  }

  it("works when the other copy renders the first record", async () => {
    expect(await show([A, B], { top: two.Route })).toEqual({ text: "ABC", built: "ABC" });
    for (const el of [...document.body.children]) dispose(el);
    document.body.replaceChildren();
    expect(await show([A, B, A], { top: two.Route, wait: [0, 2] })).toEqual({ text: "ABCD", built: "ABCD" });
  });
});

it("a page reads its own route through either copy while it is being replaced", async () => {
  const seen: string[] = [];
  const page = (name: string) => () => {
    const el = div(name);
    registerDisposer(el, () => seen.push(`${name}:${two.route().path}:${one.route().path}`));
    return el;
  };
  const router = one.createRouter(
    [
      { path: "/first", component: page("first") },
      { path: "/second", component: page("second") },
    ],
    { mode: "memory", url: "/first" },
  );
  document.body.append(div([one.Route()]));
  await router.whenNavigated();
  await settle();
  await router.navigate("/second");
  await settle();
  expect(seen).toEqual(["first:/first:/first"]);
});

it("an outlet waiting on one copy's build is released and retried by the other", async () => {
  let finish!: (el: HTMLElement) => void;
  const router = one.createRouter(
    [
      {
        path: "/a",
        component: () => new Promise<HTMLElement>((resolve) => void (finish = resolve)),
        children: [{ path: "b", component: () => div("B") }],
      },
    ],
    { mode: "memory", url: "/a/b" },
  );
  document.body.append(div([one.Route()]));
  await router.whenNavigated();
  await settle();
  // Built after the layout's `await`, by the other copy: it has no owner scope.
  const layout = div(["A", two.Outlet()]);
  await settle();
  expect(layout.textContent).toBe("A");
  finish(layout);
  await settle();
  expect(document.body.textContent).toBe("AB");
});

describe("the lifetime of the router two copies share", () => {
  // A page with a child, so a lone `Outlet()` has something to show as well.
  const routes = (name: string, text: () => string): one.RouteDef[] => [
    {
      path: `/${name}`,
      component: () => span(text),
      children: [{ path: "child", component: () => span(text) }],
    } as unknown as one.RouteDef,
  ];
  const create = (copy: typeof one, name: string, text = () => name) =>
    copy.createRouter(routes(name, text), { mode: "memory", url: `/${name}/child` });
  const outlets = ["Route", "Outlet", "KeepAliveRoute"] as const;
  const pairs = outlets.flatMap((outlet) => [
    [outlet, "the same copy", one, one] as const,
    [outlet, "the other copy", one, two] as const,
    [outlet, "the other copy, the other way", two, one] as const,
  ]);

  // `KeepAliveRoute()` cannot be made before the router.
  const early = pairs.filter(([outlet]) => outlet !== "KeepAliveRoute");
  it.each(early)("%s of %s renders once the router is created", async (outlet, _name, owner, user) => {
    const host = div([user[outlet]()]);
    document.body.append(host);
    await settle();
    expect(host.textContent).toBe("");
    await create(owner, "page").whenNavigated();
    await settle();
    expect(host.textContent).toBe("page");
  });

  it.each(pairs)("%s of %s follows a router that replaces the first", async (outlet, _name, owner, user) => {
    await create(owner, "first").whenNavigated();
    const host = div([user[outlet]()]);
    document.body.append(host);
    await settle();
    expect(host.textContent).toBe("first");
    const second = create(owner, "second");
    await second.whenNavigated();
    await settle();
    expect(host.textContent).toBe("second");
  });

  it.each(pairs)("%s of %s is released by destroyRouter()", async (outlet, _name, owner, user) => {
    const [value, setValue] = signal(0);
    const source = (value as unknown as { __signal: Parameters<typeof getSubscriberCount>[0] }).__signal;
    await create(owner, "page", () => String(value())).whenNavigated();
    const host = div([user[outlet]()]);
    document.body.append(host);
    await settle();
    expect(host.textContent).toBe("0");
    expect(getSubscriberCount(source)).toBe(1);
    owner.destroyRouter();
    expect(getSubscriberCount(source)).toBe(0);
    setValue(1);
    expect(host.textContent).toBe("");
  });

  it("releases the outlets of both copies, and those mounted later", async () => {
    for (let i = 0; i < 2; i++) {
      await create(one, "page").whenNavigated();
      const host = div([one.Route(), two.Route()]);
      document.body.append(host);
      await settle();
      expect(host.textContent).toBe("pagepage");
      two.destroyRouter();
      expect(host.textContent).toBe("");
    }
  });

  it.each(pairs)(
    "%s of %s has no outcome while the first navigation is pending",
    async (outlet, _name, owner, user) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      let answer!: one.NavigationNext;
      create(owner, "page");
      owner.beforeEach((_to, _from, next) => {
        answer = next;
      });
      const enter = vi.fn();
      const [on] = signal(true);
      const host = div([
        when(on, () => div([user[outlet]()]), { transition: { enter, appear: true, waitForContent: 2000 } }),
      ]);
      document.body.append(host);
      await settle();
      expect(enter).not.toHaveBeenCalled();
      answer(false);
      await settle();
      expect(enter).toHaveBeenCalledTimes(1);
      vi.restoreAllMocks();
    },
  );

  it("reads the transition options of either copy", () => {
    one.setRouteTransition({ enterClass: "in" });
    expect(two.getRouteTransition()).toEqual({ enterClass: "in" });
  });
});
