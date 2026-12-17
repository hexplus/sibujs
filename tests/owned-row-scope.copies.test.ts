/**
 * Two copies of the modules on one page (a module reset, a second bundle): a
 * row rendered by one copy of `each()` and a scope, `pendingContent()` and
 * `owned()` from the other still meet, through the shared registries.
 */
import { describe, expect, it, vi } from "vitest";

const wait = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe("a row's lifecycle across module copies", () => {
  it("a scope and registration from another copy end with the row", async () => {
    const first = {
      each: (await import("../src/core/rendering/each")).each,
      html: await import("../src/core/rendering/html"),
      mount: (await import("../src/core/rendering/mount")).mount,
      signal: (await import("../src/core/signals/signal")).signal,
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.resetModules();
    const second = {
      lifecycleScope: (await import("../src/core/signals/lifecycleScope")).lifecycleScope,
      pendingContent: (await import("../src/core/rendering/pendingContent")).pendingContent,
      owned: (await import("../src/core/signals/owned")).owned,
    };
    warn.mockRestore();

    const [rows, setRows] = first.signal(["a", "b"]);
    const settled = new Map<string, () => boolean>();
    const ends: string[] = [];
    const el = document.createElement("div");
    document.body.appendChild(el);
    const { unmount } = first.mount(
      () =>
        first.html.ul(
          first.each(
            rows,
            (k) => {
              const id = k.peek();
              const scope = second.lifecycleScope();
              const pending = second.pendingContent(scope);
              settled.set(id, () => pending.settled);
              second.owned(() => ends.push(id));
              return first.html.li(id);
            },
            { key: (k) => k },
          ),
        ),
      el,
    );
    await wait();
    setRows(["b"]);
    expect(settled.get("a")?.()).toBe(true);
    expect(settled.get("b")?.()).toBe(false);
    expect(ends).toEqual(["a"]);
    unmount();
    el.remove();
    expect(settled.get("b")?.()).toBe(true);
    expect(ends).toEqual(["a", "b"]);
  });
});
