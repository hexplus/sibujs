/**
 * Deep derived graphs recompute without recursing once per link.
 *
 * A fully invalidated derived-of-derived chain used to recompute recursively,
 * one group of JS frames per link, so a chain a couple of thousand links deep
 * overflowed the stack when read. Two mechanisms now bound that:
 *
 *  - Before a computed recomputes, the inputs it read last time are settled
 *    deepest-first with an explicit stack (settleComputedInputs).
 *  - Inputs a getter reaches for the first time (a branch it did not take last
 *    run) are not known in advance. A read of such a dirty input nested deeper
 *    than the engine's limit defers to a trampoline at the outermost read,
 *    which settles it and retries the interrupted getter.
 *
 * The depths below are far past the old overflow point (about 1,500 to 2,000
 * links on V8), and each case checks values and run counts, not only that
 * nothing threw.
 */
import { describe, expect, it } from "vitest";
import { type DerivedAccessor, derived } from "../src/core/signals/derived";
import { effect } from "../src/core/signals/effect";
import { signal } from "../src/core/signals/signal";
import { batch } from "../src/reactivity/batch";

const DEPTH = 10_000;

function disposeAll(list: DerivedAccessor<unknown>[]): void {
  for (const d of list) d.dispose();
}

describe("deep derived chains", () => {
  it("recomputes a fully invalidated chain, running each link once", () => {
    const [source, setSource] = signal(0);
    let runs = 0;
    const links: DerivedAccessor<number>[] = [derived(() => source())];
    for (let i = 0; i < DEPTH; i++) {
      const prev = links[i];
      links.push(
        derived(() => {
          runs++;
          return prev() + 1;
        }),
      );
    }
    const end = links[DEPTH];
    expect(end()).toBe(DEPTH);

    runs = 0;
    setSource(1);
    expect(end()).toBe(DEPTH + 1);
    // The inputs each link read last time are settled ahead of it: no retries.
    expect(runs).toBe(DEPTH);

    setSource(5);
    expect(end()).toBe(DEPTH + 5);
    disposeAll(links);
  });

  it("delivers the end of a deep chain to an effect, once per change", () => {
    const [source, setSource] = signal(0);
    const links: DerivedAccessor<number>[] = [derived(() => source())];
    for (let i = 0; i < DEPTH; i++) {
      const prev = links[i];
      links.push(derived(() => prev() + 1));
    }
    const seen: number[] = [];
    const stop = effect(() => {
      seen.push(links[DEPTH]());
    });
    setSource(1);
    setSource(2);
    expect(seen).toEqual([DEPTH, DEPTH + 1, DEPTH + 2]);
    stop();
    disposeAll(links);
  });

  it("settles past an equal link, each link once, and stops the effect there", () => {
    const [source, setSource] = signal(1);
    let below = 0;
    const links: DerivedAccessor<number>[] = [derived(() => source())];
    for (let i = 0; i < DEPTH; i++) {
      const prev = links[i];
      // Link 100 clamps to its sign, so a change from 1 to 2 stops there.
      if (i === 100) links.push(derived(() => Math.sign(prev())));
      else
        links.push(
          derived(() => {
            if (i > 100) below++;
            return prev();
          }),
        );
    }
    const end = links[DEPTH];
    let effectRuns = 0;
    const stop = effect(() => {
      end();
      effectRuns++;
    });
    below = 0;
    effectRuns = 0;
    setSource(2);
    expect(end()).toBe(1);
    // A derived read while dirty recomputes (equality is settled for effects,
    // at drain time): each link below the clamp runs once, and the effect,
    // whose input did not change, does not run at all.
    expect(below).toBe(DEPTH - 101);
    expect(effectRuns).toBe(0);
    stop();
    disposeAll(links);
  });
});

describe("deep chains that switch to inputs they did not read last run", () => {
  it("settles a chain whose every link newly reaches its upstream", () => {
    const [gate, setGate] = signal(false);
    const [source, setSource] = signal(0);
    let runs = 0;
    const links: DerivedAccessor<number>[] = [derived(() => source())];
    for (let i = 0; i < DEPTH; i++) {
      const prev = links[i];
      links.push(
        derived(() => {
          runs++;
          return gate() ? prev() + 1 : -1;
        }),
      );
    }
    const end = links[DEPTH];
    // Closed gate: no link reads its upstream, so no link lists it as an input.
    expect(end()).toBe(-1);

    runs = 0;
    batch(() => {
      setGate(true);
      setSource(7);
    });
    expect(end()).toBe(DEPTH + 7);
    // A link interrupted by the trampoline runs again; none runs more than twice.
    expect(runs).toBeGreaterThanOrEqual(DEPTH);
    expect(runs).toBeLessThanOrEqual(2 * DEPTH);

    // Now every link lists its upstream: the next change settles ahead of time.
    runs = 0;
    setSource(8);
    expect(end()).toBe(DEPTH + 8);
    expect(runs).toBe(DEPTH);
    disposeAll(links);
  });

  it("settles a chain where each link reads a changed signal before its upstream", () => {
    // The ahead-of-time walk stops at the first changed input (the getter may
    // branch on it), so every upstream link here is reached from inside a
    // getter. That is the trampoline's case too.
    const [shared, setShared] = signal(1);
    const links: DerivedAccessor<number>[] = [derived(() => shared())];
    for (let i = 0; i < DEPTH; i++) {
      const prev = links[i];
      links.push(derived(() => shared() + prev()));
    }
    const end = links[DEPTH];
    expect(end()).toBe(DEPTH + 1);
    setShared(2);
    expect(end()).toBe(2 * (DEPTH + 1));
    disposeAll(links);
  });

  it("follows a chain that switches from one upstream chain to another", () => {
    const [useB, setUseB] = signal(false);
    const [a, setA] = signal(0);
    const [b, setB] = signal(0);
    const chainA: DerivedAccessor<number>[] = [derived(() => a())];
    const chainB: DerivedAccessor<number>[] = [derived(() => b())];
    const mixed: DerivedAccessor<number>[] = [derived(() => (useB() ? chainB[0]() : chainA[0]()))];
    for (let i = 0; i < DEPTH; i++) {
      const pa = chainA[i];
      const pb = chainB[i];
      const pm = mixed[i];
      chainA.push(derived(() => pa() + 1));
      chainB.push(derived(() => pb() + 2));
      mixed.push(derived(() => (useB() ? pb() + 2 : pm() + 1)));
    }
    expect(mixed[DEPTH]()).toBe(DEPTH);
    batch(() => {
      setA(100);
      setB(1000);
      setUseB(true);
    });
    // Every mixed link now reads chain B, which nothing has read since it went dirty.
    expect(mixed[DEPTH]()).toBe(1000 + 2 * DEPTH);
    disposeAll([...chainA, ...chainB, ...mixed]);
  });

  it("does not let a getter's try/catch swallow a deferred read", () => {
    const [gate, setGate] = signal(false);
    const [source, setSource] = signal(0);
    const links: DerivedAccessor<number>[] = [derived(() => source())];
    for (let i = 0; i < DEPTH; i++) {
      const prev = links[i];
      links.push(
        derived(() => {
          if (!gate()) return 0;
          try {
            return prev() + 1;
          } catch {
            return Number.NaN;
          }
        }),
      );
    }
    batch(() => {
      setGate(true);
      setSource(3);
    });
    // A swallowed deferral would surface as NaN.
    expect(links[DEPTH]()).toBe(DEPTH + 3);
    disposeAll(links);
  });

  it("delivers an error from deep in a newly reached chain to the reader, then recovers", () => {
    const [gate, setGate] = signal(false);
    const [fail, setFail] = signal(false);
    const links: DerivedAccessor<number>[] = [
      derived(() => {
        if (fail()) throw new Error("bottom failed");
        return 0;
      }),
    ];
    for (let i = 0; i < DEPTH; i++) {
      const prev = links[i];
      links.push(derived(() => (gate() ? prev() + 1 : -1)));
    }
    const end = links[DEPTH];
    expect(end()).toBe(-1);
    batch(() => {
      setGate(true);
      setFail(true);
    });
    expect(() => end()).toThrow("bottom failed");
    setFail(false);
    expect(end()).toBe(DEPTH);
    disposeAll(links);
  });

  it("reports a cycle closed deep in a newly reached chain instead of looping", () => {
    const [closeLoop, setCloseLoop] = signal(false);
    const N = 1_000;
    const links: DerivedAccessor<number>[] = [];
    links.push(derived(() => (closeLoop() ? links[N]() : 0)));
    for (let i = 0; i < N; i++) {
      const prev = links[i];
      links.push(derived(() => prev() + 1));
    }
    expect(links[N]()).toBe(N);
    setCloseLoop(true);
    expect(() => links[N]()).toThrow(/Circular dependency/);
    disposeAll(links);
  });
});

describe("graph shapes keep their evaluation counts", () => {
  it("settles a diamond with each node run once", () => {
    const [source, setSource] = signal(2);
    let leftRuns = 0;
    let rightRuns = 0;
    let totalRuns = 0;
    const left = derived(() => {
      leftRuns++;
      return source() * 2;
    });
    const right = derived(() => {
      rightRuns++;
      return source() + 3;
    });
    const total = derived(() => {
      totalRuns++;
      return left() + right();
    });
    expect(total()).toBe(9);
    leftRuns = rightRuns = totalRuns = 0;
    setSource(4);
    expect(total()).toBe(15);
    expect([leftRuns, rightRuns, totalRuns]).toEqual([1, 1, 1]);
    disposeAll([total, left, right]);
  });

  it("settles a wide fan-out under one reader, each branch once", () => {
    const [source, setSource] = signal(1);
    let runs = 0;
    const branches = Array.from({ length: 1_000 }, (_, i) =>
      derived(() => {
        runs++;
        return source() + i;
      }),
    );
    const sum = derived(() => branches.reduce((acc, b) => acc + b(), 0));
    expect(sum()).toBe(1_000 + 499_500);
    runs = 0;
    setSource(2);
    expect(sum()).toBe(2_000 + 499_500);
    expect(runs).toBe(1_000);
    disposeAll([sum, ...branches]);
  });

  it("does not recompute a branch the getter stopped reading", () => {
    const [useLeft, setUseLeft] = signal(true);
    const [source, setSource] = signal(1);
    let leftRuns = 0;
    let rightRuns = 0;
    const left = derived(() => {
      leftRuns++;
      return source() * 10;
    });
    const right = derived(() => {
      rightRuns++;
      return source() * 100;
    });
    const pick = derived(() => (useLeft() ? left() : right()));
    expect(pick()).toBe(10);
    leftRuns = rightRuns = 0;
    batch(() => {
      setUseLeft(false);
      setSource(2);
    });
    expect(pick()).toBe(200);
    // `left` was an input last run, but the first input (useLeft) changed, so
    // the walk stops there and the getter, which no longer reads `left`, never
    // makes it recompute.
    expect(leftRuns).toBe(0);
    expect(rightRuns).toBe(1);
    disposeAll([pick, left, right]);
  });

  it("keeps a failing link's error for the reader and retries it once the source recovers", () => {
    const [source, setSource] = signal(1);
    const risky = derived(() => {
      if (source() < 0) throw new Error("negative");
      return source();
    });
    const doubled = derived(() => risky() * 2);
    expect(doubled()).toBe(2);
    setSource(-1);
    expect(() => doubled()).toThrow("negative");
    setSource(3);
    expect(doubled()).toBe(6);
    disposeAll([doubled, risky]);
  });

  it("leaves a chain disposed mid-flush inert", () => {
    const [source, setSource] = signal(1);
    const a = derived(() => source() + 1);
    const b = derived(() => a() + 1);
    const seen: number[] = [];
    const stop = effect(() => {
      seen.push(b());
    });
    batch(() => {
      setSource(2);
      b.dispose();
    });
    // Disposed inside the batch, `b` keeps its settled value: the effect,
    // whose only input did not change, is not run again.
    expect(seen).toEqual([3]);
    expect(b()).toBe(3);
    stop();
    a.dispose();
  });
});
