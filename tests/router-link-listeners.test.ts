/**
 * `RouterLink` forwards the `on` listeners and `onElement` of the tag
 * factories to its anchor. A user click listener runs before the router's own
 * click handling, and cancelling the click there keeps the router from
 * navigating. `on*` attribute props (`onclick: "..."`) stay refused.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createRouter, destroyRouter, RouterLink, route, routerReady } from "../src/plugins/router";

const page = () => () => document.createElement("div");
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

async function setup(): Promise<void> {
  createRouter(
    ["/", "/a"].map((path) => ({ path, component: page() })),
    { mode: "memory", url: "/" },
  );
  await routerReady();
}

const click = (el: Element) =>
  el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));

afterEach(() => {
  destroyRouter();
});

describe("RouterLink on / onElement", () => {
  it("attaches on listeners to the anchor", async () => {
    await setup();
    const seen: string[] = [];
    const link = RouterLink({
      to: "/a",
      on: { pointerenter: () => seen.push("enter"), focus: () => seen.push("focus") },
    });
    link.dispatchEvent(new Event("pointerenter"));
    link.dispatchEvent(new Event("focus"));
    expect(seen).toEqual(["enter", "focus"]);
  });

  it("runs a user click listener and still navigates", async () => {
    await setup();
    const seen: string[] = [];
    const link = RouterLink({ to: "/a", on: { click: () => seen.push(route().path) } });
    document.body.appendChild(link);
    click(link);
    await settle();
    expect(seen).toEqual(["/"]);
    expect(route().path).toBe("/a");
    link.remove();
  });

  it("does not navigate when the user click listener prevents the default", async () => {
    await setup();
    const link = RouterLink({ to: "/a", on: { click: (e: MouseEvent) => e.preventDefault() } });
    document.body.appendChild(link);
    click(link);
    await settle();
    expect(route().path).toBe("/");
    link.remove();
  });

  it("calls onElement with the anchor", async () => {
    await setup();
    let received: Element | null = null;
    const link = RouterLink({ to: "/a", onElement: (el: Element) => (received = el) });
    expect(received).toBe(link);
  });

  it("still refuses on* attribute props", async () => {
    await setup();
    const link = RouterLink({ to: "/a", onclick: "alert(1)", ONMOUSEOVER: "alert(2)" });
    expect(link.hasAttribute("onclick")).toBe(false);
    expect(link.hasAttribute("onmouseover")).toBe(false);
  });
});
