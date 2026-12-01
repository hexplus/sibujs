import { afterEach, describe, expect, it, vi } from "vitest";
import { dispose } from "../src/core/rendering/dispose";
import { stream } from "../src/data/stream";
import { persisted } from "../src/patterns/persist";
import { Head } from "../src/platform/head";

// Regression coverage for the audit's accessibility (E), SSR-guard (C), and
// leak/disposer (B) themes — the mechanical fixes that lacked dedicated tests.

// ── E5 — widget bind() is reversible ────────────────────────────────────────

// ── E6 — combobox option click doesn't race the blur-close ──────────────────

// ── E1 — datePicker grid has an accessible name (and E5 restore) ────────────

// ── C4 — stream degrades instead of throwing where EventSource is absent ────
describe("stream — SSR / unsupported-runtime guard (C4)", () => {
  it("stays 'closed' instead of throwing when EventSource is unavailable", () => {
    // jsdom provides no EventSource — connect() must not throw at construction.
    expect(typeof EventSource).toBe("undefined");
    const s = stream("https://example.com/sse");
    expect(s.status()).toBe("closed");
    s.dispose();
  });
});

// ── C1 — persist degrades to a plain signal when storage is unavailable ─────
describe("persisted — degrades gracefully when storage throws/absent (C1)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("still works as a signal when localStorage is unavailable", () => {
    vi.stubGlobal("localStorage", undefined);
    const [value, setValue] = persisted("audit-c1", "initial");
    expect(value()).toBe("initial");
    setValue("next"); // must not throw despite no storage
    expect(value()).toBe("next");
  });
});

// ── B2 — Head() ties its injected <head> elements to disposal ───────────────
describe("Head() — injected elements are released on dispose (B2)", () => {
  it("removes its managed meta element when the anchor is disposed", () => {
    const sel = 'meta[name="sibu-audit-b2"]';
    expect(document.head.querySelector(sel)).toBeNull();

    const anchor = Head({ title: "Audit B2", meta: [{ name: "sibu-audit-b2", content: "x" }] });
    expect(document.head.querySelector(sel)?.getAttribute("content")).toBe("x");

    dispose(anchor);
    // Without the disposer this element would leak in <head> forever.
    expect(document.head.querySelector(sel)).toBeNull();
  });
});
