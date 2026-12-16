import { derived } from "../core/signals/derived";
import { effect } from "../core/signals/effect";
import { signal } from "../core/signals/signal";
import { getRequestScopedCache, isSSR, trackPending } from "../core/ssr-context";
import { batch } from "../reactivity/batch";
import { untracked } from "../reactivity/track";
import { globalSingleton } from "../utils/globalSingleton";
import { registerTransferCollector, takeTransferredSection } from "../utils/transfer";
import { createAbortError, isAbortError, linkSignal, untilAborted } from "./abort";
import { notifyListeners, runCallback, runSelect } from "./callbacks";
import type { RetryOptions } from "./retry";
import { withRetry } from "./retry";
import { applyStructuralSharing, type StructuralSharingOption } from "./structuralSharing";

/**
 * ## Callback semantics
 *
 * These rules are shared by `query()`, `resource()`, `infiniteQuery()`, and
 * `mutation()`.
 *
 * **A callback exception is not an operation failure.** Exceptions thrown by
 * lifecycle callbacks (`onSuccess`, `onError`, `onSettled`, `onStart`) and by
 * `select` do not retroactively change the success/failure state of the
 * underlying request. A fetch that succeeded stays successful, its data stays
 * available, and the shared cache keeps the value it committed:
 *
 * ```text
 * network success → cache commit → onSuccess throws → still a success
 * ```
 *
 * **Callback errors are surfaced separately.** They are reported via
 * `console.error` (prefixed `[SibuJS data]`), never silently swallowed, and
 * never routed into the operation's own error channel — a throwing `onSuccess`
 * does not trigger `onError`, and does not populate `error()`.
 *
 * **Observers are isolated from each other.** Multiple observers sharing one
 * cache key are notified independently: one observer's `select` throwing cannot
 * prevent the others from receiving the shared result, and cannot poison the
 * shared cache entry.
 *
 * **A throwing `select` keeps the previous data.** `select` is the observer's
 * own transform, not part of the request. If it throws, this observer retains
 * whatever data it already had rather than committing a value that was never
 * produced; the request is still recorded as successful.
 *
 * **Ordering is guaranteed.** State is committed first, then `onSuccess` /
 * `onError`, then `onSettled`. `onSettled` runs even when the callback before
 * it threw.
 *
 * The one exception is `mutation()`'s `onMutate`, which is a step *of* the
 * mutation rather than a notification — see `MutationOptions.onMutate`.
 */
export interface QueryOptions<T> {
  /**
   * Time in ms before cached data is considered stale. Default: 0 (always stale)
   *
   * Staleness is acted on when the query mounts, when its resolved key
   * changes, when `enabled` turns on, and by the explicit triggers (`refetch()`,
   * `invalidateQueries`, the interval, focus, reconnect). A key getter that
   * re-runs and resolves to the SAME key is not a key change and never
   * refetches, whatever the data's age — no `derived()` wrapper needed.
   */
  staleTime?: number;
  /** Time in ms to keep unused cache entries. Default: 300000 (5 min) */
  cacheTime?: number;
  /**
   * Whether the query may fetch. Default: `true`.
   *
   * A function is reactive: while it returns `false` the query stays idle
   * (nothing fetches — not the key effect, `refetch()`, `invalidateQueries`,
   * the interval, focus or reconnect), and it fetches as soon as it returns
   * `true`, following the usual staleness rules.
   *
   * ```ts
   * query(() => `user:${userId()}`, fetchUser, { enabled: () => userId() != null });
   * ```
   *
   * An empty key (`""`) also holds a query idle, without creating a cache entry.
   */
  enabled?: boolean | (() => boolean);
  /**
   * Retry options for failed fetches.
   *
   * **On by default:** a failed fetch is retried 3 times with exponential
   * backoff (1 s, 2 s, 4 s, each with 10% jitter), so `error()` is set, and
   * `onError` runs, only about 7 s after the first failure; `fetching()`
   * stays `true` meanwhile. Cancellation is never retried. Pass
   * `{ maxRetries: 0 }` to report the first failure at once, or tune
   * `maxRetries`, `baseDelay`, `strategy` and `shouldRetry` (see
   * `RetryOptions`).
   */
  retry?: RetryOptions;
  /**
   * An extra cancellation signal for the requests this query starts. When it
   * aborts, the request in flight is cancelled exactly as an `AbortError` from
   * the fetcher would cancel it: `fetching()` goes back to `false`, `data()`
   * and `error()` keep their values, and no `onSuccess` / `onError` runs. A
   * signal already aborted cancels each request as it starts.
   *
   * The fetcher's own `ctx.signal` aborts too, so it can pass that one to
   * `fetch()` alone; there is no need for `AbortSignal.any()`. (A fetcher
   * that ignores `ctx.signal` keeps its request in flight until it settles.)
   *
   * The request belongs to the key, so cancelling it cancels it for every
   * observer that joined it. A request another observer of the key started
   * follows that observer's signal, not this one. The listener is removed when
   * each request settles, so a long-lived signal (a page-wide controller) does
   * not collect one per request.
   *
   * ```ts
   * const session = new AbortController();     // aborted on sign-out
   * query("inbox", fetchInbox, { signal: session.signal });
   * ```
   */
  signal?: AbortSignal;
  /** Initial data before first fetch */
  initialData?: T;
  /** Auto-refetch interval in ms */
  refetchInterval?: number;
  /** Refetch when window regains focus */
  refetchOnWindowFocus?: boolean;
  /** Refetch when network reconnects */
  refetchOnReconnect?: boolean;
  /** Called on successful fetch */
  onSuccess?: (data: T) => void;
  /** Called on fetch error */
  onError?: (error: Error) => void;
  /** Called on fetch settle (success or error) */
  onSettled?: () => void;
  /**
   * Transform fetched data before returning to consumers. Cache stores raw data.
   *
   * Runs in this observer's own reactive computation: it re-runs when the
   * cached value changes, and when a signal it reads changes — without
   * re-running the key effect, so such a signal never triggers a refetch. It
   * runs once per fetch that changed the data, and its output is structurally
   * shared against this observer's previous output for the same key, so an
   * identical refetch notifies nobody.
   */
  select?: (data: T) => T;
  /**
   * Keep data referentially stable across refetches. Default: `true`.
   *
   * Every refetch — `refetchInterval`, window focus, reconnect,
   * `invalidateQueries` — produces a new object graph even when the server
   * returned the same thing. With structural sharing on, the new result is
   * reconciled against the previous value of the same key: if it is deeply
   * equal the previous reference is kept and `data` subscribers are not
   * notified at all; if only part of it changed, every unchanged nested object
   * or array keeps its old reference, so `each()` rows and deriveds over
   * untouched branches stay put. Only plain objects and arrays are compared —
   * Date, Map, Set and class instances compare by identity. Cyclic data is
   * safe: the containers on a cycle are taken as-is.
   *
   * Every observer of a key using the default holds the SAME reference.
   *
   * `setQueryData()` is an explicit write, not a fetch: when it hands over a
   * new top-level reference, observers always receive a new top-level
   * reference and are notified — even if every child is unchanged, as after
   * `prev.items.push(x); return { ...prev }`. Unchanged nested subtrees are
   * still reused beneath it.
   *
   * The option applies to this observer only; observers of one key may use
   * different settings.
   *
   * - `false` commits every result as-is (each refetch notifies).
   * - A function `(prev, next) => T` replaces the default reconciliation;
   *   `prev` is this observer's previous value for the same key. Return `prev`
   *   to report "unchanged" (ignored for an explicit write of a new
   *   reference). It must not throw — if it does, the error is reported and
   *   `next` is committed unshared.
   *
   * Also applied to this observer's `select` output.
   */
  structuralSharing?: StructuralSharingOption<T>;
  /**
   * Fetch during a server render (default `true`). The server render waits for
   * the fetch and transfers the result to the browser, which then does not
   * fetch it again while it is fresh (`staleTime`). `false` leaves the query
   * idle on the server — it renders its loading state — and keeps its data out
   * of the transferred state; the browser fetches it after takeover.
   */
  ssr?: boolean;
}

export interface QueryResult<T> {
  /** Reactive getter for the cached data */
  data: () => T | undefined;
  /** Reactive getter: true when fetching with no cached data */
  loading: () => boolean;
  /** Reactive getter: true when any fetch is in progress */
  fetching: () => boolean;
  /** Reactive getter for the error state */
  error: () => Error | undefined;
  /** Reactive getter: whether cached data is stale */
  isStale: () => boolean;
  /**
   * Reactive getter: when the data `data()` holds was written, in
   * milliseconds since the epoch (`Date.now()`), by a successful fetch,
   * `setQueryData()` or `initialData`. `0` before there is any. A failed
   * fetch, and `invalidateQueries()`, leave it as it was. For data a server
   * render transferred, it is the time the SERVER fetched or wrote it (never
   * later than the browser's clock), so "updated 2 minutes ago" stays true
   * after hydration, also for an entry invalidated there.
   */
  dataUpdatedAt: () => number;
  /** Manually trigger a refetch */
  refetch: () => Promise<void>;
  /**
   * Release this observer: its interval, listeners and subscriptions stop.
   * When it is the last observer of its key and a request is in flight, that
   * request is cancelled a microtask later: its signal aborts and its result
   * is discarded. An observer of the key created before then (a remount)
   * joins the request instead. While other observers of the key remain, their
   * request keeps running. The cache
   * entry itself is kept for `cacheTime`, as before. Idempotent.
   */
  dispose: () => void;
}

/**
 * A request's result, kept apart from the entry: an `onSuccess` may write
 * another value to the key before the observers that joined it resume.
 * `shared` is the default-shared view of `data`, built from `prev` (the entry's
 * shared view before the commit) only if a default observer asks for it after
 * the key was written: a key nobody shares never pays for it.
 */
interface Success {
  data: unknown;
  prev: unknown;
  shared: unknown;
  hasShared: boolean;
  /**
   * The view each observer with a custom `structuralSharing` built of `data`
   * when it was committed, by observer: what its function returned then, from
   * its own previous value, is what its `onSuccess` gets.
   */
  views: Map<unknown, unknown> | null;
}

/**
 * How a request ended, for the observers that joined it. `undefined`: it did
 * not end for its entry, which was abandoned or had nobody left to fetch for.
 */
type Outcome = Success | "abort" | Error | undefined;

interface CacheEntry {
  data: unknown;
  error: Error | undefined;
  /** When `data` was written; `0` also marks the entry invalidated (stale). */
  dataUpdatedAt: number;
  /**
   * When `data` was written, for `QueryResult.dataUpdatedAt`. Unlike
   * `dataUpdatedAt`, invalidation does not reset it: the data shown was still
   * written at that time.
   */
  writtenAt: number;
  subscribers: number;
  gcTimer: ReturnType<typeof setTimeout> | null;
  /**
   * The running request, as an operation: reserved before anything the
   * application can observe, and resolved (never rejected) with its `Outcome`
   * once the result is in the entry. Not the fetcher's own promise: that one
   * settles before the result is in, and does not exist while the fetcher starts.
   *
   * Read through `liveRequest()`, never directly: a request is joined, and
   * reported as running, only while it can still deliver. `abandonRequest`
   * frees the slot BEFORE aborting, so an abort listener finds it free; the
   * caller's `signal` may abort before the request's own listener on it runs
   * (one added earlier runs first), which `liveRequest()` catches.
   */
  promise: Promise<unknown> | null;
  listeners: Set<() => void>;
  refetchers: Set<() => Promise<void>>;
  /**
   * Cancellation for the in-flight request, owned by the ENTRY rather than by
   * whichever query instance happened to start it. Query instances are
   * observers: one losing interest must never cancel work another still needs
   * (QRY-001). Aborted when the request is abandoned (the entry collected or
   * cleared, its last observer disposed) or by the `signal` option of the
   * observer that started it.
   */
  controller: AbortController | null;
  /**
   * The `signal` option of the observer that started the request in the slot,
   * or `null`. Cleared with the slot, so the entry keeps no caller's signal.
   */
  callerSignal: AbortSignal | null;
  /**
   * Monotonic request generation for this entry. A result may commit only to
   * the generation that still owns the entry: the same key re-fetched after an
   * A→B→A round trip is a *different* generation, so key equality alone must
   * never grant commit permission (QRY-003).
   */
  generation: number;
  /**
   * Whether `data` was WRITTEN by `setQueryData()` rather than fetched. An
   * explicit write of a new reference must reach observers as a new reference
   * (see `applyStructuralSharing`); a fetched result is fully shared.
   */
  explicit: boolean;
  /**
   * The default-shared view of `data`: what every observer using the default
   * `structuralSharing` holds, and what `getQueryData()` returns. Computed
   * lazily by `sharedView()` and memoized on the raw reference it was built
   * from (`sharedFrom`).
   *
   * `data` itself stays the raw value exactly as fetched or written. Sharing
   * is an observer setting, and the entry used to store the result of
   * whichever observer committed last — so an observer with
   * `structuralSharing: false` stopped being notified whenever a default
   * observer owned the refetch, and a custom function was applied on behalf of
   * every observer. Keeping the raw value lets each observer apply its own
   * setting; keeping ONE shared view per entry keeps every default observer of
   * a key on the same reference, and reconciles only against this key's own
   * previous value.
   */
  shared: unknown;
  sharedFrom: unknown;
  hasShared: boolean;
  /** Some observer opted out of server rendering (`ssr: false`): never transferred. */
  noTransfer?: boolean;
  /** The request result its observers are being notified of, if any. */
  committing?: Success;
}

/**
 * Structural sharing that can never fail a commit. A throwing custom sharing
 * function is a callback exception, not a request failure (see "Callback
 * semantics" above): report it and commit `next` unshared. Untracked, so a
 * custom function reading a signal never subscribes whatever context the
 * commit happens to run in.
 */
function shareSafely<T>(option: StructuralSharingOption<T>, prev: T | undefined, next: T, explicit: boolean): T {
  const shared = untracked(() =>
    runSelect("query structuralSharing", () => applyStructuralSharing(option, prev, next, explicit)),
  );
  return shared.ok ? shared.value : next;
}

/** The entry's default-shared value; see `CacheEntry.shared`. */
function sharedView(entry: CacheEntry): unknown {
  const raw = entry.data;
  if (raw === undefined) return undefined;
  if (entry.hasShared && Object.is(entry.sharedFrom, raw)) return entry.shared;
  const value = shareSafely<unknown>(true, entry.hasShared ? entry.shared : undefined, raw, entry.explicit);
  entry.shared = value;
  entry.sharedFrom = raw;
  entry.hasShared = true;
  return value;
}

// Process-global cache used on the client. Under SSR the cache must be
// request-scoped (via AsyncLocalStorage), otherwise one request's fetched
// data (e.g. user A's profile under key "profile") bleeds into a concurrent
// request for user B that resolves the same key. `getActiveQueryCache()`
// returns the request-scoped map under SSR and this global otherwise.
//
// Shared via globalSingleton so a bundler that duplicates this module doesn't
// give `query()` and `invalidateQueries`/`setQueryData` two separate caches.
const globalQueryCache = globalSingleton(Symbol.for("sibujs.query.cache.v1"), () => new Map<string, CacheEntry>());

function getActiveQueryCache(): Map<string, CacheEntry> {
  const requestCache = getRequestScopedCache<CacheEntry>("query");
  if (requestCache) return requestCache;
  primeFromTransfer();
  return globalQueryCache;
}

// Runs the query's internal effects during a server render too, so a query
// fetches on the server and the render can await it (see `effect`'s `server`).
const SERVER_EFFECT = { server: true } as const;

// The longest delay setTimeout honours (2^31 - 1 ms); larger ones fire at once.
const MAX_TIMER_DELAY = 2_147_483_647;

/**
 * Seed the browser cache with the entries a server render transferred (once).
 * An entry keeps the server's `dataUpdatedAt` (clamped to now), so staleness
 * is measured from when the server fetched it: fresh data is not refetched,
 * stale data is refetched in the background while the transferred value shows.
 */
function primeFromTransfer(): void {
  const entries = takeTransferredSection("q");
  const now = Date.now();
  for (const key of Object.keys(entries)) {
    const record = entries[key] as { d?: unknown; t?: unknown; w?: unknown } | null;
    if (!record || typeof record !== "object" || record.d === undefined) continue;
    if (globalQueryCache.has(key)) continue;
    const entry = getOrCreateEntry(globalQueryCache, key, record.d);
    const t = typeof record.t === "number" && Number.isFinite(record.t) ? record.t : now;
    entry.dataUpdatedAt = Math.min(t, now);
    // The write time, sent when invalidation set the two apart; else the same.
    const w = typeof record.w === "number" && Number.isFinite(record.w) ? Math.min(record.w, now) : null;
    entry.writtenAt = w ?? entry.dataUpdatedAt;
  }
}

// Server side: what this request's query cache transfers to the browser —
// every entry holding data, except those an observer opted out of (`ssr: false`).
registerTransferCollector("q", () => {
  const cache = getRequestScopedCache<CacheEntry>("query");
  if (!cache) return undefined;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of cache) {
    if (entry.noTransfer || entry.data === undefined || entry.error) continue;
    // `t` is the staleness time; `w`, when the data was written, only when it
    // differs (`invalidateQueries()` zeroes the first and keeps the second).
    out[key] =
      entry.writtenAt === entry.dataUpdatedAt
        ? { d: entry.data, t: entry.dataUpdatedAt }
        : { d: entry.data, t: entry.dataUpdatedAt, w: entry.writtenAt };
  }
  return out;
});

/**
 * Abandon an entry's in-flight request: cancel it, and advance the generation.
 *
 * Advancing the generation is what makes abandonment stick: a request already
 * in flight captured the old generation, so every ownership check downstream
 * (cache commit, local commit, onSettled) now sees it as superseded. Without
 * this, a request whose entry was cleared still looked like the owner, because
 * it holds a reference to the discarded entry object itself.
 *
 * The entry itself is left as it is, its GC timer included: the last
 * observer's dispose abandons the request but keeps the entry for `cacheTime`.
 *
 * The slot is released BEFORE `abort()`: abort listeners run synchronously
 * inside it, and one that mounts an observer of the key must find no request
 * to join (it starts its own), not the one being cancelled, which would then
 * be cleared under it and leave that observer waiting with nothing to fetch.
 */
function abandonRequest(entry: CacheEntry): void {
  const controller = entry.controller;
  releaseSlot(entry);
  entry.generation++;
  controller?.abort();
}

/** Empty the entry's request slot. The request keeps its generation. */
function releaseSlot(entry: CacheEntry): void {
  entry.promise = null;
  entry.controller = null;
  entry.callerSignal = null;
}

/**
 * The entry's request, if it can still deliver; `null` otherwise. A request
 * whose controller or caller's `signal` has aborted is never joined, nor shown
 * as running, whichever abort listener runs first: its slot is freed here (as
 * the request's own listener on that signal would do a moment later), so the
 * observer asking starts a request of its own. Runs no application code.
 */
function liveRequest(entry: CacheEntry): Promise<unknown> | null {
  if (entry.promise !== null && (entry.controller?.signal.aborted || entry.callerSignal?.aborted)) {
    releaseSlot(entry);
  }
  return entry.promise;
}

/**
 * Abandon an entry's in-flight work: the entry is being discarded. Callers
 * take it out of the cache first, so an abort listener that mounts an observer
 * of the key gets a live entry rather than this one.
 */
function abandonEntry(entry: CacheEntry): void {
  if (entry.gcTimer) clearTimeout(entry.gcTimer);
  entry.gcTimer = null;
  abandonRequest(entry);
}

function getOrCreateEntry(cache: Map<string, CacheEntry>, key: string, initialData?: unknown): CacheEntry {
  let entry = cache.get(key);
  if (!entry) {
    entry = {
      data: initialData,
      error: undefined,
      dataUpdatedAt: 0,
      writtenAt: 0,
      subscribers: 0,
      gcTimer: null,
      promise: null,
      listeners: new Set(),
      refetchers: new Set(),
      controller: null,
      callerSignal: null,
      generation: 0,
      explicit: false,
      shared: undefined,
      sharedFrom: undefined,
      hasShared: false,
    };
    if (initialData !== undefined) {
      entry.dataUpdatedAt = Date.now();
      entry.writtenAt = entry.dataUpdatedAt;
    }
    cache.set(key, entry);
  }
  return entry;
}

export function query<T>(
  key: string | (() => string),
  fetcher: (ctx: { signal: AbortSignal; key: string }) => Promise<T>,
  options: QueryOptions<T> = {},
): QueryResult<T> {
  const {
    staleTime = 0,
    cacheTime = 300_000,
    enabled = true,
    retry: retryOptions,
    initialData,
    refetchInterval,
    refetchOnWindowFocus = false,
    refetchOnReconnect = false,
    onSuccess,
    onError,
    onSettled,
    select,
    structuralSharing = true,
    ssr = true,
    signal: extraSignal,
  } = options;
  // Read once: a query belongs to the render it was created in.
  const onServer = isSSR();

  const resolveKey = typeof key === "function" ? key : () => key;
  // A function `enabled` is read through a derived so the key effect re-runs
  // only when the boolean actually flips — a dependency of the function that
  // changes without changing the answer must not re-run the staleness check
  // (and, for stale data, refetch).
  const enabledGate = typeof enabled === "function" ? derived(() => Boolean(enabled())) : null;
  const isEnabled = onServer && !ssr ? () => false : (enabledGate ?? (() => Boolean(enabled)));

  // Bind this query instance to one cache map for its whole lifetime. Resolving
  // at creation (inside the request's SSR scope) keeps later async resolutions
  // writing to the same request-scoped map instead of leaking to the global.
  const cache = getActiveQueryCache();

  const [data, writeData] = signal<T | undefined>(initialData);
  // Wrapped: a function value is stored, not run as an updater.
  const setData = (value: T | undefined): void => writeData(() => value);
  const [isFetching, setIsFetching] = signal(false);
  const [error, setError] = signal<Error | undefined>(undefined);
  // Mirrors the entry's `dataUpdatedAt`. `isStale` used to recompute off
  // `data()` alone; with structural sharing an identical refetch no longer
  // touches `data`, and staleness would have stayed stuck at `true`.
  const [updatedAt, setUpdatedAt] = signal(0);
  // What `dataUpdatedAt()` returns: the entry's `writtenAt`, which
  // invalidation leaves alone. Starts at now when `data` starts as `initialData`.
  const [writtenAt, setWrittenAt] = signal(initialData !== undefined ? Date.now() : 0);

  // ── This observer's view of the cache ─────────────────────────────────────
  // `base` is the entry's value after THIS observer's sharing setting (see
  // `viewOf`), before `select`. Without `select` it is written straight to
  // `data`; with `select` it feeds the projection effect below.
  const [base, setBase] = signal<T | undefined>(undefined);
  // Non-reactive mirrors of `base` and the entry it was read from. Every memo
  // below is scoped to ONE entry: reconciling against a value committed for a
  // different key used to hand this observer subtrees of the previous key's
  // cache — breaking "every observer of a key holds the same reference", and
  // letting an in-place edit of one key's data leak into another's.
  let baseEntry: CacheEntry | null = null;
  let baseValue: T | undefined;
  // Set when `base` changed because of an explicit `setQueryData()`, so the
  // `select` output also commits a new top-level reference.
  let baseExplicit = false;
  // Custom `structuralSharing` memo: the last raw value it reconciled, for which
  // entry, and the result — so a re-notification with the same raw value does
  // not re-run the function.
  let customEntry: CacheEntry | null = null;
  let customFrom: unknown;
  let customValue: T | undefined;
  // `select` output memo, likewise scoped to the entry it was produced for.
  let selectedEntry: CacheEntry | null = null;
  let selectedValue: T | undefined;

  let disposed = false;
  let currentKey: string | null = null;
  // The concrete CacheEntry this observer is currently attached to.
  //
  // Attachment must be keyed on ENTRY IDENTITY, not on the key string:
  // `clearQueryCache()` replaces the entry while the key stays the same, so
  // key-driven registration never re-runs and the observer silently detaches
  // (QRY-005). `same key !== same CacheEntry`.
  let attachedEntry: CacheEntry | null = null;
  let attachedKey: string | null = null;
  // `enabled` as seen by the previous key-effect run (`null` before the first),
  // so a run can tell an `enabled` rise from an unrelated re-run.
  let lastEnabled: boolean | null = null;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;

  const loading = derived(() => isFetching() && data() === undefined);
  // Time passing is not a reactive source, so fresh data would read as fresh
  // forever. While `isStale` is fresh, one timer is armed for the moment the
  // data turns stale; it ticks `staleClock`, which re-runs the derived and
  // notifies its readers. Every recompute re-arms (or clears) the timer, so a
  // new key or new data reschedules it.
  const [staleClock, setStaleClock] = signal(0);
  let staleTimer: ReturnType<typeof setTimeout> | null = null;
  function armStaleTimer(remaining: number): void {
    if (staleTimer !== null) {
      clearTimeout(staleTimer);
      staleTimer = null;
    }
    // No timers on the server: a render never outlives its request.
    if (disposed || !Number.isFinite(remaining) || isSSR()) return;
    // Longer delays overflow setTimeout and fire at once; a capped timer just
    // re-runs the derived, which re-arms for what is left.
    staleTimer = setTimeout(
      () => {
        staleTimer = null;
        if (!disposed) setStaleClock((tick) => tick + 1);
      },
      Math.min(Math.max(remaining, 0), MAX_TIMER_DELAY),
    );
    // Nothing awaits this timer; like the GC timer it must not keep a Node
    // process alive (RC-002).
    (staleTimer as { unref?: () => void }).unref?.();
  }
  const isStale = derived(() => {
    data();
    updatedAt();
    staleClock();
    const entry = currentKey ? cache.get(currentKey) : undefined;
    if (!entry || entry.dataUpdatedAt === 0) {
      armStaleTimer(Number.POSITIVE_INFINITY);
      return true;
    }
    const remaining = entry.dataUpdatedAt + staleTime - Date.now();
    armStaleTimer(remaining > 0 ? remaining : Number.POSITIVE_INFINITY);
    return remaining <= 0;
  });

  /**
   * The entry's value as THIS observer sees it, per its own `structuralSharing`:
   *
   * - default → the entry's shared view, one reference for every default
   *   observer of the key;
   * - `false` → the raw value, so every fetch is a new reference and notifies;
   * - a function → applied to this observer's own previous value for the same
   *   entry, memoized on the raw reference.
   */
  function viewOf(entry: CacheEntry): T | undefined {
    const raw = entry.data as T | undefined;
    if (raw === undefined) return undefined;
    if (structuralSharing === false) return raw;
    if (typeof structuralSharing !== "function") return sharedView(entry) as T;
    const sameEntry = customEntry === entry;
    if (sameEntry && Object.is(customFrom, raw)) return customValue;
    const value = shareSafely(structuralSharing, sameEntry ? customValue : undefined, raw, entry.explicit);
    customEntry = entry;
    customFrom = raw;
    customValue = value;
    return value;
  }

  /** `viewOf` for a request's result, which the entry may no longer hold. */
  function viewOfResult(entry: CacheEntry, result: Success): T {
    if (result.data === undefined) return undefined as T;
    if (result.views?.has(doFetch)) return result.views.get(doFetch) as T;
    if (Object.is(entry.data, result.data)) return viewOf(entry) as T;
    if (structuralSharing === false) return result.data as T;
    if (typeof structuralSharing === "function") {
      return shareSafely(structuralSharing, undefined, result.data as T, false);
    }
    if (!result.hasShared) {
      result.shared = shareSafely<unknown>(true, result.prev, result.data, false);
      result.hasShared = true;
    }
    return result.shared as T;
  }

  /**
   * The only writer of this observer's data. A value equal to what is already
   * held is the same reference (see `viewOf`), so the signal write is a no-op
   * and nothing downstream re-runs or rebuilds.
   */
  function commitBase(entry: CacheEntry | null, value: T | undefined): void {
    const changed = !Object.is(value, baseValue);
    baseEntry = entry;
    baseValue = value;
    if (!select) {
      setData(value);
      return;
    }
    if (!changed) return;
    baseExplicit = entry?.explicit === true;
    setBase(() => value);
  }

  // ── select ────────────────────────────────────────────────────────────────
  // A tracked computation of its own. `select` used to run inside the key
  // effect, where every signal it read became a key-effect dependency — an
  // unrelated signal change re-ran the staleness check and, for stale data,
  // refetched. Here a signal read by `select` re-runs the projection only.
  //
  // It runs when `base` changes — once per fetch that changed the data, never
  // again for a re-notification with the same value — and its output is shared
  // against this observer's previous output for the same entry, so a `select`
  // that builds a fresh object still notifies nobody for an identical refetch.
  const stopSelect = select
    ? effect(() => {
        const raw = base();
        const entry = baseEntry;
        const explicit = baseExplicit;
        baseExplicit = false;
        // Nothing committed yet: `data` still holds `initialData` as given.
        if (entry === null && selectedEntry === null) return;
        if (raw === undefined) {
          selectedEntry = entry;
          selectedValue = undefined;
          setData(undefined);
          return;
        }
        // A throwing `select` keeps the previous data (see "Callback
        // semantics"); the error is reported, never thrown into the effect.
        const selected = runSelect("query select", () => select(raw));
        if (!selected.ok) return;
        const prev = selectedEntry === entry ? selectedValue : undefined;
        const value = shareSafely(structuralSharing, prev, selected.value, explicit);
        selectedEntry = entry;
        selectedValue = value;
        setData(value);
      }, SERVER_EFFECT)
    : null;

  /**
   * Release this observer's registration on the entry it currently holds.
   *
   * GC is scheduled only when the entry is still the live one for its key —
   * scheduling it for an entry that has already been replaced would delete the
   * *replacement* out from under live observers.
   */
  function detachFromEntry(): void {
    const entry = attachedEntry;
    const key = attachedKey;
    if (!entry) return;

    attachedEntry = null;
    attachedKey = null;

    entry.listeners.delete(onCacheUpdate);
    entry.refetchers.delete(doFetch);
    // Never let the refcount go negative — a double-detach would otherwise
    // make the entry look abandoned while observers remain.
    entry.subscribers = Math.max(0, entry.subscribers - 1);

    // A negative or infinite `cacheTime` keeps the entry. Infinity used to reach
    // setTimeout, whose delay overflows and fires at once: the entry went first.
    if (entry.subscribers > 0 || cacheTime < 0 || !Number.isFinite(cacheTime) || key === null) return;
    if (cache.get(key) !== entry) return; // already replaced; nothing to collect

    if (entry.gcTimer !== null) clearTimeout(entry.gcTimer);
    entry.gcTimer = setTimeout(
      () => {
        const current = cache.get(key);
        // Re-check identity: a replacement entry must never be collected by a
        // timer scheduled for its predecessor.
        if (current === entry && current.subscribers <= 0) {
          cache.delete(key);
          abandonEntry(current);
        }
      },
      Math.min(cacheTime, MAX_TIMER_DELAY),
    );
    // This timer is pure cleanup bookkeeping — nothing is waiting on it. Under
    // Node a ref'd handle would hold the event loop open for the whole
    // retention window (300 s by default), so an SSG build, a CLI, or a
    // serverless invocation that merely touched `query()` would hang long after
    // finishing its work. `unref()` changes only whether the timer keeps the
    // process alive, never when it fires. Browser timer handles have no
    // `unref`, hence the guard. (RC-002)
    (entry.gcTimer as { unref?: () => void }).unref?.();
  }

  /**
   * Attach this observer to `entry`, moving off any previous entry first.
   *
   * Idempotent: re-attaching to the entry already held is a no-op, so the
   * subscriber count can never be inflated by one observer.
   */
  function attachToEntry(entry: CacheEntry, key: string): void {
    if (attachedEntry === entry) {
      if (entry.gcTimer !== null) {
        clearTimeout(entry.gcTimer);
        entry.gcTimer = null;
      }
      return;
    }

    detachFromEntry();

    attachedEntry = entry;
    attachedKey = key;
    entry.subscribers++;
    entry.listeners.add(onCacheUpdate);
    entry.refetchers.add(doFetch);
    if (entry.gcTimer !== null) {
      clearTimeout(entry.gcTimer);
      entry.gcTimer = null;
    }
  }

  async function doFetch(): Promise<void> {
    // Untracked: `refetch()` called from a caller's effect must not subscribe
    // that effect to this query's `enabled`.
    if (disposed || !currentKey || !untracked(isEnabled)) return;
    const key = currentKey;
    // getOrCreateEntry + attach on every fetch. After clearQueryCache() the
    // first refetcher recreates the entry and the rest deduplicate onto it, so
    // registering only on the create path left every other observer detached.
    const entry = getOrCreateEntry(cache, key);
    attachToEntry(entry, key);

    // Dedup: the key is already being fetched, so wait for that request. What
    // it resolves with is its own outcome, whatever the entry holds by then.
    const running = liveRequest(entry);
    if (running) {
      setIsFetching(true);
      const outcome = (await running.catch(() => {})) as Outcome;
      if (disposed || currentKey !== key) return;
      // On EVERY outcome: this is what clears `fetching` (QRY-002). Before the
      // callbacks, so they observe fresh state.
      onCacheUpdate();
      // An abandoned request has nothing to report, as for its owner.
      if (outcome === undefined) return;
      if (outcome instanceof Error) {
        runCallback("query onError", () => onError?.(outcome));
      } else if (outcome !== "abort") {
        // What the request returned, as this observer sees it (before
        // `select`): with sharing on, an identical refetch reports the SAME
        // reference `data` kept.
        const settledData = viewOfResult(entry, outcome);
        runCallback("query onSuccess", () => onSuccess?.(settledData));
      }
      runCallback("query onSettled", () => onSettled?.());
      return;
    }

    // The ENTRY owns cancellation. Starting a new request here must not abort
    // a request other observers are still awaiting; the previous request for
    // this entry has already settled or been cancelled (`liveRequest` above).
    const controller = new AbortController();
    entry.controller = controller;
    entry.callerSignal = extraSignal ?? null;
    const signal = controller.signal;
    const generation = ++entry.generation;
    // Linked before any application code runs, removed when the request ends.
    let unlink: (() => void) | undefined;

    // Reserved before any application code runs, the fetcher included: a
    // refetch() made from there joins this request.
    let settle!: (outcome: Outcome) => void;
    let outcome: Outcome;
    const operation = new Promise<unknown>((resolve) => {
      settle = resolve;
    });
    // A server render waits for this request before it serializes.
    entry.promise = trackPending(operation, `query:${key}`, false);

    try {
      setIsFetching(true);
      // A reader of `fetching` ran just now. If it disposed the last observer
      // (or moved it to another key), nobody is left to fetch for.
      if (entry.generation === generation && entry.subscribers === 0) {
        releaseSlot(entry);
        return;
      }

      // The caller's extra signal (`options.signal`), for this request only.
      // The slot is released before the abort, as `abandonRequest` does: abort
      // listeners run inside `abort()`, and the request's `catch` only a few
      // microtasks later. An observer of the key created in between must start
      // its own request, not join this one (a listener on the caller's signal
      // that runs before this one is covered by `liveRequest`). The generation
      // is kept, so with nothing newer started this request still reports its
      // abort; a newer request advances it, and this one then leaves the entry
      // alone.
      if (extraSignal && entry.generation === generation) {
        unlink = linkSignal(extraSignal, () => {
          if (entry.controller === controller) releaseSlot(entry);
          controller.abort(extraSignal.reason);
        });
      }
      const retried =
        entry.generation === generation
          ? withRetry(() => fetcher({ signal, key }), retryOptions, undefined, signal)
          : null;
      // Cancelled by the extra signal, the request ends at the abort, whatever
      // the fetcher does with its signal (see `untilAborted`). Every other
      // cancellation advances the generation, which the checks below catch.
      const request = retried !== null && extraSignal ? untilAborted(retried, signal) : retried;
      // The reader, or the fetcher, may also have cleared the cache: the key's
      // request is now another one, so wait for that one instead.
      if (entry.generation !== generation || request === null) {
        request?.catch(() => {});
        const current = cache.get(key);
        await (current ? liveRequest(current) : null)?.catch(() => {});
        return;
      }
      // Every observer of the entry shows the request as running, not only the
      // one that started it.
      notifyListeners(entry.listeners, "query cache listener");

      const result = await request;
      // Aborted after the value arrived but before this resumed: still cancelled.
      if (signal.aborted) throw createAbortError();

      // Only the owning generation may clear the entry's in-flight state —
      // clearing first would let a stale settle wipe a newer request's promise
      // and abort handle.
      if (entry.generation !== generation) return;
      releaseSlot(entry);
      // What `sharedView` would reconcile against: kept, not computed.
      const prev = entry.hasShared ? entry.shared : undefined;

      // ── Cache commit ───────────────────────────────────────────────────
      // Owned by the entry GENERATION, not by this observer. The instance that
      // started the request may since have changed key or been disposed, but
      // other observers are still waiting on the result — gating the cache
      // write on the initiator's local state stranded them with no data.
      //
      // Stored raw. Each observer applies its own sharing setting when it is
      // notified (`viewOf`), so a refetch returning what the cache already
      // holds leaves every sharing observer's `data` untouched.
      entry.data = result;
      entry.explicit = false;
      entry.dataUpdatedAt = Date.now();
      entry.writtenAt = entry.dataUpdatedAt;
      entry.error = undefined;
      const success: Success = { data: result, prev, shared: undefined, hasShared: false, views: null };
      outcome = success;

      // Notify every observer of the entry, including this one. Each is
      // isolated: one observer's `select` throwing must not stop the rest of
      // the observers from receiving a result the request genuinely produced.
      // In one batch, so all of them see the result before any reader of
      // theirs runs and perhaps writes the key.
      batch(() => {
        entry.committing = success;
        notifyListeners(entry.listeners, "query cache listener");
        entry.committing = undefined;
        // The default observers built the shared view of the result just now:
        // the same reference is what their callbacks get, whatever comes next.
        if (entry.hasShared && Object.is(entry.sharedFrom, result)) {
          success.shared = entry.shared;
          success.hasShared = true;
        }
      });

      // ── Local commit ───────────────────────────────────────────────────
      // Only if this observer still cares about this key.
      if (disposed || currentKey !== key) return;

      // This observer is one of the entry's listeners, so the notification
      // above has ALREADY committed its data, error and fetching state through
      // `onCacheUpdate`. It used to run `select` and `setData` a second time
      // here; with a `select` that builds a new object, that was a second
      // notification — and a second rebuild of anything keyed on `data` — for
      // every single fetch. Only an observer somehow not registered on the
      // entry still needs the commit done for it.
      if (!entry.listeners.has(onCacheUpdate)) onCacheUpdate();
      // What the request returned, even if a reader wrote the key since.
      const committedResult = viewOfResult(entry, success);
      runCallback("query onSuccess", () => onSuccess?.(committedResult));
    } catch (err) {
      if (entry.generation !== generation) return;
      releaseSlot(entry);

      // Cancelled after the fetcher failed but before this ran: a cancellation
      // too, as on the success path, not an error to publish.
      if (isAbortError(err) || signal.aborted) {
        outcome = "abort";
        // An abort is not an application error, but every observer still has
        // to leave the fetching state or it spins forever.
        notifyListeners(entry.listeners, "query cache listener");
        // From the entry: one of them may have started the next request.
        if (!disposed && currentKey === key) setIsFetching(liveRequest(entry) !== null);
        return;
      }

      const errorObj = err instanceof Error ? err : new Error(String(err));
      entry.error = errorObj;
      outcome = errorObj;

      // Cache-level notification first — waiters depend on it.
      notifyListeners(entry.listeners, "query cache listener");

      if (disposed || currentKey !== key) return;

      batch(() => {
        setError(errorObj);
        setIsFetching(liveRequest(entry) !== null);
      });
      runCallback("query onError", () => onError?.(errorObj));
    } finally {
      unlink?.();
      // Settlement is reported by the generation that owns the entry. A
      // superseded run must not tell this observer the work is done while a
      // newer request for the same key is still in flight.
      //
      // Isolated for the same reason as the dedup path above: this is a
      // `finally`, so an escaping exception would leave doFetch() rejected with
      // no awaiter.
      // A run that ended for its entry reports it even if a reader has since
      // started the next request: it already called its onSuccess or onError.
      if (!disposed && currentKey === key && outcome !== undefined) {
        runCallback("query onSettled", () => onSettled?.());
      }
      // Last, and on every path: the observers that joined resume after the
      // commit.
      settle(outcome);
    }
  }

  function onCacheUpdate(): void {
    if (disposed || !currentKey) return;
    const entry = cache.get(currentKey);
    if (!entry) {
      batch(() => {
        commitBase(null, undefined);
        setError(undefined);
        setIsFetching(false);
        setUpdatedAt(0);
        setWrittenAt(0);
      });
      return;
    }
    // `select` runs in its own effect after this batch, so a throwing `select`
    // can no longer block this observer's error/fetching bookkeeping.
    const view = viewOf(entry);
    // Kept for this observer's `onSuccess` (see `Success.views`).
    const committing = entry.committing;
    if (committing && typeof structuralSharing === "function" && Object.is(entry.data, committing.data)) {
      (committing.views ??= new Map()).set(doFetch, view);
    }
    batch(() => {
      commitBase(entry, view);
      setError(entry.error);
      // The request belongs to the entry, so this follows it both ways.
      setIsFetching(liveRequest(entry) !== null);
      setUpdatedAt(entry.dataUpdatedAt);
      setWrittenAt(entry.data !== undefined ? entry.writtenAt : 0);
    });
  }

  const effectCleanup = effect(() => {
    const key = resolveKey();
    // Read before any early return, so an idle query still re-runs when
    // `enabled` flips.
    const on = isEnabled();
    const keyChanged = currentKey !== key;
    const enabledRose = on && lastEnabled === false;
    currentKey = key;
    lastEnabled = on;

    // An empty key holds the query idle. It used to attach to a real cache
    // entry under "", shared by every idle query — so the first one's
    // `initialData` showed up in all the others. Detaching also releases the
    // previous key's entry for GC; a request still in flight for it is no
    // longer this observer's, so its fetching flag comes down now.
    if (key === "") {
      detachFromEntry();
      setIsFetching(false);
      return;
    }

    // One call handles both transitions: a changed key, and an unchanged key
    // whose entry object was replaced. Detaching from the previous entry,
    // refcounting, and GC scheduling all live in the helpers.
    const entry = getOrCreateEntry(cache, key, initialData);
    if (!ssr) entry.noTransfer = true;
    const reattached = attachedEntry !== entry;
    attachToEntry(entry, key);

    // `fetching` described the previous key's request, whose settle no longer
    // reaches this observer (it is detached, and the settle is gated on
    // `currentKey`). Leaving it set stranded the flag at `true` when the new
    // key needed no fetch. Mirror the new entry instead: a request already in
    // flight for it clears the flag through `onCacheUpdate` when it settles,
    // and a fetch started below raises it again.
    if (keyChanged || reattached) setIsFetching(liveRequest(entry) !== null);

    if (entry.data !== undefined) {
      const view = viewOf(entry);
      batch(() => {
        commitBase(entry, view);
        setError(entry.error);
        setUpdatedAt(entry.dataUpdatedAt);
        setWrittenAt(entry.writtenAt);
      });
    }

    // The effect re-runs whenever anything it read changed — including a
    // dependency of the key getter that left the resolved key as it was
    // (`user:${id() % 10}` with `id` 1 → 11). That is not a new query, so it
    // is not a reason to fetch, however stale the data is: staleness is acted
    // on by explicit triggers (refetch, invalidation, interval, focus,
    // reconnect), not by unrelated signal writes. A same-key run fetches only
    // when `enabled` just rose, or when this observer had to re-attach because
    // its entry was replaced (e.g. the cache was reset without restarting it).
    if (!keyChanged && !reattached && !enabledRose) return;

    // Only fetch when the key actually changed (or on first mount). Fresh
    // data in-cache should not trigger a refetch storm when multiple
    // subscribers mount with the same key.
    if (!keyChanged && entry.data !== undefined) {
      const isDataStale = entry.dataUpdatedAt === 0 || Date.now() - entry.dataUpdatedAt >= staleTime;
      if (on && isDataStale && !liveRequest(entry)) doFetch();
      return;
    }

    const isDataStale = entry.dataUpdatedAt === 0 || Date.now() - entry.dataUpdatedAt >= staleTime;
    if (on && (entry.data === undefined || isDataStale)) {
      doFetch();
    }
  }, SERVER_EFFECT);

  // No interval and no window listeners on the server: a server render must
  // settle, and there is no window to focus.
  if (!onServer && refetchInterval && refetchInterval > 0) {
    intervalTimer = setInterval(() => {
      if (!disposed && currentKey) doFetch();
    }, refetchInterval);
  }

  let focusHandler: (() => void) | null = null;
  let onlineHandler: (() => void) | null = null;

  if (!onServer && typeof globalThis !== "undefined" && typeof globalThis.addEventListener === "function") {
    if (refetchOnWindowFocus) {
      focusHandler = () => {
        if (!disposed && currentKey) doFetch();
      };
      globalThis.addEventListener("focus", focusHandler);
    }
    if (refetchOnReconnect) {
      onlineHandler = () => {
        if (!disposed && currentKey) doFetch();
      };
      globalThis.addEventListener("online", onlineHandler);
    }
  }

  function dispose(): void {
    // Idempotent: double-dispose previously decremented subscribers twice,
    // corrupting refcount and GC'ing entries still held by other subscribers.
    if (disposed) return;
    disposed = true;
    // The in-flight request belongs to the cache entry, and other observers may
    // still need it (QRY-001): it is cancelled only when this was the entry's
    // LAST observer. Checked a microtask later, so an observer of the key
    // created in the same task (a remount, a branch toggled back) joins the
    // request instead of cancelling it and starting a duplicate. Abandoned the
    // way a cleared entry is: aborted, and its generation advanced, so a
    // fetcher that ignores the signal cannot commit, and a later observer
    // starts a request of its own. The entry stays, and is collected after
    // `cacheTime` as before: only the request is abandoned, so the GC timer
    // `detachFromEntry()` arms below is kept (clearing it left the entry in the
    // cache for good).
    const entry = attachedEntry;
    const entryKey = attachedKey;
    const request = entry !== null ? liveRequest(entry) : null;
    if (entry !== null && entryKey !== null && entry.subscribers === 1 && request !== null) {
      queueMicrotask(() => {
        if (entry.subscribers === 0 && entry.promise === request && cache.get(entryKey) === entry) {
          abandonRequest(entry);
        }
      });
    }
    effectCleanup();
    stopSelect?.();
    // The deriveds this observer owns: release their source edges and their
    // DevTools entries. A retained result keeps returning their last values.
    loading.dispose();
    isStale.dispose();
    if (staleTimer !== null) {
      clearTimeout(staleTimer);
      staleTimer = null;
    }
    enabledGate?.dispose();
    if (intervalTimer) clearInterval(intervalTimer);
    detachFromEntry();
    // Guard removeEventListener in case the runtime added addEventListener
    // to globalThis but doesn't expose removeEventListener symmetrically
    // (e.g. polyfilled-focus environments).
    if (focusHandler && typeof globalThis.removeEventListener === "function") {
      globalThis.removeEventListener("focus", focusHandler);
    }
    if (onlineHandler && typeof globalThis.removeEventListener === "function") {
      globalThis.removeEventListener("online", onlineHandler);
    }
  }

  return {
    data,
    loading,
    fetching: isFetching,
    error,
    isStale,
    dataUpdatedAt: writtenAt,
    // Untracked as a whole: the fetcher's synchronous start must not subscribe
    // an effect that calls refetch() to the signals the fetcher reads.
    refetch: () => untracked(doFetch),
    dispose,
  };
}

/** Invalidate queries matching a key or predicate, triggering refetch for active subscribers */
export function invalidateQueries(keyOrPredicate: string | ((key: string) => boolean)): void {
  const predicate = typeof keyOrPredicate === "function" ? keyOrPredicate : (k: string) => k === keyOrPredicate;
  for (const [key, entry] of getActiveQueryCache().entries()) {
    if (predicate(key)) {
      entry.dataUpdatedAt = 0;
      for (const refetcher of entry.refetchers) refetcher();
    }
  }
}

/**
 * Get cached data for a query key — the same reference every observer using
 * the default `structuralSharing` holds.
 */
export function getQueryData<T>(key: string): T | undefined {
  const entry = getActiveQueryCache().get(key);
  return entry ? (sharedView(entry) as T | undefined) : undefined;
}

/**
 * Set cached data for a query key, notifying subscribers.
 *
 * An explicit write: a value (or updater result) that is a new top-level
 * reference reaches every observer as a new top-level reference, even when it
 * is deeply equal to the previous value — so `prev.items.push(x); return
 * { ...prev }` is never dropped. Unchanged nested subtrees are still reused.
 * Returning `prev` itself changes nothing.
 */
export function setQueryData<T>(key: string, data: T | ((prev: T | undefined) => T)): void {
  const entry = getActiveQueryCache().get(key);
  if (!entry) return;
  const newData =
    typeof data === "function" ? (data as (prev: T | undefined) => T)(sharedView(entry) as T | undefined) : data;
  // Stored raw, like a fetch result; each observer applies its own sharing
  // setting, honouring `explicit` (see `applyStructuralSharing`).
  entry.data = newData;
  entry.explicit = true;
  entry.dataUpdatedAt = Date.now();
  entry.writtenAt = entry.dataUpdatedAt;
  // Isolated: a caller pushing data into the cache must reach every observer,
  // and must not have setQueryData() throw at them because some unrelated
  // observer's `select` rejects the new value.
  notifyListeners(entry.listeners, "query cache listener");
}

/** Clear the entire query cache */
export function clearQueryCache(): void {
  const activeListeners: Array<() => void> = [];
  const activeRefetchers: Array<() => Promise<void>> = [];
  const activeCache = getActiveQueryCache();
  // Emptied first: an abort listener below that mounts an observer must create
  // a live entry, not attach to one about to be dropped.
  const discarded = Array.from(activeCache.values());
  activeCache.clear();
  for (const entry of discarded) {
    if (entry.subscribers > 0) {
      for (const listener of entry.listeners) activeListeners.push(listener);
      for (const refetcher of entry.refetchers) activeRefetchers.push(refetcher);
    }
    // Every entry is being discarded, so every request it owns is abandoned:
    // cancel it and advance its generation so a late settle cannot commit,
    // report settlement, or clobber the refetch started below.
    abandonEntry(entry);
  }
  notifyListeners(activeListeners, "query cache listener");
  for (const refetcher of activeRefetchers) {
    refetcher().catch((err) => {
      if (typeof console !== "undefined") {
        console.warn("[SibuJS query] refetch after clearQueryCache failed:", err);
      }
    });
  }
}

/**
 * Test-only helper to drop every cache entry without invoking refetchers —
 * intended for afterEach hooks in test suites that reset the whole module
 * state between specs.
 *
 * @internal
 */
export function __resetQueryCache(): void {
  const activeCache = getActiveQueryCache();
  const discarded = Array.from(activeCache.values());
  activeCache.clear();
  for (const entry of discarded) {
    // Clearing discards every entry, so every request it owns is abandoned.
    // Cancel them rather than letting a stale result race the cleared cache.
    abandonEntry(entry);
  }
}
