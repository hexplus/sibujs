import { signal } from "../core/signals/signal";
import { batch } from "../reactivity/batch";

// `postMessage()` throws synchronously (a `DataCloneError` DOMException) when
// the payload is not structured-cloneable: functions, DOM nodes, symbols, some
// proxies. The message never reaches the worker, so no reply or error event
// will ever follow — callers must unwind their own bookkeeping. The worker
// itself is unaffected and stays usable.
//
// The original exception is kept whenever it is error-shaped, so callers can
// still test `err.name === "DataCloneError"`. A DOMException is not always
// `instanceof Error` (e.g. one created in another realm), hence the duck check.
function toError(err: unknown): Error {
  if (err instanceof Error) return err;
  if (err !== null && typeof err === "object" && "name" in err && "message" in err) return err as Error;
  return new Error(String(err));
}

// ============================================================================
// WEB WORKER HOOKS
// ============================================================================

export interface UseWorkerReturn<TInput, TOutput> {
  post(data: TInput): void;
  result: () => TOutput | null;
  error: () => Error | null;
  loading: () => boolean;
  terminate(): void;
}

/**
 * The source text of a worker function — and the explicit trust decision the
 * worker helpers require.
 *
 * Every helper here turns a FUNCTION into a `blob:` worker by serializing its
 * source. The declared parameter type says "function", but nothing enforced it
 * at runtime, and plain JavaScript can pass anything: a string's `toString()`
 * returns the string itself, so `worker(untrustedText)` evaluated data as code
 * in a same-origin worker (cookies-bearing `fetch`, IndexedDB) — `eval()` with
 * no one having decided to call it.
 *
 * A function object is code that already shipped in the application bundle,
 * which is the trust decision these APIs rest on; anything else is refused.
 * The source is read through `Function.prototype.toString`, not the function's
 * own (overridable) `toString` property.
 */
function workerSource(fn: unknown, api: string): string {
  if (typeof fn !== "function") {
    throw new TypeError(
      `${api}: expected a function, got ${typeof fn}. Worker code must be a function defined in your ` +
        "source — a string would be evaluated as code.",
    );
  }
  return Function.prototype.toString.call(fn);
}

/**
 * worker creates a Web Worker from an inline function and provides
 * reactive state for its result, error, and loading status.
 *
 * The workerFn receives messages via the standard `onmessage` handler
 * and should call `postMessage` to send results back. It is serialized
 * into a Blob URL, so it must be self-contained (no closures).
 *
 * Each `post()` is expected to get one reply. `result` is the latest reply,
 * and `loading` stays true until every post has been answered, in whatever
 * order the replies arrive.
 *
 * **CSP Warning:** This function serializes the provided function via `.toString()`
 * and executes it inside a `blob:` URL Worker. This is equivalent to `eval()` and
 * is incompatible with strict Content Security Policies that restrict
 * `worker-src 'self'` or block `blob:` URLs. Additionally:
 * - Minifiers may break captured variable references (closures silently fail).
 * - Module-level imports are NOT accessible inside the worker.
 * - Never pass user-controlled or dynamically constructed functions — this
 *   would be equivalent to `eval()` on untrusted input.
 *
 * @param workerFn The function body to run inside the worker.
 *                 It receives `self` as the worker global scope.
 * @returns An object with post, result, error, loading, and terminate.
 */
export function worker<TInput = unknown, TOutput = unknown>(
  workerFn: (e: MessageEvent<TInput>) => void,
): UseWorkerReturn<TInput, TOutput> {
  // Validated before anything else: a non-function is refused synchronously,
  // never serialized. See `workerSource`.
  const fnBody = workerSource(workerFn, "worker");
  const [result, setResult] = signal<TOutput | null>(null);
  const [error, setError] = signal<Error | null>(null);
  const [loading, setLoading] = signal(false);

  let worker: Worker | null = null;
  let blobUrl: string | null = null;
  // Posts not answered yet, one reply each. `loading` stays true until every
  // one has been: clearing it on any reply reported "not loading" while a
  // later post was still running.
  let pending = 0;

  const revokeBlobUrl = () => {
    if (blobUrl) {
      URL.revokeObjectURL(blobUrl);
      blobUrl = null;
    }
  };

  try {
    if (typeof Worker === "undefined") {
      throw new Error("Web Workers are not supported in this environment");
    }

    const blob = new Blob([`self.onmessage = ${fnBody};`], { type: "application/javascript" });
    blobUrl = URL.createObjectURL(blob);
    worker = new Worker(blobUrl);

    worker.addEventListener("message", (e: MessageEvent<TOutput>) => {
      revokeBlobUrl();
      // Extra replies (a worker answering one post more than once) never take
      // the count below zero.
      if (pending > 0) pending--;
      // A reply is the latest outcome, so it clears any error left by a post
      // that failed to clone while this request was in flight — otherwise the
      // hook would show a good result and an unrelated call's error together.
      // Published as one batch so observers never see the mixed state.
      batch(() => {
        setResult(e.data);
        setError(null);
        setLoading(pending > 0);
      });
    });

    worker.addEventListener("error", (e: ErrorEvent) => {
      revokeBlobUrl();
      // Mirror workerFn behavior: terminate on uncaught error so subsequent
      // post() calls fail fast rather than silently target a broken worker.
      // Before publishing, so that a reader's post() is one of them.
      if (worker) {
        worker.terminate();
        worker = null;
      }
      // Nothing outstanding will be answered.
      pending = 0;
      batch(() => {
        setError(new Error(e.message || "Worker error"));
        setLoading(false);
      });
    });
  } catch (err) {
    revokeBlobUrl();
    setError(err instanceof Error ? err : new Error(String(err)));
  }

  function post(data: TInput): void {
    if (!worker) return;
    // Post before touching state: a payload that fails to clone was never sent,
    // so it must not flip `loading` on (nothing would ever clear it) or wipe the
    // state of a request that is still in flight.
    try {
      worker.postMessage(data);
    } catch (err) {
      setError(toError(err));
      return;
    }
    pending++;
    batch(() => {
      setLoading(true);
      setError(null);
      setResult(null);
    });
  }

  function terminate(): void {
    if (!worker) return;
    worker.terminate();
    worker = null;
    revokeBlobUrl();
    pending = 0;
    setLoading(false);
  }

  return { post, result, error, loading, terminate };
}

// ============================================================================
// USE WORKER FUNCTION
// ============================================================================

export interface UseWorkerFnReturn<TArgs extends unknown[], TResult> {
  run(...args: TArgs): Promise<TResult>;
  loading: () => boolean;
  terminate(): void;
}

/**
 * workerFn wraps a pure function so it runs inside a Web Worker.
 *
 * The function must be self-contained -- it cannot reference variables
 * from the outer scope. Arguments are serialized via postMessage.
 *
 * **Trust boundary:** the function's source is evaluated in a `blob:` worker,
 * which is equivalent to `eval()`. Only a function object is accepted — never
 * a string, and never a function built from untrusted input.
 *
 * @param fn A pure function to execute in a worker thread.
 * @returns An object with run, loading, and terminate.
 */
export function workerFn<TArgs extends unknown[], TResult>(
  fn: (...args: TArgs) => TResult,
): UseWorkerFnReturn<TArgs, TResult> {
  const fnStr = workerSource(fn, "workerFn");
  const [loading, setLoading] = signal(false);

  let worker: Worker | null = null;
  let blobUrl: string | null = null;

  const revokeBlobUrl = () => {
    if (blobUrl) {
      URL.revokeObjectURL(blobUrl);
      blobUrl = null;
    }
  };

  // FIFO queue of pending run() promises. The worker processes postMessage
  // in order, so the head of the queue corresponds to the next reply.
  const queue: { resolve: (v: TResult) => void; reject: (e: Error) => void }[] = [];

  try {
    if (typeof Worker === "undefined") {
      throw new Error("Web Workers are not supported in this environment");
    }

    const blob = new Blob(
      [
        `self.onmessage = function(e) {
  var fn = ${fnStr};
  var result = fn.apply(null, e.data);
  postMessage(result);
};`,
      ],
      { type: "application/javascript" },
    );
    blobUrl = URL.createObjectURL(blob);
    worker = new Worker(blobUrl);
    worker.addEventListener("message", (e: MessageEvent<TResult>) => {
      revokeBlobUrl();
      const head = queue.shift();
      if (queue.length === 0) setLoading(false);
      if (head) head.resolve(e.data);
    });
    worker.addEventListener("error", (e: ErrorEvent) => {
      // Worker error events do not carry a request id, so we cannot know
      // which pending run() failed. Reject ALL pending and terminate so
      // future run() calls fail fast rather than silently mis-routing.
      revokeBlobUrl();
      const err = new Error(e.message || "Worker error");
      // Before publishing: a run() a reader starts must fail now too. Posted to
      // the worker about to be terminated, it never settled.
      if (worker) {
        worker.terminate();
        worker = null;
      }
      while (queue.length > 0) queue.shift()!.reject(err);
      setLoading(false);
    });
  } catch {
    revokeBlobUrl();
  }

  function run(...args: TArgs): Promise<TResult> {
    return new Promise<TResult>((resolve, reject) => {
      if (!worker) {
        reject(new Error("Worker is not available"));
        return;
      }
      // Post before enqueueing: replies are matched to requests by queue
      // position, so a request that failed to clone must never occupy a slot —
      // the next reply would be handed to it and every later caller would
      // receive its predecessor's result.
      try {
        worker.postMessage(args);
      } catch (err) {
        reject(toError(err));
        return;
      }
      queue.push({ resolve, reject });
      setLoading(true);
    });
  }

  function terminate(): void {
    if (!worker) return;
    worker.terminate();
    worker = null;
    const err = new Error("Worker terminated");
    while (queue.length > 0) queue.shift()!.reject(err);
    revokeBlobUrl();
    setLoading(false);
  }

  return { run, loading, terminate };
}

// ============================================================================
// WORKER POOL
// ============================================================================

export interface WorkerPool<TInput, TOutput> {
  execute(data: TInput): Promise<TOutput>;
  terminate(): void;
}

/**
 * createWorkerPool creates a pool of workers for parallel task execution.
 *
 * Tasks are distributed across workers using round-robin scheduling.
 * Each worker is created from the same inline function.
 *
 * A worker whose script fails to load or parse — before it ever runs a task —
 * is dropped from the pool: the tasks given to it go to the remaining workers,
 * and when none remain every pending and later task is rejected with that
 * error. An error while a task runs rejects that task only.
 *
 * **Trust boundary:** as with `worker()`, the function's source is evaluated in
 * a `blob:` worker. Only a function object is accepted, never a string.
 *
 * @param workerFn The function body to run inside each worker.
 * @param poolSize Number of workers in the pool (defaults to navigator.hardwareConcurrency or 4).
 * @returns An object with execute and terminate.
 */
export function createWorkerPool<TInput = unknown, TOutput = unknown>(
  workerFn: (e: MessageEvent<TInput>) => void,
  poolSize?: number,
): WorkerPool<TInput, TOutput> {
  const fnBody = workerSource(workerFn, "createWorkerPool");
  const size = poolSize || (typeof navigator !== "undefined" && navigator.hardwareConcurrency) || 4;

  type Slot = { data: TInput; resolve: (v: TOutput) => void; reject: (e: Error) => void };
  const workers: Worker[] = [];
  const queues: Slot[][] = [];
  const inflight: (Slot | null)[] = [];
  // Whether each worker's script has run, and whether it failed to. A script
  // that does not parse never runs, and its worker answers nothing: tasks
  // posted to it waited forever. Each worker's listeners are attached when it
  // is created, so an error before its first task is seen.
  const started: boolean[] = [];
  const failed: boolean[] = [];
  // The error the last worker to fail started with, once none is left.
  let unavailable: Error | null = null;
  let currentIndex = 0;
  let alive = true;
  let blobUrl: string | null = null;
  // Workers whose script has neither run nor failed yet. The shared blob URL is
  // revoked only once this reaches zero: workers start in parallel, so the
  // first worker's ready message or error says nothing about whether the others
  // have loaded the URL yet, and revoking it then could fail their load too.
  let starting = 0;
  // Posted by the worker's script once it has run, before any task: told apart
  // from a reply by a token no task reply carries.
  const READY = `__sibu_pool_ready_${Math.random().toString(36).slice(2)}`;

  const revokeBlobUrl = () => {
    if (blobUrl) {
      URL.revokeObjectURL(blobUrl);
      blobUrl = null;
    }
  };

  /** One more worker has run its script or failed to: its last use of the URL. */
  const startupSettled = (): void => {
    starting--;
    if (starting === 0) revokeBlobUrl();
  };

  function dispatchNext(idx: number) {
    // Loop rather than recurse: each task that fails to clone releases the slot
    // immediately, so a run of bad payloads must not grow the stack.
    while (alive && !failed[idx] && !inflight[idx] && queues[idx].length > 0) {
      dispatchOne(idx);
    }
  }

  function dispatchOne(idx: number) {
    const slot = queues[idx].shift() as Slot;
    // A task that fails to clone was never sent, so it must not hold the slot:
    // the slot would stay in flight forever and its queue would never advance.
    // The caller's `dispatchNext` loop moves on to the next task.
    try {
      workers[idx].postMessage(slot.data);
    } catch (err) {
      slot.reject(toError(err));
      return;
    }
    inflight[idx] = slot;
  }

  /** The next worker still in the pool, round-robin; -1 when none is. */
  function nextWorker(): number {
    for (let tries = 0; tries < workers.length; tries++) {
      const idx = currentIndex % workers.length;
      currentIndex++;
      if (!failed[idx]) return idx;
    }
    return -1;
  }

  function assign(slot: Slot): void {
    const idx = nextWorker();
    if (idx === -1) {
      slot.reject(unavailable ?? new Error("Worker pool is not available"));
      return;
    }
    queues[idx].push(slot);
    dispatchNext(idx);
  }

  function onMessage(idx: number, e: MessageEvent<TOutput>): void {
    if (!started[idx]) {
      started[idx] = true;
      startupSettled();
      if ((e.data as unknown) === READY) return;
    }
    const slot = inflight[idx];
    inflight[idx] = null;
    slot?.resolve(e.data);
    dispatchNext(idx);
  }

  function onError(idx: number, e: ErrorEvent): void {
    const err = new Error(e.message || "Worker error");
    if (started[idx]) {
      // The task in flight threw: reject it, and carry on with the next.
      const slot = inflight[idx];
      inflight[idx] = null;
      slot?.reject(err);
      dispatchNext(idx);
      return;
    }
    // The script never ran: the worker is dropped, and what it was given —
    // which it never ran either — goes to the workers left.
    failed[idx] = true;
    startupSettled();
    workers[idx].terminate();
    if (failed.every(Boolean)) unavailable = err;
    const orphaned = inflight[idx] ? [inflight[idx] as Slot, ...queues[idx]] : queues[idx];
    inflight[idx] = null;
    queues[idx] = [];
    for (const slot of orphaned) assign(slot);
  }

  try {
    if (typeof Worker === "undefined") {
      throw new Error("Web Workers are not supported in this environment");
    }
    const blob = new Blob([`self.onmessage = ${fnBody};\nself.postMessage(${JSON.stringify(READY)});`], {
      type: "application/javascript",
    });
    blobUrl = URL.createObjectURL(blob);
    for (let i = 0; i < size; i++) {
      const w = new Worker(blobUrl);
      starting++;
      workers.push(w);
      queues.push([]);
      inflight.push(null);
      started.push(false);
      failed.push(false);
      w.addEventListener("message", (e: MessageEvent<TOutput>) => onMessage(i, e));
      w.addEventListener("error", (e: ErrorEvent) => onError(i, e));
    }
  } catch {
    // Workers created before the failure may still be loading the URL.
    if (starting === 0) revokeBlobUrl();
  }

  function execute(data: TInput): Promise<TOutput> {
    return new Promise<TOutput>((resolve, reject) => {
      if (!alive || workers.length === 0) {
        reject(new Error("Worker pool is not available"));
        return;
      }
      assign({ data, resolve, reject });
    });
  }

  function terminate(): void {
    alive = false;
    for (const w of workers) w.terminate();
    const err = new Error("Worker pool terminated");
    for (let i = 0; i < queues.length; i++) {
      const inf = inflight[i];
      if (inf) inf.reject(err);
      for (const s of queues[i]) s.reject(err);
      queues[i] = [];
      inflight[i] = null;
    }
    workers.length = 0;
    revokeBlobUrl();
  }

  return { execute, terminate };
}
