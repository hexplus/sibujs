import { cleanup as coreCleanup, getOwnerScope, retrack, runWithOwnerScope, untracked } from "../../reactivity/track";
import { devAssert } from "../dev";
import { emitDevtools } from "../devtoolsHook";
import { type RuntimeErrorPhase, reportError } from "../errors";
import { isSSR } from "../ssr-context";

/** Options for effect */
export interface EffectOptions {
  /** Error handler for exceptions thrown during effect execution. */
  onError?: (error: unknown) => void;
  /**
   * Also run during a server render. By default an effect is a client-only
   * side effect and does nothing under SSR. With `server: true` it runs on the
   * server exactly as in the browser — reactively, until the render is
   * disposed — which is what a data primitive needs to start a fetch the server
   * render then awaits. Browser APIs are still off limits inside it.
   */
  server?: boolean;
}

const _g = globalThis as any;

/**
 * Creates a callback that only tracks the specified dependencies,
 * running the handler in an untracked context. Use with `effect()`
 * to control exactly which signals trigger re-execution.
 *
 * @param deps Getter(s) whose return values are tracked as dependencies
 * @param handler Called with the current dependency value(s) whenever they change
 * @returns A function suitable for passing to `effect()`
 *
 * @example
 * ```ts
 * const [count, setCount] = signal(0);
 * const [label, setLabel] = signal("clicks");
 *
 * // Only re-runs when count changes, NOT when label changes
 * effect(on(() => count(), (c) => {
 *   console.log(`${c} ${label()}`);  // label() read but not tracked
 * }));
 * ```
 */
export function on<T>(deps: () => T, handler: (value: T, prev: T | undefined) => void): () => void {
  let prev: T | undefined;
  let first = true;

  return () => {
    const value = deps();
    if (first) {
      first = false;
      prev = value;
      untracked(() => handler(value, undefined));
    } else {
      const p = prev;
      prev = value;
      untracked(() => handler(value, p));
    }
  };
}

/** Registers a function to run before the effect re-runs or is disposed.
 *  Called with the same signature inside every invocation. */
export type OnCleanup = (fn: () => void) => void;

/** The user's effect body — may accept an `onCleanup` callback to register
 *  teardown that runs before the next re-run or on dispose. */
export type EffectBody = (onCleanup: OnCleanup) => void;

// ---------------------------------------------------------------------------
// Effect implementation — context-object design.
//
// Each `effect()` call allocates ONE `EffectCtx` plus three closures:
//   - ctx.onCleanup   (user-exposed, captures ctx)
//   - ctx.subscriber  (tracking entry point, captures ctx)
//   - the returned dispose handle (captures ctx)
//
// Every other function is module-level — a single shared instance that reads
// per-effect state out of the passed ctx. Previously we allocated six closures
// per effect (onCleanup, flushUserCleanups, wrappedFn, drainReruns,
// subscriber, dispose). For the Memory benchmark (25 000 effect creations per
// run) this saves ~75 000 closure allocations, a measurable chunk of GC.
// ---------------------------------------------------------------------------

// Safety cap — if an effect keeps requesting re-runs, bail rather than loop
// forever. Matches the spirit of drainNotificationQueue's cap.
const MAX_RERUNS = 100;

interface EffectCtx {
  fn: EffectBody | (() => void);
  onError: ((err: unknown) => void) | undefined;
  userCleanups: Array<() => void>;
  running: boolean;
  rerunPending: boolean;
  disposed: boolean;
  onCleanup: OnCleanup;
  subscriber: () => void;
  // Pre-allocated body closure passed to track(). Allocated ONCE at effect
  // creation and reused across every invocation — avoids allocating a fresh
  // `() => runBody(ctx)` on every re-run, which for a 10k-invocation
  // workload would cost ~10k closure allocations.
  bodyFn: () => void;
}

function flushUserCleanups(ctx: EffectCtx): void {
  const list = ctx.userCleanups;
  if (list.length === 0) return;
  ctx.userCleanups = [];
  // A cleanup belongs to the run that registered it, so it runs in the
  // effect's owner scope — not in whatever scope disposed or re-ran it. A
  // route page's cleanup reading `route()` sees its own route.
  const scope = (ctx.subscriber as { _scope?: unknown })._scope ?? null;
  if (scope === getOwnerScope()) runCleanups(list);
  else runWithOwnerScope(scope, () => runCleanups(list));
}

function runCleanups(list: Array<() => void>): void {
  for (let i = list.length - 1; i >= 0; i--) {
    try {
      list[i]();
    } catch (err) {
      // Per-cleanup containment is deliberate: one throwing teardown must not
      // strand the cleanups registered beside it, or a single bad handler
      // leaks every listener/timer the effect owned. Reported rather than
      // warned so the failure is observable in production too.
      reportError(err, { phase: "cleanup" });
    }
  }
}

// Cold path: an effect wrote to a signal it depends on mid-body, triggering
// rerunPending. Loop until stable or the safety cap trips. Kept module-level
// because it's rare and larger than the hot path.
function drainReruns(ctx: EffectCtx): void {
  let reruns = 1;
  do {
    ctx.rerunPending = false;
    if (ctx.userCleanups.length > 0) flushUserCleanups(ctx);
    retrack(ctx.bodyFn, ctx.subscriber);
  } while (ctx.rerunPending && ++reruns <= MAX_RERUNS);
  if (ctx.rerunPending) {
    ctx.rerunPending = false;
    // NOT gated on `__SIBU_DEV_WARN__`. That flag silences optional developer
    // DIAGNOSTICS; this is a contained runtime failure — the framework has
    // forcibly stopped the user's effect mid-convergence and its state is now
    // whatever the last permitted run produced. Hiding that in production makes
    // truncated work indistinguishable from completed work.
    //
    // Reported exactly once per incident: `rerunPending` is cleared above, so a
    // runaway effect cannot flood the pipeline on every capped iteration.
    reportError(
      new Error(
        `effect re-requested itself ${MAX_RERUNS}+ times — ` +
          "likely a write-reads-self cycle. Breaking to prevent infinite loop.",
      ),
      { phase: "effect" },
    );
  }
}

function disposeEffect(ctx: EffectCtx): void {
  // Idempotent — user code composing disposers (Array.push(dispose)) may
  // inadvertently call twice. Second call should be a no-op.
  if (ctx.disposed) return;
  ctx.disposed = true;
  const h = _g.__SIBU_DEVTOOLS_GLOBAL_HOOK__;
  if (h) {
    try {
      h.emit("effect:destroy", { effectFn: ctx.fn, effect: ctx });
    } catch {
      /* devtools hook errors should not break user teardown */
    }
  }
  try {
    if (ctx.userCleanups.length > 0) flushUserCleanups(ctx);
    /* v8 ignore start -- flushUserCleanups swallows per-cleanup throws internally, so this never fires */
  } catch (err) {
    if (typeof console !== "undefined") {
      console.warn("[SibuJS effect] onCleanup threw during dispose:", err);
    }
  }
  /* v8 ignore stop */
  try {
    // Call core cleanup directly on the subscriber — no per-subscriber
    // closure allocation, which matters when many effects are disposed
    // in bulk (Memory benchmark).
    coreCleanup(ctx.subscriber);
    /* v8 ignore start -- coreCleanup only unlinks list nodes and does not throw */
  } catch (err) {
    if (typeof console !== "undefined") {
      console.warn("[SibuJS effect] dispose threw:", err);
    }
  }
  /* v8 ignore stop */
}

/**
 * effect runs the provided effectFn immediately and re-runs it whenever
 * any reactive dependency changes.
 * Returns a cleanup function to stop further executions.
 *
 * In SSR mode, effect is a no-op — side effects should not run on the server.
 *
 * @example addEventListener pattern with built-in teardown:
 * ```ts
 * effect((onCleanup) => {
 *   const handler = (e: Event) => { ... };
 *   window.addEventListener("resize", handler);
 *   onCleanup(() => window.removeEventListener("resize", handler));
 * });
 * ```
 *
 * @returns A dispose function that stops the effect and releases its
 * dependencies. Idempotent.
 */
export function effect(effectFn: EffectBody | (() => void), options?: EffectOptions): () => void {
  devAssert(typeof effectFn === "function", "effect: argument must be a function.");

  // No-op during SSR — side effects are client-only unless opted in.
  if (isSSR() && !options?.server) return () => {};

  // Allocate a single per-effect state object. All per-effect state lives
  // here; module-level helper functions receive `ctx` as their only
  // argument. Pre-initialized to keep the hidden class stable.
  const ctx: EffectCtx = {
    fn: effectFn,
    onError: options?.onError,
    userCleanups: [],
    running: false,
    rerunPending: false,
    disposed: false,
    onCleanup: null as unknown as OnCleanup,
    subscriber: null as unknown as () => void,
    bodyFn: null as unknown as () => void,
  };
  ctx.onCleanup = (fn) => {
    ctx.userCleanups.push(fn);
  };

  // Pre-allocated body closure passed to track(). Logic is inlined instead
  // of delegating to a module-level `runBody(ctx)` — saves one function
  // frame per effect invocation on the hot path.
  const onErrorCaptured = ctx.onError;
  ctx.bodyFn = onErrorCaptured
    ? () => {
        try {
          (ctx.fn as EffectBody)(ctx.onCleanup);
        } catch (err) {
          onErrorCaptured(err);
        }
      }
    : () => {
        (ctx.fn as EffectBody)(ctx.onCleanup);
      };

  // Devtools count effect runs through `effect:run`. Decided once, when the
  // effect is created, so an app without a devtools hook pays nothing per run;
  // an effect created before devtools were installed is not counted (the same
  // rule devtools applies to deriveds). The initial run happens before
  // `effect:create`, so devtools count re-runs.
  const runHook = _g.__SIBU_DEVTOOLS_GLOBAL_HOOK__;
  if (runHook) {
    const body = ctx.bodyFn;
    ctx.bodyFn = () => {
      body();
      emitDevtools(runHook, "effect:run", { effectFn, effect: ctx });
    };
  }

  // Subscriber closure with runSubscriber's hot-path logic INLINED. Same
  // allocation count as before (one closure per effect), but one fewer
  // function frame per invocation. For Cascading (4000 invocations / run)
  // this shaves ~60 µs; for Memory (50k invocations / run) ~750 µs.
  //
  // Fields are set explicitly after allocation so every effect subscriber
  // gets the same hidden class, keeping V8's inline caches monomorphic in
  // track / cleanup / recordDep.
  const sub = (() => {
    // An effect can be queued for notification and then disposed before the
    // drain reaches it. coreCleanup unlinks its dep edges but does not remove
    // it from the pending queue, so without this guard the drain would still
    // invoke the body once after disposal. "dispose" must mean "stop".
    if (ctx.disposed) return;
    if (ctx.running) {
      ctx.rerunPending = true;
      return;
    }
    ctx.running = true;
    try {
      ctx.rerunPending = false;
      if (ctx.userCleanups.length > 0) flushUserCleanups(ctx);
      // `retrack()` reuses stable dep edges via epoch tagging — for
      // effects with unchanging deps (the common case) it skips the
      // unlink/alloc/relink cycle that `track()` does every invocation.
      // Conditional-dep effects still work: deps not re-read this run get
      // pruned at end of retrack via epoch mismatch.
      retrack(ctx.bodyFn, sub);
      if (ctx.rerunPending) drainReruns(ctx);
    } finally {
      ctx.running = false;
      ctx.rerunPending = false;
    }
  }) as (() => void) & {
    depsHead: null;
    depsTail: null;
    _epoch: number;
    _structDirty: boolean;
    _hasComputedDep: boolean;
    _errorPhase: RuntimeErrorPhase;
    _runEpoch: number;
    _runs: number;
    _dispose?: () => void;
  };
  sub.depsHead = null;
  sub.depsTail = null;
  sub._epoch = 0;
  sub._structDirty = false;
  // Maintained by the reactive core; pre-declared so every effect subscriber
  // shares one hidden class.
  sub._hasComputedDep = false;
  // Read only on the failure path, so the drain can label this subscriber's
  // exceptions accurately instead of guessing. A generic effect deliberately
  // carries no `_errorNode`: it has no DOM position, and attaching one would
  // retain unrelated subtrees.
  sub._errorPhase = "effect";
  sub._runEpoch = 0;
  sub._runs = 0;
  ctx.subscriber = sub;

  // Initial run — take the happy path directly (no cleanup, no userCleanups).
  // It is a transaction: a throwing first run never returns a disposer, so the
  // edges it already recorded and the cleanups it already registered are
  // released here, or the failed effect stays subscribed and re-runs as a
  // zombie nobody can stop. `effect:create` has not been emitted, so no
  // `effect:destroy` is either.
  ctx.running = true;
  try {
    retrack(ctx.bodyFn, ctx.subscriber);
    if (ctx.rerunPending) drainReruns(ctx);
  } catch (err) {
    ctx.disposed = true;
    if (ctx.userCleanups.length > 0) flushUserCleanups(ctx);
    coreCleanup(ctx.subscriber);
    throw err;
  } finally {
    ctx.running = false;
    ctx.rerunPending = false;
  }

  const hook = _g.__SIBU_DEVTOOLS_GLOBAL_HOOK__;
  if (hook) emitDevtools(hook, "effect:create", { effectFn, effect: ctx });

  return () => disposeEffect(ctx);
}
