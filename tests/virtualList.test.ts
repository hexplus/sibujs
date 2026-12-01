import { describe, expect, it } from "vitest";
import { dispose, registerDisposer } from "../src/core/rendering/dispose";
import { signal } from "../src/core/signals/signal";
import { getSubscriberCount } from "../src/devtools/introspect";
import { VirtualList } from "../src/performance/virtualList";

describe("VirtualList", () => {
  it("should create a scrollable container", () => {
    const items = Array.from({ length: 100 }, (_, i) => `Item ${i}`);

    const el = VirtualList({
      items: () => items,
      itemHeight: 30,
      containerHeight: 300,
      renderItem: (item) => {
        const div = document.createElement("div");
        div.textContent = item;
        return div;
      },
    });

    expect(el.style.overflow).toBe("auto");
    expect(el.style.height).toBe("300px");
  });

  it("should apply custom class", () => {
    const el = VirtualList({
      items: () => ["a", "b"],
      itemHeight: 30,
      containerHeight: 300,
      class: "my-list",
      renderItem: (item) => {
        const div = document.createElement("div");
        div.textContent = item;
        return div;
      },
    });

    expect(el.className).toBe("my-list");
  });
});

describe("VirtualList scrolling", () => {
  /**
   * A 1,000-row list of 20 px rows in a 400 px container (26 rows with the
   * default overscan), counting renders and item disposals.
   */
  function countingList(items: () => number[] = () => Array.from({ length: 1000 }, (_, i) => i)) {
    const counts = { renders: 0, cleanups: 0 };
    const list = VirtualList({
      items,
      itemHeight: 20,
      containerHeight: 400,
      renderItem: (item) => {
        counts.renders++;
        const row = document.createElement("div");
        row.textContent = String(item);
        registerDisposer(row, () => {
          counts.cleanups++;
        });
        return row;
      },
    });
    let offset = 0;
    // jsdom does no layout, so the offset the scroll handler reads is stubbed.
    Object.defineProperty(list, "scrollTop", { configurable: true, get: () => offset });
    const scrollTo = (top: number) => {
      offset = top;
      list.dispatchEvent(new Event("scroll"));
    };
    const shown = () => Array.from(list.firstElementChild!.firstElementChild!.children, (row) => row.textContent);
    return { list, counts, scrollTo, shown };
  }

  it("does not rebuild the window for scrolls within the same row", () => {
    const { counts, scrollTo, shown } = countingList();
    scrollTo(200);
    const before = { ...counts };
    const rows = shown();

    for (let px = 201; px <= 210; px++) scrollTo(px);

    expect(counts).toEqual(before);
    expect(shown()).toEqual(rows);
  });

  it("rebuilds the window once the first visible row changes", () => {
    const { list, counts, scrollTo, shown } = countingList();
    scrollTo(200);
    const before = { ...counts };

    scrollTo(220);

    expect(counts.renders - before.renders).toBe(26);
    expect(counts.cleanups - before.cleanups).toBe(26);
    expect(shown()[0]).toBe("8");
    expect((list.firstElementChild!.firstElementChild as HTMLElement).style.top).toBe("160px");
  });

  it("does not rebuild the window for scrolls inside the leading overscan", () => {
    const { counts, scrollTo } = countingList();
    const before = { ...counts };

    // Rows 0-2 fit in the overscan, so the window still starts at row 0.
    for (const px of [1, 20, 59]) scrollTo(px);

    expect(counts).toEqual(before);
  });

  it("recomputes the window from the scroll offset when a getter-backed itemHeight changes", () => {
    const [rowHeight, setRowHeight] = signal(20);
    const counts = { renders: 0 };
    const list = VirtualList({
      items: () => Array.from({ length: 1000 }, (_, i) => i),
      get itemHeight() {
        return rowHeight();
      },
      containerHeight: 400,
      renderItem: (item) => {
        counts.renders++;
        const row = document.createElement("div");
        row.textContent = String(item);
        return row;
      },
    });
    let offset = 0;
    Object.defineProperty(list, "scrollTop", { configurable: true, get: () => offset });
    const content = list.firstElementChild!.firstElementChild as HTMLElement;
    offset = 10_000;
    list.dispatchEvent(new Event("scroll"));
    expect(content.firstElementChild!.textContent).toBe("497");
    const before = counts.renders;

    setRowHeight(40);

    // Row 250 is at the offset now: the window starts 3 rows of overscan above
    // it, once, with ceil(400 / 40) + 6 rows. The index cached at 20 px (497)
    // would put the window far below the viewport.
    expect(content.firstElementChild!.textContent).toBe("247");
    expect(content.style.top).toBe("9880px");
    expect(counts.renders - before).toBe(16);

    // Sub-row scrolls at the new height still render nothing.
    for (let px = 10_001; px <= 10_010; px++) {
      offset = px;
      list.dispatchEvent(new Event("scroll"));
    }
    expect(counts.renders - before).toBe(16);

    // Disposing the list releases its subscription to the height.
    dispose(list);
    setRowHeight(20);
    expect(counts.renders - before).toBe(16);
  });

  describe("when construction throws", () => {
    const reads = { count: 0 };

    function failingList(rowHeight: () => number, fail: "renderItem" | "getter") {
      return () =>
        VirtualList({
          items: () => [1, 2, 3],
          get itemHeight() {
            return rowHeight();
          },
          get containerHeight() {
            // Read first while the container is built, then by the first
            // render: only the render-time read fails.
            if (fail === "getter" && (reads.count += 1) > 1) throw new Error("getter failed");
            return 400;
          },
          renderItem: () => {
            if (fail === "renderItem") throw new Error("render failed");
            return document.createElement("div");
          },
        });
    }

    it.each(["renderItem", "getter"] as const)("releases its subscription to a reactive itemHeight (%s)", (fail) => {
      const [rowHeight] = signal(20);
      for (let attempt = 0; attempt < 3; attempt++) {
        reads.count = 0;
        expect(failingList(rowHeight, fail)).toThrow(fail === "renderItem" ? "render failed" : "getter failed");
      }
      expect(getSubscriberCount(rowHeight)).toBe(0);
    });

    it("keeps the subscription of a list that was built", () => {
      const [rowHeight] = signal(20);
      const list = VirtualList({
        items: () => [1, 2, 3],
        get itemHeight() {
          return rowHeight();
        },
        containerHeight: 400,
        renderItem: () => document.createElement("div"),
      });
      expect(getSubscriberCount(rowHeight)).toBeGreaterThan(0);
      dispose(list);
      expect(getSubscriberCount(rowHeight)).toBe(0);
    });
  });

  it("still rebuilds the window when items() changes without scrolling", () => {
    const [items, setItems] = signal(Array.from({ length: 1000 }, (_, i) => i));
    const { counts, shown } = countingList(items);
    const before = { ...counts };

    setItems(Array.from({ length: 1000 }, (_, i) => i * 2));

    expect(counts.renders - before.renders).toBe(26);
    expect(shown()[1]).toBe("2");
  });
});
