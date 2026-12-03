// Review 5.0.1, F03: a derived read inside `batch()` must see the writes made
// earlier in that batch. Effects still wait for the outermost batch to end.
import { describe, expect, it } from "vitest";
import { derived } from "../../src/core/signals/derived";
import { effect } from "../../src/core/signals/effect";
import { signal } from "../../src/core/signals/signal";
import { batch } from "../../src/reactivity/batch";

describe("derived reads inside batch()", () => {
  it("returns the current value right after a write", () => {
    const [amount, setAmount] = signal(1);
    const doubled = derived(() => amount() * 2);
    const [saved, setSaved] = signal(0);

    batch(() => {
      setAmount(2);
      expect(amount()).toBe(2);
      expect(doubled()).toBe(4);
      setAmount(3);
      expect(doubled()).toBe(6);
      setSaved(doubled());
    });
    expect(saved()).toBe(6);
    doubled.dispose();
  });

  it("is current through several levels, diamonds and nested batches", () => {
    const [n, setN] = signal(1);
    const left = derived(() => n() + 1);
    const right = derived(() => n() * 10);
    const sum = derived(() => left() + right());
    const label = derived(() => `sum ${sum()}`);

    batch(() => {
      setN(2);
      expect(label()).toBe("sum 23");
      batch(() => {
        setN(3);
        expect(sum()).toBe(34);
      });
      expect(label()).toBe("sum 34");
    });
    for (const d of [label, sum, left, right]) d.dispose();
  });

  it("runs effects once, after the outermost batch, with the final value", () => {
    const [n, setN] = signal(1);
    const doubled = derived(() => n() * 2);
    const seen: number[] = [];
    const stop = effect(() => {
      seen.push(doubled());
    });

    batch(() => {
      batch(() => {
        setN(2);
        expect(doubled()).toBe(4);
      });
      expect(seen).toEqual([2]);
      setN(3);
      expect(doubled()).toBe(6);
      expect(seen).toEqual([2]);
    });
    expect(seen).toEqual([2, 6]);
    stop();
    doubled.dispose();
  });

  it("still notifies an effect whose derived was already read in the batch", () => {
    const [n, setN] = signal(1);
    const inner = derived(() => n() + 1);
    const outer = derived(() => inner() + 1);
    let seen = 0;
    const stop = effect(() => {
      seen = outer();
    });
    batch(() => {
      setN(5);
      expect(outer()).toBe(7);
    });
    expect(seen).toBe(7);
    stop();
    outer.dispose();
    inner.dispose();
  });

  it("does not run an effect when a custom comparator says nothing changed", () => {
    const [n, setN] = signal(1);
    const parity = derived(() => ({ odd: n() % 2 === 1 }), { equals: (a, b) => a.odd === b.odd });
    let runs = 0;
    const stop = effect(() => {
      parity();
      runs++;
    });
    batch(() => {
      setN(3);
      expect(parity().odd).toBe(true);
    });
    expect(runs).toBe(1);
    batch(() => {
      setN(4);
      expect(parity().odd).toBe(false);
    });
    expect(runs).toBe(2);
    stop();
    parity.dispose();
  });

  it("leaves values and effects correct when the batch throws", () => {
    const [n, setN] = signal(1);
    const doubled = derived(() => n() * 2);
    let seen = 0;
    const stop = effect(() => {
      seen = doubled();
    });
    expect(() =>
      batch(() => {
        setN(2);
        expect(doubled()).toBe(4);
        throw new Error("stop");
      }),
    ).toThrow("stop");
    expect(seen).toBe(4);
    stop();
    doubled.dispose();
  });

  it("stays lazy: an unread derived is not recomputed by the write", () => {
    const [n, setN] = signal(1);
    let runs = 0;
    const doubled = derived(() => {
      runs++;
      return n() * 2;
    });
    batch(() => {
      setN(2);
      setN(3);
    });
    expect(runs).toBe(1);
    expect(doubled()).toBe(6);
    expect(runs).toBe(2);
    doubled.dispose();
  });

  it("notifies a subscriber that joined between two writes of one signal", () => {
    const [n, setN] = signal(1);
    const seen: number[] = [];
    let stop = () => {};
    let late: (() => number) & { dispose(): void };
    batch(() => {
      setN(2);
      stop = effect(() => {
        seen.push(n());
      });
      late = derived(() => n() * 10);
      setN(3);
      expect(late()).toBe(30);
    });
    expect(seen).toEqual([2, 3]);
    stop();
    late!.dispose();
  });

  it("notifies an effect that writes the signal, then reads it, inside the batch", () => {
    const [n, setN] = signal(0);
    const seen: number[] = [];
    let stop = () => {};
    batch(() => {
      let first = true;
      stop = effect(() => {
        if (first) {
          first = false;
          setN(1);
        }
        seen.push(n());
      });
      setN(2);
    });
    expect(seen).toEqual([1, 2]);
    stop();
  });

  it("does not run an effect disposed during the batch", () => {
    const [n, setN] = signal(1);
    const doubled = derived(() => n() * 2);
    let runs = 0;
    const stop = effect(() => {
      doubled();
      runs++;
    });
    batch(() => {
      setN(2);
      stop();
    });
    expect(runs).toBe(1);
    doubled.dispose();
  });

  it("recovers after a derived read in the batch throws", () => {
    const [n, setN] = signal(1);
    const checked = derived(() => {
      if (n() === 2) throw new Error("two");
      return n();
    });
    let seen = 0;
    const stop = effect(() => {
      seen = checked();
    });
    batch(() => {
      setN(2);
      expect(() => checked()).toThrow("two");
      setN(3);
      expect(checked()).toBe(3);
    });
    expect(seen).toBe(3);
    stop();
    checked.dispose();
  });
});
