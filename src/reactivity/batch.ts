import type { ReactiveSignal } from "./signal";
import { drainBatchedNotifications, queueBatchedNotification } from "./track";

// Batch coordination state is plain module-local — the same first-copy-wins
// function-sharing as track.ts (see its file header) keeps it a single source
// of truth across duplicate runtime instances: the first copy publishes its
// batch functions on a globalThis registry and every later copy re-exports
// them, so all copies funnel through ONE copy's batchDepth.
let batchDepth = 0;

/**
 * Batch multiple state updates into a single notification pass.
 * Effects and bindings run once, after the batch completes, preventing
 * excessive re-renders during bulk updates. Reads inside the batch are always
 * current: a signal returns what was just written, and a `derived` that depends
 * on it recomputes when read.
 *
 * Can be nested — only the outermost batch triggers notifications.
 *
 * @param fn Function containing state updates to batch
 * @returns The return value of fn
 *
 * @example
 * ```ts
 * const [name, setName] = signal("Alice");
 * const [age, setAge] = signal(25);
 *
 * const result = batch(() => {
 *   setName("Bob");
 *   setAge(30);
 *   return "done";
 * }); // Only one notification pass, result === "done"
 * ```
 */
function batchImpl<T>(fn: () => T): T {
  batchDepth++;
  try {
    return fn();
  } finally {
    batchDepth--;
    if (batchDepth === 0) {
      drainBatchedNotifications();
    }
  }
}

/**
 * During a batch, invalidate what depends on the signal now and defer running
 * its effects. If not batching, returns false so the caller can notify
 * immediately.
 */
function enqueueBatchedSignalImpl(signal: ReactiveSignal): boolean {
  if (batchDepth === 0) return false;
  queueBatchedNotification(signal);
  return true;
}

/**
 * Check if we're currently inside a batch.
 */
function isBatchingImpl(): boolean {
  return batchDepth > 0;
}

// ---------- Shared-instance registry (see track.ts) -----------------------

interface BatchApi {
  batch: typeof batchImpl;
  enqueueBatchedSignal: typeof enqueueBatchedSignalImpl;
  isBatching: typeof isBatchingImpl;
}

const BATCH_REGISTRY_KEY = Symbol.for("sibujs.reactive.batch.v1");

function resolveBatchApi(): BatchApi {
  const g = globalThis as typeof globalThis & { [BATCH_REGISTRY_KEY]?: BatchApi };
  const existing = g[BATCH_REGISTRY_KEY];
  if (existing) return existing;
  const local: BatchApi = {
    batch: batchImpl,
    enqueueBatchedSignal: enqueueBatchedSignalImpl,
    isBatching: isBatchingImpl,
  };
  g[BATCH_REGISTRY_KEY] = local;
  return local;
}

const API: BatchApi = resolveBatchApi();

export const batch: BatchApi["batch"] = API.batch;
export const enqueueBatchedSignal: BatchApi["enqueueBatchedSignal"] = API.enqueueBatchedSignal;
export const isBatching: BatchApi["isBatching"] = API.isBatching;
