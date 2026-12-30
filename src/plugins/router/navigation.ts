/** One navigation: its options, its cancellation and its failure. */
import type {
  NavigationFailure,
  NavigationFailureReason,
  NavigationResult,
  RouteContext,
  RouteDef,
  ScrollPosition,
} from "./types";

/**
 * Abort reason stamped onto a navigation's `AbortSignal` so the pipeline can
 * report *why* it was cancelled. Anything else is treated as supersession.
 */
export const ABORT_ROUTER_DESTROYED = "sibu:router-destroyed";

/** One `SibuRouter.navigate()` call; see `latestNavigation`. */
export interface NavigationAttempt {
  options: NavigateOptions & { redirectStatus?: number; redirectBy?: "route" | "guard" };
  result: Promise<NavigationResult>;
  /** The navigation started after this one. */
  next?: NavigationAttempt;
  /** It came to nothing, and `next` takes the browser's location up again (see `SibuRouter.settleBootstrap`). */
  yields?: boolean;
}

/** Options of `SibuRouter.navigate()`, including the router's own internal ones. */
export interface NavigateOptions {
  replace?: boolean;
  state?: unknown;
  /** @internal The browser already moved (popstate/hashchange, initial location): write no history. */
  skipHistory?: boolean;
  /** @internal The initial location resolution. */
  initialResolution?: boolean;
  /** @internal A back/forward navigation: the destination entry's saved scroll position. */
  savedPosition?: ScrollPosition | null;
  /** @internal The browser moved to another history entry (back/forward, hashchange). */
  traversal?: boolean;
  /** @internal A memory router moving to entry `traverseTo` of its stack. */
  traverseTo?: number;
  /** @internal Written by a navigation to the current address: the records whose guards it asked. */
  asked?: readonly RouteDef[];
  /** @internal Written by the navigation: the page whose guards it asks, which a redirect may have led to. */
  reached?: RouteContext;
}

/**
 * Navigation controller for handling concurrent navigation attempts
 */
export class NavigationController {
  private currentController: AbortController | null = null;

  async navigate(navigationFn: (signal: AbortSignal) => Promise<void>): Promise<void> {
    // Cancel current navigation. The abort reason is left undefined here so the
    // pipeline reads it as supersession — teardown stamps its own reason.
    if (this.currentController) {
      this.currentController.abort();
    }

    this.currentController = new AbortController();
    const signal = this.currentController.signal;

    try {
      await navigationFn(signal);
    } catch (error) {
      // Whatever a cancelled navigation ends with is its cancellation (see
      // `attemptNavigation`). An `AbortError` alone is not one: a guard that gives
      // up on a request of its own rejects with that too.
      throw signal.aborted && (error as Error)?.name === "AbortError" ? new Error("Navigation aborted") : error;
    } finally {
      if (this.currentController?.signal === signal) {
        this.currentController = null;
      }
    }
  }

  abort(reason?: unknown): void {
    if (this.currentController) {
      this.currentController.abort(reason);
      this.currentController = null;
    }
  }

  get isNavigating(): boolean {
    return this.currentController !== null;
  }
}

export class NavigationFailureError extends Error {
  type: NavigationFailure["type"];
  reason?: NavigationFailureReason;
  from: RouteContext;
  to: RouteContext;
  declare cause?: Error;

  constructor(
    type: NavigationFailure["type"],
    from: RouteContext,
    to: RouteContext,
    error?: Error,
    reason?: NavigationFailureReason,
  ) {
    super(`Navigation ${type}${reason ? ` (${reason})` : ""}: from ${from.path} to ${to.path}`);
    this.name = "NavigationFailureError";
    this.type = type;
    this.reason = reason;
    this.from = from;
    this.to = to;
    if (error) {
      this.cause = error;
    }
  }

  toFailure(): NavigationFailure {
    return {
      type: this.type,
      reason: this.reason,
      from: this.from,
      to: this.to,
      error: this.cause instanceof Error ? this.cause : undefined,
    };
  }
}

/** Map an aborted signal to the reason it was aborted for. */
export function abortReasonOf(signal: AbortSignal): NavigationFailureReason {
  return signal.reason === ABORT_ROUTER_DESTROYED ? "router-destroyed" : "superseded";
}
