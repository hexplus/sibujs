/** The guards and hooks of a router, and how one navigation asks them. */
import { DEV, devWarn } from "../../core/dev";
import { abortReasonOf, NavigationFailureError } from "./navigation";
import type { Guard, NavigationGuard, NavigationNext, NavigationTarget, RouteContext } from "./types";
import { timerDelay } from "./utils";

/** Whether a guard has answered with a target, and not with something that a promise had for it. */
function isTarget(result: unknown): result is NavigationTarget {
  if (typeof result === "string") return true;
  if (typeof result !== "object" || result === null) return false;
  const { path, name, query, hash } = result as Record<string, unknown>;
  return [path, name, hash].some((one) => typeof one === "string") || (typeof query === "object" && query !== null);
}

/** What an application has registered: guards, or hooks. */
class Registry<T> {
  private entries: { readonly run: T }[] = [];

  add(run: T): () => void {
    const entry = { run };
    this.entries.push(entry);
    return () => {
      this.entries = this.entries.filter((other) => other !== entry);
    };
  }

  /**
   * One after the other, while they come and go: one that removes itself does not hide
   * the next, one that is removed before its turn is left out, and one that is added
   * gets its turn: it may be the one that has to refuse. Only one that takes its own
   * place each time has to come to an end: the same function is for the next time, and
   * so is a new one with the same text, the second time. (Not the first: two guards that
   * one helper has made have the same text.) Without `mayRefuse`, for hooks, all that is
   * added in the turn of one that removes itself is for the next time.
   */
  *each(mayRefuse: boolean): Generator<T> {
    const done = new Set<object>();
    // What was removed, one in the turn of the other, before an entry was added.
    const origins = new Map<object, readonly T[]>();
    for (;;) {
      const next = this.entries.find((entry) => !done.has(entry));
      if (next === undefined) return;
      done.add(next);
      const before = new Set<object>(this.entries);
      yield next.run;
      if (this.entries.includes(next)) continue;
      const origin = [...(origins.get(next) ?? []), next.run];
      for (const entry of this.entries) {
        if (before.has(entry)) continue;
        // All bound functions have one text, which says nothing: for them it takes longer.
        const text = String(entry.run);
        const most = text.includes("[native code]") ? 10 : 1;
        const again = origin.filter((run) => String(run) === text).length > most;
        if (!mayRefuse || again || origin.includes(entry.run)) {
          done.add(entry);
          // Nobody else can tell whether it is another one, which would have refused.
          if (mayRefuse && again && DEV) {
            devWarn(
              "Router: a guard that removes itself registers another with the same code each time. The last one runs from the next navigation on. Register it outside of the guard if this navigation needs it.",
            );
          }
        } else origins.set(entry, origin);
      }
    }
  }

  clear(): void {
    this.entries = [];
  }
}

/**
 * Guard manager with timeout and error handling
 */
export class GuardManager {
  private readonly beforeEachGuards = new Registry<NavigationGuard>();
  private readonly beforeResolveGuards = new Registry<NavigationGuard>();
  private readonly afterEachHooks = new Registry<(to: RouteContext, from: RouteContext) => void>();
  private timeout: number;

  /** Where a target that is an object leads. Throws if that is nowhere. */
  private readonly pathOf: (to: NavigationTarget) => string;

  constructor(timeout = 5000, pathOf: (to: NavigationTarget) => string = String) {
    this.pathOf = pathOf;
    this.timeout = timerDelay(timeout);
  }

  async runBeforeEach(to: RouteContext, from: RouteContext, signal: AbortSignal): Promise<boolean | string> {
    // Checked before the loop too: with no guards registered the body never
    // runs, so an already-superseded navigation would otherwise sail through.
    if (signal.aborted) throw new Error("Navigation aborted");
    for (const guard of this.beforeEachGuards.each(true)) {
      if (signal.aborted) throw new Error("Navigation aborted");

      const result = await this.runGuard(guard, to, from, signal);
      if (result !== true) return result;
    }
    return true;
  }

  async runBeforeResolve(to: RouteContext, from: RouteContext, signal: AbortSignal): Promise<boolean | string> {
    // See runBeforeEach — an empty guard list must not skip the abort check.
    if (signal.aborted) throw new Error("Navigation aborted");
    for (const guard of this.beforeResolveGuards.each(true)) {
      if (signal.aborted) throw new Error("Navigation aborted");

      const result = await this.runGuard(guard, to, from, signal);
      if (result !== true) return result;
    }
    return true;
  }

  runAfterEach(to: RouteContext, from: RouteContext): void {
    for (const hook of this.afterEachHooks.each(false)) {
      try {
        hook(to, from);
      } catch (error) {
        console.error("[Router] AfterEach hook error:", error);
      }
    }
  }

  private runGuard(
    guard: NavigationGuard,
    to: RouteContext,
    from: RouteContext,
    signal: AbortSignal,
  ): Promise<boolean | string> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("Navigation aborted"));
        return;
      }

      let resolved = false;
      // It has answered, or the time was up: an error after that is told, not lost.
      let over = false;

      const next: NavigationNext = (result) => {
        if (resolved || signal.aborted) return;
        resolved = over = true;
        clearTimeout(timeoutId);
        signal.removeEventListener("abort", abortHandler);

        if (result instanceof Error) {
          reject(result);
        } else if (result === false) {
          resolve(false);
        } else if (isTarget(result)) {
          try {
            resolve(this.pathOf(result));
          } catch (error) {
            reject(error);
          }
        } else {
          resolve(true);
        }
      };

      // Set up abort handler
      const abortHandler = () => {
        if (!resolved) {
          resolved = true;
          clearTimeout(timeoutId);
          reject(new Error("Navigation aborted"));
        }
      };

      // Set up timeout
      const timeoutId = setTimeout(() => {
        if (!resolved) {
          resolved = over = true;
          signal.removeEventListener("abort", abortHandler);
          reject(new Error("Guard timeout"));
        }
      }, this.timeout);

      signal.addEventListener("abort", abortHandler);

      const fail = (error: unknown) => {
        if (over) console.error("[Router] A guard failed too late:", error);
        // Nothing if the navigation was given up: so was what the guard waited for.
        else next(error instanceof Error ? error : new Error(String(error)));
      };
      try {
        // An `async` guard fails later.
        Promise.resolve(guard(to, from, next) as unknown).catch(fail);
      } catch (error) {
        fail(error);
      }

      // Note: cleanup (clearTimeout + removeEventListener) happens in the
      // next() callback, the timeout handler, or the abort handler — whichever
      // resolves the guard first.
    });
  }

  /**
   * Run one route's `beforeEnter` guard under the same rules as the global
   * guards: the wait ends when the guard answers, when the navigation is
   * replaced or its router destroyed, or when the timeout passes. The guard
   * itself cannot be stopped; what it answers after that is ignored.
   */
  runBeforeEnter(guard: Guard, to: RouteContext, from: RouteContext, signal: AbortSignal): Promise<boolean | string> {
    return new Promise((resolve, reject) => {
      // As in `runGuard()`: an error after the time was up is told, not lost.
      let over = false;
      const onAbort = () => {
        done();
        reject(new NavigationFailureError("aborted", from, to, undefined, abortReasonOf(signal)));
      };
      const timeoutId = setTimeout(() => {
        done();
        over = true;
        reject(new Error("Guard timeout"));
      }, this.timeout);
      const done = () => {
        clearTimeout(timeoutId);
        signal.removeEventListener("abort", onAbort);
      };
      signal.addEventListener("abort", onAbort);
      const fail = (error: unknown) => {
        if (over) console.error("[Router] A guard failed too late:", error);
        done();
        reject(error);
      };
      const answer = async () => {
        const result = await guard(to, from);
        return isTarget(result) ? this.pathOf(result) : result;
      };
      answer().then((result) => {
        done();
        resolve(result);
      }, fail);
    });
  }

  addBeforeEach(guard: NavigationGuard): () => void {
    return this.beforeEachGuards.add(guard);
  }

  addBeforeResolve(guard: NavigationGuard): () => void {
    return this.beforeResolveGuards.add(guard);
  }

  addAfterEach(hook: (to: RouteContext, from: RouteContext) => void): () => void {
    return this.afterEachHooks.add(hook);
  }

  clear(): void {
    this.beforeEachGuards.clear();
    this.beforeResolveGuards.clear();
    this.afterEachHooks.clear();
  }
}
