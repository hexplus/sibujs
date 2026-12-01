import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stream } from "../src/data/stream";

class MockEventSource {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;

  url: string;
  withCredentials: boolean;
  readyState: number = MockEventSource.CONNECTING;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;

  static instances: MockEventSource[] = [];

  listeners = new Map<string, Set<(ev: Event) => void>>();

  addEventListener(type: string, fn: (ev: Event) => void) {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (ev: Event) => void) {
    this.listeners.get(type)?.delete(fn);
  }

  listenerCount(): number {
    let n = 0;
    for (const set of this.listeners.values()) n += set.size;
    return n;
  }

  constructor(url: string, options?: { withCredentials?: boolean }) {
    this.url = url;
    this.withCredentials = options?.withCredentials ?? false;
    MockEventSource.instances.push(this);
  }

  close = vi.fn(() => {
    this.readyState = MockEventSource.CLOSED;
  });

  // Test helpers
  simulateOpen() {
    this.readyState = MockEventSource.OPEN;
    if (this.onopen) this.onopen({} as Event);
  }

  simulateMessage(data: string, type = "message") {
    if (this.onmessage) this.onmessage({ data, type } as MessageEvent);
  }

  simulateNamed(type: string, data: string) {
    const ev = { data, type } as MessageEvent;
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }

  simulateError() {
    this.readyState = MockEventSource.CLOSED;
    if (this.onerror) this.onerror({} as Event);
  }
}

describe("stream", () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    vi.stubGlobal("EventSource", MockEventSource);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("connects and updates status to open", () => {
    const { status } = stream("http://localhost/events");
    expect(status()).toBe("connecting");

    const es = MockEventSource.instances[0];
    es.simulateOpen();
    expect(status()).toBe("open");
  });

  it("receives data and event type reactively", () => {
    const { data, event } = stream("http://localhost/events");
    const es = MockEventSource.instances[0];

    es.simulateOpen();
    expect(data()).toBeNull();

    es.simulateMessage("hello", "message");
    expect(data()).toBe("hello");
    expect(event()).toBe("message");
  });

  it("sets status to closed on error", () => {
    const { status } = stream("http://localhost/events");
    const es = MockEventSource.instances[0];

    es.simulateOpen();
    expect(status()).toBe("open");

    es.simulateError();
    expect(status()).toBe("closed");
  });

  it("closes the connection", () => {
    const { status, close } = stream("http://localhost/events");
    const es = MockEventSource.instances[0];

    es.simulateOpen();
    close();

    expect(status()).toBe("closed");
    expect(es.close).toHaveBeenCalled();
  });

  it("dispose prevents reconnection", () => {
    const { dispose } = stream("http://localhost/events", { autoReconnect: true });
    const es = MockEventSource.instances[0];

    es.simulateOpen();
    dispose();

    // Simulate error after dispose -- should not reconnect
    expect(MockEventSource.instances.length).toBe(1);
  });

  it("passes withCredentials option", () => {
    stream("http://localhost/events", { withCredentials: true });
    const es = MockEventSource.instances[0];
    expect(es.withCredentials).toBe(true);
  });

  it("reconnects with backoff after an error when autoReconnect is on", () => {
    vi.useFakeTimers();
    stream("http://localhost/events", { autoReconnect: true, reconnectBaseMs: 10, maxReconnects: 3 });
    const es = MockEventSource.instances[0];
    es.simulateOpen();
    es.simulateError(); // readyState CLOSED → schedules a backoff reconnect
    expect(MockEventSource.instances.length).toBe(1);
    vi.advanceTimersByTime(5000); // exceed the jittered backoff delay
    expect(MockEventSource.instances.length).toBe(2); // a new connection opened
    vi.useRealTimers();
  });

  it("close() cancels a pending reconnect timer", () => {
    vi.useFakeTimers();
    const { close } = stream("http://localhost/events", { autoReconnect: true, reconnectBaseMs: 10 });
    const es = MockEventSource.instances[0];
    es.simulateOpen();
    es.simulateError(); // schedules reconnect
    close(); // must clear the pending reconnect timer
    vi.advanceTimersByTime(5000);
    expect(MockEventSource.instances.length).toBe(1); // no reconnect fired
    vi.useRealTimers();
  });
  describe("a recoverable error (the browser would retry: readyState CONNECTING)", () => {
    function dropConnection(es: MockEventSource) {
      es.readyState = MockEventSource.CONNECTING;
      es.onerror?.({} as Event);
    }

    it("closes the EventSource and reports closed without autoReconnect", () => {
      vi.useFakeTimers();
      const { status } = stream("http://localhost/events");
      const es = MockEventSource.instances[0];
      es.simulateOpen();
      dropConnection(es);
      // Not left "open", and the native retry is stopped.
      expect(status()).toBe("closed");
      expect(es.close).toHaveBeenCalled();
      vi.advanceTimersByTime(60_000);
      expect(MockEventSource.instances).toHaveLength(1);
      vi.useRealTimers();
    });

    it("reports connecting and reconnects with the stream's own backoff when autoReconnect is on", () => {
      vi.useFakeTimers();
      const { status } = stream("http://localhost/events", {
        autoReconnect: true,
        reconnectBaseMs: 100,
        reconnectMaxMs: 100,
      });
      const first = MockEventSource.instances[0];
      first.simulateOpen();
      dropConnection(first);
      expect(status()).toBe("connecting");
      expect(first.close).toHaveBeenCalled();
      expect(MockEventSource.instances).toHaveLength(1);

      vi.advanceTimersByTime(100);
      expect(MockEventSource.instances).toHaveLength(2);
      MockEventSource.instances[1].simulateOpen();
      expect(status()).toBe("open");
      vi.useRealTimers();
    });

    it("stops after maxReconnects failed attempts in a row", () => {
      vi.useFakeTimers();
      const { status } = stream("http://localhost/events", {
        autoReconnect: true,
        maxReconnects: 2,
        reconnectBaseMs: 10,
        reconnectMaxMs: 10,
      });
      for (let i = 0; i < 2; i++) {
        dropConnection(MockEventSource.instances[i]);
        expect(status()).toBe("connecting");
        vi.advanceTimersByTime(10);
      }
      expect(MockEventSource.instances).toHaveLength(3);
      dropConnection(MockEventSource.instances[2]);
      expect(status()).toBe("closed");
      vi.advanceTimersByTime(1000);
      expect(MockEventSource.instances).toHaveLength(3);
      vi.useRealTimers();
    });
  });
  describe("named events (the events option)", () => {
    it("receives named SSE events and reports their name", () => {
      const { data, event } = stream("http://localhost/events", { events: ["price", "status"] });
      const es = MockEventSource.instances[0];
      es.simulateOpen();
      es.simulateNamed("price", "42");
      expect(data()).toBe("42");
      expect(event()).toBe("price");
      es.simulateNamed("status", "ok");
      expect(data()).toBe("ok");
      expect(event()).toBe("status");
      // Unnamed messages still arrive as before.
      es.simulateMessage("plain");
      expect(data()).toBe("plain");
      expect(event()).toBe("message");
    });

    it("ignores names it was not asked for", () => {
      const { data, event } = stream("http://localhost/events", { events: ["price"] });
      const es = MockEventSource.instances[0];
      es.simulateNamed("other", "x");
      expect(data()).toBeNull();
      expect(event()).toBeNull();
    });

    it("detaches the named listeners on close and dispose", () => {
      const a = stream("http://localhost/a", { events: ["price"] });
      const b = stream("http://localhost/b", { events: ["price"] });
      const [esA, esB] = MockEventSource.instances;
      expect(esA.listenerCount()).toBe(1);
      a.close();
      b.dispose();
      expect(esA.listenerCount()).toBe(0);
      expect(esB.listenerCount()).toBe(0);
    });

    it("moves the named listeners to the new connection on reconnect", () => {
      vi.useFakeTimers();
      const { data, event } = stream("http://localhost/events", {
        events: ["price"],
        autoReconnect: true,
        reconnectBaseMs: 10,
        reconnectMaxMs: 10,
      });
      const first = MockEventSource.instances[0];
      first.simulateOpen();
      first.simulateError();
      expect(first.listenerCount()).toBe(0);
      vi.advanceTimersByTime(10);
      const second = MockEventSource.instances[1];
      expect(second.listenerCount()).toBe(1);
      second.simulateNamed("price", "7");
      expect(data()).toBe("7");
      expect(event()).toBe("price");
      vi.useRealTimers();
    });
  });
});
