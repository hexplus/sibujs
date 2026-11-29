import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effect } from "../src/core/signals/effect";
import { createWorkerPool, worker, workerFn } from "../src/platform/worker";

// ---------------------------------------------------------------------------
// Fake Worker + URL infrastructure
//
// jsdom provides no Worker, so we stub a minimal fake that captures the blob
// URL it was constructed with and exposes hooks to drive its event listeners.
// This lets us exercise every code path without a real worker thread.
// ---------------------------------------------------------------------------

interface FakeWorkerInstance {
  url: string;
  posted: unknown[];
  terminated: boolean;
  emitMessage(data: unknown): void;
  emitError(message?: string): void;
}

const instances: FakeWorkerInstance[] = [];

function containsFunction(value: unknown): boolean {
  if (typeof value === "function") return true;
  if (value && typeof value === "object") return Object.values(value).some(containsFunction);
  return false;
}

const uncloneable = { callback: () => {} };

class FakeWorker {
  private listeners: Record<string, ((e: unknown) => void)[]> = {};
  posted: unknown[] = [];
  terminated = false;
  url: string;

  constructor(url: string) {
    this.url = url;
    instances.push(this as unknown as FakeWorkerInstance);
  }

  addEventListener(type: string, cb: (e: unknown) => void): void {
    (this.listeners[type] ||= []).push(cb);
  }

  removeEventListener(type: string, cb: (e: unknown) => void): void {
    const list = this.listeners[type];
    if (list) this.listeners[type] = list.filter((l) => l !== cb);
  }

  postMessage(data: unknown): void {
    // Mirror the structured-clone algorithm's synchronous failure for the
    // uncloneable value used by the tests.
    if (containsFunction(data)) {
      throw new DOMException("could not be cloned", "DataCloneError");
    }
    this.posted.push(data);
  }

  terminate(): void {
    this.terminated = true;
  }

  emitMessage(data: unknown): void {
    for (const cb of this.listeners.message || []) cb({ data });
  }

  emitError(message = "boom"): void {
    for (const cb of this.listeners.error || []) cb({ message });
  }
}

let createdUrls: string[] = [];
let revokedUrls: string[] = [];
let urlCounter = 0;

beforeEach(() => {
  instances.length = 0;
  createdUrls = [];
  revokedUrls = [];
  urlCounter = 0;

  (globalThis as Record<string, unknown>).Worker = FakeWorker as unknown;

  // jsdom's URL has no createObjectURL/revokeObjectURL; define them so spyOn works.
  (URL as unknown as Record<string, unknown>).createObjectURL = () => "";
  (URL as unknown as Record<string, unknown>).revokeObjectURL = () => {};

  vi.spyOn(URL, "createObjectURL").mockImplementation(() => {
    const url = `blob:fake-${urlCounter++}`;
    createdUrls.push(url);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation((url: string) => {
    revokedUrls.push(url);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as Record<string, unknown>).Worker;
});

// ---------------------------------------------------------------------------
// worker
// ---------------------------------------------------------------------------
describe("worker", () => {
  it("creates a blob URL and a wired worker", () => {
    const w = worker((e) => {
      void e;
    });
    expect(createdUrls).toHaveLength(1);
    expect(instances).toHaveLength(1);
    expect(instances[0].url).toBe(createdUrls[0]);
    expect(w.result()).toBeNull();
    expect(w.error()).toBeNull();
    expect(w.loading()).toBe(false);
  });

  it("toString()s the function into the blob source", () => {
    const blobSpy = vi.spyOn(globalThis, "Blob");
    worker(function markerHandler() {});
    const parts = blobSpy.mock.calls[0][0] as string[];
    expect(parts[0]).toContain("self.onmessage =");
    expect(parts[0]).toContain("markerHandler");
    blobSpy.mockRestore();
  });

  it("sets loading on post and resets state", () => {
    const w = worker(() => {});
    w.post({ x: 1 });
    expect(w.loading()).toBe(true);
    expect(instances[0].posted).toEqual([{ x: 1 }]);
  });

  it("receives a result message, clears loading, and revokes the blob URL", () => {
    const w = worker(() => {});
    w.post(1);
    instances[0].emitMessage(42);
    expect(w.result()).toBe(42);
    expect(w.loading()).toBe(false);
    expect(revokedUrls).toContain(createdUrls[0]);
  });

  it("stays loading until every post has been answered", () => {
    const w = worker(() => {});
    w.post("a");
    w.post("b");
    instances[0].emitMessage("reply a");
    // B is still running: A's reply is the latest result, not the end.
    expect(w.result()).toBe("reply a");
    expect(w.loading()).toBe(true);
    instances[0].emitMessage("reply b");
    expect(w.result()).toBe("reply b");
    expect(w.loading()).toBe(false);
  });

  it("stays loading until every post has been answered when replies arrive out of order", () => {
    const w = worker(() => {});
    w.post(1);
    w.post(2);
    w.post(3);
    instances[0].emitMessage("third");
    instances[0].emitMessage("first");
    expect(w.loading()).toBe(true);
    instances[0].emitMessage("second");
    expect(w.loading()).toBe(false);
    expect(w.result()).toBe("second");
  });

  it("does not count a post that failed to clone, nor an extra reply", () => {
    const w = worker(() => {});
    w.post(1);
    w.post(uncloneable as unknown as number);
    instances[0].emitMessage("one");
    expect(w.loading()).toBe(false);
    // An unsolicited reply never leaves the count negative.
    instances[0].emitMessage("extra");
    w.post(2);
    expect(w.loading()).toBe(true);
    instances[0].emitMessage("two");
    expect(w.loading()).toBe(false);
  });

  it("forgets outstanding posts on terminate", () => {
    const w = worker(() => {});
    w.post(1);
    w.post(2);
    w.terminate();
    expect(w.loading()).toBe(false);
  });

  it("handles an error event by setting error and terminating", () => {
    const w = worker(() => {});
    w.post(1);
    instances[0].emitError("kaboom");
    expect(w.error()).toBeInstanceOf(Error);
    expect(w.error()?.message).toBe("kaboom");
    expect(w.loading()).toBe(false);
    expect(instances[0].terminated).toBe(true);
  });

  it("uses a default message when error event has no message", () => {
    const w = worker(() => {});
    instances[0].emitError("");
    expect(w.error()?.message).toBe("Worker error");
  });

  it("post is a no-op after an error terminated the worker", () => {
    const w = worker(() => {});
    instances[0].emitError();
    const postedBefore = instances[0].posted.length;
    w.post(5);
    expect(instances[0].posted.length).toBe(postedBefore);
    expect(w.loading()).toBe(false);
  });

  it("terminate stops the worker and revokes the blob URL", () => {
    const w = worker(() => {});
    w.terminate();
    expect(instances[0].terminated).toBe(true);
    expect(revokedUrls).toContain(createdUrls[0]);
    // second terminate is a no-op
    w.terminate();
  });

  it("reports a synchronous DataCloneError without leaving loading stuck", () => {
    const w = worker<unknown, number>(() => {});
    expect(() => w.post(uncloneable)).not.toThrow();
    expect(w.error()?.name).toBe("DataCloneError");
    expect(w.loading()).toBe(false);
    // The worker itself is still usable.
    expect(instances[0].terminated).toBe(false);

    w.post(1);
    expect(w.error()).toBeNull();
    expect(w.loading()).toBe(true);
    instances[0].emitMessage(42);
    expect(w.result()).toBe(42);
    expect(w.loading()).toBe(false);
  });

  it("a failed post does not clear loading for a request already in flight", () => {
    const w = worker<unknown, number>(() => {});
    w.post(1);
    w.post(uncloneable);
    expect(w.error()?.name).toBe("DataCloneError");
    expect(w.loading()).toBe(true);
    instances[0].emitMessage(7);
    expect(w.result()).toBe(7);
    expect(w.loading()).toBe(false);
    // The clone error belonged to a different call; a successful reply must not
    // be shown alongside it.
    expect(w.error()).toBeNull();
  });

  it("an observer never sees a successful result paired with a stale error", () => {
    const w = worker<unknown, number>(() => {});
    w.post(1);
    w.post(uncloneable);
    const seen: string[] = [];
    const stop = effect(() => {
      seen.push(`${w.result()}|${w.error()?.name ?? "none"}|${w.loading()}`);
    });
    seen.length = 0;

    instances[0].emitMessage(7);

    expect(seen).toEqual(["7|none|false"]);
    stop();
  });

  it("captures an error when Worker is unsupported", () => {
    delete (globalThis as Record<string, unknown>).Worker;
    const w = worker(() => {});
    expect(w.error()).toBeInstanceOf(Error);
    expect(w.error()?.message).toContain("not supported");
  });
});

// ---------------------------------------------------------------------------
// workerFn
// ---------------------------------------------------------------------------
describe("workerFn", () => {
  it("wraps the function and resolves run() with the worker reply", async () => {
    const wf = workerFn((a: number, b: number) => a + b);
    const promise = wf.run(2, 3);
    expect(wf.loading()).toBe(true);
    expect(instances[0].posted).toEqual([[2, 3]]);
    instances[0].emitMessage(5);
    await expect(promise).resolves.toBe(5);
    expect(wf.loading()).toBe(false);
  });

  it("processes multiple queued runs FIFO", async () => {
    const wf = workerFn((x: number) => x);
    const p1 = wf.run(1);
    const p2 = wf.run(2);
    instances[0].emitMessage("first");
    expect(wf.loading()).toBe(true); // still one pending
    instances[0].emitMessage("second");
    expect(wf.loading()).toBe(false);
    await expect(p1).resolves.toBe("first");
    await expect(p2).resolves.toBe("second");
  });

  it("rejects all pending runs on an error and terminates", async () => {
    const wf = workerFn((x: number) => x);
    const p1 = wf.run(1);
    const p2 = wf.run(2);
    instances[0].emitError("dead");
    await expect(p1).rejects.toThrow("dead");
    await expect(p2).rejects.toThrow("dead");
    expect(instances[0].terminated).toBe(true);
    expect(wf.loading()).toBe(false);
  });

  it("rejects a run() whose arguments cannot be cloned and keeps FIFO routing intact", async () => {
    const wf = workerFn((x: unknown) => x);
    const valid1 = wf.run(1);
    const invalid = wf.run(uncloneable);
    const valid2 = wf.run(2);

    await expect(invalid).rejects.toMatchObject({ name: "DataCloneError" });
    expect(instances[0].posted).toEqual([[1], [2]]);
    expect(instances[0].terminated).toBe(false);
    expect(wf.loading()).toBe(true);

    // Replies go to the valid callers in order, not to the failed request.
    instances[0].emitMessage("one");
    expect(wf.loading()).toBe(true);
    instances[0].emitMessage("two");
    await expect(valid1).resolves.toBe("one");
    await expect(valid2).resolves.toBe("two");
    expect(wf.loading()).toBe(false);
  });

  it("a run() that fails to post alone leaves loading false", async () => {
    const wf = workerFn((x: unknown) => x);
    await expect(wf.run(uncloneable)).rejects.toMatchObject({ name: "DataCloneError" });
    expect(wf.loading()).toBe(false);

    const next = wf.run(3);
    instances[0].emitMessage(3);
    await expect(next).resolves.toBe(3);
  });

  it("rejects run() when the worker is unavailable", async () => {
    delete (globalThis as Record<string, unknown>).Worker;
    const wf = workerFn((x: number) => x);
    await expect(wf.run(1)).rejects.toThrow("not available");
  });

  it("terminate rejects pending runs and revokes the blob URL", async () => {
    const wf = workerFn((x: number) => x);
    const p = wf.run(1);
    wf.terminate();
    await expect(p).rejects.toThrow("terminated");
    expect(instances[0].terminated).toBe(true);
    expect(revokedUrls).toContain(createdUrls[0]);
    wf.terminate(); // no-op second time
  });
});

// ---------------------------------------------------------------------------
// createWorkerPool
// ---------------------------------------------------------------------------
/** A pool, and the message its workers' script posts once it has run. */
function poolWithReadyToken(size: number) {
  const blobSpy = vi.spyOn(globalThis, "Blob");
  const pool = createWorkerPool<number, number>(() => {}, size);
  const source = (blobSpy.mock.calls[0][0] as string[])[0];
  const ready = JSON.parse(/self\.postMessage\(("[^"]+")\);$/.exec(source)![1]) as string;
  blobSpy.mockRestore();
  return { pool, ready };
}

describe("createWorkerPool", () => {
  it("creates poolSize workers", () => {
    createWorkerPool(() => {}, 3);
    expect(instances).toHaveLength(3);
  });

  it("defaults pool size from navigator.hardwareConcurrency or 4", () => {
    const orig = Object.getOwnPropertyDescriptor(navigator, "hardwareConcurrency");
    Object.defineProperty(navigator, "hardwareConcurrency", { value: 2, configurable: true });
    createWorkerPool(() => {});
    expect(instances).toHaveLength(2);
    if (orig) Object.defineProperty(navigator, "hardwareConcurrency", orig);
  });

  it("distributes tasks round-robin and resolves results", async () => {
    const pool = createWorkerPool<number, number>(() => {}, 2);
    const p1 = pool.execute(10);
    const p2 = pool.execute(20);
    expect(instances[0].posted).toEqual([10]);
    expect(instances[1].posted).toEqual([20]);
    instances[0].emitMessage(100);
    instances[1].emitMessage(200);
    await expect(p1).resolves.toBe(100);
    await expect(p2).resolves.toBe(200);
  });

  it("queues a second task on the same worker until the first completes", async () => {
    const pool = createWorkerPool<number, number>(() => {}, 1);
    const p1 = pool.execute(1);
    const p2 = pool.execute(2);
    // only the first task is dispatched while one is in flight
    expect(instances[0].posted).toEqual([1]);
    instances[0].emitMessage("a");
    await expect(p1).resolves.toBe("a");
    // now the queued task is dispatched
    expect(instances[0].posted).toEqual([1, 2]);
    instances[0].emitMessage("b");
    await expect(p2).resolves.toBe("b");
  });

  it("rejects a task when the worker errors", async () => {
    const pool = createWorkerPool<number, number>(() => {}, 1);
    const p = pool.execute(1);
    instances[0].emitError("pool-error");
    await expect(p).rejects.toThrow("pool-error");
  });

  it("rejects a later task when every worker failed to start before the first execute()", async () => {
    const pool = createWorkerPool<number, number>(() => {}, 2);
    // A script that does not parse fails each worker before any task.
    instances[0].emitError("SyntaxError: unexpected token");
    instances[1].emitError("SyntaxError: unexpected token");
    await expect(pool.execute(1)).rejects.toThrow("SyntaxError");
    expect(instances.every((w) => w.posted.length === 0)).toBe(true);
    expect(instances.every((w) => w.terminated)).toBe(true);
  });

  it("sends tasks only to the workers that started", async () => {
    const pool = createWorkerPool<number, number>(() => {}, 2);
    instances[0].emitError("load failed");
    const p1 = pool.execute(1);
    const p2 = pool.execute(2);
    expect(instances[0].posted).toEqual([]);
    expect(instances[1].posted).toEqual([1]);
    instances[1].emitMessage(10);
    await expect(p1).resolves.toBe(10);
    expect(instances[1].posted).toEqual([1, 2]);
    instances[1].emitMessage(20);
    await expect(p2).resolves.toBe(20);
  });

  it("moves the tasks of a worker that fails to start to the others", async () => {
    const pool = createWorkerPool<number, number>(() => {}, 2);
    const p1 = pool.execute(1); // worker 0, posted before its script ran
    const p2 = pool.execute(2); // worker 1
    const p3 = pool.execute(3); // queued on worker 0
    instances[0].emitError("load failed");
    // Worker 1 takes both, one at a time.
    instances[1].emitMessage(20);
    await expect(p2).resolves.toBe(20);
    instances[1].emitMessage(10);
    await expect(p1).resolves.toBe(10);
    instances[1].emitMessage(30);
    await expect(p3).resolves.toBe(30);
    expect(instances[1].posted).toEqual([2, 1, 3]);
  });

  it("treats an error after the worker started as the running task's failure", async () => {
    const { pool, ready } = poolWithReadyToken(1);
    instances[0].emitMessage(ready);
    const p1 = pool.execute(1);
    const p2 = pool.execute(2);
    instances[0].emitError("task threw");
    await expect(p1).rejects.toThrow("task threw");
    // The worker stays in the pool and runs the next task.
    expect(instances[0].terminated).toBe(false);
    expect(instances[0].posted).toEqual([1, 2]);
    instances[0].emitMessage(20);
    await expect(p2).resolves.toBe(20);
  });

  it("does not hand the ready message to a task", async () => {
    const { pool, ready } = poolWithReadyToken(1);
    const p = pool.execute(1);
    instances[0].emitMessage(ready);
    instances[0].emitMessage(10);
    await expect(p).resolves.toBe(10);
  });

  it("rejects a task that cannot be cloned and advances the slot's queue", async () => {
    const pool = createWorkerPool<unknown, string>(() => {}, 1);
    const invalid = pool.execute(uncloneable);
    const valid = pool.execute(2);

    await expect(invalid).rejects.toMatchObject({ name: "DataCloneError" });
    // The failed task released the slot, so the queued task was dispatched.
    expect(instances[0].posted).toEqual([2]);
    expect(instances[0].terminated).toBe(false);

    instances[0].emitMessage("b");
    await expect(valid).resolves.toBe("b");
  });

  it("a failed task detaches its listeners so later replies reach the right caller", async () => {
    const pool = createWorkerPool<unknown, string>(() => {}, 1);
    const first = pool.execute(1);
    const invalid = pool.execute(uncloneable);
    const last = pool.execute(3);

    instances[0].emitMessage("first");
    await expect(first).resolves.toBe("first");
    await expect(invalid).rejects.toMatchObject({ name: "DataCloneError" });
    expect(instances[0].posted).toEqual([1, 3]);

    instances[0].emitMessage("last");
    await expect(last).resolves.toBe("last");
  });

  it("keeps the shared blob URL until every worker has started or failed", async () => {
    // Workers load in parallel: the first one's ready message or startup error
    // says nothing about whether the others have loaded the URL yet.
    const { ready } = poolWithReadyToken(3);
    const url = createdUrls[0];
    instances[0].emitMessage(ready);
    instances[1].emitError("load failed");
    expect(revokedUrls).not.toContain(url);
    instances[2].emitMessage(ready);
    expect(revokedUrls.filter((u) => u === url)).toHaveLength(1);
    // Later errors and replies revoke nothing more.
    instances[0].emitError("task threw");
    instances[2].emitMessage("reply");
    expect(revokedUrls.filter((u) => u === url)).toHaveLength(1);
  });

  it("revokes the shared blob URL only once across workers", async () => {
    const pool = createWorkerPool<number, number>(() => {}, 2);
    const p1 = pool.execute(1);
    const p2 = pool.execute(2);
    instances[0].emitMessage("x");
    instances[1].emitMessage("y");
    await Promise.all([p1, p2]);
    expect(revokedUrls.filter((u) => u === createdUrls[0])).toHaveLength(1);
  });

  it("terminate kills all workers and rejects inflight + queued tasks", async () => {
    const pool = createWorkerPool<number, number>(() => {}, 1);
    const inflight = pool.execute(1); // dispatched
    const queued = pool.execute(2); // queued behind it
    pool.terminate();
    await expect(inflight).rejects.toThrow("terminated");
    await expect(queued).rejects.toThrow("terminated");
    expect(instances[0].terminated).toBe(true);
  });

  it("rejects execute() after the pool is terminated", async () => {
    const pool = createWorkerPool<number, number>(() => {}, 1);
    pool.terminate();
    await expect(pool.execute(1)).rejects.toThrow("not available");
  });

  it("rejects execute() when Worker is unsupported (empty pool)", async () => {
    delete (globalThis as Record<string, unknown>).Worker;
    const pool = createWorkerPool<number, number>(() => {}, 1);
    await expect(pool.execute(1)).rejects.toThrow("not available");
  });
});
