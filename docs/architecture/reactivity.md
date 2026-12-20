# Reactivity

## Problem

Update the DOM in response to state changes without re-running components and
without diffing a tree. The runtime must know, for any given signal write,
exactly which DOM targets depend on it.

## Design

SibuJS uses a push-based dependency graph with lazily-evaluated derivations.

```text
signal
   │  write bumps a version counter and notifies subscribers
   ▼
subscription graph        (doubly-linked lists, both directions)
   │
   ▼
reactive binding          (re-tracks its dependencies on every run)
   │
   ▼
one specific DOM target   (a text node, an attribute, a child range)
```

There is no component render step between the signal and the DOM. A binding
*is* the subscriber, and it writes to the node it closed over.

### Dependency tracking

`track(fn)` runs `fn` with a current-subscriber slot set. Every signal read
inside calls `recordDependency()`, which links signal ↔ subscriber. Links are
stored as intrusive doubly-linked lists on both sides, so subscribe and
unsubscribe are O(1) and need no array scans.

Dependencies are re-recorded on **every** run, not just the first. A branch that
only becomes live on a later run is subscribed then; a branch that goes dead is
unsubscribed. This is what makes conditional dependencies correct:

```ts
track(() => {
  cond() ? a() : b();   // exactly one of a/b is subscribed at any moment
});
```

### Derivations

`derived()` is **lazy and pull-based**: it caches a value and a version, and
recomputes only when read after an upstream change. A derivation that nobody
reads costs nothing to update.

**Ownership is explicit.** A derivation subscribes to its sources when it is
created and stays subscribed until `dispose()` is called. Nothing disposes it
implicitly: not the component that created it, not the row or branch it was
created in, not removing its nodes, not disposing them. A derivation therefore
lives exactly as long as its owner says:

- **Short-lived** (a row, a branch, a component instance): tie it to that
  lifetime when you create it: `owned(derived(…))` (5.2.0) ends it with the
  `each()` row, `when()` / `match()` branch, route instance, `Suspense`
  content or mounted root it is created in; `onCleanup(d.dispose, node)` ends it with a node;
  after an `await`, capture `lifecycleScope()` first and create it through
  `scope.own(() => { const d = derived(…); return d.dispose; })`.
- **Long-lived** (app-wide state): create it once, outside any component, and
  never dispose it, or dispose it when the feature it serves shuts down.

A derivation that is created per mount and never tied to its node is a leak:
its sources keep it, and everything its getter closes over, alive. `dispose()`
is idempotent, and a disposed derivation keeps returning its last value. The
contract is pinned by `tests/derived-ownership.test.ts`.

### Stabilization — invalidation is not notification

A dirty derivation does **not** imply a changed value.

Propagation runs at write time and cannot know whether a derivation's output
actually moved — establishing that would mean recomputing every derivation
eagerly, destroying the laziness above. So propagation deliberately
over-approximates: it marks derivations dirty and queues their downstream
subscribers.

The compensating step happens at **drain time**, immediately before a subscriber
would run. Any dirty derivation the subscriber depends on is settled first
(still pull-based — nothing recomputes unless an effect is about to observe it),
and each dependency's version is compared against the version that subscriber
last observed. A derivation bumps its version **only** when a recompute produces
a value its comparator considers different. If nothing the subscriber observes
changed, the subscriber does not run.

This is what makes `equals` *stop* propagation rather than merely deduplicate
it:

```ts
const [value, setValue] = signal(1);
const parity = derived(() => value() % 2);

effect(() => { parity(); console.log("ran"); });  // logs once

setValue(3);   // source 1 -> 3, parity 1 -> 1 — effect does NOT re-run
setValue(2);   // parity 1 -> 0 — effect re-runs
```

The same holds for a custom comparator, through multi-level chains, across
diamonds, and inside batches.

Two properties are worth stating precisely:

- **Intermediate derivations still recompute.** Settling is lazy, so a
  derivation must run its body once to discover its own value is unchanged.
  Derivation bodies are required to be pure, so this is not observable work —
  but it is real, and each link revalidates at most once per update, never once
  per path through a diamond.
- **A signal written and then written *back* inside one batch counts as
  changed.** Versions are monotonic, not value-compared, so subscribers re-run
  even though the net value is identical. This is a conservative
  over-approximation — an extra run, never a missed one.

### Owner scope

Some state belongs to *where a computation was created*, not to whoever happens
to trigger it later. The core carries one opaque value for that, the **owner
scope**:

```text
runWithOwnerScope(scope, factory)
   │  every subscriber created while `factory` runs stamps `scope`
   ▼
effect / derived / binding        (stamp taken on its first run)
   │  every later run — from any drain, batch or pull — reinstates the stamp
   ▼
subscribers created during that run inherit it, and so on down the tree
```

- The stamp is taken once, on the subscriber's first run, and never changes.
  A subscriber created outside any scope stays unscoped even when a scoped
  write later triggers it.
- `track()`/`retrack()` save and restore the previous scope around every run,
  including one that throws, so a scope never leaks into unrelated code.
- An effect's cleanups run in the effect's scope, on re-run and on dispose.
- Work the framework defers past a subscriber run carries the scope: the first
  render of `when`/`match`/`each`/`KeepAlive`, `lazy()`, `lazyChunk()`,
  `defineRemoteComponent()` and `Suspense` content, `Portal` content, an
  `ErrorBoundary` fallback for a rejected async child, and router outlets
  capture it with `bindOwnerScope`.
- Lifecycle callbacks are stored and invoked later by someone else, so they
  are *pinned* to the scope they were registered in — `null` included — rather
  than inheriting whatever scope invokes them: `onMount` callbacks, the cleanup
  an `onMount` callback returns (also when it runs immediately because the
  callback removed or disposed its own element), and `onUnmount` callbacks,
  whether they fire from `dispose()` or from the unmount observer.
- Work the *application* defers (a timer, an `await` continuation — including
  the rest of an `async` component after its first `await` — or an event
  handler creating new computations) does not carry it: there is no async
  context propagation.

The core never interprets the value. Its one consumer today is the router,
which scopes each route instance to the route it was committed with (see
[router.md § Route-instance scope](./router.md#route-instance-scope)).

Cost: one pointer save/restore per run, and one property per subscriber.

### Scheduling

Writes notify synchronously by default. `batch(fn)` defers effects and bindings
until the outermost batch exits, so a burst of writes produces one flush. Reads
are not deferred: inside the batch a signal returns what was just written, and a
`derived` that depends on it recomputes when it is read. Batches nest; only the
outermost one flushes. If a batch body throws, the scheduler
state is restored before the exception propagates, so a thrown batch never
wedges the runtime into a permanently-batching state.

The notification drain is iterative and capped. A subscriber that fires more
than `maxSubscriberRepeats` times in one drain is treated as a write-reads-self
cycle: it is reported through the runtime error pipeline and **quarantined for
the remainder of that drain**, while every other queued subscriber still runs.

Containment is scoped to the offender on purpose. Aborting the whole queue —
the previous behaviour — meant one pathological subscriber discarded unrelated,
already-valid pending work, leaving legitimate effects un-run and application
state half-updated. The ceiling is also generous (1 000) because the only thing
separating "cycle" from "legitimate deep cascade" is how many times a subscriber
re-runs, and a fan-in subscriber observing an N-link cascade legitimately
re-runs N times. `maxDrainIterations` remains the absolute backstop that aborts
the entire transaction.

Both ceilings are configurable via `setMaxSubscriberRepeats()` and
`setMaxDrainIterations()`.

### Errors

Every **user/application exception** the reactive, render and lifecycle runtime
catches and contains — from an effect, a binding, a renderer, a cleanup, a
lifecycle hook, an `ErrorBoundary` reset key, or the scheduler itself — is
routed through one pipeline, and **exactly one** of these three runs for a given
failure:

1. the nearest `ErrorBoundary`, but only if it **explicitly claims** the error;
2. the handler installed with `setRuntimeErrorHandler()`;
3. `console.error`.

```text
                    runtime catches error
                            |
                            v
                       reportError
                            |
             +--------------+--------------+
             |                             |
     node associated?                     no
             |                             |
            yes                            |
             v                             |
      offer to boundary                    |
             |                             |
    explicitly claimed?                    |
        /          \                       |
      yes           no --------------------+
       |                                   |
       v                                   v
     STOP                     configured runtime handler?
                                    /            \
                                  yes            no
                                   |              |
                                   v              v
                                handler      console.error
```

**A dispatched event is not a handled error.** The boundary event is
`cancelable`; a boundary that takes responsibility calls `preventDefault()`, and
`dispatchEvent()` returning `false` is the acknowledgement the pipeline reads.
Anything less — a node that simply exists, an event that bubbles past listeners
that ignore it — leaves the error unclaimed and it continues to the handler or
the console. A boundary already showing a fallback deliberately *declines*, so
the error keeps bubbling to an outer boundary that can still render.

The default reporting is **not** gated on development mode, and neither is any
safety ceiling. Containment keeps a broken subscriber from freezing unrelated
bindings; it must not make an application exception indistinguishable from
success in production. `__SIBU_DEV_WARN__` silences optional diagnostics only —
never a contained failure.

Reporting runs outside any tracking context, so a boundary listener or handler
that reads signals cannot accidentally subscribe the failing subscriber to them.

An error thrown on an effect's **initial** run additionally propagates to the
caller of `effect()`, because there is a caller to receive it — failing fast at
setup. A rerun has no such caller, so it is reported and contained. Supplying
`effect(fn, { onError })` routes both phases to `onError` instead.

Phases are accurate rather than approximate: `effect` for a user effect,
`binding` for a reactive DOM binding, `render` for a renderer, `cleanup` for
teardown, `scheduler` for a safety-ceiling activation. A cleanup often runs after
its node is already detached, so cleanup errors normally resolve to the handler
or console rather than to a boundary — no stale DOM parent is invented to reach
one.

The handler is process-global, not request-scoped: under SSR it is shared by
every concurrent request, so install it once at startup. It is also shared
across duplicate SibuJS copies through the same `globalThis` registry the
reactive engine uses, so a handler installed through either copy sees errors
contained by the shared engine.

The `sibu:error-propagate` event is an internal implementation detail of
boundary routing, not a supported extension point — use `ErrorBoundary` or
`setRuntimeErrorHandler()`.

**Deliberate exceptions**, so the rule above is precise rather than absolute:

- `asyncDerived()` exposes a rejection through its own `error()` accessor. That
  is its documented contract, so it is *not* also sent to the runtime handler —
  one failure, one application-facing channel. Stale and post-disposal
  rejections stay ignored.
- Peripheral subsystems (router preload, query background refetch, ISR,
  offline storage, wake lock, devtools, `strict()`) log recoverable
  *operational* conditions with `console.warn`. These are not contained
  application exceptions from the render/reactive path and are already visible
  in production.
- A binding whose getter throws while its element is still being constructed
  has no parent yet, and boundary lookup walks `parentNode` — so it resolves to
  the handler or console rather than to an enclosing boundary. A component that
  throws directly out of `children()` is still caught by the boundary normally.

### Boundary ownership

`ErrorBoundary` state is per-instance and never global. A `fallback` function is
*configuration* and is meant to be shared across an application; the `Error`
object, the `retry` callback and the rendered fallback are *failure state* and
belong to exactly one boundary. Two boundaries sharing a fallback function
cannot observe each other, even when their errors carry identical messages —
two errors with the same message are not the same failure.

There is no fallback memoization: the fallback is re-invoked whenever the
boundary re-renders its error state, and returns a fresh element each time.

## Invariants

- **A disposed subscriber may never be resubscribed by a queued notification.**
  Disposal unlinks the subscriber from every signal and marks it dead; a
  notification already queued for it is skipped when the queue drains.
- **Disposal is idempotent.** Calling a teardown twice is safe.
- **Dependencies reflect the most recent run only.** No dependency recorded in
  an earlier run survives a run that did not re-read it.
- **A batch restores scheduler state on both normal and exceptional exit.**
- **One logical invalidation cycle must not cause uncontrolled recursive
  execution.** Cycle guards bound re-entrant updates.
- **A derivation causes downstream observable work only when its value changes
  under its own equality policy.** Invalidation is not notification.
- **One pathological subscriber may not discard unrelated queued work.** The
  repeat guard quarantines the offender, not the drain.
- **A contained exception is always reported.** Containment is not silence.

Each of these has direct coverage in `tests/hardening-reactivity.test.ts`.

## Failure modes

| Symptom | Cause |
|---|---|
| Effect keeps firing after teardown | teardown handle never called — anchored primitives must register it (see [dom-ownership.md](./dom-ownership.md)) |
| Effect fires for a signal it no longer reads | would indicate stale links; covered by the dynamic-dependency tests |
| Runaway re-execution | an effect writing a signal it also reads; bounded by the cycle guard, which reports in development |
| Torn reads in a diamond | a derivation read mid-flush; derivations recompute on read, so the value observed is always internally consistent |

## Performance characteristics

| Operation | Cost |
|---|---|
| signal read (tracked) | O(1), with a back-pointer check to dedupe repeat reads in one run |
| signal read (untracked) | O(1) |
| signal write, no subscribers | O(1) |
| signal write, n subscribers | O(n) |
| derivation read, clean | O(1) |
| derivation read, dirty | O(cost of the body) |
| subscribe / unsubscribe | O(1) |

Signal state objects pre-declare every internal field at creation so the V8
hidden class stays stable and the hot paths remain monomorphic.

## Known limits

**Derived chain depth: no stack limit.** Derivations are pull-based, but a
read does not recurse once per link. Before a dirty computed recomputes, the
inputs it read last time are settled deepest-first with an explicit stack
(`settleComputedInputs` in `reactivity/track-core.ts`), in record order and
stopping at the first input whose value changed, the same rule the scheduler's
stabilization check applies. Inputs a getter reaches for the first time (a
branch it did not take last run) cannot be known in advance; reads of those
nest, and past 200 nested recomputations a read defers to a trampoline at the
outermost read, which settles that input and retries the interrupted getter
(see the top of `core/signals/derived.ts`). Chains tens of thousands of links
deep, including chains whose every link switches branch at once, are pinned by
`tests/documented-limits.test.ts` and `tests/derived-deep-chains.test.ts`.

The only observable cost is in that last case: a getter interrupted by the
trampoline runs again, once, and only in a graph nested more than 200
recomputations deep. Shallower graphs evaluate exactly as before.

Note that **DOM disposal is iterative too**: `dispose()` walks the tree with an
explicit stack, so a deeply nested component tree tears down without
overflowing.

**Duplicate runtime copies.** The reactive core registers itself under
`Symbol.for("sibujs.reactive.v1")` so two physically distinct copies of the
package share one graph rather than silently failing to notify each other.
