import { afterEach, describe, expect, it, vi } from "vitest";
import { draggable, dropZone } from "../src/browser/dragDrop";
import { pointerLock } from "../src/browser/pointerLock";
import { signal } from "../src/core/signals/signal";

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

const box = (tag = "div") => {
  const el = document.createElement(tag);
  document.body.appendChild(el);
  return el;
};

// ---------------------------------------------------------------------------
// 72. Tabs and Accordion generate unique, valid document ids.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 74. datePicker teardown restores every cell it touched.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 75. draggable() restores the elements it relinquishes.
// ---------------------------------------------------------------------------
describe("draggable restoration", () => {
  it("retargeting restores the previous element's draggable state", () => {
    const first = box();
    const second = box();
    first.setAttribute("draggable", "false");
    const [target, setTarget] = signal<HTMLElement | null>(first);
    const drag = draggable(target);
    expect(first.draggable).toBe(true);

    setTarget(second);

    expect(first.getAttribute("draggable")).toBe("false");
    expect(second.draggable).toBe(true);
    drag.dispose();
    expect(second.hasAttribute("draggable")).toBe(false);
  });

  it("disposal during a drag restores the element and clears isDragging", () => {
    const el = box();
    const drag = draggable(() => el);
    el.dispatchEvent(new Event("dragstart"));
    expect(drag.isDragging()).toBe(true);

    drag.dispose();
    drag.dispose();

    expect(drag.isDragging()).toBe(false);
    expect(el.hasAttribute("draggable")).toBe(false);
  });

  it("retargeting to null clears isDragging and restores the element", () => {
    const el = box();
    el.setAttribute("draggable", "true");
    const [target, setTarget] = signal<HTMLElement | null>(el);
    const drag = draggable(target);
    el.dispatchEvent(new Event("dragstart"));

    setTarget(null);

    expect(drag.isDragging()).toBe(false);
    expect(el.getAttribute("draggable")).toBe("true");
    drag.dispose();
  });
});

// ---------------------------------------------------------------------------
// 76. dropZone() stays "over" while moving between children.
// ---------------------------------------------------------------------------
describe("dropZone over state", () => {
  function makeZone() {
    const zone = box();
    const left = document.createElement("div");
    const right = document.createElement("div");
    const nested = document.createElement("span");
    right.appendChild(nested);
    zone.append(left, right);
    return { zone, left, right, nested };
  }
  const fire = (el: Element, type: string, relatedTarget: EventTarget | null = null) => {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, "relatedTarget", { value: relatedTarget });
    el.dispatchEvent(e);
  };

  it("moving from one child to another keeps isOver true", () => {
    const { zone, left, right } = makeZone();
    const dz = dropZone(() => zone, { onDrop: () => {} });
    fire(left, "dragenter");
    expect(dz.isOver()).toBe(true);

    // Browser order: enter the new element, then leave the old one.
    fire(right, "dragenter", left);
    fire(left, "dragleave", right);

    expect(dz.isOver()).toBe(true);
    dz.dispose();
  });

  it("nested descendants keep isOver true until the zone is really left", () => {
    const { zone, right, nested } = makeZone();
    const dz = dropZone(() => zone, { onDrop: () => {} });
    fire(zone, "dragenter");
    fire(right, "dragenter", zone);
    fire(zone, "dragleave", right);
    fire(nested, "dragenter", right);
    fire(right, "dragleave", nested);
    expect(dz.isOver()).toBe(true);

    fire(nested, "dragleave", document.body);
    expect(dz.isOver()).toBe(false);
    dz.dispose();
  });

  it("a genuine exit and repeated enter/leave cycles stay balanced", () => {
    const { zone } = makeZone();
    const dz = dropZone(() => zone, { onDrop: () => {} });
    for (let i = 0; i < 3; i++) {
      fire(zone, "dragenter", document.body);
      expect(dz.isOver()).toBe(true);
      fire(zone, "dragleave", document.body);
      expect(dz.isOver()).toBe(false);
    }
    dz.dispose();
  });

  it("drop resets the over state and the counter", () => {
    const { zone, left } = makeZone();
    const onDrop = vi.fn();
    const dz = dropZone(() => zone, { onDrop });
    fire(zone, "dragenter");
    fire(left, "dragenter", zone);
    fire(left, "drop");
    expect(dz.isOver()).toBe(false);
    expect(onDrop).toHaveBeenCalledTimes(1);

    fire(zone, "dragenter", document.body);
    fire(zone, "dragleave", document.body);
    expect(dz.isOver()).toBe(false);
    dz.dispose();
  });

  it("retargeting resets the over state", () => {
    const a = makeZone();
    const b = makeZone();
    const [target, setTarget] = signal<HTMLElement | null>(a.zone);
    const dz = dropZone(target, { onDrop: () => {} });
    fire(a.zone, "dragenter");
    expect(dz.isOver()).toBe(true);

    setTarget(b.zone);

    expect(dz.isOver()).toBe(false);
    fire(b.zone, "dragenter", document.body);
    fire(b.zone, "dragleave", document.body);
    expect(dz.isOver()).toBe(false);
    dz.dispose();
  });
});

// ---------------------------------------------------------------------------
// 77. pointerLock().request() surfaces the browser's result.
// ---------------------------------------------------------------------------
describe("pointerLock request promise", () => {
  it("resolves when the browser's promise resolves", async () => {
    const el = { requestPointerLock: vi.fn(() => Promise.resolve()) } as unknown as Element;
    await expect(pointerLock().request(el)).resolves.toBeUndefined();
  });

  it("rejects with the browser's original failure", async () => {
    const failure = new DOMException("User activation required", "NotAllowedError");
    const el = { requestPointerLock: () => Promise.reject(failure) } as unknown as Element;
    await expect(pointerLock().request(el)).rejects.toBe(failure);
  });

  it("turns a synchronous throw into a rejection", async () => {
    const failure = new Error("sync failure");
    const el = {
      requestPointerLock: () => {
        throw failure;
      },
    } as unknown as Element;
    const result = pointerLock().request(el);
    await expect(result).rejects.toBe(failure);
  });

  it("answers a legacy void-returning implementation from its pointerlockchange", async () => {
    // The event-based API reports the grant later; resolving the undefined
    // return at once announced a lock the browser could still refuse.
    const el = { requestPointerLock: vi.fn(() => undefined) } as unknown as Element;
    const request = pointerLock().request(el);
    expect(el.requestPointerLock).toHaveBeenCalled();
    Object.defineProperty(document, "pointerLockElement", { configurable: true, get: () => el });
    try {
      document.dispatchEvent(new Event("pointerlockchange"));
      await expect(request).resolves.toBeUndefined();
    } finally {
      delete (document as unknown as Record<string, unknown>).pointerLockElement;
    }
  });

  it("resolves without doing anything when the element does not support pointer lock", async () => {
    // A fire-and-forget `onclick: () => lock.request(el)` must not raise an
    // unhandled rejection on browsers without Pointer Lock (e.g. iOS Safari).
    const lock = pointerLock();
    await expect(lock.request({} as Element)).resolves.toBeUndefined();
    expect(lock.locked()).toBe(false);
  });
});
