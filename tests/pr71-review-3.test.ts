import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { gamepad } from "../src/browser/gamepad";
import { setRuntimeErrorHandler } from "../src/core/errors";
import { effect } from "../src/core/signals/effect";
import { stream } from "../src/data/stream";

let handler: Mock<(...args: unknown[]) => unknown>;
let unhandled: Mock<(...args: unknown[]) => unknown>;
beforeEach(() => {
  handler = vi.fn();
  setRuntimeErrorHandler(handler);
  unhandled = vi.fn();
  process.on("unhandledRejection", unhandled);
});
afterEach(() => {
  setRuntimeErrorHandler(null);
  process.off("unhandledRejection", unhandled);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// gamepad(): disposal during a frame is terminal.
// ---------------------------------------------------------------------------
describe("gamepad reactive disposal", () => {
  let queued: Map<number, (ts: number) => void>;
  let nextId: number;
  let native: Array<Gamepad | null>;
  let handlers: Record<string, EventListener[]>;
  beforeEach(() => {
    queued = new Map();
    nextId = 1;
    handlers = {};
    vi.stubGlobal("requestAnimationFrame", (cb: (ts: number) => void) => {
      const id = nextId++;
      queued.set(id, cb);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => queued.delete(id));
    vi.stubGlobal("navigator", { getGamepads: () => native });
    vi.stubGlobal("window", {
      addEventListener: (type: string, fn: EventListener) => {
        (handlers[type] ||= []).push(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        handlers[type] = (handlers[type] || []).filter((h) => h !== fn);
      },
    });
  });
  const pad = (axis: number) =>
    ({ index: 0, id: "pad", connected: true, buttons: [], axes: [axis] }) as unknown as Gamepad;
  const runFrames = () => {
    const pending = [...queued.values()];
    queued.clear();
    for (const cb of pending) cb(0);
  };

  it("dispose() from a pads() subscriber during a frame leaves no queued frame", () => {
    native = [pad(0)];
    const gp = gamepad();
    const stop = effect(() => {
      if (gp.pads()[0]?.axes[0] === 1) gp.dispose();
    });
    native = [pad(1)];
    runFrames();
    expect(queued.size).toBe(0);
    runFrames();
    expect(queued.size).toBe(0);
    stop();
  });

  it("a captured stale frame invoked after disposal cannot restart polling", () => {
    native = [pad(0)];
    const gp = gamepad();
    const [stale] = [...queued.values()];
    gp.dispose();
    stale(0);
    expect(queued.size).toBe(0);
    for (const fn of handlers.gamepadconnected || []) fn(new Event("gamepadconnected"));
    expect(queued.size).toBe(0);
  });

  it("repeated disposal stays terminal", () => {
    native = [pad(0)];
    const gp = gamepad();
    gp.dispose();
    gp.dispose();
    runFrames();
    expect(queued.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// stream(): reentrant disposal never leaks a connection or a timer.
// ---------------------------------------------------------------------------
describe("stream reentrant disposal", () => {
  class MockEventSource {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    static instances: MockEventSource[] = [];
    readyState = MockEventSource.CONNECTING;
    closed = false;
    onopen: ((ev: Event) => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;
    constructor(public url: string) {
      MockEventSource.instances.push(this);
    }
    close() {
      this.closed = true;
      this.readyState = MockEventSource.CLOSED;
    }
  }
  beforeEach(() => {
    MockEventSource.instances = [];
    vi.stubGlobal("EventSource", MockEventSource);
    vi.useFakeTimers();
  });
  const failFirst = () => {
    const first = MockEventSource.instances[0];
    first.readyState = MockEventSource.CLOSED;
    first.onerror?.(new Event("error"));
    return first;
  };

  // An error with a reconnect ahead publishes "connecting" (the stream waits to
  // reconnect); one with none publishes "closed".
  const openFirst = () => {
    const first = MockEventSource.instances[0];
    first.readyState = MockEventSource.OPEN;
    first.onopen?.(new Event("open"));
  };

  it("dispose from a 'connecting' subscriber during onerror constructs no replacement", () => {
    const s = stream("/events", { autoReconnect: true, reconnectBaseMs: 1, reconnectMaxMs: 1 });
    openFirst();
    const stop = effect(() => {
      if (s.status() === "connecting") s.dispose();
    });
    failFirst();

    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(100);
    expect(MockEventSource.instances).toHaveLength(1);
    expect(MockEventSource.instances.every((source) => source.closed || source.readyState === 2)).toBe(true);
    expect(s.status()).toBe("closed");
    stop();
  });

  it("dispose from a 'closed' subscriber during onerror installs no reconnect timer", () => {
    const s = stream("/events", { autoReconnect: true, maxReconnects: 0 });
    openFirst();
    const stop = effect(() => {
      if (s.status() === "closed") s.dispose();
    });
    failFirst();

    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(100);
    expect(MockEventSource.instances).toHaveLength(1);
    stop();
  });

  it("close() from a 'connecting' subscriber also stops reconnection", () => {
    const s = stream("/events", { autoReconnect: true, reconnectBaseMs: 1, reconnectMaxMs: 1 });
    openFirst();
    const stop = effect(() => {
      if (s.status() === "connecting") s.close();
    });
    failFirst();
    vi.advanceTimersByTime(100);
    expect(MockEventSource.instances).toHaveLength(1);
    expect(s.status()).toBe("closed");
    s.dispose();
    stop();
  });

  it("every constructed source is closed after disposal", () => {
    const s = stream("/events", { autoReconnect: true, reconnectBaseMs: 1, reconnectMaxMs: 1 });
    failFirst();
    vi.advanceTimersByTime(10);
    expect(MockEventSource.instances).toHaveLength(2);
    s.dispose();
    expect(MockEventSource.instances.every((source) => source.readyState === MockEventSource.CLOSED)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(s.status()).toBe("closed");
  });
});
