import { signal } from "../core/signals/signal";
import { batch } from "../reactivity/batch";
import { untracked } from "../reactivity/track";
import { createAbortError, isAbortError } from "./abort";
import { runCallback } from "./callbacks";
import type { RetryOptions } from "./retry";
import { withRetry } from "./retry";

/**
 * Lifecycle callbacks follow the shared data-layer contract: an exception
 * thrown by `onSuccess`, `onError`, or `onSettled` never changes the status of
 * the mutation itself — a mutation that succeeded stays `success` and
 * `mutateAsync` still resolves — and is reported separately via
 * `console.error`. See `QueryOptions` for the full statement.
 *
 * `onMutate` is the deliberate exception; see its own note below.
 */
export interface MutationOptions<TData, TVariables, TContext = unknown> {
  /** Retry options for failed mutations */
  retry?: RetryOptions;
  /**
   * Called before the mutation — return context for rollback in `onError`.
   *
   * Unlike the notification callbacks, `onMutate` is a **step of** the
   * mutation: it produces the rollback context everything downstream depends
   * on. An ordinary exception therefore fails the mutation — there is no
   * context, and the optimistic update it was meant to apply never happened.
   *
   * An `AbortError` is the one exception, and it is cancellation rather than
   * failure — the same rule `mutationFn` follows. `isAbortError()` is
   * authoritative for the whole operation, so where a cancellation is raised
   * inside it does not change what it means: no error state, no `onError`, and
   * the state the mutation replaced is restored. Throw an ordinary `Error` from
   * `onMutate` to fail the mutation.
   */
  onMutate?: (variables: TVariables) => TContext | Promise<TContext>;
  /** Called on successful mutation */
  onSuccess?: (data: TData, variables: TVariables, context: TContext) => void;
  /** Called on mutation error — context from onMutate available for rollback */
  onError?: (error: Error, variables: TVariables, context: TContext | undefined) => void;
  /** Called on mutation settle (success or error) */
  onSettled?: (
    data: TData | undefined,
    error: Error | undefined,
    variables: TVariables,
    context: TContext | undefined,
  ) => void;
}

export interface MutationResult<TData, TVariables> {
  /** Reactive getter for the mutation result data */
  data: () => TData | undefined;
  /** Reactive getter for the loading state */
  loading: () => boolean;
  /** Reactive getter for the error state */
  error: () => Error | undefined;
  /** Reactive getter: true if mutation succeeded */
  isSuccess: () => boolean;
  /** Reactive getter: true if mutation has not been called */
  isIdle: () => boolean;
  /** Fire-and-forget mutation trigger */
  mutate: (variables: TVariables) => void;
  /** Mutation trigger that returns a promise */
  mutateAsync: (variables: TVariables) => Promise<TData>;
  /** Reset state to idle */
  reset: () => void;
  /**
   * Cancel the run in flight, for an owner that goes away
   * (`registerDisposer(el, m.dispose)`): its signal is aborted, its retries
   * stop, an `onMutate` still running is not followed by `mutationFn`, and
   * whatever the run settles with afterwards is discarded. The state goes back
   * to its last settled value, no callback runs, and `mutateAsync` rejects with
   * an AbortError. The mutation holds no subscriptions, so it can still be
   * used afterwards.
   */
  dispose: () => void;
}

export function mutation<TData, TVariables = void, TContext = unknown>(
  mutationFn: (variables: TVariables, signal?: AbortSignal) => Promise<TData>,
  options: MutationOptions<TData, TVariables, TContext> = {},
): MutationResult<TData, TVariables> {
  const [data, setData] = signal<TData | undefined>(undefined);
  const [loading, setLoading] = signal(false);
  const [error, setError] = signal<Error | undefined>(undefined);
  const [status, setStatus] = signal<"idle" | "loading" | "success" | "error">("idle");

  // Plain getters, not deriveds: a derived stays subscribed until disposed,
  // and the mutation has no owner that would dispose it.
  const isSuccess = (): boolean => status() === "success";
  const isIdle = (): boolean => status() === "idle";

  let runId = 0;
  let abortController: AbortController | null = null;

  // THE CANCELLATION BASELINE.
  //
  // `status` has four values, but only three of them are ever a resting place:
  // `"loading"` is a run in progress, not a state the mutation can be left in.
  // Cancellation is the one outcome with no verdict of its own, so it restores
  // the baseline — and the baseline must therefore be the last state the
  // mutation actually SETTLED into, not whatever happened to be on screen when
  // the cancelled run started.
  //
  // Those two are not the same thing. A run that supersedes an in-flight one
  // starts while `status === "loading"`, so reading the visible state made
  // `"loading"` the baseline, and restoring it left the mutation finished but in
  // none of its terminal states — `loading` false with `status` still
  // `"loading"`, so `isIdle()`, `isSuccess()` and `error()` were all falsy at
  // once.
  //
  // Tracking it separately makes that unrepresentable by construction: this type
  // has no `"loading"` member, so no chain of transient runs — however long —
  // can become the baseline. Only a run that still owns the state
  // (`myRun === runId`) may write here, and `reset()` rewrites it too.
  //
  // Plain variables, not signals: this is state-machine bookkeeping that no
  // consumer subscribes to, and keeping it non-reactive also keeps `mutate()`
  // from registering a dependency on the caller that invoked it.
  let terminalStatus: "idle" | "success" | "error" = "idle";
  let terminalError: Error | undefined;

  // Signals of the runs dispose() cancelled. A superseded run's late success
  // still resolves its own promise; a disposed run's never does.
  const disposed = new WeakSet<AbortSignal>();

  async function execute(variables: TVariables): Promise<TData> {
    // Abort any in-flight mutation (incl. its retry chain) before starting a
    // new one, so a superseding mutate() doesn't leave a zombie retry loop.
    // Its abort listeners run at once and may call `reset()` or `mutate()`, so
    // this run takes over first.
    const previous = abortController;
    abortController = new AbortController();
    const signal = abortController.signal;
    const myRun = ++runId;
    previous?.abort();
    if (myRun !== runId) throw createAbortError();
    let context: TContext | undefined;

    // Deliberately NOT snapshotting the visible state here — starting a run
    // while another is in flight would capture `"loading"`. The baseline lives
    // in `terminalStatus` / `terminalError` and is updated only when a run
    // actually settles.
    batch(() => {
      setLoading(true);
      setError(undefined);
      setStatus("loading");
    });

    try {
      // A reader of `loading` ran just now. If it called `reset()`, `mutate()`
      // or `dispose()`, this run is cancelled before any of its steps.
      if (myRun !== runId || signal.aborted) throw createAbortError();

      // `onMutate` is deliberately NOT isolated. Unlike the notification
      // callbacks below, it is a step *of* the operation: it produces the
      // rollback context the rest of the mutation depends on. If it throws
      // there is no context, the optimistic update it was meant to apply did
      // not happen, and treating that as a mutation failure is correct.
      if (options.onMutate) {
        context = await options.onMutate(variables);
        // `onMutate` has no signal: a `dispose()` made while it ran cancels
        // the run here, before `mutationFn` starts.
        if (signal.aborted) throw createAbortError();
      }

      // Pass the signal both to withRetry (stops scheduling further retries
      // once aborted) and to mutationFn (lets the caller cancel the request).
      const result = await withRetry(() => mutationFn(variables, signal), options.retry, undefined, signal);

      // Ignore stale responses: a newer mutate() call is in flight. A run
      // cancelled by dispose() is the exception: its promise rejects even
      // when the mutation was used again before it settled.
      if (myRun !== runId && !disposed.has(signal)) return result;
      // Disposed while it ran: the run is cancelled whatever it settled with,
      // even when `mutationFn` ignored the signal.
      if (signal.aborted) throw createAbortError();

      // This run settled and still owns the state, so it becomes the baseline a
      // later cancellation restores. The stale check above is what keeps a
      // superseded run from recording one.
      terminalStatus = "success";
      terminalError = undefined;

      batch(() => {
        // Wrapped: a function result is a value, not an updater.
        setData(() => result);
        setLoading(false);
        setStatus("success");
      });

      // Isolated. The mutation itself succeeded — that is what decides the
      // status. Previously a throwing onSuccess fell into the catch below,
      // which flipped the already-committed "success" state to "error", called
      // onError with the callback's error, and rejected mutateAsync.
      //
      // Order is pinned: state commit → onSuccess → onSettled. onSettled runs
      // even when onSuccess throws.
      runCallback("mutation onSuccess", () => options.onSuccess?.(result, variables, context as TContext));
      runCallback("mutation onSettled", () => options.onSettled?.(result, undefined, variables, context));

      return result;
    } catch (err) {
      // CLASSIFY BEFORE NORMALIZING.
      //
      // Normalization is lossy: `new Error(String(err))` keeps a message and
      // throws everything else away, `name` included. A cancellation carried on
      // a non-Error — the plain `{ name: "AbortError" }` that `isAbortError`
      // deliberately accepts, as produced by polyfills and by structured-cloned
      // rejections — becomes `Error("[object Object]")` with `name === "Error"`.
      // Classifying after that point can only ever see an ordinary failure, so
      // the cancellation surfaced as a mutation error: `error()` set, `onError`
      // fired, and a console warning from the fire-and-forget `mutate()` path.
      //
      // So the ORIGINAL thrown value is classified first, while its identity is
      // still intact, and rethrown unchanged — an AbortError is already an
      // Error-shaped rejection reason and wrapping it would destroy the very
      // identity every downstream `isAbortError` check depends on.
      //
      // A mutation aborted by reset()/supersession is intentional, so it must
      // not surface as an error state at all.
      //
      // CANCELLATION STILL HAS TO TERMINATE — BUT ONLY ITS OWN RUN.
      //
      // "Not an error" was previously implemented as "not my problem": this
      // branch rethrew before any terminal transition, leaving `loading` and
      // `status` exactly as `execute()` set them on entry. That was invisible
      // for the two cancellations SibuJS itself causes — `reset()` and a
      // superseding `mutate()` both write the state on their way past — but the
      // current run's own `mutationFn` rejecting an AbortError has no such
      // successor. Nothing was coming, so the mutation stayed permanently
      // pending and any spinner bound to `loading()` never stopped.
      //
      // Run ownership is what makes the repair safe. A blanket cleanup — the
      // tempting `finally { setLoading(false) }` — would let a late, superseded
      // run clear the loading state of the newer run that legitimately owns it:
      //
      //   A starts → B supersedes A → A rejects AbortError late → A clears B
      //
      // So only the run that still holds the state may touch it.
      //
      // What it restores: cancellation produced no verdict, so the previous one
      // still stands. `success(data)` stays `success(data)` and `error(E)` stays
      // `error(E)` — a cancelled attempt did not invalidate the result it was
      // going to replace. Forcing `idle` would discard a result nothing
      // superseded.
      //
      // A run whose signal is already aborted is cancelled whatever it
      // rejected with: `onMutate` has no signal and may fail late on its own
      // (the rule `withRetry` applies to `mutationFn`). Such a rejection is
      // replaced by an AbortError, so callers see a cancellation.
      if (isAbortError(err) || signal.aborted) {
        if (myRun === runId) {
          batch(() => {
            setLoading(false);
            setError(terminalError);
            setStatus(terminalStatus);
          });
        }
        throw isAbortError(err) ? err : createAbortError();
      }

      const errorObj = err instanceof Error ? err : new Error(String(err));

      // Ignore stale errors — a newer mutate() call is in flight
      if (myRun !== runId) throw errorObj;

      // Settled, and still the owner — this failure is the new baseline.
      terminalStatus = "error";
      terminalError = errorObj;

      batch(() => {
        setError(errorObj);
        setLoading(false);
        setStatus("error");
      });

      // Isolated. The failure that gets reported and rethrown is the
      // mutation's own — a throwing onError must not replace it, nor skip
      // onSettled. Order is pinned: state commit → onError → onSettled.
      runCallback("mutation onError", () => options.onError?.(errorObj, variables, context));
      runCallback("mutation onSettled", () => options.onSettled?.(undefined, errorObj, variables, context));

      throw errorObj;
    }
  }

  // Untracked: what `mutationFn` and `onMutate` read before their first `await`
  // must not subscribe an effect that calls `mutate()`.
  const run = (variables: TVariables): Promise<TData> => untracked(() => execute(variables));

  function reset(): void {
    runId++;
    const previous = abortController;
    abortController = null;
    // reset() is itself a terminal transition, so it replaces the baseline. Any
    // run it just aborted is now stale and cannot restore what preceded the
    // reset — and a future cancelled run correctly lands back on idle.
    terminalStatus = "idle";
    terminalError = undefined;
    batch(() => {
      setData(undefined);
      setError(undefined);
      setLoading(false);
      setStatus("idle");
    });
    // Cancel any in-flight mutation + its pending retries. Last: an abort
    // listener may start a new run, whose state must not be reset.
    previous?.abort();
  }

  return {
    data,
    loading,
    error,
    isSuccess,
    isIdle,
    mutate: (variables: TVariables) => {
      // The error is already surfaced via the reactive `error` signal and
      // options.onError — but keep a devWarn so fire-and-forget mutate()
      // failures aren't completely invisible when onError isn't wired.
      run(variables).catch((err) => {
        // An abort (reset()/supersession) is intentional — don't warn for it.
        if (isAbortError(err)) return;
        if (typeof console !== "undefined") {
          console.warn("[SibuJS mutation] mutate() failed; check `.error()` signal or onError option.", err);
        }
      });
    },
    mutateAsync: run,
    reset,
    dispose: () => {
      const current = abortController;
      abortController = null;
      // The run still owns the state, so its cancellation restores the
      // baseline rather than leaving `loading` stuck.
      if (current) {
        disposed.add(current.signal);
        current.abort();
      }
    },
  };
}
