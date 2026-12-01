import { describe, expect, it, vi } from "vitest";
import { composeMiddleware, createMiddlewareChain } from "../src/platform/routeMiddleware";

describe("routeMiddleware", () => {
  it("composeMiddleware chains middleware functions in order", async () => {
    const order: string[] = [];

    const mw1 = vi.fn(async (_ctx, next) => {
      order.push("mw1-before");
      await next();
      order.push("mw1-after");
    });

    const mw2 = vi.fn(async (_ctx, next) => {
      order.push("mw2-before");
      await next();
      order.push("mw2-after");
    });

    const composed = composeMiddleware(mw1, mw2);
    const finalNext = vi.fn();

    await composed({ path: "/test", params: {} }, finalNext);

    expect(order).toEqual(["mw1-before", "mw2-before", "mw2-after", "mw1-after"]);
    expect(finalNext).toHaveBeenCalled();
  });

  it("composeMiddleware passes context to all middleware", async () => {
    const receivedContexts: Array<{ path: string; params: Record<string, string> }> = [];

    // `MiddlewareFn` hands `next` as `() => Promise<void>`; a middleware that
    // declares the wider `() => void | Promise<void>` is still assignable.
    const mw = async (ctx: { path: string; params: Record<string, string> }, next: () => void | Promise<void>) => {
      receivedContexts.push(ctx);
      await next();
    };

    const composed = composeMiddleware(mw, mw);
    await composed({ path: "/users", params: { id: "42" } }, () => {});

    expect(receivedContexts).toHaveLength(2);
    expect(receivedContexts[0].path).toBe("/users");
    expect(receivedContexts[0].params).toEqual({ id: "42" });
  });

  it("middleware can short-circuit by not calling next", async () => {
    const mw1 = vi.fn(async () => {
      // Intentionally not calling next()
    });

    const mw2 = vi.fn(async (_ctx, next) => {
      await next();
    });

    const composed = composeMiddleware(mw1, mw2);
    const finalNext = vi.fn();

    await composed({ path: "/blocked", params: {} }, finalNext);

    expect(mw1).toHaveBeenCalled();
    expect(mw2).not.toHaveBeenCalled();
    expect(finalNext).not.toHaveBeenCalled();
  });

  it("createMiddlewareChain provides a builder API", async () => {
    const chain = createMiddlewareChain();
    const order: string[] = [];

    chain.use(async (_ctx, next) => {
      order.push("first");
      await next();
    });

    chain.use(async (_ctx, next) => {
      order.push("second");
      await next();
    });

    await chain.run({ path: "/test", params: {} });

    expect(order).toEqual(["first", "second"]);
  });

  it("async middleware is properly awaited", async () => {
    const chain = createMiddlewareChain();
    const order: string[] = [];

    chain.use(async (_ctx, next) => {
      order.push("start");
      await new Promise((r) => setTimeout(r, 10));
      order.push("after-delay");
      await next();
    });

    chain.use(async (_ctx, next) => {
      order.push("second");
      await next();
    });

    await chain.run({ path: "/async", params: {} });

    expect(order).toEqual(["start", "after-delay", "second"]);
  });

  it("settles only after downstream work started by an unawaited next()", async () => {
    const order: string[] = [];
    const composed = composeMiddleware(
      (_ctx, next) => {
        order.push("first");
        void next();
      },
      async (_ctx, next) => {
        await new Promise((r) => setTimeout(r, 10));
        order.push("second");
        await next();
      },
    );
    const finalNext = vi.fn(() => {
      order.push("final");
    });

    await composed({ path: "/x", params: {} }, finalNext);

    expect(order).toEqual(["first", "second", "final"]);
  });

  it("rejects with a downstream failure the middleware did not await", async () => {
    const composed = composeMiddleware(
      (_ctx, next) => {
        void next();
      },
      async () => {
        await new Promise((r) => setTimeout(r, 5));
        throw new Error("downstream failed");
      },
    );

    await expect(composed({ path: "/x", params: {} }, () => {})).rejects.toThrow("downstream failed");
  });

  it("rejects when a middleware calls next() twice, even without awaiting", async () => {
    const composed = composeMiddleware((_ctx, next) => {
      void next();
      void next();
    });

    await expect(composed({ path: "/x", params: {} }, () => {})).rejects.toThrow("next() called multiple times");
  });

  it("waits for downstream work a middleware started before it threw", async () => {
    const order: string[] = [];
    const composed = composeMiddleware(
      (_ctx, next) => {
        void next();
        throw new Error("upstream failed");
      },
      async (_ctx, next) => {
        await new Promise((r) => setTimeout(r, 10));
        order.push("downstream");
        await next();
      },
    );
    const settled = composed({ path: "/x", params: {} }, () => {
      order.push("final");
    }).catch((err: Error) => {
      order.push(`rejected: ${err.message}`);
    });
    await settled;
    // The chain rejects only once the downstream work has finished, and with
    // the middleware's own error.
    expect(order).toEqual(["downstream", "final", "rejected: upstream failed"]);
  });

  it("waits for downstream work when an async middleware rejects, and reports its own error", async () => {
    let downstreamDone = false;
    const composed = composeMiddleware(
      async (_ctx, next) => {
        void next();
        await Promise.resolve();
        throw new Error("upstream rejected");
      },
      async () => {
        await new Promise((r) => setTimeout(r, 10));
        downstreamDone = true;
        throw new Error("downstream failed too");
      },
    );
    await expect(composed({ path: "/x", params: {} }, () => {})).rejects.toThrow("upstream rejected");
    expect(downstreamDone).toBe(true);
  });

  it("reports the downstream error a middleware rethrows after awaiting next()", async () => {
    const composed = composeMiddleware(
      async (_ctx, next) => {
        try {
          await next();
        } catch (err) {
          throw new Error(`wrapped: ${(err as Error).message}`);
        }
      },
      () => {
        throw new Error("inner");
      },
    );
    await expect(composed({ path: "/x", params: {} }, () => {})).rejects.toThrow("wrapped: inner");
  });
});
