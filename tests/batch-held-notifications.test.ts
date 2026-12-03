// How `batch()` holds the effects its writes reach: each runs once, after the
// batch, with the final values, however many subscribers a signal has and
// whatever subscribes, re-runs or is disposed while the batch is open.
import { describe, expect, it } from "vitest";
import { derived } from "../src/core/signals/derived";
import { effect } from "../src/core/signals/effect";
import { signal } from "../src/core/signals/signal";
import { batch } from "../src/reactivity/batch";

// Below and above the number of subscribers from which a walk is remembered.
describe.each([1, 4, 5, 40])("batch() with %i subscribers per signal", (count) => {
  const times = <T>(make: (i: number) => T): T[] => Array.from({ length: count }, (_, i) => make(i));

  it("runs each effect once, with the final value, however often a signal is written", () => {
    const [a, setA] = signal(0);
    const [b, setB] = signal(0);
    const seen = times(() => [] as string[]);
    for (const list of seen) effect(() => void list.push(`${a()}${b()}`));
    batch(() => {
      for (let i = 1; i <= 3; i++) {
        setA(i);
        setA(i + 1);
        setB(i);
      }
      for (const list of seen) expect(list).toEqual(["00"]);
    });
    for (const list of seen) expect(list).toEqual(["00", "43"]);
  });

  it("invalidates again what was read since the last write of the same signal", () => {
    const [a, setA] = signal(1);
    const doubled = times(() => derived(() => a() * 2));
    const after = doubled.map((d) => derived(() => d() + 1));
    const seen = times(() => [] as number[]);
    after.forEach((d, i) => {
      effect(() => void seen[i].push(d()));
    });
    batch(() => {
      for (let v = 2; v <= 4; v++) {
        setA(v);
        for (const d of after) expect(d()).toBe(v * 2 + 1);
      }
    });
    for (const list of seen) expect(list).toEqual([3, 9]);
  });

  it("reaches what subscribes between two writes of the same signal", () => {
    const [a, setA] = signal(0);
    for (const _ of times(String)) effect(() => void a());
    const late: number[] = [];
    batch(() => {
      setA(1);
      effect(() => void late.push(a()));
      setA(2);
      expect(late).toEqual([1]);
    });
    expect(late).toEqual([1, 2]);
  });

  it("does not run what is disposed during the batch", () => {
    const [a, setA] = signal(0);
    const seen: number[] = [];
    const stops = times((i) =>
      effect(() => {
        a();
        seen.push(i);
      }),
    );
    seen.length = 0;
    batch(() => {
      setA(1);
      stops[0]();
      setA(2);
    });
    expect(seen.sort((x, y) => x - y)).toEqual(times((i) => i).slice(1));
  });

  it("joins the update in progress when an effect opens it", () => {
    const [go, setGo] = signal(0);
    const [a, setA] = signal(0);
    const runs = times(() => [] as string[]);
    // All of them are also waiting for `go` when the batch ends.
    for (const list of runs) effect(() => void list.push(`${go()}${a()}`));
    const stop = effect(() => {
      const v = go();
      batch(() => {
        setA(v);
        setA(v * 10);
      });
    });
    setGo(1);
    for (const list of runs) expect(list).toEqual(["00", "110"]);
    stop();
    setA(0);
    for (const list of runs) expect(list).toEqual(["00", "110", "10"]);
  });

  it("holds nothing over to the next batch, after an error as well", () => {
    const [a, setA] = signal(0);
    const [b, setB] = signal(0);
    const seen = times(() => [] as number[]);
    for (const list of seen) effect(() => void list.push(a()));
    expect(() =>
      batch(() => {
        setA(1);
        throw new Error("body");
      }),
    ).toThrow("body");
    batch(() => setB(1));
    batch(() => setA(2));
    expect(b()).toBe(1);
    for (const list of seen) expect(list).toEqual([0, 1, 2]);
  });
});
