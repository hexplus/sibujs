import { afterEach, describe, expect, it, vi } from "vitest";
import { resource } from "../../src/data/resource";
import { applyStructuralSharing, replaceEqualDeep } from "../../src/data/structuralSharing";
import { applyStructuralSharing as applyReference } from "../support/structural-sharing-4.15.3";

// Perf F8: the reconciliation did not remember finished (prev, next) pairs, so
// a subgraph reachable along several paths was reconciled again along each.
// A graph that doubles its fan-in at each level, `x = { left: x, right: x }`,
// cost 2^depth visits for depth + 1 objects: about 100 ms at depth 18.

afterEach(() => {
  vi.restoreAllMocks();
});

/** `x = { left: x, right: x }`, `depth` times over `leaf`. */
function dag(depth: number, leaf: object): Record<string, unknown> {
  let x: Record<string, unknown> = leaf as Record<string, unknown>;
  for (let i = 0; i < depth; i++) x = { left: x, right: x };
  return x;
}

describe("shared subgraphs", () => {
  it("are reconciled once per pair, not once per path", () => {
    const prev = dag(18, { v: 1 });
    const next = dag(18, { v: 1 });
    const keys = vi.spyOn(Object, "keys");

    expect(replaceEqualDeep(prev, next)).toBe(prev);

    // Two key reads per distinct container pair. Once per path was 2^19.
    expect(keys.mock.calls.length).toBeLessThan(200);
  });

  it("keep their sharing when they changed", () => {
    const prevKeep = { k: 1 };
    const prev = dag(6, { v: 1, keep: prevKeep });
    const next = dag(6, { v: 2, keep: { k: 1 } });

    const result = replaceEqualDeep(prev, next);

    expect(result).toEqual(next);
    // One result per shared container, as in `next`, instead of one copy per
    // path. The leaf finished before the walk first met a container again, so
    // it was not recorded and its two parents' copies are separate (equal)
    // objects; every container above is a single object.
    let node = result;
    for (let level = 6; level > 1; level--) {
      expect(node.left).toBe(node.right);
      node = node.left as Record<string, unknown>;
    }
    for (const leaf of [node.left, node.right] as Record<string, unknown>[]) {
      expect(leaf.keep).toBe(prevKeep);
      expect(leaf.v).toBe(2);
    }
  });

  it("are reconciled again against a different prev", () => {
    const first = { id: 1 };
    const second = { id: 1 };
    const shared = { id: 1 };

    const result = replaceEqualDeep({ a: first, b: second }, { a: shared, b: shared });

    expect(result.a).toBe(first);
    expect(result.b).toBe(second);
  });

  it("are reconciled once per pair when next meets several prevs alternately", () => {
    // `next` doubles its fan-in at each level (19 objects); `prev` pairs each
    // level's object with two old ones in turn (37 objects), so a memo holding
    // one result per `next` evicted at every step.
    let next: Record<string, unknown> = { v: 1 };
    let a: Record<string, unknown> = { v: 1 };
    let b: Record<string, unknown> = { v: 1 };
    for (let level = 0; level < 17; level++) {
      next = { left: next, right: next };
      [a, b] = [
        { left: a, right: b },
        { left: a, right: b },
      ];
    }
    next = { left: next, right: next };
    const prev = { left: a, right: b };
    const keys = vi.spyOn(Object, "keys");

    expect(replaceEqualDeep(prev, next)).toBe(prev);

    // Two key reads per pair: one result slot per `next` took 1,048,574.
    expect(keys.mock.calls.length).toBeLessThan(200);
  });

  it("detect a cycle through a non-enumerable array index", () => {
    // `reconcile()` visits every own index up to `length`; a cycle check that
    // skipped non-enumerable ones took this graph for acyclic and reused pairs.
    const a: Record<string, unknown> = { keep: { v: 1 } };
    const c: unknown[] = [];
    Object.defineProperty(c, 0, { value: a });
    a.c = c;
    const keep = { v: 1 };
    const oldC = [{}];
    const shared = { x: 1 };
    const prev = { p: { x: 1 }, q: { x: 1 }, outside: oldC, ancestor: { keep, c: oldC } };
    const next = { p: shared, q: shared, outside: c, ancestor: a };

    const out = replaceEqualDeep(prev, next) as typeof next;

    expect(out.ancestor.c).toBeDefined();
    expect((out.ancestor.c as unknown[])[0]).toBe(out.ancestor);
    expect(out).toStrictEqual(applyReference(true, prev, next));
  });

  it("do not run getters in a subtree kept by reference", () => {
    // The cycle scan runs on the first shared object and covers the whole of
    // `next`, including `kept`, which the reconciliation never enters.
    const lazy = vi.fn(() => {
      throw new Error("Not available yet");
    });
    const kept = {
      get lazy() {
        return lazy();
      },
    };
    const shared = { v: 1 };
    const prev = { a: { v: 1 }, b: { v: 1 }, kept };
    const next = { a: shared, b: shared, kept };

    expect(replaceEqualDeep(prev, next)).toBe(prev);
    expect(lazy).not.toHaveBeenCalled();
  });

  it("keep an unchanged resource result when it holds a getter", async () => {
    const kept = {
      get lazy(): number {
        throw new Error("Not available yet");
      },
    };
    const fetchResult = () => {
      const shared = { v: 1 };
      return { a: shared, b: shared, kept };
    };
    const r = resource(async () => fetchResult());
    await new Promise((resolve) => setTimeout(resolve, 0));
    const first = r.data();
    expect(first).toBeDefined();

    await r.refetch();

    // An unchanged refetch keeps the committed reference.
    expect(r.data()).toBe(first);
    r.dispose();
  });

  it("are still reconciled path by path when next has a cycle", () => {
    const cycle: Record<string, unknown> = { tag: "c" };
    cycle.self = cycle;
    const shared = { id: 1 };
    const next = { cyc: cycle, s1: shared, s2: shared };
    const prevCycle: Record<string, unknown> = { tag: "c" };
    prevCycle.self = prevCycle;
    const prev = { cyc: prevCycle, s1: { id: 1 }, s2: { id: 1 } };

    const result = replaceEqualDeep(prev, next);

    // A container in a cycle is never shared or rebuilt; the rest still is.
    expect(result).not.toBe(prev);
    expect(result.cyc).toBe(cycle);
    expect(result.s1).toBe(prev.s1);
    expect(result.s2).toBe(prev.s2);
  });
});

describe("copies started partway through a container", () => {
  // A copy is created only at the first child that rules out both `prev` and
  // `next`; the children before it must keep the values already resolved,
  // not be read again.
  it("read each getter once and keep the value it returned", () => {
    let reads = 0;
    const keep = { v: 1 };
    const prev = { sample: 0, keep };
    const next = {
      get sample() {
        return ++reads;
      },
      keep: { v: 1 },
    };

    const result = replaceEqualDeep(prev, next);

    expect(reads).toBe(1);
    expect(result).not.toBe(prev);
    expect(result).not.toBe(next);
    expect(result.sample).toBe(1);
    expect(result.keep).toBe(keep);
  });

  it("keep a resource's sharing when a getter fails on a second read", async () => {
    const keep = { v: 1 };
    let fetches = 0;
    const r = resource(async () => {
      fetches++;
      if (fetches === 1) return { sample: 0, keep };
      let read = false;
      return {
        get sample() {
          if (read) throw new Error("read twice");
          read = true;
          return 1;
        },
        keep: { v: 1 },
      };
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    await r.refetch();

    expect(r.data()?.sample).toBe(1);
    // Committed through structural sharing: the unchanged branch is the old one.
    expect(r.data()?.keep).toBe(keep);
    r.dispose();
  });
});

// ---------------------------------------------------------------------------
// Differential check against the 4.15.3 implementation
// ---------------------------------------------------------------------------

/** Deterministic PRNG, so a failure names a reproducible seed. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

/** Reads of the getters `mutate()` puts in `next`. */
let getterReads = 0;

/** `key` as an enumerable getter that returns `value` and counts its reads. */
function defineGetter(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    get: () => {
      getterReads++;
      return value;
    },
    enumerable: true,
    configurable: true,
  });
}

const KEYS = ["a", "b", "c", "__proto__"];

/** A random value: primitives, arrays with holes, plain and null-prototype objects, opaque values. */
function generate(r: () => number, depth: number): unknown {
  const p = r();
  if (depth > 3 || p < 0.3) {
    const pick = r();
    if (pick < 0.4) return Math.floor(r() * 3);
    if (pick < 0.7) return `s${Math.floor(r() * 3)}`;
    if (pick < 0.8) return null;
    if (pick < 0.9) return undefined;
    return true;
  }
  if (p < 0.6) {
    const length = Math.floor(r() * 5);
    const array: unknown[] = new Array(length);
    for (let i = 0; i < length; i++) if (r() > 0.15) array[i] = generate(r, depth + 1);
    return array;
  }
  if (p < 0.95) {
    const object: Record<string, unknown> = p < 0.9 ? {} : Object.create(null);
    for (const key of KEYS) if (r() < 0.5) define(object, key, generate(r, depth + 1));
    return object;
  }
  return new Date(0);
}

function isContainer(value: unknown): value is Record<string | number, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Array.prototype || proto === Object.prototype || proto === null;
}

/**
 * A changed deep copy of `value`: fresh containers throughout, with values
 * replaced, keys added and removed, holes made, and children sometimes kept by
 * reference.
 */
function mutate(r: () => number, value: unknown, depth: number): unknown {
  if (!isContainer(value)) {
    if (value instanceof Date) return r() < 0.5 ? value : new Date(0);
    return r() < 0.15 ? generate(r, depth) : value;
  }
  if (r() < 0.05) return value;
  if (Array.isArray(value)) {
    const length = r() < 0.1 ? value.length + 1 : value.length;
    const copy: unknown[] = new Array(length);
    for (let i = 0; i < length; i++) {
      if (!Object.hasOwn(value, i)) {
        if (r() < 0.2) copy[i] = generate(r, depth + 1);
        continue;
      }
      if (r() < 0.07) continue;
      copy[i] = r() < 0.1 ? generate(r, depth + 1) : mutate(r, value[i], depth + 1);
    }
    return copy;
  }
  const copy: Record<string, unknown> = Object.create(Object.getPrototypeOf(value));
  for (const key of Object.keys(value)) {
    if (r() < 0.07) continue;
    const child = r() < 0.1 ? generate(r, depth + 1) : mutate(r, value[key], depth + 1);
    (r() < 0.1 ? defineGetter : define)(copy, key, child);
  }
  if (r() < 0.1) define(copy, KEYS[Math.floor(r() * KEYS.length)]!, generate(r, depth + 1));
  return copy;
}

/** Every container reachable from `roots`. */
function containers(...roots: unknown[]): Set<object> {
  const seen = new Set<object>();
  const visit = (value: unknown): void => {
    if (!isContainer(value) || seen.has(value)) return;
    seen.add(value);
    for (const key of Object.keys(value)) visit(value[key]);
  };
  for (const root of roots) visit(root);
  return seen;
}

/**
 * Whether two results agree reference for reference: the same input objects
 * where either returned an input object, and fresh copies of the same shape
 * (prototype, own keys, holes) everywhere else.
 */
function sameResult(actual: unknown, expected: unknown, inputs: Set<object>): boolean {
  if (Object.is(actual, expected)) return true;
  if (!isContainer(actual) || !isContainer(expected)) return false;
  if (inputs.has(actual) || inputs.has(expected)) return false;
  if (Object.getPrototypeOf(actual) !== Object.getPrototypeOf(expected)) return false;
  const keys = Reflect.ownKeys(actual);
  const expectedKeys = Reflect.ownKeys(expected);
  if (keys.length !== expectedKeys.length || keys.some((key, i) => key !== expectedKeys[i])) return false;
  return keys.every(
    (key) => key === "length" || sameResult(actual[key as string | number], expected[key as string | number], inputs),
  );
}

describe("reconciliation of data without shared subgraphs", () => {
  it.each([false, true])("matches the 4.15.3 result and getter reads (explicit write: %s)", (explicit) => {
    for (let seed = 1; seed <= 1500; seed++) {
      const r = random(seed);
      const prev = generate(r, 0);
      const next = mutate(r, prev, 0);
      const inputs = containers(prev, next);

      getterReads = 0;
      const actual = applyStructuralSharing(true, prev, next, explicit);
      const actualReads = getterReads;
      getterReads = 0;
      const expected = applyReference(true, prev, next, explicit);
      const expectedReads = getterReads;

      if (!sameResult(actual, expected, inputs)) {
        throw new Error(`seed ${seed}: results differ`);
      }
      if (actualReads !== expectedReads) {
        throw new Error(`seed ${seed}: ${actualReads} getter reads, 4.15.3 made ${expectedReads}`);
      }
    }
  });
});
