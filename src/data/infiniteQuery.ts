import { derived } from "../core/signals/derived";
import { effect } from "../core/signals/effect";
import { signal } from "../core/signals/signal";
import { batch } from "../reactivity/batch";
import { untracked } from "../reactivity/track";
import { createAbortError, isAbortError, linkSignal, untilAborted } from "./abort";
import { runCallback } from "./callbacks";
import type { RetryOptions } from "./retry";
import { withRetry } from "./retry";

/**
 * Lifecycle callbacks follow the shared data-layer contract: an exception
 * thrown by `onSuccess` or `onError` never changes the success/failure state of
 * the page fetch itself — a page that was appended stays appended — and is
 * reported separately via `console.error`. See `QueryOptions` for the full
 * statement.
 */
export interface InfiniteQueryOptions<TData, TPageParam = number> {
  /** Get the param for the next page. Return undefined to signal end. */
  getNextPageParam: (lastPage: TData, allPages: TData[]) => TPageParam | undefined;
  /** Get the param for the previous page. Optional. */
  getPreviousPageParam?: (firstPage: TData, allPages: TData[]) => TPageParam | undefined;
  /** Initial page param. Default: 0 (for number) */
  initialPageParam?: TPageParam;
  /**
   * Maximum number of pages to retain. When exceeded, the oldest page is
   * dropped from the opposite end (sliding window) to bound memory. Unset =
   * unbounded.
   */
  maxPages?: number;
  /**
   * Whether the query may load its first page. Default: `true`.
   *
   * A function is reactive: while it returns `false` the query stays idle, and
   * each time it turns `true` the query loads from `initialPageParam`, as a key
   * change does. A key change while disabled still clears the pages and
   * restarts pagination at once; only the fetch waits until it turns `true`.
   */
  enabled?: boolean | (() => boolean);
  /**
   * Retry options. On by default: 3 retries with exponential backoff (1 s,
   * 2 s, 4 s), as for `query()`; `{ maxRetries: 0 }` reports the first failure
   * at once.
   */
  retry?: RetryOptions;
  /**
   * An extra cancellation signal for this query's page requests. When it
   * aborts, the page request in flight is cancelled as an `AbortError` from
   * the fetcher would cancel it: the fetching flags come down, the pages stay
   * as they were, and `error()` stays `undefined` (a request clears it when it
   * starts). A signal already aborted cancels each request as it starts. The listener is removed when each request ends.
   */
  signal?: AbortSignal;
  /** Called on successful page fetch */
  onSuccess?: (data: TData[]) => void;
  /** Called on fetch error */
  onError?: (error: Error) => void;
}

export interface InfiniteQueryResult<TData> {
  /** All fetched pages combined */
  data: () => TData[] | undefined;
  /** Individual pages array */
  pages: () => TData[];
  /** True when loading the first page */
  loading: () => boolean;
  /** True when any fetch is in progress */
  fetching: () => boolean;
  /** True when fetching the next page */
  fetchingNextPage: () => boolean;
  /** True when fetching the previous page */
  fetchingPreviousPage: () => boolean;
  /** Error from the last fetch */
  error: () => Error | undefined;
  /** Whether there are more pages to fetch */
  hasNextPage: () => boolean;
  /** Whether there are previous pages */
  hasPreviousPage: () => boolean;
  /** Fetch the next page */
  fetchNextPage: () => Promise<void>;
  /** Fetch the previous page */
  fetchPreviousPage: () => Promise<void>;
  /** Refetch all pages */
  refetch: () => Promise<void>;
  /** Cleanup */
  dispose: () => void;
}

export function infiniteQuery<TData, TPageParam = number>(
  key: string | (() => string),
  fetcher: (ctx: { signal: AbortSignal; pageParam: TPageParam }) => Promise<TData>,
  options: InfiniteQueryOptions<TData, TPageParam>,
): InfiniteQueryResult<TData> {
  const {
    getNextPageParam,
    getPreviousPageParam,
    initialPageParam = 0 as TPageParam,
    maxPages,
    enabled = true,
    retry: retryOptions,
    onSuccess,
    onError,
    signal: extraSignal,
  } = options;

  const resolveKey = typeof key === "function" ? key : () => key;
  // Through a derived so the effect re-runs only when the boolean flips, not
  // on every change of a signal the function happens to read.
  const enabledGate = typeof enabled === "function" ? derived(() => Boolean(enabled())) : null;
  const isEnabled = enabledGate ?? (() => enabled);

  const [pages, setPages] = signal<TData[]>([]);
  const [isFetching, setIsFetching] = signal(false);
  const [isFetchingNext, setIsFetchingNext] = signal(false);
  const [isFetchingPrev, setIsFetchingPrev] = signal(false);
  const [error, setError] = signal<Error | undefined>(undefined);
  const [nextPageParam, setNextPageParam] = signal<TPageParam | undefined>(initialPageParam);
  const [prevPageParam, setPrevPageParam] = signal<TPageParam | undefined>(undefined);

  const data = derived(() => {
    const p = pages();
    return p.length > 0 ? p : undefined;
  });
  const loading = derived(() => isFetching() && pages().length === 0);
  const hasNextPage = derived(() => nextPageParam() !== undefined);
  const hasPreviousPage = derived(() => prevPageParam() !== undefined);

  let abortController: AbortController | null = null;
  let disposed = false;
  let runId = 0;
  // Tracks the in-flight fetch so the public fetchNextPage/fetchPreviousPage
  // can dedup instead of aborting a running fetch and silently dropping a page.
  // Reserved by the fetch that takes over, before any application code runs.
  let inFlight: Promise<void> | null = null;

  /** The request a replaced one gave way to. A disposed query has none. */
  const running = (): Promise<void> => (disposed ? null : inFlight) ?? Promise.resolve();

  function fetchPage(pageParam: TPageParam, direction: "next" | "prev" | "initial"): Promise<void> {
    if (disposed) return Promise.resolve();

    // Take over first, then abort the previous request: its abort listeners run
    // at once, and may dispose this, join this fetch or start a newer one.
    const previous = abortController;
    const controller = new AbortController();
    abortController = controller;
    const signal = controller.signal;
    const myRun = ++runId;
    const stale = (): boolean => disposed || myRun !== runId;
    let settle!: (next?: Promise<void>) => void;
    const operation = new Promise<void>((resolve) => {
      settle = resolve;
    });
    inFlight = operation;

    void (async () => {
      let next: Promise<void> | undefined;
      let unlink: (() => void) | undefined;
      try {
        // Untracked, as the fetcher is below: a signal an abort listener reads
        // is not part of the key either.
        untracked(() => previous?.abort());
        if (!stale()) {
          batch(() => {
            setIsFetching(true);
            if (direction === "next") setIsFetchingNext(true);
            if (direction === "prev") setIsFetchingPrev(true);
            setError(undefined);
          });
        }
        // The caller's extra signal, for this request only.
        if (extraSignal && !stale()) unlink = linkSignal(extraSignal, () => controller.abort(extraSignal.reason));
        // The readers of what was just published may do the same, and so may the
        // fetcher. Untracked: a signal the fetcher reads before its first `await`
        // is not part of the key. Tracked, its change dropped every page and
        // started over.
        const retried = stale()
          ? null
          : untracked(() => withRetry(() => fetcher({ signal, pageParam }), retryOptions, undefined, signal));
        if (stale() || retried === null) {
          retried?.catch(() => {});
          next = running();
          return;
        }
        // Cancelled by the extra signal, the request ends at the abort, whatever
        // the fetcher does with its signal (see `untilAborted`). Every other
        // cancellation makes the run stale, which the check below catches.
        const page = await (extraSignal ? untilAborted(retried, signal) : retried);

        if (stale()) return;
        // Aborted after the page arrived but before this resumed: still cancelled.
        if (signal.aborted) throw createAbortError();

        const currentPages = pages();
        let newPages: TData[] = direction === "prev" ? [page, ...currentPages] : [...currentPages, page];

        // Sliding-window cap: drop from the end opposite to the growth side so
        // the page array (and its memory) stays bounded.
        if (maxPages != null && maxPages > 0 && newPages.length > maxPages) {
          newPages = direction === "prev" ? newPages.slice(0, maxPages) : newPages.slice(newPages.length - maxPages);
        }

        // Recompute params from the *window edges*, not the page just fetched —
        // after a previous-page fetch (or a trim) the last page is what governs
        // hasNextPage, and the first page governs hasPreviousPage.
        const nextParam = getNextPageParam(newPages[newPages.length - 1], newPages);
        const prevParam = getPreviousPageParam?.(newPages[0], newPages);
        // Both are application code, and may have cancelled this request (the
        // caller's signal, `dispose()`, a `refetch()`): checked again, as
        // above, right before anything is committed.
        if (stale()) return;
        if (signal.aborted) throw createAbortError();

        batch(() => {
          setPages(newPages);
          setNextPageParam(() => nextParam);
          setPrevPageParam(() => prevParam);
          setIsFetching(false);
          setIsFetchingNext(false);
          setIsFetchingPrev(false);
        });

        // Isolated: the page is already appended and the flags are already
        // down. A throwing onSuccess used to fall into the catch below, which
        // then set an error state and called onError with the callback's own
        // error, on a page fetch that genuinely succeeded.
        runCallback("infiniteQuery onSuccess", () => onSuccess?.(newPages));
      } catch (err) {
        // A stale run owns nothing — a newer run's flags are not its to touch.
        if (stale()) return;

        // Cancelled after the fetcher failed but before this ran: a
        // cancellation too, as on the success path.
        if (isAbortError(err) || signal.aborted) {
          // The CURRENT run was aborted. An abort is not an application error,
          // so no error state is set — but the fetching flags this run raised
          // must still come down, or the query reports fetching forever.
          batch(() => {
            setIsFetching(false);
            setIsFetchingNext(false);
            setIsFetchingPrev(false);
          });
          return;
        }

        const errorObj = err instanceof Error ? err : new Error(String(err));
        batch(() => {
          setError(errorObj);
          setIsFetching(false);
          setIsFetchingNext(false);
          setIsFetchingPrev(false);
        });
        // Isolated: nothing awaits this function, so an escaping exception would
        // be an unhandled rejection.
        runCallback("infiniteQuery onError", () => onError?.(errorObj));
      } finally {
        unlink?.();
        // Only its own slot: a newer fetch may have taken it.
        if (inFlight === operation) inFlight = null;
        settle(next);
      }
    })();
    return operation;
  }

  // The key the pages belong to, for telling a key change from an `enabled`
  // flip. `hasKey` is false until the first run.
  let currentKey: string | undefined;
  let hasKey = false;

  const effectCleanup = effect(() => {
    const nextKey = resolveKey();
    const keyChanged = hasKey && nextKey !== currentKey;
    currentKey = nextKey;
    hasKey = true;
    if (isEnabled()) {
      // Not aborted here: `fetchPage` takes over first, then aborts the
      // previous request, whose abort listeners may start or join a fetch.
      batch(() => {
        setPages([]);
        setNextPageParam(() => initialPageParam);
        setPrevPageParam(undefined);
      });
      fetchPage(initialPageParam, "initial");
    } else if (keyChanged) {
      // Disabled, but the key changed: the pages, the params and the error
      // describe the previous key, so they go now — only the fetch waits for
      // `enabled`. Skipping this left the previous key's pages in `pages()`. A
      // fetch still running for that key is abandoned (aborted, and its run
      // invalidated in case the fetcher ignores the signal), so it cannot
      // append its page or keep the fetching flags raised.
      // Aborted last: an abort listener may start a new fetch, whose state must
      // not be cleared.
      const previous = abortController;
      runId++;
      abortController = null;
      inFlight = null;
      batch(() => {
        setPages([]);
        setNextPageParam(() => initialPageParam);
        setPrevPageParam(undefined);
        setError(undefined);
        setIsFetching(false);
        setIsFetchingNext(false);
        setIsFetchingPrev(false);
      });
      untracked(() => previous?.abort());
    }
  });

  // Every public fetch is a no-op once disposed: refetch() used to clear the
  // pages before fetchPage() noticed, leaving pages() empty while the disposed
  // data() kept its last value.
  function fetchNextPage(): Promise<void> {
    if (disposed) return Promise.resolve();
    // Already fetching (initial load or another page) — return that in-flight
    // promise instead of aborting it and dropping the page mid-flight.
    if (inFlight) return inFlight;
    const param = nextPageParam();
    if (param === undefined) return Promise.resolve();
    return fetchPage(param, "next");
  }

  function fetchPreviousPage(): Promise<void> {
    if (disposed) return Promise.resolve();
    if (inFlight) return inFlight;
    const param = prevPageParam();
    if (param === undefined) return Promise.resolve();
    return fetchPage(param, "prev");
  }

  async function refetch(): Promise<void> {
    if (disposed) return;
    batch(() => {
      setPages([]);
      setNextPageParam(() => initialPageParam);
      setPrevPageParam(undefined);
    });
    await fetchPage(initialPageParam, "initial");
  }

  function dispose(): void {
    disposed = true;
    abortController?.abort();
    effectCleanup();
    // The deriveds this query owns: release their source edges and their
    // DevTools entries. A retained result keeps returning their last values.
    data.dispose();
    loading.dispose();
    hasNextPage.dispose();
    hasPreviousPage.dispose();
    enabledGate?.dispose();
  }

  return {
    data,
    pages,
    loading,
    fetching: isFetching,
    fetchingNextPage: isFetchingNext,
    fetchingPreviousPage: isFetchingPrev,
    error,
    hasNextPage,
    hasPreviousPage,
    fetchNextPage,
    fetchPreviousPage,
    refetch,
    dispose,
  };
}
