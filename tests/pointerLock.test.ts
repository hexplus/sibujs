import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pointerLock } from "../src/browser/pointerLock";

describe("pointerLock", () => {
  let handlers: Record<string, EventListener[]>;
  let pointerLockElement: Element | null;
  let exitSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    handlers = {};
    pointerLockElement = null;
    exitSpy = vi.fn(() => {
      pointerLockElement = null;
    });

    vi.stubGlobal("document", {
      get pointerLockElement() {
        return pointerLockElement;
      },
      exitPointerLock: exitSpy,
      addEventListener: vi.fn((event: string, handler: EventListener) => {
        (handlers[event] ||= []).push(handler);
      }),
      removeEventListener: vi.fn((event: string, handler: EventListener) => {
        handlers[event] = (handlers[event] || []).filter((h) => h !== handler);
      }),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("starts unlocked", () => {
    const pl = pointerLock();
    expect(pl.locked()).toBe(false);
  });

  it("updates locked on pointerlockchange", () => {
    const pl = pointerLock();
    pointerLockElement = { tagName: "DIV" } as unknown as Element;
    for (const h of handlers["pointerlockchange"] || []) h({} as Event);
    expect(pl.locked()).toBe(true);
  });

  it("request() calls element.requestPointerLock", () => {
    const pl = pointerLock();
    const el = { requestPointerLock: vi.fn() } as unknown as Element;
    pl.request(el);
    expect(el.requestPointerLock).toHaveBeenCalled();
  });

  it("exit() forwards to document.exitPointerLock", () => {
    const pl = pointerLock();
    pl.exit();
    expect(exitSpy).toHaveBeenCalled();
  });

  it("dispose removes the listener", () => {
    const pl = pointerLock();
    pl.dispose();
    expect(handlers["pointerlockchange"]?.length ?? 0).toBe(0);
  });

  describe("an element in another document (an iframe)", () => {
    /** A document of its own, like an iframe's, with its own lock state and listeners. */
    function frameDocument() {
      const listeners: EventListener[] = [];
      const doc = {
        pointerLockElement: null as Element | null,
        exitPointerLock: vi.fn(() => {
          doc.pointerLockElement = null;
          for (const h of listeners) h({} as Event);
        }),
        addEventListener: vi.fn((_event: string, h: EventListener) => listeners.push(h)),
        removeEventListener: vi.fn((_event: string, h: EventListener) => {
          listeners.splice(listeners.indexOf(h), 1);
        }),
        listeners,
      };
      const element = {
        ownerDocument: doc,
        requestPointerLock: vi.fn(() => {
          doc.pointerLockElement = element as unknown as Element;
          for (const h of listeners) h({} as Event);
        }),
      };
      return { doc, element: element as unknown as Element };
    }

    it("reads the lock from the element's own document", async () => {
      const pl = pointerLock();
      const frame = frameDocument();
      await pl.request(frame.element);
      // The outer document reports no lock; the frame's does.
      expect(pointerLockElement).toBeNull();
      expect(pl.locked()).toBe(true);
    });

    it("exits through the document that holds the lock", async () => {
      const pl = pointerLock();
      const frame = frameDocument();
      await pl.request(frame.element);
      pl.exit();
      expect(frame.doc.exitPointerLock).toHaveBeenCalledOnce();
      expect(exitSpy).not.toHaveBeenCalled();
      expect(pl.locked()).toBe(false);
    });

    it("stays locked while the lock moves between documents, whichever fires first", async () => {
      const pl = pointerLock();
      const frame = frameDocument();
      await pl.request(frame.element);
      // The lock moves to the outer document; the frame's change fires last.
      frame.doc.pointerLockElement = null;
      pointerLockElement = { tagName: "CANVAS" } as unknown as Element;
      for (const h of handlers["pointerlockchange"] || []) h({} as Event);
      for (const h of frame.doc.listeners) h({} as Event);
      expect(pl.locked()).toBe(true);
    });

    it("dispose removes the listener from every document", async () => {
      const pl = pointerLock();
      const frame = frameDocument();
      await pl.request(frame.element);
      pl.dispose();
      expect(handlers["pointerlockchange"]?.length ?? 0).toBe(0);
      expect(frame.doc.listeners).toHaveLength(0);
    });
  });
});
