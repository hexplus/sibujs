/**
 * `resource().refetch()` does not subscribe its caller.
 *
 * It used to read `source()` (and run the fetcher's synchronous start) in the
 * caller's tracking context: a refetch from inside an effect subscribed that
 * effect to the source, so a source change fetched twice — once from the
 * resource's own effect and once from the re-run caller, which aborted the
 * first.
 */
import { describe, expect, it } from "vitest";
import { effect } from "../src/core/signals/effect";
import { signal } from "../src/core/signals/signal";
import { __resetQueryCache, query } from "../src/data/query";
import { resource } from "../src/data/resource";

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("resource refetch tracking", () => {
  it("a refetch inside an effect does not subscribe the effect to the source", async () => {
    const [id, setId] = signal(1);
    const calls: number[] = [];
    const r = resource(id, async (value) => {
      calls.push(value);
      return value;
    });
    await tick();
    expect(calls).toEqual([1]);

    let runs = 0;
    const stop = effect(() => {
      runs++;
      void r.refetch();
    });
    await tick();
    expect(runs).toBe(1);
    expect(calls).toEqual([1, 1]);

    setId(2);
    await tick();
    // One fetch from the resource's own source effect; the caller did not re-run.
    expect(runs).toBe(1);
    expect(calls).toEqual([1, 1, 2]);
    expect(r.data()).toBe(2);

    stop();
    r.dispose();
  });

  it("a signal read synchronously by the fetcher subscribes neither the caller nor the source effect", async () => {
    const [id, setId] = signal(1);
    const [other, setOther] = signal("a");
    const calls: [number, string][] = [];
    const r = resource(id, async (value) => {
      calls.push([value, other()]);
      return value;
    });
    await tick();

    let runs = 0;
    const stop = effect(() => {
      runs++;
      void r.refetch();
    });
    await tick();

    setOther("b");
    await tick();
    expect(runs).toBe(1);
    expect(calls).toEqual([
      [1, "a"],
      [1, "a"],
    ]);

    setId(2);
    await tick();
    expect(calls.at(-1)).toEqual([2, "b"]);

    stop();
    r.dispose();
  });

  it("query().refetch() inside an effect does not subscribe it to what the fetcher reads", async () => {
    const [other, setOther] = signal("a");
    const seen: string[] = [];
    const q = query("refetch-tracking", async () => {
      seen.push(other());
      return other();
    });
    await tick();

    let runs = 0;
    const stop = effect(() => {
      runs++;
      void q.refetch();
    });
    await tick();
    setOther("b");
    await tick();
    expect(runs).toBe(1);

    stop();
    q.dispose();
    __resetQueryCache();
  });
});
