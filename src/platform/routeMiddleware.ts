export interface MiddlewareContext {
  path: string;
  params: Record<string, string>;
}

/**
 * Continues to the rest of the chain. The returned promise settles when every
 * downstream middleware (and the chain's own final `next`) has settled.
 */
export type MiddlewareNext = () => Promise<void>;

export type MiddlewareFn = (context: MiddlewareContext, next: MiddlewareNext) => void | Promise<void>;

/**
 * Composes multiple middleware functions into a single middleware.
 * Each middleware must call next() to proceed to the next one.
 *
 * The composed promise settles only after the whole downstream chain has
 * settled, even when a middleware calls `next()` without awaiting it, and it
 * rejects with any downstream failure. Calling `next()` twice in one
 * middleware rejects.
 */
export function composeMiddleware(
  ...fns: MiddlewareFn[]
): (context: MiddlewareContext, next: () => void | Promise<void>) => Promise<void> {
  return async (context, next) => {
    let index = -1;

    const dispatch = async (i: number): Promise<void> => {
      if (i <= index) {
        throw new Error("next() called multiple times");
      }
      index = i;

      if (i >= fns.length) {
        await next();
        return;
      }

      // The composer owns the downstream promise: a middleware that calls
      // next() and returns without awaiting it must not let this level settle
      // while downstream work is still running or about to fail.
      // A repeated call is kept too, so its "called multiple times" rejection
      // fails the chain even when the middleware ignores it.
      const calls: Promise<void>[] = [];
      await fns[i](context, () => {
        const pending = dispatch(i + 1);
        // Awaited below; this only keeps a rejection that lands before the
        // middleware returns from being reported as unhandled.
        pending.catch(() => {});
        calls.push(pending);
        return pending;
      });
      for (const pending of calls) await pending;
    };

    await dispatch(0);
  };
}

/**
 * Creates a middleware chain with a builder API.
 * Use `use()` to add middleware, and `run()` to execute the chain.
 */
export function createMiddlewareChain(): {
  use: (fn: MiddlewareFn) => void;
  run: (context: MiddlewareContext) => Promise<void>;
} {
  const middlewares: MiddlewareFn[] = [];

  const use = (fn: MiddlewareFn): void => {
    middlewares.push(fn);
  };

  const run = async (context: MiddlewareContext): Promise<void> => {
    const composed = composeMiddleware(...middlewares);
    await composed(context, () => {});
  };

  return { use, run };
}
