# SibuJS: What remains in the core architecture and reactivity

## Scope and meaning of “100%”

“100%” is not a defined engineering score. The earlier deep review was a static review of SibuJS at commit `94f4d58450d29b2af74c7e5f2d160cb04d9918ff` (release 4.15.5), and its report explicitly said it did not run tests and was not exhaustive. The current `main` source has advanced since then (the package metadata reports 4.15.6). Therefore, the older review is evidence of what was found then, not a list of current defects.

The review did **not** identify a need to replace SibuJS’s fine-grained signal architecture or virtual-DOM-free rendering model. In the reactivity-specific findings, several concrete problems from the older snapshot are already addressed in current `main`. The one concrete core-engine limitation still visible in the current source is recursive recomputation of deeply nested derived chains. A second design choice to decide—not a proven bug—is whether derived values should always require explicit lifetime ownership.

## What the older review flagged, and current status

| Area | Finding in the older review | Current source status |
|---|---|---|
| Reactive stale state | `query().isStale()` did not notify readers just because `staleTime` elapsed. | **Addressed in current `src/data/query.ts`:** it arms a timer for the expiry, ticks a signal, and re-arms or clears the timer when data/key state changes. |
| Reactive source tracking | Calling `resource.refetch()` from an effect could accidentally make that caller depend on the resource source and cause duplicate fetches. | **Addressed in current `src/data/resource.ts`:** imperative refetch reads the source through `untracked()`. |
| Derived lifetime leaks in widgets | `Accordion`, `Tabs`, and `DatePicker` created derived values that were not disposed when the widget was no longer used. | **Addressed in current widget files:** the relevant view helpers are plain reactive getters, so the tracked consumer owns the dependency edge; they do not leave a controller-owned derived subscription behind. |
| Readonly list typing | `each()` rejected readonly array getters in TypeScript. | **Addressed in current `src/core/rendering/each.ts`:** `getArray` accepts `readonly T[]`. |

These items should not be described as improvements you still need to implement. Current source for the first three is directly visible in the linked files below.

## Remaining core limitation: very deep derived chains use the JavaScript call stack

SibuJS uses lazy, pull-based `derived()` values. When a source changes, a derived is marked dirty. Its value is recomputed only when a reader asks for it. If that derived depends on another dirty derived, the read pulls the upstream value, which pulls its own upstream value, and so on.

That is efficient and simple for ordinary dependency graphs. But evaluation depth is recursive: a chain thousands of derived values deep can consume one JavaScript stack frame per level and may hit the host’s stack limit.

The current implementation itself documents this limitation in `src/core/signals/derived.ts`: dirty marking is iterative, while recomputing a fully invalidated derived-of-derived chain is recursive.

Example of the shape:

```ts
import { derived, signal } from "sibujs";

const [source, setSource] = signal(0);
let value = derived(() => source());

for (let i = 0; i < 10_000; i++) {
  const previous = value;
  value = derived(() => previous() + 1);
}

// After invalidation, reading the final value pulls through the chain.
setSource(1);
console.log(value());
```

The exact depth at which a stack overflow occurs depends on the JavaScript engine and surrounding call stack. This is not evidence that normal application graphs fail; it is a limit for pathological or machine-generated deep chains.

### How to close this gap if arbitrary depth is a requirement

1. **Specify supported depth.** Decide whether SibuJS promises support for thousands of chained derived values or whether such a chain is explicitly outside the supported workload.
2. **Add a reproducible stress regression.** Build a chain at increasing depths; read it initially, invalidate the source, and read it again. Assert correct values and that no stack overflow occurs at the chosen supported depth.
3. **If arbitrary depth is required, make pull evaluation iterative.** Use an explicit evaluation stack/worklist to resolve dirty upstream deriveds before downstream ones. Preserve dependency retracking, lazy evaluation, equality suppression, error propagation, and cycle protection.
4. **Test graph shapes, not just chains.** Include diamonds (two deriveds share one upstream), fan-out, conditional dependency changes, a derived that compares equal, and a recomputation that throws. Confirm each dependent evaluates once when appropriate and that the scheduler does not expose partially updated values.
5. **Measure the change.** Compare deep-chain and common shallow-graph benchmarks before and after. An iterative evaluator should solve stack depth without regressing the common case.

Likely implementation area: `src/core/signals/derived.ts`, with scheduler/dependency coordination in `src/reactivity/track-core.ts` and `src/reactivity/track.ts`. The source should be re-read at the exact head before changing it.

## Lifetime ownership: an explicit design decision

A `derived()` value subscribes to its inputs. It exposes `.dispose()` so those subscriptions can be released. The current documented contract is explicit: if a derived is created for a short-lived row or component, its owner should dispose it—often with `onCleanup(flag.dispose, rowNode)`.

```ts
const rowTotal = derived(() => price() * quantity());

onCleanup(rowTotal.dispose, rowElement);
```

That contract is valid and keeps long-lived derived values possible. Its tradeoff is that consumer code can forget to dispose a short-lived derived. The widget findings above illustrate why ownership has to be clear.

If “100%” means consumers should not be able to leak a component-owned derived by forgetting cleanup, the architectural enhancement is an owner-aware scope: register a derived created inside an owned component/row scope with that scope, and dispose it when that owner is torn down. The design must still let callers deliberately create a derived that outlives the current render scope, or explicitly opt out. Add tests for normal unmount, native node removal, keyed row removal, nested scopes, double disposal, and a deliberately long-lived derived.

This is a **design hardening option**, not a current finding that the documented `.dispose()` API is broken. Relevant code: `src/core/signals/derived.ts`, `src/core/rendering/dispose.ts`, and owner/scope handling under `src/core/rendering`.

## What is not justified by the review

The report does not justify saying “the signal architecture is incomplete” or “SibuJS needs a reactivity rewrite.” Its findings were concrete issues in particular features. Several reactivity-related ones are already fixed in current `main`, and PR #109’s structural-sharing performance bug is also merged. That structural-sharing issue is in `src/data/structuralSharing.ts`; it is **not** an outstanding core-reactivity task.

The report also cannot certify a numeric 100%: it was not a full test run, formal proof, or exhaustive browser/runtime matrix.

## Practical definition of done for core reactivity

To make a defensible “core reactivity is production-ready for our workloads” claim:

- Confirm current-head behavior for stale-time expiry, untracked imperative refetch, derived disposal, and readonly list types.
- Decide and document the maximum supported derived-chain depth.
- Add a stress regression for the declared depth; if thousands-deep chains are supported, convert evaluation to an iterative worklist and test it.
- Establish ownership tests for derived values created in short-lived UI scopes, and decide whether manual cleanup is the intended API or whether owner-scoped auto-disposal is needed.
- Run the full unit, regression, browser, type, and build suites on the exact commit being released.
- State the supported browser and SSR environments and test the features the application actually uses there.

**Direct answer:** based on the current source and the prior review, the concrete core-reactivity gap is **recursive recomputation of extremely deep derived chains** in `src/core/signals/derived.ts`. Automatic owner-scoped disposal is a possible API hardening choice if you want “forgotten cleanup cannot leak” as a guarantee. The older review’s stale-state, resource-tracking, and widget-derived findings appear fixed in current `main`; they should not be counted as still-missing work.



## Concrete code examples for the proposed changes

The examples below turn the recommendations into code-level work. **The internal evaluator snippets are design sketches, not drop-in patches.** The current implementation has a synchronous getter API and tracks dependencies while getters run; avoiding recursive evaluation must preserve that behavior, particularly when dependencies change conditionally.

### A. Regression test for derived-chain depth

Add a test alongside the existing derived/scheduler tests. This test expresses the required behavior first; it should fail on a stack overflow and pass after an iterative evaluator is implemented (at a depth selected for the support target).

```ts
import { describe, expect, it } from "vitest";
import { derived, signal } from "../../src/index";

function makeChain(depth: number) {
  const [source, setSource] = signal(0);
  let value = derived(() => source());

  for (let i = 0; i < depth; i++) {
    const previous = value;
    value = derived(() => previous() + 1);
  }

  return { value, setSource };
}

describe("deep derived chains", () => {
  it("recomputes a deeply invalidated chain without overflowing", () => {
    const chain = makeChain(10_000);

    expect(chain.value()).toBe(10_000);
    chain.setSource(1);
    expect(chain.value()).toBe(10_001);

    chain.value.dispose();
  });
});
```

The concrete test location should follow the repository's existing derived-test organization (for example, `tests/reactivity/derived.test.ts` if that is where related tests live). Start with lower depths in CI and increase to the documented supported target; a fixed numeric target should be chosen after measuring supported browsers and Node.

### B. Internal iterative-evaluation design sketch

The intended outcome is post-order validation: dirty upstream derived values settle before the value that reads them. A worklist avoids one JS call frame per derived node.

```ts
// Illustrative internal shape only. `dependenciesOf` and the frame protocol
// need to be implemented against SibuJS's SubNode dependency lists.
type Frame = { node: ComputedNode; phase: "visit" | "recompute" };

function validateIteratively(target: ComputedNode): void {
  const stack: Frame[] = [{ node: target, phase: "visit" }];
  const visiting = new Set<ComputedNode>();

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const node = frame.node;

    if (!node.dirty) continue;

    if (frame.phase === "visit") {
      if (visiting.has(node)) {
        throw new ReactiveCycleError();
      }

      visiting.add(node);
      stack.push({ node, phase: "recompute" });

      const dirtyInputs = dependenciesOf(node)
        .filter(isComputedNode)
        .filter((input) => input.dirty);

      // Push in reverse if dependency order must be retained.
      for (let i = dirtyInputs.length - 1; i >= 0; i--) {
        stack.push({ node: dirtyInputs[i], phase: "visit" });
      }
      continue;
    }

    // Upstream values are clean before this synchronous getter runs.
    // The real implementation must retrack dependencies, compare with equals,
    // update the version only on change, and preserve throw/retry semantics.
    recomputeAndRetrack(node);
    visiting.delete(node);
  }
}
```

This sketch captures the intended order, but **a simple worklist around the current `_validate()` is not sufficient by itself**. A getter can switch branches and read a computed dependency that was not in its old dependency list. To avoid re-entering a dirty computed recursively in that case, the evaluator and tracked getter need a coordinated trampoline/retry protocol, or another design that can defer that read and resume safely. That protocol must not expose stale values or run user getter side effects more times than the API permits.

Relevant implementation files:

- `src/core/signals/derived.ts`: derived getter, dirty state, equality, recompute and disposal.
- `src/reactivity/track-core.ts`: computed validation hook, dependency edges, version tracking and scheduler.
- `src/reactivity/track.ts`: dependency retracking and dirty propagation.

### C. Tests for the evaluator beyond a simple chain

A chain test catches stack depth, but not reactive correctness. Add small graph tests as well:

```ts
it("settles a diamond once and only notifies when the result changes", () => {
  const [source, setSource] = signal(2);
  let leftRuns = 0;
  let rightRuns = 0;
  let totalRuns = 0;

  const left = derived(() => { leftRuns++; return source() * 2; });
  const right = derived(() => { rightRuns++; return source() + 3; });
  const total = derived(() => { totalRuns++; return left() + right(); });

  expect(total()).toBe(9);
  setSource(4);
  expect(total()).toBe(15);

  // Assert the documented run counts for this scheduler contract here.
  expect(leftRuns).toBeGreaterThan(0);
  expect(rightRuns).toBeGreaterThan(0);
  expect(totalRuns).toBeGreaterThan(0);

  total.dispose();
  left.dispose();
  right.dispose();
});
```

Also cover a conditional derived that changes which upstream derived it reads, an `equals` comparator that suppresses downstream notifications, a recomputation that throws and retries, and disposal while a flush is pending. These cases protect the current lazy and error semantics while the evaluation mechanism changes.

### D. Concrete ownership API alternatives

The current safe pattern is explicit node ownership:

```ts
const rowTotal = derived(() => price() * quantity());
onCleanup(rowTotal.dispose, rowElement);
```

If the goal is automatic owner cleanup, one possible **new API shape** is:

```ts
// Proposed API shape; not part of the current public API.
const scope = createReactiveScope();

const rowTotal = scope.run(() =>
  derived(() => price() * quantity()),
);

// When the row/component owner is removed:
scope.dispose();
```

Under that proposal, a derived created inside `scope.run()` registers its disposer with the scope. Specify how nested scopes inherit ownership and how callers opt out when a derived is intentionally long-lived:

```ts
// Proposed API shape; semantics need to be decided.
const appWide = derived(() => globalA() + globalB(), { owner: null });
```

Before adopting automatic ownership, test both sides of the contract: a row-owned derived is disposed on row removal, while an intentionally global derived survives unrelated component teardown. If the explicit `onCleanup(derived.dispose, node)` pattern is preferred, document it as mandatory ownership and add leak-focused tests rather than implying that deriveds are auto-disposed.

### E. Proposed order of work

1. Choose and document a supported derived-chain depth.
2. Add the depth regression and graph-shape tests before changing the evaluator.
3. Implement the worklist/trampoline in `derived.ts` and `track-core.ts`, retaining dependency retracking and error semantics.
4. Benchmark shallow chains, deep chains, diamonds and high-fanout graphs.
5. Decide whether explicit derived disposal is the intended contract or whether to add owner scopes.
6. Add mount/unmount and keyed-row disposal tests for the selected ownership contract.

These are proposed implementation changes to close the stated edge cases. They do not mean the fixes already present in current `main` (query stale timers, untracked resource refetch, or widget getter cleanup) need to be redone.

