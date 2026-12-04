import { batch } from "../../reactivity/batch";
import { untracked } from "../../reactivity/track";
import { trackPending } from "../ssr-context";
import { effect } from "./effect";
import { signal } from "./signal";

export interface AsyncDerivedState<T> {
  /** Resolved value, or `initial` while loading. */
  value: () => T;
  /** True while the underlying promise is in-flight. */
  loading: () => boolean;
  /** The last caught error, or `null`. */
  error: () => unknown | null;
  /** Manually re-run the async computation. No-op after `dispose()`. */
  refresh: () => void;
  /**
   * Stop the derivation permanently: unsubscribe from every tracked source,
   * abort the in-flight run, and ignore any promise that resolves afterwards.
   *
   * Idempotent. An `asyncDerived` created inside a component or route must be
   * disposed when that scope tears down — otherwise it stays subscribed to its
   * sources for the lifetime of the page and keeps re-running.
   */
  dispose: () => void;
}

/** Per-run context handed to the factory. */
export interface AsyncDerivedContext {
  /**
   * Aborted when a newer run supersedes this one, or when the derivation is
   * disposed. Forward it to `fetch` (or any abortable API) to cancel work that
   * can no longer affect the result.
   */
  signal: AbortSignal;
}

/**
 * `asyncDerived` is the async counterpart of `derived`: it takes a factory
 * that returns a Promise and re-runs whenever its reactive dependencies
 * change. The returned object exposes reactive `value`, `loading`, and
 * `error` getters, plus a `refresh()` trigger.
 *
 * Stale responses are dropped: if a new run starts before an older one
 * resolves, the older one's result is ignored. This prevents flicker when
 * dependencies change rapidly (e.g. typing in a search box). The superseded
 * run's `AbortSignal` is also aborted, so abortable work (e.g. `fetch`) is
 * cancelled rather than merely ignored. The run-id guard is retained
 * regardless, because not every async API honours `AbortSignal` — aborting
 * alone does not close the stale-completion race.
 *
 * ## Dependency tracking and `await`
 *
 * Reactive reads are tracked **synchronously**, so only the reads that happen
 * BEFORE the factory's first `await` become dependencies:
 *
 * ```ts
 * asyncDerived(async () => {
 *   const a = sourceA();      // tracked — runs synchronously
 *   await something();
 *   const b = sourceB();      // NOT tracked — the tracking context is gone
 * });
 * ```
 *
 * This is a property of synchronous tracking, not a bug: SibuJS does not
 * install async-context machinery to follow reads across suspension points.
 * Read every dependency up front (before the first `await`) if the derivation
 * must react to it, or call `refresh()` explicitly.
 *
 * ## Ownership
 *
 * `asyncDerived` subscribes to its sources until `dispose()` is called. It is
 * not attached to an enclosing scope automatically — dispose it from the
 * owning component's cleanup.
 *
 * ## Server rendering
 *
 * The derivation also runs during a server render. Under
 * `renderToStringAsync()` / `renderToDocumentAsync()` (and the streaming
 * renderer) each run is registered with the request, so the render waits for
 * it and serializes the resolved `value` (or the `error` state). The result is
 * not transferred to the browser: the client starts from `initial` and computes
 * again. For data the browser should reuse, use `query()` or `resource()` with
 * a key. A synchronous `renderToString()` does not wait, so it shows `initial`.
 *
 * Unlike `query()` or `resource()`, `asyncDerived` has no caching or retry
 * logic — it's a minimal async-reactivity primitive suited for ad-hoc
 * derivations (parsing, formatting, validation against a server).
 *
 * @param factory Async function returning the derived value
 * @param initial Value used while the first computation is pending
 *
 * @example
 * ```ts
 * const [query, setQuery] = signal("");
 * const results = asyncDerived(async () => {
 *   const q = query();
 *   if (!q) return [];
 *   const r = await fetch(`/api/search?q=${encodeURIComponent(q)}`);
 *   return r.json();
 * }, []);
 * ```
 *
 * @returns An accessor exposing the async result along with its loading and
 * error state.
 */
export function asyncDerived<T>(
  factory: (context: AsyncDerivedContext) => Promise<T>,
  initial: T,
): AsyncDerivedState<T> {
  const [value, setValue] = signal<T>(initial);
  const [loading, setLoading] = signal(false);
  const [error, setError] = signal<unknown | null>(null);
  const [tick, setTick] = signal(0);

  let runId = 0;
  let disposed = false;
  // Controller for the run currently in flight, so a superseding run or a
  // dispose can cancel it rather than just discarding its result.
  let controller: AbortController | null = null;

  const abortInFlight = (): void => {
    if (controller === null) return;
    const c = controller;
    controller = null;
    try {
      c.abort();
    } catch {
      // An environment with a non-conforming AbortController must not be able
      // to break teardown.
    }
  };

  const run = (): void => {
    const ticked = tick(); // track so `refresh()` re-runs
    if (disposed) return;

    // Supersede the previous run before starting a new one. First by number, so
    // an abort listener that starts a newer run (or disposes) is seen below.
    const currentRun = ++runId;
    // `stale` covers both races at once: a newer run having started, and the
    // whole derivation having been disposed. A promise that settles after
    // either must not write state: that is what makes disposal final.
    const stale = (): boolean => disposed || currentRun !== runId;

    // Untracked: a signal an abort listener reads is not a dependency. One
    // that calls `refresh()` queues a re-run of this effect, which starts the
    // request this run would only have started to abort.
    untracked(abortInFlight);
    if (stale() || untracked(tick) !== ticked) return;
    const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
    controller = ac;

    batch(() => {
      setLoading(true);
      setError(null);
    });

    let promise: Promise<T>;
    try {
      promise = factory({ signal: ac ? ac.signal : (undefined as unknown as AbortSignal) });
    } catch (err) {
      if (stale()) return;
      batch(() => {
        setError(() => err);
        setLoading(false);
      });
      return;
    }

    // The settlement chain, not the factory's promise, is what a server render
    // waits for, so the state is committed before it serializes. It never
    // rejects. Outside a request scope `trackPending` is a no-op.
    trackPending(
      Promise.resolve(promise).then(
        (result) => {
          if (stale()) return;
          controller = null;
          batch(() => {
            // Wrapped: a function result is a value, not an updater.
            setValue(() => result);
            setLoading(false);
          });
        },
        (err) => {
          if (stale()) return;
          controller = null;
          batch(() => {
            setError(() => err);
            setLoading(false);
          });
        },
      ),
      "asyncDerived",
      false,
    );
  };

  // `server: true`: a plain effect is a no-op under SSR, which left `value` at
  // `initial` in every server render. Each run's settlement is registered with
  // the request (`trackPending`) so an async server render waits for it.
  const stopEffect = effect(run, { server: true });

  return {
    value,
    loading,
    error,
    refresh: () => {
      if (disposed) return;
      // Announced here, before the effect runs: readers of `loading` and `error`
      // run at once, and one that disposes this must come before the factory.
      // What the effect publishes reaches them only once its run is over.
      batch(() => {
        setLoading(true);
        setError(null);
      });
      if (!disposed) setTick((n) => n + 1);
    },
    dispose: () => {
      if (disposed) return;
      disposed = true;
      // Unsubscribe FIRST so a source that changes during teardown cannot
      // schedule another run, then cancel whatever is still in flight.
      stopEffect();
      abortInFlight();
    },
  };
}
