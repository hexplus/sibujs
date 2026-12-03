// Review 5.0.1, F23: SSR mode lasts for the whole of an async withSSR() callback,
// and only for its own work.
import { afterEach, describe, expect, it } from "vitest";
import { createId } from "../../src/core/rendering/createId";
import { effect } from "../../src/core/signals/effect";
import {
  disableSSR,
  enableSSR,
  getRequestScopedCache,
  getRequestStore,
  isSSR,
  requestSlot,
  runInSSRContext,
  withSSR,
} from "../../src/core/ssr-context";

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
function gate() {
  let open!: () => void;
  const wait = new Promise<void>((r) => {
    open = r;
  });
  return { open, wait };
}

afterEach(() => disableSSR());

describe("withSSR, synchronous", () => {
  it("returns the value and restores the mode", () => {
    const value: boolean = withSSR(() => isSSR());
    expect(value).toBe(true);
    expect(isSSR()).toBe(false);
  });

  it("throws what the callback throws and restores the mode", () => {
    const error = new Error("boom");
    expect(() =>
      withSSR(() => {
        throw error;
      }),
    ).toThrow(error);
    expect(isSSR()).toBe(false);
  });

  it("nests, and keeps a mode that was already on", () => {
    withSSR(() => {
      withSSR(() => {
        disableSSR();
        expect(isSSR()).toBe(false);
      });
      expect(isSSR()).toBe(true);
    });
    enableSSR();
    withSSR(() => {});
    expect(isSSR()).toBe(true);
  });
});

describe("withSSR, async", () => {
  it("lasts across awaits and returns the result", async () => {
    const result = withSSR(async () => {
      const seen = [isSSR()];
      await Promise.resolve();
      seen.push(isSSR());
      await tick();
      seen.push(isSSR());
      return seen;
    });
    expect(isSSR()).toBe(false);
    expect(await result).toEqual([true, true, true]);
    expect(isSSR()).toBe(false);
  });

  it("rejects with the original reason", async () => {
    const reason = { odd: true };
    const failed = withSSR(async () => {
      await tick();
      throw reason;
    });
    await expect(failed).rejects.toBe(reason);
    expect(isSSR()).toBe(false);
  });

  it("nests", async () => {
    await withSSR(async () => {
      await withSSR(async () => {
        await tick();
        expect(isSSR()).toBe(true);
      });
      expect(isSSR()).toBe(true);
      expect(withSSR(() => isSSR())).toBe(true);
      await tick();
      expect(isSSR()).toBe(true);
    });
    expect(isSSR()).toBe(false);
  });

  it("keeps overlapping calls and other work apart, in any order of completion", async () => {
    const gates = [gate(), gate(), gate()];
    const outside: boolean[] = [];
    const calls = gates.map((g, i) =>
      withSSR(async () => {
        await g.wait;
        const on = isSSR();
        if (i === 1) disableSSR();
        await tick();
        return [on, isSSR()];
      }),
    );
    const other = (async () => {
      await tick();
      outside.push(isSSR());
    })();
    for (const i of [2, 0, 1]) {
      gates[i].open();
      outside.push(isSSR());
      await calls[i];
      outside.push(isSSR());
    }
    await other;
    expect(await Promise.all(calls)).toEqual([
      [true, true],
      [true, false],
      [true, true],
    ]);
    expect(outside).toEqual(outside.map(() => false));
  });

  it("keeps effects off after an await, and on for other work", async () => {
    let inside = 0;
    let outside = 0;
    const g = gate();
    const call = withSSR(async () => {
      await g.wait;
      effect(() => {
        inside++;
      });
    });
    const stop = effect(() => {
      outside++;
    });
    g.open();
    await call;
    expect([inside, outside]).toEqual([0, 1]);
    stop();
  });
});

describe("withSSR and requests", () => {
  it("uses the state of the request it runs in", async () => {
    await runInSSRContext(async () => {
      const store = getRequestStore();
      getRequestScopedCache<number>("review")?.set("k", 1);
      requestSlot("review", () => "slot");
      const first = createId();
      await withSSR(async () => {
        await tick();
        expect(getRequestScopedCache<number>("review")?.get("k")).toBe(1);
        expect(requestSlot("review")).toBe("slot");
        requestSlot("later", () => "later");
        getRequestScopedCache<number>("review")?.set("k", 2);
        (getRequestStore() as { locale?: string }).locale = "es";
        expect(createId()).toBe("sibu-2");
      });
      expect(first).toBe("sibu-1");
      expect(createId()).toBe("sibu-3");
      expect(requestSlot("later")).toBe("later");
      expect(getRequestScopedCache<number>("review")?.get("k")).toBe(2);
      expect(store?.locale).toBe("es");
      expect(isSSR()).toBe(true);
    });
  });

  it("creates no request of its own", async () => {
    expect(withSSR(() => getRequestStore())).toBeNull();
    await withSSR(async () => {
      await tick();
      expect(getRequestStore()).toBeNull();
      expect(withSSR(() => getRequestStore())).toBeNull();
      expect(runInSSRContext(() => getRequestStore() !== null)).toBe(true);
    });
  });
});
