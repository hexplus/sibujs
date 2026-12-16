// Downstream feedback (two production apps on router, query, i18n, vitest +
// happy-dom): query disposal and `dataUpdatedAt`, an extra abort signal for the
// data primitives, `RouterLink`'s `aria-current` and getter attributes,
// `persisted({ persistInitial: false })`, and implicit roles / normalized text
// in the testing queries.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispose } from "../../src/core/rendering/dispose";
import {
  b,
  button,
  div,
  h1,
  h2,
  img,
  input,
  label,
  li,
  nav,
  output,
  p,
  select,
  span,
  ul,
} from "../../src/core/rendering/html";
import { signal } from "../../src/core/signals/signal";
import { infiniteQuery } from "../../src/data/infiniteQuery";
import { __resetQueryCache, invalidateQueries, query, setQueryData } from "../../src/data/query";
import { resource } from "../../src/data/resource";
import { persisted } from "../../src/patterns/persist";
import { hydrateAdopt } from "../../src/platform/hydrateAdopt";
import { renderToStringAsync } from "../../src/platform/ssrAsync";
import { createRouter, destroyRouter, navigate, RouterLink } from "../../src/plugins/router";
import { queryAllByRole, queryByRole, queryByText, render, unmountAll } from "../../src/testing";
import { __resetTransfer } from "../../src/utils/transfer";

const tick = () => new Promise((r) => setTimeout(r, 0));

/**
 * A fetcher whose requests the test settles, recording each request's signal.
 * It rejects with an AbortError when its signal aborts, as `fetch()` does.
 */
function controlled<T>() {
  const calls: { signal: AbortSignal; resolve: (v: T) => void; reject: (e: unknown) => void }[] = [];
  const fetcher = vi.fn(
    ({ signal }: { signal: AbortSignal }) =>
      new Promise<T>((resolve, reject) => {
        calls.push({ signal, resolve, reject });
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      }),
  );
  return { calls, fetcher };
}

afterEach(() => {
  __resetQueryCache();
  __resetTransfer();
  delete (window as unknown as Record<string, unknown>).__SIBU_TRANSFER__;
  vi.restoreAllMocks();
});

// ─── 1. query().dispose() aborts its request when it is the last observer ──

describe("query().dispose() cancels the request of the key's last observer", () => {
  it("aborts the in-flight request when the only observer is disposed", async () => {
    const { calls, fetcher } = controlled<number>();
    const q = query("solo", fetcher);
    expect(calls).toHaveLength(1);
    q.dispose();
    // A microtask later, so an observer created right after can still join.
    await Promise.resolve();
    expect(calls[0].signal.aborted).toBe(true);
  });

  it("keeps the request while another observer of the key remains", async () => {
    const { calls, fetcher } = controlled<number>();
    const a = query("shared", fetcher);
    const other = query("shared", fetcher);
    expect(calls).toHaveLength(1);
    a.dispose();
    expect(calls[0].signal.aborted).toBe(false);
    calls[0].resolve(7);
    await tick();
    expect(other.data()).toBe(7);
    other.dispose();
  });

  it("aborts once the remaining observer leaves too", async () => {
    const { calls, fetcher } = controlled<number>();
    const a = query("pair", fetcher);
    const c = query("pair", fetcher);
    a.dispose();
    await Promise.resolve();
    expect(calls[0].signal.aborted).toBe(false);
    c.dispose();
    await Promise.resolve();
    expect(calls[0].signal.aborted).toBe(true);
  });

  it("discards the result of a fetcher that ignores the signal", async () => {
    let resolve!: (v: number) => void;
    const q = query("ignores", () => new Promise<number>((r) => (resolve = r)));
    q.dispose();
    resolve(1);
    await tick();
    const later = query("ignores", () => new Promise<number>(() => {}), { staleTime: 60_000 });
    expect(later.data()).toBeUndefined();
    later.dispose();
  });

  it("an observer remounting in the same task joins the request instead of cancelling it", async () => {
    const { calls, fetcher } = controlled<number>();
    const first = query("rejoin", fetcher);
    first.dispose();
    const second = query("rejoin", fetcher);
    await Promise.resolve();
    expect(calls).toHaveLength(1);
    expect(calls[0].signal.aborted).toBe(false);
    calls[0].resolve(4);
    await tick();
    expect(second.data()).toBe(4);
    second.dispose();
  });

  it("an observer coming after the abort starts a request of its own", async () => {
    const { calls, fetcher } = controlled<number>();
    const first = query("remount", fetcher);
    first.dispose();
    await Promise.resolve();
    expect(calls[0].signal.aborted).toBe(true);
    const second = query("remount", fetcher);
    expect(calls).toHaveLength(2);
    expect(calls[1].signal.aborted).toBe(false);
    calls[1].resolve(3);
    await tick();
    expect(second.data()).toBe(3);
    expect(second.fetching()).toBe(false);
    second.dispose();
  });

  it("does not abort when the request already settled, and keeps the data cached", async () => {
    const { calls, fetcher } = controlled<number>();
    const q = query("settled", fetcher);
    calls[0].resolve(5);
    await tick();
    q.dispose();
    const again = query("settled", fetcher, { staleTime: 60_000 });
    expect(again.data()).toBe(5);
    expect(calls).toHaveLength(1);
    again.dispose();
  });

  it("a key change still leaves the previous key's request running (cache warm-up)", async () => {
    const { calls, fetcher } = controlled<number>();
    const [key, setKey] = signal("k1");
    const q = query(key, fetcher);
    setKey("k2");
    await Promise.resolve();
    expect(calls[0].signal.aborted).toBe(false);
    q.dispose();
    await Promise.resolve();
    expect(calls[1].signal.aborted).toBe(true);
  });
});

// ─── 4. dataUpdatedAt ────────────────────────────────────────────────────

describe("query().dataUpdatedAt()", () => {
  it("is 0 before any data, then the time of the write, and follows setQueryData", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(1_000);
      const { calls, fetcher } = controlled<number>();
      const q = query("updated", fetcher);
      expect(q.dataUpdatedAt()).toBe(0);
      vi.setSystemTime(2_000);
      calls[0].resolve(1);
      await tick();
      expect(q.dataUpdatedAt()).toBe(2_000);
      vi.setSystemTime(3_000);
      setQueryData("updated", 2);
      expect(q.dataUpdatedAt()).toBe(3_000);
      q.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("is unchanged by a failed fetch", async () => {
    const q = query("fails", () => Promise.resolve(1));
    await tick();
    const before = q.dataUpdatedAt();
    expect(before).toBeGreaterThan(0);
    q.dispose();
    const again = query("fails", () => Promise.reject(new Error("down")), { retry: { maxRetries: 0 } });
    await again.refetch();
    expect(again.error()?.message).toBe("down");
    expect(again.dataUpdatedAt()).toBe(before);
    again.dispose();
  });

  it("is unchanged by invalidateQueries(), during the refetch and after it fails", async () => {
    let fail = false;
    let rejectNow!: (e: Error) => void;
    const q = query(
      "invalidated",
      () => (fail ? new Promise<number>((_, rej) => (rejectNow = rej)) : Promise.resolve(1)),
      { retry: { maxRetries: 0 } },
    );
    await tick();
    const before = q.dataUpdatedAt();
    expect(before).toBeGreaterThan(0);
    fail = true;
    invalidateQueries("invalidated");
    expect(q.fetching()).toBe(true);
    expect(q.isStale()).toBe(true);
    expect(q.dataUpdatedAt()).toBe(before);
    rejectNow(new Error("down"));
    await tick();
    expect(q.error()?.message).toBe("down");
    expect(q.data()).toBe(1);
    expect(q.dataUpdatedAt()).toBe(before);
    q.dispose();
  });

  it("covers this observer's own initialData while another observer's fetch runs", () => {
    const { fetcher } = controlled<number>();
    const a = query("shared-initial", fetcher);
    const b = query("shared-initial", fetcher, { initialData: 9 });
    expect(b.data()).toBe(9);
    expect(b.dataUpdatedAt()).toBeGreaterThan(0);
    expect(a.dataUpdatedAt()).toBe(0);
    a.dispose();
    b.dispose();
  });

  it("is the server's fetch time for transferred data, on the server and after the takeover", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let serverTime = 0;
    try {
      vi.setSystemTime(50_000);
      const server = await renderToStringAsync(() => {
        const q = query("/api/clock", () => Promise.resolve("v"), { staleTime: 60_000 });
        return p(() => `${q.data() ?? ""}@${q.dataUpdatedAt()}`);
      });
      serverTime = 50_000;
      expect(server.html).toContain(`v@${serverTime}`);
      expect(server.stateData).toMatchObject({ q: { "/api/clock": { d: "v", t: serverTime } } });
      (window as unknown as Record<string, unknown>).__SIBU_TRANSFER__ = server.stateData;
      __resetTransfer();
      vi.setSystemTime(80_000);
      const fetcher = vi.fn(() => Promise.resolve("client"));
      const q = query("/api/clock", fetcher, { staleTime: 60_000 });
      expect(q.data()).toBe("v");
      expect(q.dataUpdatedAt()).toBe(serverTime);
      expect(fetcher).not.toHaveBeenCalled();
      q.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ─── 7. an extra AbortSignal for query(), infiniteQuery() and resource() ──

describe("the `signal` option links an extra cancellation signal", () => {
  it("query(): aborting it cancels the request without an error", async () => {
    const extra = new AbortController();
    const { calls, fetcher } = controlled<number>();
    const onError = vi.fn();
    const q = query("linked", fetcher, { signal: extra.signal, onError });
    expect(q.fetching()).toBe(true);
    extra.abort();
    expect(calls[0].signal.aborted).toBe(true);
    await tick();
    expect(q.fetching()).toBe(false);
    expect(q.error()).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
    q.dispose();
  });

  it("query(): removes its listener when the request settles", async () => {
    const extra = new AbortController();
    const remove = vi.spyOn(extra.signal, "removeEventListener");
    const q = query("unlinked", () => Promise.resolve(1), { signal: extra.signal });
    await tick();
    expect(q.data()).toBe(1);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    q.dispose();
  });

  it("query(): an already-aborted signal cancels each request as it starts", async () => {
    const fetcher = vi.fn(() => Promise.resolve(1));
    const q = query("pre-aborted", fetcher, { signal: AbortSignal.abort() });
    await tick();
    expect(fetcher).not.toHaveBeenCalled();
    expect(q.fetching()).toBe(false);
    expect(q.data()).toBeUndefined();
    q.dispose();
  });

  it("infiniteQuery(): aborting it cancels the page request and brings the flags down", async () => {
    const extra = new AbortController();
    const { calls, fetcher } = controlled<number[]>();
    const q = infiniteQuery("pages", fetcher, { getNextPageParam: () => undefined, signal: extra.signal });
    expect(q.fetching()).toBe(true);
    extra.abort();
    expect(calls[0].signal.aborted).toBe(true);
    await tick();
    expect(q.fetching()).toBe(false);
    expect(q.error()).toBeUndefined();
    q.dispose();
  });

  it("resource(): aborting it cancels as abort() does, and a late result is discarded", async () => {
    const extra = new AbortController();
    let resolve!: (v: number) => void;
    let seen: AbortSignal | undefined;
    const onSettled = vi.fn();
    const r = resource(
      ({ signal }) => {
        seen = signal;
        return new Promise<number>((res) => (resolve = res));
      },
      { signal: extra.signal, onSettled },
    );
    expect(r.loading()).toBe(true);
    extra.abort();
    expect(seen?.aborted).toBe(true);
    expect(r.loading()).toBe(false);
    expect(onSettled).toHaveBeenCalledTimes(1);
    resolve(1);
    await tick();
    expect(r.data()).toBeUndefined();
    r.dispose();
  });

  it("resource(): an already-aborted signal does not fail while the resource is created", () => {
    const r = resource(() => Promise.resolve(1), { signal: AbortSignal.abort() });
    expect(r.loading()).toBe(false);
    r.dispose();
  });

  it("resource(): an already-aborted signal starts nothing, so an onSettled that refetches cannot loop", async () => {
    const fetcher = vi.fn(() => Promise.resolve(1));
    const onStart = vi.fn();
    let settled = 0;
    const r = resource(fetcher, {
      signal: AbortSignal.abort(),
      onStart,
      onSettled: () => {
        if (++settled < 1000) void r.refetch();
      },
    });
    await r.refetch();
    expect(fetcher).not.toHaveBeenCalled();
    expect(onStart).not.toHaveBeenCalled();
    expect(settled).toBe(0);
    expect(r.loading()).toBe(false);
    r.dispose();
  });

  it("resource(): the fetcher's signal carries the extra signal's reason, as for query()", async () => {
    const extra = new AbortController();
    let seen: AbortSignal | undefined;
    const r = resource(
      ({ signal }) => {
        seen = signal;
        return new Promise<number>(() => {});
      },
      { signal: extra.signal },
    );
    const reason = new Error("signed out");
    extra.abort(reason);
    expect(seen?.reason).toBe(reason);
    r.dispose();
  });

  it("resource(): abort() still aborts with the default AbortError", () => {
    let seen: AbortSignal | undefined;
    const r = resource(({ signal }) => {
      seen = signal;
      return new Promise<number>(() => {});
    });
    (r.abort as (x?: unknown) => void)("ignored");
    expect((seen?.reason as DOMException | undefined)?.name).toBe("AbortError");
    r.dispose();
  });
});

// ─── 5. RouterLink: aria-current and getter attributes ──────────────────

describe("RouterLink: aria-current and reactive attributes", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/");
    createRouter(
      [
        { path: "/", component: () => div() },
        { path: "/docs", component: () => div() },
        { path: "/docs/api", component: () => div() },
      ],
      { mode: "history" },
    );
  });
  afterEach(() => destroyRouter());

  it('sets aria-current="page" only while exact-active, and removes it after', async () => {
    const docs = RouterLink({ to: "/docs" }, "Docs");
    const api = RouterLink({ to: "/docs/api" }, "API");
    expect(docs.hasAttribute("aria-current")).toBe(false);
    await navigate("/docs");
    expect(docs.getAttribute("aria-current")).toBe("page");
    expect(api.hasAttribute("aria-current")).toBe(false);
    await navigate("/docs/api");
    // Active (an ancestor) is not the current page.
    expect(docs.classList.contains("router-link-active")).toBe(true);
    expect(docs.hasAttribute("aria-current")).toBe(false);
    expect(api.getAttribute("aria-current")).toBe("page");
    dispose(docs);
    dispose(api);
  });

  it("writes no empty class attribute on a link without classes", async () => {
    const link = RouterLink({ to: "/docs" }, "Docs");
    expect(link.hasAttribute("class")).toBe(false);
    await navigate("/docs");
    expect(link.className).toBe("router-link-active router-link-exact-active");
    await navigate("/");
    expect(link.hasAttribute("class")).toBe(false);
    dispose(link);
  });

  it("leaves aria-current to the caller when the prop is given", async () => {
    const link = RouterLink({ to: "/docs", "aria-current": "step" }, "Docs");
    await navigate("/docs");
    expect(link.getAttribute("aria-current")).toBe("step");
    await navigate("/");
    expect(link.getAttribute("aria-current")).toBe("step");
    dispose(link);
  });

  it("binds getter attributes reactively, as a tag factory does", () => {
    const [title, setTitle] = signal("Open docs");
    const [section, setSection] = signal("a");
    const link = RouterLink({ to: "/docs", title, "data-section": section }, "Docs");
    expect(link.getAttribute("title")).toBe("Open docs");
    expect(link.getAttribute("data-section")).toBe("a");
    setTitle("Abrir docs");
    setSection("b");
    expect(link.getAttribute("title")).toBe("Abrir docs");
    expect(link.getAttribute("data-section")).toBe("b");
    dispose(link);
    setTitle("after dispose");
    expect(link.getAttribute("title")).toBe("Abrir docs");
  });

  it("still refuses a getter for href or an on* attribute", () => {
    const link = RouterLink({ to: "/docs", HREF: () => "javascript:alert(1)", onclick: () => "x" }, "Docs");
    expect(link.getAttribute("href")).toBe("/docs");
    expect(link.hasAttribute("onclick")).toBe(false);
    dispose(link);
  });
});

describe("RouterLink: server render and adopting hydration", () => {
  afterEach(() => destroyRouter());

  const app = () =>
    nav([RouterLink({ to: "/docs", title: () => "Docs page" }, "Docs"), RouterLink({ to: "/" }, "Home")]);

  it("renders the classes and aria-current on the server, and the client takes the <a> over", async () => {
    const routes = [
      { path: "/", component: () => div() },
      { path: "/docs", component: () => div() },
    ];
    createRouter(routes, { mode: "memory", url: "/docs" });
    const server = await renderToStringAsync(app, { hydration: "adopt" });
    destroyRouter();
    expect(server.html).toContain('aria-current="page"');
    expect(server.html).toContain("router-link-exact-active");
    expect(server.html).toContain('title="Docs page"');
    expect(server.html).not.toContain('class=""');

    const host = document.createElement("div");
    document.body.append(host);
    host.innerHTML = server.html;
    const serverLinks = Array.from(host.querySelectorAll("a"));
    window.history.replaceState({}, "", "/docs");
    createRouter(routes, { mode: "history" });
    const mismatches: unknown[] = [];
    await hydrateAdopt(app, host, { onMismatch: (m) => void mismatches.push(m) });
    const links = Array.from(host.querySelectorAll("a"));
    expect(mismatches).toEqual([]);
    expect(links).toHaveLength(2);
    expect(links[0]).toBe(serverLinks[0]);
    expect(links[1]).toBe(serverLinks[1]);
    expect(links[0].getAttribute("aria-current")).toBe("page");
    expect(links[1].hasAttribute("aria-current")).toBe(false);
    expect(links[0].textContent).toBe("Docs");

    await navigate("/");
    expect(links[0].hasAttribute("aria-current")).toBe(false);
    expect(links[1].getAttribute("aria-current")).toBe("page");
    dispose(host);
    host.remove();
  });
});

// ─── 6. persisted({ persistInitial: false }) ────────────────────────────

describe("persisted(): persistInitial", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("writes the initial value at once by default (unchanged)", () => {
    const [, set] = persisted("theme-default", "system");
    expect(localStorage.getItem("theme-default")).toBe('"system"');
    set.dispose();
  });

  it("false: writes nothing until the first set", () => {
    const [theme, setTheme] = persisted("theme-lazy", "system", { persistInitial: false });
    expect(theme()).toBe("system");
    expect(localStorage.getItem("theme-lazy")).toBeNull();
    setTheme("dark");
    expect(localStorage.getItem("theme-lazy")).toBe('"dark"');
    setTheme("light");
    expect(localStorage.getItem("theme-lazy")).toBe('"light"');
    setTheme.dispose();
  });

  it("false: a first set of the value it already has is still the user's choice", () => {
    const [, setTheme] = persisted("theme-same", "system", { persistInitial: false });
    setTheme("system");
    expect(localStorage.getItem("theme-same")).toBe('"system"');
    setTheme.dispose();
  });

  it("false: a stored value is restored and kept in sync as usual", () => {
    localStorage.setItem("theme-stored", '"dark"');
    const [theme, setTheme] = persisted("theme-stored", "system", { persistInitial: false });
    expect(theme()).toBe("dark");
    setTheme("light");
    expect(localStorage.getItem("theme-stored")).toBe('"light"');
    setTheme.dispose();
  });

  it("false: a stored value that fails validate or cannot be parsed counts as nothing stored", () => {
    const valid = (v: unknown) => v === "light" || v === "dark" || v === "system";
    localStorage.setItem("theme-junk", '"blue"');
    const [theme, setTheme] = persisted("theme-junk", "system", { persistInitial: false, validate: valid });
    expect(theme()).toBe("system");
    expect(localStorage.getItem("theme-junk")).toBe('"blue"');
    setTheme("dark");
    expect(localStorage.getItem("theme-junk")).toBe('"dark"');
    setTheme.dispose();

    localStorage.setItem("theme-corrupt", "{not json");
    const [, setOther] = persisted("theme-corrupt", "system", { persistInitial: false });
    expect(localStorage.getItem("theme-corrupt")).toBe("{not json");
    setOther.dispose();
  });

  it("false: a set after dispose() writes nothing", () => {
    const [, setTheme] = persisted("theme-disposed", "system", { persistInitial: false });
    setTheme.dispose();
    setTheme("dark");
    expect(localStorage.getItem("theme-disposed")).toBeNull();
  });
});

// ─── 8. testing: implicit roles, accessible names, own text ─────────────

describe("sibujs/testing: getByRole implicit roles and names", () => {
  afterEach(() => unmountAll());

  it("matches native elements by their implicit role", () => {
    const { getByRole, container } = render(() =>
      div([
        nav([ul([li("One")])]),
        h1("Title"),
        h2("Sub"),
        button("Save"),
        input({ type: "checkbox" }),
        input({ type: "radio" }),
        input({}),
        select([]),
        img({ alt: "Logo", src: "/logo.png" }),
        img({ alt: "", src: "/spacer.png" }),
        output("3 results"),
        p(["See ", b("docs")]),
      ]),
    );
    expect(getByRole("navigation")?.tagName).toBe("NAV");
    expect(getByRole("list")?.tagName).toBe("UL");
    expect(getByRole("listitem")?.textContent).toBe("One");
    expect(getByRole("button")?.textContent).toBe("Save");
    expect(getByRole("checkbox")?.getAttribute("type")).toBe("checkbox");
    expect(getByRole("radio")?.getAttribute("type")).toBe("radio");
    expect(getByRole("textbox")?.tagName).toBe("INPUT");
    expect(getByRole("combobox")?.tagName).toBe("SELECT");
    expect(getByRole("status")?.tagName).toBe("OUTPUT");
    expect(queryAllByRole(container, "img")).toHaveLength(1);
    expect(getByRole("heading", { level: 2 })?.textContent).toBe("Sub");
    expect(getByRole("heading", { name: "Title" })?.tagName).toBe("H1");
  });

  it("filters by accessible name: aria-label, label, content, alt, RegExp", () => {
    const { getByRole } = render(() =>
      div([
        button({ "aria-label": "Close dialog" }, "×"),
        button("Save draft"),
        label({ for: "email" }, "Email"),
        input({ id: "email", type: "email" }),
        label(["Name ", input({ type: "text" })]),
        img({ alt: "Company logo", src: "/l.png" }),
      ]),
    );
    expect(getByRole("button", { name: "Close dialog" })?.textContent).toBe("×");
    expect(getByRole("button", { name: /draft/ })?.textContent).toBe("Save draft");
    expect(getByRole("textbox", { name: "Email" })?.id).toBe("email");
    expect(getByRole("textbox", { name: "Name" })?.getAttribute("type")).toBe("text");
    expect(getByRole("img", { name: "Company logo" })).not.toBeNull();
    expect(getByRole("button", { name: "Missing" })).toBeNull();
  });

  it("an explicit role wins, and an exact role attribute keeps its earlier priority", () => {
    const { getByRole } = render(() =>
      div([button("native"), div({ role: "button" }, "custom"), button({ role: "tab" }, "tab")]),
    );
    expect(getByRole("button")?.textContent).toBe("custom");
    expect(getByRole("tab")?.textContent).toBe("tab");
    expect(getByRole("alert")).toBeNull();
  });
});

describe("sibujs/testing: getByText matches an element's own text", () => {
  afterEach(() => unmountAll());

  it("finds text split over several text nodes (a reactive child)", () => {
    const [n] = signal(3);
    const { getByText } = render(() => div([p(["Count: ", () => String(n())])]));
    expect(getByText("Count: 3")?.tagName).toBe("P");
  });

  it("finds text next to an element child, with whitespace normalized", () => {
    const { getByText } = render(() => div([button([span({ class: "icon" }), "  Save   changes "])]));
    expect(getByText("Save changes")?.tagName).toBe("BUTTON");
  });

  it("keeps the earlier result where there was one", () => {
    const { getByText } = render(() => div([p(["Total ", span("Total: 5")])]));
    expect(getByText("Total")?.tagName).toBe("SPAN");
  });

  it("exact: true matches the whole normalized own text only", () => {
    const { container } = render(() => div([p("Save"), p("Save all")]));
    expect(queryByText(container, "Save all", { exact: true })?.textContent).toBe("Save all");
    expect(queryByText(container, "Sav", { exact: true })).toBeNull();
    expect(queryByText(container, "Sav")?.textContent).toBe("Save");
  });

  it("queryByRole stays scoped to descendants of the container", () => {
    const root = div({ role: "dialog" }, [div({ role: "dialog" }, "inner")]);
    expect(queryByRole(root, "dialog")?.textContent).toBe("inner");
  });
});
