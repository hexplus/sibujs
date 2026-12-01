/**
 * accordion / tabs / datePicker do not leave subscriptions behind.
 *
 * Their list getters (`items`, `tabs`, `daysInMonth`) used to be deriveds,
 * which subscribe to their sources when created and keep those edges (and a
 * DevTools entry) until `dispose()` — which nothing called. They are plain
 * reactive getters now: a tracked reader subscribes to the sources itself and
 * the edge goes away with the reader.
 */
import { afterEach, describe, expect, it } from "vitest";
import { effect } from "../src/core/signals/effect";
import type { ReactiveSignal } from "../src/reactivity/signal";
import { getSubscriberCount } from "../src/reactivity/track-core";
import { accordion } from "../src/widgets/Accordion";
import { datePicker } from "../src/widgets/datePicker";
import { tabs } from "../src/widgets/Tabs";

const subscribers = (accessor: unknown): number =>
  getSubscriberCount((accessor as { __signal: ReactiveSignal }).__signal);

const g = globalThis as { __SIBU_DEVTOOLS_GLOBAL_HOOK__?: unknown };

afterEach(() => {
  delete g.__SIBU_DEVTOOLS_GLOBAL_HOOK__;
});

describe("widget list getters own no subscriptions", () => {
  it("creating the controllers registers no computed", () => {
    const events: string[] = [];
    g.__SIBU_DEVTOOLS_GLOBAL_HOOK__ = { emit: (event: string) => events.push(event) };

    accordion({ items: [{ id: "a", label: "A" }] });
    tabs({ tabs: [{ id: "a", label: "A" }] });
    datePicker();

    expect(events.filter((e) => e.startsWith("computed:"))).toEqual([]);
  });

  it("tabs: a reader's subscription ends with the reader", () => {
    const t = tabs({
      tabs: [
        { id: "a", label: "A" },
        { id: "b", label: "B" },
      ],
    });
    expect(subscribers(t.activeTab)).toBe(0);

    const seen: string[] = [];
    const stop = effect(() => {
      seen.push(t.tabs().find((tab) => tab.isActive)?.id ?? "");
    });
    t.setActiveTab("b");
    expect(seen).toEqual(["a", "b"]);

    stop();
    expect(subscribers(t.activeTab)).toBe(0);
  });

  it("tabs: bind + teardown leaves the source unsubscribed", () => {
    const t = tabs({ tabs: [{ id: "a", label: "A" }] });
    const tablist = document.createElement("div");
    const tab = document.createElement("button");
    tablist.appendChild(tab);
    const teardown = t.bind({ tablist, tabs: { a: tab } });
    teardown();
    expect(subscribers(t.activeTab)).toBe(0);
  });

  it("datePicker: a reader's subscription ends with the reader", () => {
    const dp = datePicker({ initialDate: new Date(2026, 0, 15) });
    expect(subscribers(dp.viewDate)).toBe(0);

    const months: number[] = [];
    const stop = effect(() => {
      months.push(
        dp
          .daysInMonth()
          .find((d) => d.isCurrentMonth)
          ?.date.getMonth() ?? -1,
      );
    });
    dp.nextMonth();
    expect(months).toEqual([0, 1]);

    stop();
    expect(subscribers(dp.viewDate)).toBe(0);
    expect(subscribers(dp.selectedDate)).toBe(0);
  });

  it("datePicker: bind + teardown leaves the sources unsubscribed", () => {
    const dp = datePicker({ initialDate: new Date(2026, 0, 15) });
    const grid = document.createElement("div");
    const teardown = dp.bind({ grid, cell: () => null });
    teardown();
    expect(subscribers(dp.viewDate)).toBe(0);
    expect(subscribers(dp.selectedDate)).toBe(0);
  });

  it("accordion: items() stays reactive for a tracked reader", () => {
    const acc = accordion({
      items: [
        { id: "a", label: "A" },
        { id: "b", label: "B" },
      ],
    });
    const open: string[][] = [];
    const stop = effect(() => {
      open.push(
        acc
          .items()
          .filter((i) => i.isExpanded)
          .map((i) => i.id),
      );
    });
    acc.toggle("b");
    expect(open).toEqual([[], ["b"]]);
    stop();
  });
});
