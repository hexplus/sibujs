import { effect } from "../core/signals/effect";
import { signal } from "../core/signals/signal";
import { isSSR, requestSlot, trackPending } from "../core/ssr-context";
import { batch } from "../reactivity/batch";
import { untracked } from "../reactivity/track";
import { registerTransferCollector, takeTransferred } from "../utils/transfer";
import { isAbortError, linkSignal, untilAborted } from "./abort";
import { runCallback, runSelect } from "./callbacks";
import type { RetryOptions } from "./retry";
import { withRetry } from "./retry";
import { applyStructuralSharing, type StructuralSharingOption } from "./structuralSharing";

/** This request's keyed resource values, transferred to the browser as section `r`. */
function transferSlot(): Map<string, unknown> | undefined {
  return requestSlot("resource:transfer", () => new Map<string, unknown>());
}

/** This request's transfer keys that must not cross (see {@link withholdTransfer}). */
function withheldSlot(): Set<string> | undefined {
  return requestSlot("resource:transfer:withheld", () => new Set<string>());
}

registerTransferCollector("r", () => {
  const slot = transferSlot();
  if (!slot || slot.size === 0) return undefined;
  const withheld = withheldSlot();
  const out: Record<string, unknown> = {};
  let any = false;
  for (const [key, value] of slot) {
    if (withheld?.has(key)) continue;
    out[key] = value;
    any = true;
  }
  return any ? out : undefined;
});

/**
 * Keep `key` out of this request's transferred state, whatever is or will be
 * stored under it: the browser then fetches it itself. For a key whose owner
 * is ambiguous (two loaders resolved to it). Server only; a no-op outside a
 * request.
 * @internal
 */
export function withholdTransfer(key: string): void {
  withheldSlot()?.add(key);
}

/**
 * Lifecycle callbacks follow the shared data-layer contract: an exception
 * thrown by `onStart`, `onSuccess`, `onError`, or `onSettled` never changes the
 * success/failure state of the fetch itself, and is reported separately via
 * `console.error`. See `QueryOptions` for the full statement.
 */
export interface ResourceOptions<T> {
  /** Initial data value before first fetch. Default: undefined */
  initialValue?: T;
  /**
   * Retry options for failed fetches. On by default: 3 retries with
   * exponential backoff (1 s, 2 s, 4 s), as for `query()`; `{ maxRetries: 0 }`
   * reports the first failure at once.
   */
  retry?: RetryOptions;
  /**
   * An extra cancellation signal for this resource's requests. When it aborts,
   * the request in flight is cancelled as `abort()` cancels it: the fetcher's
   * own signal aborts, `loading` clears, `onSettled` runs, and a late result
   * is discarded; the fetcher's signal carries the same `reason`. A signal
   * already aborted starts no request: `refetch()` resolves at once and
   * `loading`, `onStart` and `onSettled` are left alone. The listener is
   * removed when each request ends.
   */
  signal?: AbortSignal;
  /**
   * Whether to fetch immediately on creation. Default: true. With a source,
   * `false` skips only the fetch for the source's first value; each later
   * change of the source fetches, and `refetch()` always does.
   */
  immediate?: boolean;
  /** Called when a fetch starts */
  onStart?: () => void;
  /** Called on successful fetch */
  onSuccess?: (data: T) => void;
  /** Called on fetch error */
  onError?: (error: Error) => void;
  /** Called once a fetch is over: on success, on error, or at `abort()` */
  onSettled?: () => void;
  /**
   * Keep data referentially stable across refetches. Default: `true`.
   *
   * Each fetched result — from `refetch()` or a source change — is
   * reconciled against the value already held: a deeply equal result keeps
   * the previous reference and notifies nobody, and a partially changed one
   * reuses every unchanged nested object or array. Only plain objects and
   * arrays are compared; Date, Map, Set and class instances compare by
   * identity. Cyclic data is safe: the containers on a cycle are taken as-is.
   * Same contract as `QueryOptions.structuralSharing`.
   *
   * `mutate()` is an explicit write, not a fetch: when it hands over a new
   * top-level reference, `data` always becomes a new top-level reference and
   * notifies — even if every child is unchanged, as after
   * `prev.items.push(x); return { ...prev }`. Unchanged nested subtrees are
   * still reused beneath it.
   *
   * - `false` commits every result as-is.
   * - A function `(prev, next) => T` replaces the default reconciliation;
   *   return `prev` to report "unchanged" (ignored for a `mutate()` of a new
   *   reference). If it throws, the error is reported and `next` is committed
   *   unshared.
   */
  structuralSharing?: StructuralSharingOption<T>;
  /**
   * Transfer key. With a key, the value a server render fetched is embedded in
   * the document, and the browser starts from it instead of fetching again
   * (its initial fetch is skipped; `refetch()` and source changes still
   * fetch). Must be unique per page; the data must be JSON-serializable.
   */
  key?: string;
}

export interface Resource<T> {
  /** Reactive getter for the fetched data */
  data: () => T | undefined;
  /** Reactive getter for the loading state */
  loading: () => boolean;
  /** Reactive getter for the error state */
  error: () => Error | undefined;
  /** Manually trigger a refetch */
  refetch: () => Promise<void>;
  /** Mutate the cached data without refetching */
  mutate: (value: T | ((prev: T | undefined) => T)) => void;
  /**
   * Cancel the in-flight request: its signal aborts, `loading` clears at once
   * and `onSettled` runs. Whatever the fetcher settles with afterwards is
   * discarded, even if it ignored the signal. No effect when nothing is in flight.
   */
  abort: () => void;
  /** Cleanup all subscriptions and abort pending requests */
  dispose: () => void;
}

/**
 * Reactive async data primitive. Wraps a fetcher function and exposes
 * `data()`, `loading()`, `error()` signals.
 *
 * Overload 1: fetcher with no source signal (manual or immediate fetch).
 */
export function resource<T>(
  fetcher: (info: { signal: AbortSignal }) => Promise<T>,
  options?: ResourceOptions<T>,
): Resource<T>;

/**
 * Overload 2: fetcher with a reactive source signal.
 * Auto-refetches when the source changes.
 */
export function resource<T, S>(
  source: () => S,
  fetcher: (source: S, info: { signal: AbortSignal; prev: T | undefined }) => Promise<T>,
  options?: ResourceOptions<T>,
): Resource<T>;

export function resource<T, S = void>(
  sourceOrFetcher: (() => S) | ((info: { signal: AbortSignal }) => Promise<T>),
  fetcherOrOptions?:
    | ((source: S, info: { signal: AbortSignal; prev: T | undefined }) => Promise<T>)
    | ResourceOptions<T>,
  maybeOptions?: ResourceOptions<T>,
): Resource<T> {
  // Disambiguate overloads
  let source: (() => S) | null = null;
  let fetcher: (source: S, info: { signal: AbortSignal; prev: T | undefined }) => Promise<T>;
  let options: ResourceOptions<T>;

  if (typeof fetcherOrOptions === "function") {
    source = sourceOrFetcher as () => S;
    fetcher = fetcherOrOptions;
    options = maybeOptions ?? {};
  } else {
    const rawFetcher = sourceOrFetcher as (info: { signal: AbortSignal }) => Promise<T>;
    fetcher = (_source: S, info: { signal: AbortSignal; prev: T | undefined }) => rawFetcher(info);
    options = (fetcherOrOptions as ResourceOptions<T>) ?? {};
  }

  // A value a server render transferred for this key replaces the initial
  // value and the initial fetch.
  const transferred = options.key !== undefined ? takeTransferred("r", options.key) : undefined;
  const hydrated = transferred !== undefined;
  const initialValue = hydrated ? (transferred as T) : options.initialValue;
  const onServer = isSSR();

  const [data, setData] = signal<T | undefined>(initialValue);
  const [loading, setLoading] = signal(false);
  const [error, setError] = signal<Error | undefined>(undefined);

  // Non-reactive data tracker to avoid registering deps inside effects
  let currentData: T | undefined = initialValue;

  /**
   * The only writer of `data`. A refetch used to commit a fresh reference even
   * when the payload was identical, so every binding over `data` re-ran and a
   * `when(() => r.data(), …)` branch rebuilt, discarding in-progress input.
   * Reconciling first makes an equal fetched result a no-op write; `explicit`
   * marks a `mutate()`, which must commit a new reference whenever it was given
   * one (see `applyStructuralSharing`). Untracked because `mutate()` may be
   * called from inside a caller's effect, and a custom sharing function must
   * not subscribe it.
   */
  function commitData(next: T, explicit: boolean): T {
    return writeData(share(next, explicit));
  }

  /** `next` reconciled with the data held. Runs a custom `structuralSharing`: application code. */
  function share(next: T, explicit: boolean): T {
    const sharing = options.structuralSharing ?? true;
    const shared = untracked(() =>
      runSelect("resource structuralSharing", () => applyStructuralSharing(sharing, currentData, next, explicit)),
    );
    return shared.ok ? shared.value : next;
  }

  function writeData(value: T): T {
    currentData = value;
    // Wrapped: a function value is stored, not run as an updater.
    setData(() => value);
    if (onServer && options.key !== undefined) transferSlot()?.set(options.key, value);
    return value;
  }

  let abortController: AbortController | null = null;
  let disposed = false;
  let effectCleanup: (() => void) | null = null;
  let fetchVersion = 0;
  // A fetch that started while another one was starting, and so replaced it.
  let replacement: Promise<void> | null = null;

  async function doFetch(sourceValue: S): Promise<void> {
    // An extra signal that has already aborted starts nothing: no `loading`,
    // no `onStart`, no `onSettled` (one that refetches would otherwise loop).
    if (disposed || options.signal?.aborted) return;

    // Take over first, then abort the previous request: its abort listeners run
    // at once, and may dispose this, abort it or start a newer request.
    const previous = abortController;
    abortController = new AbortController();
    const version = ++fetchVersion;
    const signal = abortController.signal;
    const prev = currentData;
    replacement = null;
    previous?.abort();
    if (disposed) return;
    // `refetch()` then waits for the fetch that took its place.
    if (version !== fetchVersion) return replacement ?? undefined;

    batch(() => {
      setLoading(true);
      setError(undefined);
    });
    // So may the readers of `loading` and `error`.
    if (disposed) return;
    if (version !== fetchVersion) return replacement ?? undefined;
    // Isolated, and deliberately outside the try: an onStart that throws must
    // not cancel the fetch it was only meant to announce. `doFetch` is invoked
    // unawaited from an effect, so an escaping exception here became an
    // unhandled rejection rather than a catchable error.
    runCallback("resource onStart", () => options.onStart?.());
    if (disposed) return;
    if (version !== fetchVersion) return replacement ?? undefined;

    // The caller's extra signal, for this request only: it cancels it as
    // `abort()` does, if it is still the current one.
    const ownController = abortController;
    const unlink = options.signal
      ? linkSignal(options.signal, () => {
          if (abortController === ownController) abort(options.signal?.reason);
        })
      : undefined;
    if (disposed) return;
    if (version !== fetchVersion) return replacement ?? undefined;

    try {
      const request = withRetry(() => fetcher(sourceValue, { signal, prev }), options.retry, undefined, signal);
      // So may the fetcher, before it returns: then this request is abandoned.
      if (disposed || version !== fetchVersion) {
        request.catch(() => {});
        return disposed ? undefined : (replacement ?? undefined);
      }
      // With the caller's signal linked, the request ends when it is cancelled
      // (`dispose()`, `abort()`, a newer fetch), whatever the fetcher does: the
      // `finally` below then removes the listener from that long-lived signal
      // at once, rather than when (or if) the fetcher settles.
      const result = await (options.signal ? untilAborted(request, signal) : request);

      // Guard against stale responses
      if (version !== fetchVersion || disposed) return;

      // A custom `structuralSharing` is application code, and may have
      // cancelled this request (`abort()`, `dispose()`, the caller's signal):
      // checked again right before anything is written.
      const shared = share(result, false);
      if (version !== fetchVersion || disposed) return;
      let committed: T = shared;
      batch(() => {
        committed = writeData(shared);
        setLoading(false);
      });
      // Isolated: the fetch succeeded and the data is committed. A throwing
      // onSuccess used to fall into the catch below, which then overwrote that
      // success with the callback's own error and invoked onError with it.
      runCallback("resource onSuccess", () => options.onSuccess?.(committed));
    } catch (err) {
      if (version !== fetchVersion || disposed) return;
      if (isAbortError(err)) {
        if (version === fetchVersion) setLoading(false);
        return;
      }

      const errorObj = err instanceof Error ? err : new Error(String(err));
      batch(() => {
        setError(errorObj);
        setLoading(false);
      });
      runCallback("resource onError", () => options.onError?.(errorObj));
    } finally {
      unlink?.();
      // `dispose()` aborts but does not bump `fetchVersion`, so the version check
      // alone would still run onSettled when the aborted (or abort-ignoring)
      // request settles — application code against a torn-down owner.
      if (version === fetchVersion) {
        abortController = null;
        if (!disposed) runCallback("resource onSettled", () => options.onSettled?.());
      }
    }
  }

  // Each fetch is registered with a server render, which waits for it.
  //
  // Untracked: the synchronous start of a fetch (the fetcher's first slice,
  // `onStart`) must not subscribe whoever triggered it. From `refetch()` inside
  // a caller's effect that was the caller; from the source effect below it was
  // that effect, which then re-fetched on every signal the fetcher read.
  const run = (sourceValue: S): Promise<void> => {
    const version = fetchVersion + 1;
    const pending = untracked(() => doFetch(sourceValue));
    // Unless a newer fetch started, or this one was aborted, while it did.
    if (version === fetchVersion) replacement = pending;
    return trackPending(pending, "resource", false);
  };

  if (source) {
    // Auto-refetch when source changes. Runs on the server too (`server`), so
    // a server render fetches and awaits the first value. A transferred value
    // stands in for the first fetch, and `immediate: false` skips it — the
    // source is still read, so its later changes fetch. That option used to be
    // read only without a source, so a source-driven resource always fetched
    // on creation.
    let skipFirst = hydrated || options.immediate === false;
    effectCleanup = effect(
      () => {
        const sourceValue = (source as () => S)();
        if (skipFirst) {
          skipFirst = false;
          return;
        }
        run(sourceValue);
      },
      { server: true },
    );
  } else if (options.immediate !== false && !hydrated) {
    // No source, fetch once immediately
    run(undefined as S);
  }

  // A declaration, not a property: `options.signal` may call it while the first
  // fetch starts, before the returned object exists.
  function abort(reason?: unknown): void {
    const controller = abortController;
    if (disposed || !controller) return;
    // Invalidate first, so a fetcher that ignores the signal cannot commit
    // later and a refetch started by an abort listener stays current.
    abortController = null;
    replacement = null;
    fetchVersion++;
    setLoading(false);
    // The caller's signal's reason, so the fetcher can tell why.
    controller.abort(reason);
    // A loading observer or abort listener may have disposed this resource.
    if (!disposed) runCallback("resource onSettled", () => options.onSettled?.());
  }

  return {
    data,
    loading,
    error,
    // The source is read untracked: an imperative refetch() called from an
    // effect or derived used to subscribe that caller to the source, so a
    // source change fetched twice — once from the resource's own effect and
    // once from the caller re-running, the second aborting the first.
    refetch: () => run(source ? untracked(source as () => S) : (undefined as S)),
    mutate: (value) => {
      const newValue = typeof value === "function" ? (value as (prev: T | undefined) => T)(currentData) : value;
      commitData(newValue, true);
    },
    abort: () => abort(),
    dispose: () => {
      disposed = true;
      abortController?.abort();
      effectCleanup?.();
    },
  };
}
