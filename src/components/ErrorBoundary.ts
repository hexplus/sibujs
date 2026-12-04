import { normalizeError, reportError } from "../core/errors";
import {
  dispose,
  registerDisposer,
  replaceChildrenSafely,
  rollBackDisposers,
  withDisposerRollback,
} from "../core/rendering/dispose";
import { button, div, p, span } from "../core/rendering/html";
import { takePendingError } from "../core/rendering/lazy";
import { onMount } from "../core/rendering/lifecycle";
import { effect } from "../core/signals/effect";
import { signal } from "../core/signals/signal";
import { bindOwnerScope } from "../reactivity/track";

export interface ErrorBoundaryOptions {
  /**
   * Fallback renderer, called with this boundary's Error and its own `retry`.
   *
   * Safe to share one fallback function across many boundaries: the Error and
   * the retry callback always belong to the boundary that invoked it, even when
   * two boundaries fail with identical messages. It is re-invoked whenever the
   * boundary re-renders its error state; do not rely on it running only once.
   */
  fallback?: (error: Error, retry: () => void) => Element;
  /**
   * Called when an error is caught (sync or async).
   */
  onError?: (error: Error) => void;
  /**
   * A list of reactive getters. Whenever any of these VALUES changes AFTER an
   * error has been caught, the boundary automatically resets (clears the error
   * and re-renders). Useful for recovering from a failed render after the user
   * navigates, changes filters, or otherwise picks a new input that might not
   * fail this time.
   *
   * Getters are selectors, compared by `Object.is` against the values captured
   * when the error was caught. Replacing the source object without changing the
   * selected result does not reset the boundary:
   *
   * ```ts
   * resetKeys: [() => route().pathname]   // only the pathname matters
   * ```
   *
   * "After" is literal: a key change that is itself the reason the children
   * threw belongs to that failure and will not undo it. Only a change observed
   * once the boundary is already showing its fallback triggers recovery.
   *
   * The getters are evaluated only while the boundary is failed, so a getter
   * that throws is reported through the runtime error pipeline at that point
   * rather than at construction.
   *
   * @example
   * ```ts
   * const [route, setRoute] = signal("/");
   * ErrorBoundary(
   *   { resetKeys: [route] },
   *   () => div(riskyPageFor(route())),
   * );
   * ```
   */
  resetKeys?: Array<() => unknown>;
}

/** @deprecated Renamed to `ErrorBoundaryOptions`; kept for typing compatibility. */
export type ErrorBoundaryProps = ErrorBoundaryOptions;

/**
 * Stable marker for "this reset-key getter threw on this run".
 *
 * Module-level and reused so repeated failures of the same getter compare
 * EQUAL. A per-run object would look like a new value each time and would
 * recover a failed boundary simply because one of its keys was still broken.
 */
const RESET_KEY_THREW = Symbol("sibujs.ErrorBoundary.resetKeyThrew");

/**
 * The fallback a boundary renders when none is given: the error message and a
 * Retry button, in a `role="alert"` region so assistive technology announces
 * the failure.
 *
 * Deliberately unstyled. The framework ships no stylesheet of its own; the
 * class names (`sibu-error-fallback`, `sibu-error-message`, `sibu-error-retry`)
 * are stable hooks for the application's CSS. An application that wants a
 * richer display (stack frames, cause chain, copy button) passes `fallback`.
 */
function defaultFallback(err: Error, retry: () => void): Element {
  return div({ class: "sibu-error-fallback", role: "alert" }, [
    p({ class: "sibu-error-message" }, err.message || err.name || "Error"),
    button({ class: "sibu-error-retry", type: "button", on: { click: retry } }, "Retry"),
  ]) as Element;
}

// ---------------------------------------------------------------------------
// There is deliberately NO fallback cache.
//
// A previous revision memoized fallbacks in a module-global
// `WeakMap<fallbackFn, Map<error.message, factory>>`. That modelled ownership
// wrongly in two ways at once:
//
//   1. The cached factory closed over a SPECIFIC Error and a SPECIFIC
//      boundary's `retry`, but the cache was shared by every boundary using
//      that fallback function. Sharing one `AppErrorFallback` across an app is
//      the idiomatic use, so two sibling boundaries whose errors happened to
//      carry the same message aliased each other: B's fallback was handed A's
//      Error and A's retry callback. `retry()` compounded it by deleting the
//      shared entry by message, wiping the OTHER boundary's state.
//   2. It never actually memoized any rendering. The cached value was a
//      closure that was invoked on every call, so the fallback element was
//      rebuilt each time regardless — the cache bought a skipped closure
//      allocation on an ERROR path, in exchange for a correctness bug.
//
// Elaborating the key (message + stack + name + …) would not have fixed it:
// boundary-specific state simply does not belong in global storage.
// Configuration may be shared; failure state may not.
//
// The boundary's own reactive `error` signal already governs when the fallback
// re-renders, so no additional memoization layer is needed.
// ---------------------------------------------------------------------------

/**
 * ErrorBoundary component using SibuJS reactive pattern.
 *
 * Features:
 * - Catches sync errors thrown by children
 * - Catches the rejection of a Promise *returned* by children (async components)
 *   — it does NOT observe fire-and-forget async errors (rejections from timers,
 *   event handlers, or detached/unawaited promises), which surface as global
 *   `unhandledrejection` events instead.
 * - Supports nested ErrorBoundaries (inner catches first, outer catches propagation)
 * - Retry functionality to clear error and re-render children
 * - Fallback state is per-boundary: a shared fallback function never leaks one
 *   boundary's Error or retry callback into another
 * - onError callback for logging/telemetry
 * - An unstyled default fallback (message and Retry in a `role="alert"`
 *   region); pass `fallback` for anything richer
 */
export function ErrorBoundary(children: () => Element): Element;
export function ErrorBoundary(options: ErrorBoundaryOptions, children: () => Element): Element;
export function ErrorBoundary(
  optionsOrChildren: ErrorBoundaryOptions | (() => Element),
  maybeChildren?: () => Element,
): Element {
  const children: () => Element =
    typeof optionsOrChildren === "function" ? optionsOrChildren : (maybeChildren as () => Element);
  const options: ErrorBoundaryOptions = typeof optionsOrChildren === "function" ? {} : optionsOrChildren;
  const { fallback, onError, resetKeys } = options;

  const [error, setError] = signal<Error | null>(null);

  // Closes over THIS boundary's error signal and nothing else, so a fallback
  // can never be handed another boundary's retry.
  //
  // The episode watcher is disposed BEFORE the error clears: it belongs to the
  // failed episode, and leaving it alive through recovery would let it observe
  // healthy-state key changes that are none of its business.
  const retry = () => {
    stopResetKeysWatcher();
    setError(null);
  };

  // ---------------------------------------------------------------------
  // `resetKeys` — "whenever any of these VALUES change AFTER an error has
  // been caught". Both capitalised words are load-bearing.
  //
  // VALUES: a getter is a selector. `() => route().pathname` re-runs whenever
  // the whole route object is replaced, but the boundary must only react when
  // the selected result actually differs — otherwise every unrelated field
  // write recovers a boundary that was never meant to recover. So the getter
  // results are kept and compared with `Object.is`, rather than being invoked
  // purely to register a dependency and discarded.
  //
  // AFTER: the watcher exists ONLY while the boundary is failed. It is created
  // by `handleError` once the error state is set, its first run establishes the
  // baseline for that episode, and `retry()` disposes it before clearing the
  // error. That makes the temporal rule structural rather than something the
  // watcher has to reason about: a key write that is itself the reason the
  // children threw is captured as part of the baseline and cannot undo the
  // failure it just caused. Sibling subscriber order is LIFO, so a child
  // binding on the same source can run before a permanently-installed watcher
  // would have — correctness must not depend on that ordering.
  //
  // Because the watcher only lives during a failed episode, it needs no read of
  // `error()` at all, which structurally rules out ever subscribing itself to
  // the boundary's own error signal.
  // ---------------------------------------------------------------------
  let resetKeysTeardown: (() => void) | null = null;

  const stopResetKeysWatcher = (): void => {
    if (!resetKeysTeardown) return;
    const teardown = resetKeysTeardown;
    resetKeysTeardown = null;
    teardown();
  };

  /** Evaluate every key, reporting (not swallowing) a getter that throws. */
  const readResetKeyValues = (keys: Array<() => unknown>): unknown[] => {
    const values: unknown[] = new Array(keys.length);
    for (let i = 0; i < keys.length; i++) {
      try {
        values[i] = keys[i]();
      } catch (err) {
        // The getter is APPLICATION code, so its exception goes through the
        // central pipeline rather than a bare console.warn no handler could
        // observe. Deliberately NO node: this happens while the boundary is
        // evaluating its own reset conditions, and offering it to this very
        // boundary would let it catch its own internal bookkeeping error.
        reportError(err, { phase: "effect", name: "ErrorBoundary.resetKeys" });
        // ONE shared sentinel, not a fresh object per run: a per-run value
        // would compare unequal every time and spuriously recover the boundary
        // while the getter is simply still broken. With a stable sentinel the
        // transitions read naturally — valid→thrown and thrown→valid are
        // changes, thrown→thrown is not.
        values[i] = RESET_KEY_THREW;
      }
    }
    return values;
  };

  /** Begin watching reset keys for the error episode that just started. */
  const startResetKeysWatcher = (): void => {
    const keys = resetKeys;
    if (!keys || keys.length === 0) return;
    // One watcher per episode; a re-entered error state re-baselines.
    stopResetKeysWatcher();

    let baseline: unknown[] | null = null;
    resetKeysTeardown = effect(() => {
      // Read inside the effect so every key is tracked for this episode.
      const current = readResetKeyValues(keys);

      if (baseline === null) {
        baseline = current;
        return;
      }

      let changed = current.length !== baseline.length;
      if (!changed) {
        for (let i = 0; i < current.length; i++) {
          if (!Object.is(current[i], baseline[i])) {
            changed = true;
            break;
          }
        }
      }
      baseline = current;

      if (changed) retry();
    });
  };

  const handleError = (e: unknown): Error => {
    // Shared normalization: an existing Error passes through by reference
    // (stack/cause/instanceof preserved) and a non-Error throw keeps its
    // original value as `cause` rather than being flattened to a string.
    const errorObj = normalizeError(e);
    setError(errorObj);
    // The episode has begun: baseline the reset keys from here. Anything that
    // contributed to THIS failure is part of the baseline, not a recovery.
    startResetKeysWatcher();
    if (onError) {
      try {
        onError(errorObj);
      } catch (cbErr) {
        // The user's own onError callback failed. Route it through the central
        // pipeline instead of only logging, and WITHOUT a node: this boundary
        // is mid-handling and must not be offered its own callback's failure.
        reportError(cbErr, { phase: "render", name: "ErrorBoundary onError callback" });
      }
    }
    return errorObj;
  };

  const tryRenderFallback = (err: Error): Element => {
    const fn = fallback || defaultFallback;
    try {
      // `err` and `retry` both belong to THIS boundary instance.
      return withDisposerRollback(() => fn(err, retry));
    } catch (fallbackError) {
      // The fallback renderer itself failed. This second error must not vanish:
      // route it through the central pipeline so an OUTER boundary can claim it
      // and, failing that, the runtime handler or console still sees it.
      //
      // Dispatching from `container` is safe against self-capture: by now
      // `error()` is set, so this boundary's own listener declines and lets the
      // event bubble past itself rather than re-entering its broken fallback.
      //
      // Deferred by one microtask so `container` is attached to its parent
      // first — bubbling walks parentNode chains, and a boundary mounted above
      // us cannot be found before we are linked to it.
      queueMicrotask(() => {
        reportError(fallbackError, {
          phase: "render",
          name: "ErrorBoundary fallback",
          node: container.parentNode ? container : undefined,
        });
      });
      return document.createComment("error-boundary-failed") as unknown as Element;
    }
  };

  const container = div({
    class: "sibu-error-boundary",
    nodes: () => {
      const currentError = error();

      if (currentError) {
        return tryRenderFallback(currentError);
      }

      try {
        // Children that throw return no node to dispose, and this boundary
        // turns the failure into a fallback, so what they bound before throwing
        // is released here. So is what async children bound before their first
        // `await`, if they reject: `kept` holds it until then.
        const kept: [Node, () => void][] = [];
        const result = withDisposerRollback(children, kept);

        // Handle async children (Promise-returning components)
        if (result && typeof (result as unknown as Promise<Element>).then === "function") {
          const asyncContainer = div({ class: "sibu-error-async" }) as Element;
          asyncContainer.appendChild(span({ class: "sibu-lazy-loading", nodes: "Loading..." }));

          // An async completion may not mutate a boundary that has already been
          // disposed: the container is detached by then, so anything committed
          // into it is unreachable by any future dispose-walk and leaks. What
          // the children bound before their first `await` is released then too,
          // without waiting for them to settle.
          let asyncDisposed = false;
          registerDisposer(asyncContainer, () => {
            asyncDisposed = true;
            rollBackDisposers(kept);
          });

          (result as unknown as Promise<Element>)
            .then((el: Element) => {
              if (asyncDisposed) {
                // The subtree was built before we could bail — dispose it here,
                // since nothing else owns it.
                dispose(el);
                return;
              }
              replaceChildrenSafely(asyncContainer, el);
            })
            .catch(
              // The fallback is rendered later, in the owner scope of the
              // render that produced the async child.
              bindOwnerScope((e: unknown) => {
                rollBackDisposers(kept);
                // Swallowed rather than reported: the boundary that would have
                // shown this error no longer exists. Returning keeps the
                // rejection handled, so it never surfaces as an unhandled one.
                if (asyncDisposed) return;
                const err = handleError(e);
                replaceChildrenSafely(asyncContainer, tryRenderFallback(err));
              }),
            );

          return asyncContainer;
        }

        return result;
      } catch (e) {
        const errorObj = handleError(e);
        return tryRenderFallback(errorObj);
      }
    },
  }) as Element;

  // Listen for error propagation from nested ErrorBoundaries.
  // Store the handler so it can be removed via registerDisposer to avoid
  // leaking the listener when the boundary itself is disposed.
  const propagateListener = (e: Event) => {
    // DECLINE, do not claim: a boundary already showing a fallback cannot show
    // another one, so the event must stay un-cancelled and keep bubbling to an
    // outer boundary. Calling preventDefault() before establishing that this
    // boundary can actually handle the error would strand it here.
    if (error()) return;

    const customEvent = e as CustomEvent;
    const propagatedError = customEvent.detail?.error;
    // Nothing to handle — leave the event alone so it is reported normally.
    if (!propagatedError) return;

    // CLAIM. `preventDefault()` is the acknowledgement `reportError()` reads:
    // it means this boundary took responsibility, so the global handler and the
    // console fallback must not also fire. `stopPropagation()` additionally
    // keeps outer boundaries from double-handling the same error.
    e.preventDefault();
    e.stopPropagation();
    handleError(propagatedError);
  };
  container.addEventListener("sibu:error-propagate", propagateListener);

  // After mount, scan descendants for errors that were stashed by lazy()/etc.
  // when their dispatch fired before any parent existed (silent-loss path).
  // Collect every pending error so siblings aren't dropped.
  onMount(() => {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_ELEMENT);
    const collected: Error[] = [];
    // walker.currentNode starts at the container root — include it.
    let node: Node | null = walker.currentNode;
    while (node) {
      const pending = takePendingError(node as Element);
      if (pending) collected.push(pending);
      node = walker.nextNode();
    }
    if (collected.length === 1) {
      handleError(collected[0]);
    } else if (collected.length > 1) {
      const Agg = (globalThis as { AggregateError?: typeof AggregateError }).AggregateError;
      handleError(
        Agg
          ? new Agg(collected, `${collected.length} pre-mount errors caught by ErrorBoundary`)
          : // AggregateError is ES2021 and present in every supported runtime
            // (matches the browserslist targets), so this fallback is defensive.
            /* v8 ignore next */
            new Error(collected.map((e) => e.message).join("; ")),
      );
    }
    return undefined;
  }, container as HTMLElement);

  // Tear down resetKeys effect + remove the propagation listener when the
  // boundary root is disposed (via when/match/each/dispose).
  registerDisposer(container, () => {
    stopResetKeysWatcher();
    container.removeEventListener("sibu:error-propagate", propagateListener);
  });

  return container;
}
