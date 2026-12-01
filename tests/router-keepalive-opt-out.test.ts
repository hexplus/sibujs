/**
 * `keepAlive: false` opts out of `KeepAliveRoute()` caching: on the router it
 * caches nothing (unless the outlet's own `include` names a route), and on a
 * route record it keeps that route out of the cache.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRouter, destroyRouter, KeepAliveRoute, navigate, type RouterOptions } from "../src/plugins/router";

const settle = async () => {
  for (let i = 0; i < 25; i++) await Promise.resolve();
};

let host: HTMLElement;
let created: string[];

const counted = (label: string) => () => {
  created.push(label);
  const el = document.createElement("div");
  el.textContent = label;
  return el;
};

async function roundTrip(): Promise<void> {
  for (const path of ["/a", "/b", "/a", "/b"]) {
    await navigate(path);
    await settle();
  }
}

beforeEach(() => {
  window.history.replaceState({}, "", "/");
  host = document.createElement("div");
  document.body.appendChild(host);
  created = [];
});

afterEach(() => {
  destroyRouter();
  host.remove();
});

describe("KeepAliveRoute keepAlive: false", () => {
  const routes = (aKeepAlive?: boolean) => [
    { path: "/", component: () => document.createElement("div") },
    { path: "/a", name: "a", component: counted("a"), ...(aKeepAlive === undefined ? {} : { keepAlive: aKeepAlive }) },
    { path: "/b", name: "b", component: counted("b") },
  ];

  it("router option keepAlive: false caches no route", async () => {
    createRouter(routes(), { keepAlive: false });
    host.appendChild(KeepAliveRoute());
    await settle();
    await roundTrip();
    expect(created).toEqual(["a", "b", "a", "b"]);
    expect(host.textContent).toBe("b");
  });

  it("an outlet include still names the routes to cache under keepAlive: false", async () => {
    createRouter(routes(), { keepAlive: false });
    host.appendChild(KeepAliveRoute({ include: ["a"] }));
    await settle();
    await roundTrip();
    expect(created).toEqual(["a", "b", "b"]);
  });

  it("a route with keepAlive: false is never cached", async () => {
    for (const opts of [{ keepAlive: true }, {}, { keepAlive: ["a", "b"] }] as RouterOptions[]) {
      created = [];
      window.history.replaceState({}, "", "/");
      createRouter(routes(false), opts);
      host.appendChild(KeepAliveRoute());
      await settle();
      await roundTrip();
      expect(created, JSON.stringify(opts)).toEqual(["a", "b", "a"]);
      destroyRouter();
      host.replaceChildren();
    }
  });

  it("keepAlive: true (and the default) still caches every route", async () => {
    createRouter(routes(), { keepAlive: true });
    host.appendChild(KeepAliveRoute());
    await settle();
    await roundTrip();
    expect(created).toEqual(["a", "b"]);
  });
});
