// ============================================================================
// CONCURRENT RENDERING UTILITIES
// ============================================================================

import { effect } from "../core/signals/effect";
import { type DisposableAccessor, signal } from "../core/signals/signal";
import { requestSlot } from "../core/ssr-context";
import { globalSingleton } from "../utils/globalSingleton";
import { Priority, scheduleUpdate } from "./scheduler";

/**
 * Mark a state update as non-urgent.
 * The callback is scheduled at NORMAL priority so it won't block
 * high-priority work like user input handling.
 */
export function startTransition(callback: () => void): void {
  scheduleUpdate(Priority.NORMAL, callback);
}

/**
 * Returns a deferred getter for a reactive value.
 * The deferred value mirrors the source but updates at LOW priority,
 * allowing the UI to remain responsive while expensive derived state
 * catches up.
 *
 * Uses an effect to subscribe to the source getter. When the source
 * changes, a LOW-priority update is scheduled. The deferred signal
 * only updates when the scheduler flushes, so fast bursts of source
 * changes collapse into a single deferred update.
 *
 * The source keeps the subscription for as long as it lives, so call `dispose()`
 * on the returned getter when whatever reads it goes away. It ends the
 * subscription and drops an update still waiting to run; the getter keeps its
 * last value.
 *
 * @example
 * ```ts
 * const results = deferredValue(query);
 * onCleanup(() => results.dispose(), element);
 * ```
 */
export function deferredValue<T>(getter: () => T): DisposableAccessor<T> {
  const [deferred, setDeferred] = signal<T>(getter());
  let latest: T = deferred();
  let cancel: (() => void) | null = null;
  let disposed = false;

  const stop = effect(() => {
    latest = getter();
    // One update is waiting already: it takes the latest value when it runs.
    if (cancel !== null || disposed) return;
    cancel = scheduleUpdate(Priority.LOW, () => {
      cancel = null;
      // Wrapped: a function value is stored, not run as an updater.
      setDeferred(() => latest);
    });
  });

  // Non-enumerable, like the other disposable getters (`debounce`, `throttle`).
  Object.defineProperty(deferred, "dispose", {
    value: () => {
      disposed = true;
      stop();
      cancel?.();
      cancel = null;
    },
    enumerable: false,
  });

  return deferred as DisposableAccessor<T>;
}

/**
 * Provides a `startTransition` wrapper paired with a reactive
 * `isPending` flag that is `true` while the transition is in flight. With
 * several in flight it stays `true` until the last one ends. A callback that
 * throws is reported by the scheduler and ends its transition like any other.
 *
 * Usage:
 *   const [isPending, startTransition] = transitionState();
 *   startTransition(() => { setSomeState(newValue); });
 *   if (isPending()) { // show spinner }
 */
export function transitionState(): [isPending: () => boolean, startTransition: (cb: () => void) => void] {
  const [isPending, setIsPending] = signal(false);
  let outstanding = 0;

  function transition(callback: () => void): void {
    outstanding++;
    setIsPending(true);

    scheduleUpdate(Priority.NORMAL, () => {
      try {
        callback();
      } finally {
        // Complete after the callback's work has been flushed at NORMAL
        // priority, also when it threw: the error goes on to the scheduler.
        scheduleUpdate(Priority.NORMAL, () => {
          outstanding--;
          if (outstanding === 0) setIsPending(false);
        });
      }
    });
  }

  return [isPending, transition];
}

// ============================================================================
// UNIQUE ID GENERATION
// ============================================================================

// Counter + prefix shared via globalSingleton so a duplicated copy of this
// module doesn't restart at 0 and mint colliding ids — which would desync
// server/client during hydration (the exact thing resetIdCounter guards).
const _ids = globalSingleton(Symbol.for("sibujs.uniqueId.v1"), () => ({
  counter: 0,
  prefix: "sibu",
}));

/**
 * The counter and prefix in use: the running server request's own, so that
 * requests whose work interleaves do not change each other's IDs, or the page's.
 */
function ids(): { counter: number; prefix: string } {
  return requestSlot("uniqueId", () => ({ counter: 0, prefix: _ids.prefix })) ?? _ids;
}

/**
 * Reset the ID counter. Inside a server request (`runInSSRContext`) it resets
 * that request's counter, which starts at 0 anyway.
 */
export function resetIdCounter(): void {
  ids().counter = 0;
}

/**
 * Set a custom prefix for generated IDs.
 * Useful when multiple SibuJS apps coexist on the same page.
 *
 * Inside a server request the prefix applies to that request. Set at startup, it
 * applies to the page and to every request that sets none of its own.
 */
export function setIdPrefix(prefix: string): void {
  ids().prefix = prefix;
}

/**
 * Generate a unique, stable ID for use in accessibility attributes.
 *
 * Every server request (`runInSSRContext`) counts from 0 on its own, so its IDs
 * match those of a browser that renders the same components.
 *
 * @param suffix Optional suffix appended to the generated ID
 * @returns A unique ID string like "sibu-0", "sibu-1-label"
 *
 * @example
 * ```ts
 * const id = id();
 * label({ htmlFor: id }, "Name");
 * input({ id, type: "text" });
 * ```
 */
export function uniqueId(suffix?: string): string {
  const own = ids();
  const id = `${own.prefix}-${own.counter++}`;
  return suffix ? `${id}-${suffix}` : id;
}
