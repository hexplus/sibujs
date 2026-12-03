# SibuJS Framework Code Review

Detailed findings, reproduction examples, remediation guidance, and regression criteria

Repository: https://github.com/hexplus/sibujs

Reviewed version: 5.0.1

Reviewed commit: 18cb36a32fa4483554218ce693aef9886e9609f2

Report revision: 1.0

## 1. Review conclusion

The repository-wide review identified 22 actionable defects in the reviewed revision. Four findings are P1 because they affect fundamental reactive correctness, structural list rendering, server lifetime retention, or synchronization completeness. The remaining 18 findings are P2 and affect specific supported combinations of routing, hydration, data, motion, accessibility, and developer tooling.

The existing suite passed after the production artifacts were built: 10,238 unit/integration tests passed and one was skipped. The lifecycle/SSR soak suite also passed, with 25 tests passed and one skipped. Those results show that the tested existing contracts remain satisfied; the focused review reproductions exercise combinations and failure paths that the existing assertions do not cover. They do not establish that these findings are harmless.

This report preserves the original finding numbers. Each finding explains the triggering conditions, observed behavior, source-level cause, a concrete example, a recommended correction, and tests that should establish the correction. The suggested fixes are engineering guidance, not patches already implemented or validated.

The findings apply to the pinned commit. They do not claim that another branch, a later commit, or a published package with different source contains the same behavior.

## 2. Scope, evidence, and how to use the examples

### 2.1 Review scope

The review covered 233 source files totaling 65,821 lines, the public entry points, build configuration, and build/release tooling. Runtime areas included signal tracking and scheduling, DOM construction and disposal, structural directives, SSR and hydration, the router, asynchronous data APIs, persistence and offline synchronization, browser wrappers, motion, developer tools, testing helpers, and ecosystem adapters.

The review combined source inspection, the repository's existing checks, focused regression tests, an instrumented SSR retention probe, and a real Vite application fixture. Source links throughout this document point to the reviewed commit, so their meaning does not drift as main changes.

### 2.2 Evidence boundaries

The original review produced 25 failing focused test cases across 20 of the findings. A runtime-template hydration control passed. The other two findings were demonstrated through a router-registry instrumentation probe and a Vite build fixture. Multiple failing cases can support one finding: for example, three function-value failures share the same setter ambiguity, and three failed-render cleanup cases share missing rollback behavior.

The browser matrix could not execute. Playwright browser downloads returned HTTP 403, and the available Chromium launcher did not have a usable underlying binary. Browser-facing findings therefore rely on source inspection and controlled DOM/API simulations. Those simulations establish the defective bookkeeping or selection logic; they do not replace a final Chromium, Firefox, and WebKit validation after implementation.

Test results in this report are the results recorded during the original review. Document preparation did not constitute another full framework audit or a fresh test run against a different revision. The original tests, review results, and current pinned source are the basis for the examples.

### 2.3 Example conventions

Code blocks are focused excerpts derived from the executed review cases. Unless imports are explicitly shown, assume the symbols come from the matching repository source modules listed in the finding. Browser/DOM examples run in a Vitest jsdom environment. Add the setup and cleanup described below before treating an excerpt as a standalone test file.

The examples deliberately assert the correct behavior. On the reviewed commit, a failing assertion is evidence of the defect; changing an assertion to match the defective output would hide the issue. Proposed implementation sketches are labeled and have not been validated as complete fixes.

Common test imports and helpers:

```typescript
import { it, expect, vi, afterEach } from "vitest";
import { signal } from "../src/core/signals/signal";
import { div, span, button } from "../src/core/rendering/html";
import { dispose } from "../src/core/rendering/dispose";

const settle = () => new Promise<void>(resolve => {
  setTimeout(resolve, 30);
});

// Use this helper for internal lifetime assertions only.
// It is not a supported application-facing API contract.
import { getSubscriberCount } from "../src/reactivity/track";
const subscribers = (getter: unknown) => {
  const internal = (getter as any).__signal;
  return getSubscriberCount(internal);
};
```

For router examples, import the required router symbols from src/plugins/router and call destroyRouter() after each test. Dispose rendered hosts before removing their DOM nodes. Restore mocked globals, Date.now, console methods, and navigator property descriptors. For offline-store examples, import fake-indexeddb/auto, use a fresh database name, set autoSync: false, and close the store after the assertion has been captured. For scheduler examples, flush pending tasks during cleanup.

Production imports should use the package's supported public subpaths. Internal imports in these examples are for regression testing the repository and inspecting behavior that has no public counter or probe.

### 2.4 Priority definitions

P1 means a high-priority correction before broad release because a supported trigger can produce wrong state, broken output, permanent synchronization omission, or unbounded server retention. P2 means a correctness or lifecycle defect that should be scheduled normally, with priority increased when an application uses the affected feature. Severity is conditional on the documented trigger; it does not imply that every SibuJS application encounters every issue.

## 3. Findings register

| ID | Priority | Area | Defect |
| --- | --- | --- | --- |
| F01 | P1 | Router / SSR | Cleanup closures accumulate across requests. |
| F02 | P1 | Rendering | each() mishandles fragment and structural row ranges. |
| F03 | P1 | Reactivity | Derived reads are stale inside batch(). |
| F04 | P1 | Offline data | Completion-time checkpoints skip remote changes. |
| F05 | P2 | Compiler / hydration | Compiled templates bypass adopting hydration. |
| F06 | P2 | Generic state APIs | Function values are executed as updater callbacks. |
| F07 | P2 | Router | Nested Outlet() skips intermediate layouts. |
| F08 | P2 | Router cache | KeepAliveRoute() skips parent layouts. |
| F09 | P2 | Router links | Native href omits the configured history base. |
| F10 | P2 | Router guards | beforeEnter cannot be interrupted while pending. |
| F11 | P2 | Render cleanup | Failed construction leaves orphan bindings. |
| F12 | P2 | Query | Shared observers disagree about fetching state. |
| F13 | P2 | Router cache | Unmatched locations keep the previous page visible. |
| F14 | P2 | Motion | Spring integration diverges at low frame rates. |
| F15 | P2 | Performance | deferredValue() has no disposal path. |
| F16 | P2 | Performance | Throwing transitions remain pending. |
| F17 | P2 | Accessibility | Focus traps include negative-tabindex controls. |
| F18 | P2 | SSR IDs | uniqueId() shares counters across requests. |
| F19 | P2 | DevTools | Disposed effects remain in the inventory. |
| F20 | P2 | Service workers | Already-waiting updates are not detected. |
| F21 | P2 | Vite tooling | Route discovery ignores Vite root. |
| F22 | P2 | Test utilities | Hydration test cleanup omits disposal. |
| F23 | P2 | SSR | withSSR() restores SSR mode before an asynchronous callback finishes.

## 4. Detailed findings

### F01. P1 — Router cleanup closures accumulate across SSR requests

**Affected source:** [router.ts:3211](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/plugins/router.ts#L3211), [router.ts:3750](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/plugins/router.ts#L3750), and [renderRoute.ts:333](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/platform/renderRoute.ts#L333).

**Trigger and impact.** A long-lived server repeatedly renders routed requests. Route(), Outlet(), and KeepAliveRoute() append cleanup functions to one module-global routeCleanups array. Their normal disposal paths can release rendered nodes and subscriptions, but they do not remove those cleanup functions from the array. The closures therefore remain reachable after the requests that created them have ended.

**Root cause.** The registry models all outlets in the process as if they belonged to one lifetime. The global destroyRouter() helper drains the array, but renderRoute() destroys its router instance instead. Instance destruction does not clear the global array. Globally draining the array per HTTP request would also be the wrong ownership model because concurrent requests can have independent live outlets.

**Reproduction example.** Add a temporary, review-only export next to the registry, bundle that instrumented source for Node, and render the same route five times. Do not add this counter to the public package surface.

```typescript
// Temporary instrumentation in the source module:
export const reviewCleanupCount = () => routeCleanups.length;

// Instrumented Node fixture:
const routes = [{ path: "/", component: () => div("ok") }];
console.log(reviewCleanupCount()); // 0
for (let request = 0; request < 5; request++) {
  const result = await renderRoute(routes, "/");
  expect(result.status).toBe(200);
  console.log(reviewCleanupCount());
}
// Observed: 1, 2, 3, 4, 5.
// Required: no retained registrations for ended requests.
```

**Observed versus expected.** The probe grew from zero to five registry entries after five successful renders. The measurement proves retained registrations, not a particular number of retained heap bytes or an observed out-of-memory incident. Source inspection establishes that these entries are closures over outlet state, rather than harmless integer counters.

**Recommended correction.** Store registrations in the owning router or request scope and return an unregister function from registration. Normal outlet teardown should unregister itself even when it already performed its resource cleanup. Router destruction should drain only the entries it owns. Keep both paths idempotent and safe when teardown mutates the registry being drained.

**Regression and acceptance criteria.** Repeated routed SSR renders must return the registry to its baseline. Run two requests concurrently, finish one, and verify the other still renders and tears down normally. Exercise nested outlets, cached outlets, early render failures, and timeout paths. Heap or WeakRef corroboration is useful after the deterministic registration-count test passes.

### F02. P1 — each() reconciles one node instead of a complete row range

**Affected source:** [each.ts:514](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/core/rendering/each.ts#L514).

**Trigger and impact.** A row renderer returns a DocumentFragment or a structural directive anchor such as when(). These values are valid DOM nodes, but one node is not necessarily the entire rendered row. Inserting a fragment transfers its children and empties the fragment object. A structural anchor can own rendered siblings that need to move with it.

**Root cause.** The row bookkeeping and reverse placement pass store one row.node and later use that object as an insertion reference. For a fragment, that reference is no longer a child of the parent. For a directive, moving the anchor alone leaves its visible content in its previous position. Removal has the same need to release the complete row range.

**Reproduction example A — fragment roots.** Import each from core/rendering/each and Fragment from core/rendering/fragment.

```typescript
const [items, setItems] = signal([1, 2]);
const host = div([each(items, item => Fragment([
  span(() => String(item())),
  span("!")
]), { key: item => item })]);
document.body.append(host);
await settle();
expect(host.textContent).toBe("1!2!");
setItems([2]);
expect(host.textContent).toBe("2!");
```

The initial assertion fails: only the second row is visible, and the test run also reports NotFoundError when an emptied fragment is used as an insertion reference.

**Reproduction example B — structural roots.** Use a when() result as each row's root, with span(() => String(item())) as its true branch. Initially [1, 2] produces "12". Calling setItems([2, 1]) should produce "21" but leaves "12". This independently demonstrates that the problem is range ownership, not just the native fragment insertion rule.

**Recommended correction.** Represent a row with its stable anchors or live range starts and resolve all nodes belonging to that row at move/removal time. Reuse the framework's range machinery rather than caching the children a directive happened to have during its first render. Preserve fragment-level disposers after insertion empties the fragment.

**Regression and acceptance criteria.** Test initial insertion, reorder, deletion, replacement, empty lists, and mixed ordinary/fragment/directive rows. Add nested directives whose ranges grow after insertion. Verify both exact visible order and subscriber/disposer baselines after removal. A passing scalar-element list test alone does not validate this correction.

### F03. P1 — Derived reads are stale inside batch()

**Affected source:** [batch.ts:50](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/reactivity/batch.ts#L50).

**Trigger and impact.** Application code writes a source and then reads a previously evaluated derivation within the same batch. The source getter returns its new value immediately, while the derived getter can still return the previous cached value. The inconsistency can escape the batch if that stale value is used to update another signal, submit a payload, or choose a branch.

**Root cause.** enqueueBatchedSignal only records the changed source in a pending set. The invalidation propagation that marks derivations dirty does not occur until flushBatch runs. Deferring effects is useful; deferring the validity information needed for explicit synchronous reads creates stale observations.

```typescript
const [amount, setAmount] = signal(1);
const doubled = derived(() => amount() * 2);
const [saved, setSaved] = signal(0);

batch(() => {
  setAmount(2);
  expect(amount()).toBe(2);   // Passes.
  expect(doubled()).toBe(4);  // Observed: 2.
});

batch(() => {
  setAmount(3);
  setSaved(doubled()); // Can commit the old computed value.
});
doubled.dispose();
```

The first batch's derived assertion is the executed minimal reproduction. The saved-value extension illustrates why a temporary stale read can become persistent application state; it is an explanatory extension rather than a separately reported benchmark or regression result.

**Recommended correction.** Separate graph invalidation from subscriber execution. Writes must make affected computed values observably dirty before control returns to the batch body. An explicit derived read should then pull the current value, while effects and DOM subscribers remain deferred until the outermost batch exits. Avoid turning all derivations eager to solve the problem.

**Regression and acceptance criteria.** Cover direct and multi-level derived reads inside nested batches, custom equality comparators, diamonds, and batches that throw. Verify that effects still execute at the intended flush boundary and at most as required by the final observed dependency versions. Include a dependent write inside the batch so the test catches stale values that would otherwise be corrected only after exit.

### F04. P1 — Offline checkpoints can skip remote changes permanently

**Affected source:** [offlineStore.ts:444](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/data/offlineStore.ts#L444).

**Trigger and impact.** The server captures a pull response snapshot, another remote write occurs while that response is in flight, and the client advances its lastSynced timestamp after processing the earlier snapshot. A subsequent pull asks only for changes newer than that later timestamp. The intervening write can be excluded from every future incremental pull.

**Root cause.** The adapter returns only records, but the framework treats the client's completion time as if it represented a server-confirmed synchronization boundary. Network latency and asynchronous conflict resolution create a gap between what the response contains and what the checkpoint claims has been seen. Even perfectly synchronized clocks do not eliminate this gap.

| Time | Event | Consequence |
| --- | --- | --- |
| 1000 | First pull captures a snapshot. | Response contains no new record. |
| 2000 | A remote record is created. | It is outside the captured snapshot. |
| 3000 | First pull completes. | Store persists lastSynced = 3000. |
| 4000 | Next pull requests changes after 3000. | The record at 2000 is omitted. |

**Reproduction example.** In a fake-indexeddb test, control Date.now and hold the first pull with a deferred promise. For subsequent pulls, use the filtering rule below. Start the first sync at 1000, add the remote item at 2000, resolve the first response with [] at 3000, then run another sync at 4000.

```typescript
const remote: Array<{ id: string; time: number }> = [];
const laterPull = async (since: number | null) => {
  return remote
    .filter(item => item.time > (since ?? 0))
    .map(({ id }) => ({ id }));
};
// After both sync operations:
expect(store.data()).toEqual([{ id: "new" }]);
// Observed on the reviewed revision: [].
```

**Recommended correction.** Prefer a server-generated cursor that explicitly describes the response snapshot. Advance the checkpoint only after the returned records have been committed successfully. If the current timestamp API is retained temporarily, capture a conservative boundary before pulling and document clock assumptions, overlap, and idempotent replay. A client start time still cannot provide the general guarantees of an authoritative server cursor.

**Regression and acceptance criteria.** The intervening record must arrive in the next round. Also cover equal timestamp boundaries, duplicate delivery, clock skew, failed local commits, failed checkpoint persistence, and retry after interruption. Keep conflict-strategy behavior separate from the question of whether all remote changes are eventually delivered.

### F05. P2 — Compiled templates bypass adopting hydration

**Affected source:** [templateCompiler.ts:431](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/build/templateCompiler.ts#L431) and [vite.ts:311](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/build/vite.ts#L311).

**Trigger and impact.** An application enables adopting hydration and uses production template compilation. The Vite plugin enables template compilation by default in production. The same template can therefore preserve server nodes during runtime execution in development and replace them after production compilation.

**Root cause.** The generated straight-line element construction uses document.createElement/createElementNS instead of createScopedElement, the runtime path that participates in scoped SSR IDs and adoption. Matching visible markup does not compensate for bypassing the creation/claim protocol. Existing server DOM identity is lost even when the template has not changed.

**Reproduction example.** Import compileHtmlTemplates, renderToStringAsync, and the internal hydrateAdopt test entry. For this simple static template only, removing the generated import before evaluating the construction function is sufficient; do not generalize that import removal to arbitrary compiled output.

```typescript
const compiled = compileHtmlTemplates(
  'import { html } from "sibujs"; function App() {' +
  'return html`<div><span>hello</span></div>`; }'
);
const code = compiled.code!.replace(/import[^;]+;/g, "");
const App = new Function(code + "; return App;")();
const server = await renderToStringAsync(App, {
  hydration: "adopt"
});
const host = document.createElement("div");
host.innerHTML = server.html;
const original = host.firstElementChild;
const result = await hydrateAdopt(App, host, {
  onMismatch: () => {}
});
expect(host.firstElementChild).toBe(original);
expect(result.adopted).toBe(2);
```

**Observed versus expected.** The compiled fixture replaces the root and adopts zero elements. An otherwise equivalent runtime html template preserves the root and adopts both elements. This control narrows the defect to the compiled creation path. Lost DOM identity can affect pre-hydration state and integration code; the reproduction directly establishes replacement, not every possible downstream state-loss scenario.

**Recommended correction.** Generate a supported scoped creation helper or route adoption-sensitive construction through the runtime executor. Preserve namespace selection, scope IDs, error ownership, and cleanup transactions. Compare compiled and runtime behavior in both SSR and client builds.

**Regression and acceptance criteria.** Test element identity, adoption counters, nested scopes, SVG, runtime attributes, and pre-hydration form edits in the actual production Vite pipeline. Ensure the fix does not merely suppress mismatch diagnostics while continuing to replace nodes.

### F06. P2 — Function-valued data is interpreted as an updater

**Affected source:** [resource.ts:194](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/data/resource.ts#L194), [asyncDerived.ts:173](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/core/signals/asyncDerived.ts#L173), and [ref.ts:38](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/core/signals/ref.ts#L38).

**Trigger and impact.** A generic API stores a function as data: a callback, renderer, command, parser, or other callable value. The underlying signal setter intentionally accepts an updater function. Higher-level value-only assignments must distinguish that operation from assigning the callable itself.

**Root cause.** Several wrappers pass a generic T directly to a signal setter. At runtime, function-valued T is treated as a request to invoke the value with the previous state. This changes both the stored type and behavior, and can execute application code at a time the caller did not request.

```typescript
const callback = vi.fn(() => 42);

const box = ref<() => number>(() => 0);
box.current = callback;
expect(box.current).toBe(callback); // Observed: 42.
expect(callback).not.toHaveBeenCalled();

const data = resource<() => number>(async () => callback, {
  immediate: false
});
await data.refetch();
expect(data.data()).toBe(callback); // Observed: 42.
data.dispose();
```

**Evidence scope.** Separate focused tests confirmed ref assignment, resource settlement, and asyncDerived settlement. Source inspection also found raw generic signal writes in query, mutation, context, and action paths. These additional paths warrant the same correction audit, but the report does not represent each of them as an independently executed reproduction.

**Recommended correction.** Where an API means “store this value,” use setValue(() => value). Preserve updater behavior only for API operations explicitly documented to accept updater callbacks. Apply the distinction consistently to initial state, async success, optimistic state, reset, restore, and context cleanup.

**Regression and acceptance criteria.** For every value-only generic write, assert reference identity and zero calls on a spy function. Include functions that throw if invoked, functions returning functions, and ordinary non-function values. Confirm the signal API's intentional updater behavior still works; the defect is in wrapper adaptation, not in supporting functional signal updates.

### F07. P2 — Outlet() ignores nesting depth

**Affected source:** [router.ts:4948](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/plugins/router.ts#L4948).

**Trigger and impact.** A route tree has at least three matched records, with an outlet in each layout. Intermediate layouts can contain navigation, providers, access checks, or shared controls. Skipping a layout changes the rendered application structure even though path matching itself succeeds.

**Root cause.** Each outlet chooses the final record in route.matched. It does not know which matched parent rendered it. The top-level Route selects the first record correctly, but its first Outlet jumps straight to the leaf instead of selecting the next record.

```typescript
const routes = [{
  path: "/a", component: () => div(["A", Outlet()]),
  children: [{
    path: "b", component: () => div(["B", Outlet()]),
    children: [{
      path: "c", component: () => span("C")
    }]
  }]
}];
const router = createRouter(routes, {
  mode: "memory", url: "/a/b/c"
});
const host = div([Route()]);
document.body.append(host);
await router.whenNavigated();
await settle();
expect(host.textContent).toBe("ABC"); // Observed: "AC".
```

**Recommended correction.** Carry matched depth in the route-instance owner scope. Route should establish the initial depth; each Outlet should consume the next matched record and provide the incremented depth while constructing that record's component. An unscoped global depth counter would be unsafe for sibling layouts and asynchronous rendering.

**Regression and acceptance criteria.** Cover three and four levels, navigation between siblings, parent-only and child-only parameter changes, lazy intermediate layouts, errors at intermediate depths, and disposal. Verify both rendered content and each layout's mount/dispose counts. Preserve the existing behavior in which an unchanged parent layout can remain mounted during child navigation.

### F08. P2 — KeepAliveRoute() renders the leaf instead of the parent layout

**Affected source:** [router.ts:3942](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/plugins/router.ts#L3942).

**Trigger and impact.** An application uses KeepAliveRoute as its top-level routed outlet with nested routes. Changing from the ordinary outlet to the cached outlet unexpectedly removes the parent layout, even with only one child level.

**Root cause.** KeepAliveRoute destructures match.route, which is the deepest matched record. Ordinary Route explicitly selects match.matched[0] so a parent can render its Outlet. This is separate from F07: F08 picks the wrong initial component before a nested outlet is even created.

```typescript
const router = createRouter([{
  path: "/a", component: () => div(["A", Outlet()]),
  children: [{
    path: "b", component: () => div("B")
  }]
}], { mode: "memory", url: "/a/b" });

const host = div([KeepAliveRoute()]);
document.body.append(host);
await router.whenNavigated();
await settle();
expect(host.textContent).toBe("AB"); // Observed: "B".
```

**Recommended correction.** Define the cached outlet's matched-depth semantics consistently with the ordinary outlet. Cache the view corresponding to the selected record and its owned subtree; do not use leaf selection as an accidental substitute for cache identity. Reconcile parent-level keepAlive options, route names, and inclusion policies with the record actually being cached.

**Regression and acceptance criteria.** A two-level nested route must render the same layout structure with Route and KeepAliveRoute. Add cache hits, eviction, sibling child navigation, include/exclude rules, and suspendInactive behavior. Combine with the F07 regression only after the two-level root-selection failure is independently covered, so one correction cannot conceal the other.

### F09. P2 — RouterLink native URLs omit the router base

**Affected source:** [router.ts:4294](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/plugins/router.ts#L4294).

**Trigger and impact.** A history-mode application is deployed under a base such as /app. Intercepted left clicks can succeed because history mutation adds the base. Native browser operations use the actual href, however, and can open a path outside that deployment.

**Root cause.** RouterLink derives a router-local target and writes it directly as href. The history update path applies the base separately. These two URL construction paths therefore disagree. Active-route comparisons need router-local paths, but native URLs need deployment-aware paths; one string cannot be assumed to serve both roles unchanged.

```typescript
history.replaceState({}, "", "/app/x");
const router = createRouter([{
  path: "/x", component: () => div("x")
}], { mode: "history", base: "/app" });
await router.whenNavigated();

const link = RouterLink({ to: "/x" });
expect(link.getAttribute("href")).toBe("/app/x");
// Observed: "/x".
```

**User-visible examples.** Ctrl/Cmd-click, middle-click, open-in-new-tab, copied links, and server-rendered anchors followed before JavaScript interception all depend on the emitted href. A test that dispatches only an ordinary intercepted click misses this defect.

**Recommended correction.** Introduce one explicit conversion from internal route location to native browser URL and share its base logic with history updates. Keep internal matching and active-class comparisons independent from the external URL. Preserve query strings, fragments, hash-mode behavior, safe external links, and unsafe-target rejection.

**Regression and acceptance criteria.** Test empty and nonempty bases, trailing-slash normalization, named targets with parameters, query/hash combinations, target=_blank, and SSR anchor output. Assert the href attribute and the effective URL, then run native new-tab navigation in real browsers after the implementation is ready.

### F10. P2 — beforeEnter guards cannot be cancelled while awaiting

**Affected source:** [router.ts:1909](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/plugins/router.ts#L1909).

**Trigger and impact.** A route-specific guard awaits work that never resolves or takes longer than the navigation's allowed lifetime. A newer navigation can succeed, yet callers awaiting the previous push remain blocked. Router destruction also cannot make a directly awaited never-settling guard finish.

**Root cause.** The route guard is awaited directly. Checking signal.aborted after await prevents a late continuation from committing, but it cannot interrupt the await itself. The global guard runner already has cancellation/timeout machinery; route-specific guards bypass that machinery.

```typescript
const router = createRouter([
  { path: "/", component: () => div() },
  { path: "/blocked", component: () => div(),
    beforeEnter: () => new Promise(() => {}) },
  { path: "/ok", component: () => div() }
], { mode: "memory", url: "/", guardTimeout: 10 });
await router.whenNavigated();
let settled = false;
void router.push("/blocked").then(() => { settled = true; });
await new Promise(resolve => setTimeout(resolve, 0));
await router.push("/ok");
await settle();
expect(settled).toBe(true); // Observed: false.
```

**Recommended correction.** Route beforeEnter through the same abort-aware guard execution contract, or provide an equivalent race against abort and timeout. Always remove listeners and timers when the guard finishes. Consume late rejections from abandoned user promises, and retain the existing generation checks that stop stale work from committing.

**Regression and acceptance criteria.** Test supersession, router destruction, timeout without supersession, rejecting guards, redirects, and arrays of guards. Assert the returned navigation result settles with the intended failure classification. A test that merely proves the newer route is visible is insufficient: the older caller must also be released.

### F11. P2 — Failed render attempts retain orphaned bindings

**Affected source:** [directives.ts:631](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/core/rendering/directives.ts#L631), [bindChildNode.ts:60](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/reactivity/bindChildNode.ts#L60), and [ErrorBoundary.ts:298](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/components/ErrorBoundary.ts#L298).

**Trigger and impact.** A render callback constructs nodes with reactive bindings and then throws before returning or attaching them. The framework contains the exception, but the detached intermediate nodes are unreachable from any later dispose-walk of the visible host. Sources can continue retaining those bindings.

**Root cause.** Catching an error and stopping a structural owner do not automatically execute every disposer registered on nodes created during the failed attempt. ErrorBoundary can also convert a failed child render into a successful fallback return, preventing an enclosing transaction from seeing the original failure. Each construction boundary needs its own rollback semantics.

```typescript
const [show, setShow] = signal(false);
const [source] = signal("x");
const host = div([when(show, () => {
  div(source); // Acquires a binding on a detached node.
  throw new Error("failed render");
})]);
document.body.append(host);
await settle();
setShow(true);
dispose(host);
host.remove();
expect(subscribers(source)).toBe(0); // Observed: 1.
```

**Evidence scope.** The same residual subscriber was reproduced separately for throwing ErrorBoundary children and a throwing reactive node getter. These are three failure boundaries sharing the same cleanup omission. Error logging should be intercepted or asserted in a production regression test, rather than allowed to obscure the lifetime assertion.

**Recommended correction.** Wrap the construction attempt in withDisposerRollback or an equivalent internal transaction. A failed attempt must release only the resources it acquired, while a successful attempt transfers registrations to the owning render. Ensure fallback construction also rolls back when it throws. Preserve the currently visible successful subtree where the helper's containment policy requires it.

**Regression and acceptance criteria.** Assert subscriber/disposer baselines after failure, retry, owner disposal, and repeated failures. Include nested transactions and a cleanup that triggers another reactive update. Check that unrelated successful bindings are preserved and that error reporting still reaches the correct boundary exactly as intended.

### F12. P2 — Shared query observers disagree about fetching state

**Affected source:** [query.ts:677](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/data/query.ts#L677) and [query.ts:785](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/data/query.ts#L785).

**Trigger and impact.** Two live query instances observe the same populated cache key. One instance starts a refetch. Consumers of the other instance do not see the in-flight state, so refresh indicators, pending controls, or other UI can disagree while sharing the same data request.

**Root cause.** The entry owns the promise and cancellation controller, but setIsFetching(true) runs only for the initiating observer. The other observers are not notified at request start. Their onCacheUpdate path clears fetching when no promise exists, but never symmetrically sets it when a promise exists.

```typescript
let resolve!: (value: number) => void;
const fetcher = () => new Promise<number>(done => {
  resolve = done;
});
const a = query("review-shared", fetcher, {
  initialData: 1, staleTime: Infinity
});
const b = query("review-shared", fetcher, {
  staleTime: Infinity
});
const pending = a.refetch();
expect(a.fetching()).toBe(true); // Passes.
const observed = b.fetching();
resolve(2);
await pending;
a.dispose(); b.dispose();
expect(observed).toBe(true); // Observed: false.
```

**Recommended correction.** Publish a shared request-start state transition after the entry owns its promise, and derive each observer's fetching state from that entry. Handle completion, cancellation, and generation replacement through the same shared model. Keep observer-specific callbacks and selection separate from entry-level request ownership.

**Regression and acceptance criteria.** Both observers must report fetching during a request and false after completion. Test initiator disposal, key changes, cache invalidation, shared failures, cancellation, and three or more observers. Preserve deduplication: fixing indicators must not start a request for every observer.

### F13. P2 — KeepAliveRoute() retains visible content for unmatched locations

**Affected source:** [router.ts:3937](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/plugins/router.ts#L3937).

**Trigger and impact.** A cached outlet has an active page and navigation commits to a location with no matching record. The URL and route state change, while the prior page remains visible. Users can interact with a screen whose content no longer represents the current location.

**Root cause.** The no-match branch calls settleEmpty and returns without parking, detaching, or disposing the current view. Cache retention and active presentation are separate decisions: retaining a view for future reuse does not mean that it should remain visible when no route owns the outlet.

```typescript
const router = createRouter([
  { path: "/a", component: () => div("A") }
], { mode: "memory", url: "/a" });
const host = div([KeepAliveRoute()]);
document.body.append(host);
await router.whenNavigated();
await settle();
expect(host.textContent).toBe("A");
const result = await router.push("/missing");
await settle();
expect(result.success).toBe(true);
expect(host.textContent).toBe(""); // Observed: "A".
```

**Recommended correction.** On a terminal empty match, clear the current live range and update current-view bookkeeping. Park an eligible cached view or dispose an uncached one according to policy. Ensure pause/resume and pending-content state are resolved consistently; do not globally clear the cache merely to hide the active page.

**Regression and acceptance criteria.** Test matched-to-unmatched-to-matched navigation, cached versus excluded pages, suspended inactive pages, and disposal after an unmatched navigation. Confirm that navigating back can reuse a retained page correctly and that unmatched output has no leftover interactive nodes.

### F14. P2 — springSignal() diverges at low frame rates

**Affected source:** [springSignal.ts:82](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/motion/springSignal.ts#L82).

**Trigger and impact.** The animation receives sufficiently long frame intervals, such as 15 FPS under load. With default stiffness and damping, the value can grow by many orders of magnitude rather than settling near its target. Applying the result to position or transform produces unusable motion.

**Root cause.** The integrator scales velocity and position by a timestep ratio and permits that ratio to reach four. Scaling the damping contribution this way makes the explicit update unstable for the allowed step. A clamp limits the step but does not prove numerical stability within that limit.

```typescript
let queued: FrameRequestCallback | undefined;
vi.stubGlobal("requestAnimationFrame", (callback: any) => {
  queued = callback;
  return 1;
});
vi.stubGlobal("cancelAnimationFrame", () => {});
const [value, setTarget, stop] = springSignal(0);
setTarget(1);
for (let frame = 1; frame <= 100; frame++) {
  const callback = queued;
  queued = undefined;
  callback?.(frame * 1000 / 15);
}
const observed = value();
stop();
expect(Math.abs(observed - 1)).toBeLessThan(0.1);
// Observed error: approximately 6.98e59.
```

The controlled frame test measures numerical behavior, not the animation throughput of a particular device. It uses the same default coefficients as the public helper and a realistic delayed frame cadence.

**Recommended correction.** Integrate delayed frames with stable bounded substeps, or use an analytical/damped-spring formulation whose supported parameter range is defined. Preserve handling of reduced motion, missing rAF, disposal during notification, and target changes during an active animation.

**Regression and acceptance criteria.** Simulate 60, 30, and 15 FPS, alternating short/long frames, a long background pause, repeated target changes, and coefficient extremes that the API permits. Assert finite bounded values, convergence, termination, and no scheduling after disposal.

### F15. P2 — deferredValue() has no lifetime-ending operation

**Affected source:** [concurrent.ts:30](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/performance/concurrent.ts#L30).

**Trigger and impact.** A component or feature creates a deferred accessor from a long-lived source, then stops using it. The source still retains the effect that mirrors it. Repeated creation accumulates obsolete effects and scheduling work while the source remains alive.

**Root cause.** deferredValue calls effect but discards the returned disposer. It also discards scheduleUpdate cancellation handles. The returned accessor is a plain getter, so the caller cannot supply the missing cleanup even when it knows exactly when the component ends. This differs from merely forgetting to invoke an exposed disposer.

```typescript
const [source] = signal(1);
const deferred = deferredValue(source);
flushScheduler();

expect(typeof (deferred as any).dispose).toBe("function");
// Current API: undefined; no cleanup handle is exposed.
// The executed lifetime probe also found one retained source
// subscriber after attempting optional disposal.
```

The typeof assertion above documents the missing API operation; it is not a claim that this exact assertion was part of the original executed case. That case attempted optional disposal and verified that the source retained one subscriber. Garbage-collecting a short-lived source can eventually release the graph, but does not solve use with a source intentionally kept alive by the application.

**Recommended correction.** Return a disposable accessor or a tuple/object containing the getter and stop function. Disposing should unsubscribe the effect, cancel queued updates, and prevent late queued work from writing the deferred signal. If lifecycle ownership is supported, make its end operation explicit and testable rather than assuming DOM removal reaches an unowned effect.

**Regression and acceptance criteria.** Create and dispose many accessors against one retained source and verify subscriber count returns to baseline. Change the source after disposal and assert no new tasks or writes occur. Test disposal before the first scheduler flush and while an update callback is running.

### F16. P2 — Throwing transition callbacks leave isPending true

**Affected source:** [concurrent.ts:57](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/performance/concurrent.ts#L57).

**Trigger and impact.** A callback submitted through transitionState throws. The scheduler contains and reports that error, but a pending indicator or disabled control derived from isPending can remain active indefinitely.

**Root cause.** The completion task is scheduled only after callback() returns. An exception jumps past that scheduling operation. Catching exceptions at the scheduler's outer boundary keeps other tasks running, but cannot reconstruct the transition-specific completion that was never enqueued.

```typescript
const [pending, start] = transitionState();
start(() => {
  throw new Error("callback failed");
});
flushScheduler();
expect(pending()).toBe(false); // Observed: true.
```

A regression test should capture the configured runtime error output or spy on the console so it asserts both error reporting and pending-state completion. Suppressing the error entirely would fix the spinner while creating a separate observability defect.

**Recommended correction.** Put completion scheduling in a finally path around the callback. Preserve the intended priority ordering, and define how overlapping transitions share the flag. If an outstanding-count model is introduced, decrement it on every terminal path rather than clearing it as soon as any one callback ends.

**Regression and acceptance criteria.** Test normal completion, synchronous failure, nested transitions, multiple queued transitions, and transitions that enqueue other work. Assert that the error pipeline receives the exception and that pending state ends without requiring another unrelated transition.

### F17. P2 — Focus traps select controls that are not tab stops

**Affected source:** [a11y.ts:113](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/browser/a11y.ts#L113) and [action.ts:265](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/core/rendering/action.ts#L265).

**Trigger and impact.** A trap contains a native control with negative tabindex before or after the actual sequential tab stops. Such controls can be focusable programmatically without participating in normal Tab navigation. If a trap treats one as its last element, it fails to wrap when the user tabs from the actual last tab stop.

**Root cause.** Broad selector alternatives such as button match regardless of tabindex. The exclusion attached to the separate [tabindex] selector does not apply to those alternatives. FocusTrap filters disabled, hidden, and inert candidates, but does not reject negative-tabindex native controls. The trapFocus action has the same selection problem.

```typescript
const first = button("first");
const last = button("last");
const skip = button({ tabindex: -1 }, "programmatic only");
const trap = FocusTrap(div([first, last, skip]), {
  autoFocus: false
});
document.body.append(trap);
// In jsdom, mock visibility for these three buttons.
for (const element of [first, last, skip]) {
  vi.spyOn(element, "getClientRects").mockReturnValue(
    { length: 1 } as any
  );
}
last.focus();
const event = new KeyboardEvent("keydown", {
  key: "Tab", bubbles: true, cancelable: true
});
last.dispatchEvent(event);
expect(event.defaultPrevented).toBe(true); // Observed: false.
```

**Recommended correction.** Use a shared tabbable-element calculation that filters native controls by effective tabIndex and accounts for visibility, inertness, and disabled semantics. Keep programmatic focus targets separate from the sequence used to detect Tab boundaries. Avoid fixing only the literal value -1 if other negative values remain possible.

**Regression and acceptance criteria.** Cover forward and reverse wrapping, negative tabindex at both ends, hidden controls, disabled controls, and empty traps. Validate actual keyboard focus movement in Chromium, Firefox, and WebKit; the executed jsdom test establishes the wrong boundary calculation, not a real-browser end-to-end focus trace.

### F18. P2 — uniqueId() shares mutable state across SSR requests

**Affected source:** [concurrent.ts:114](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/performance/concurrent.ts#L114).

**Trigger and impact.** Two server request scopes generate IDs across asynchronous boundaries. Even when each request follows the documented advice to call resetIdCounter at its start, one request can reset or advance the other request's sequence. The resulting server IDs are not reproducible by a fresh client running the same component sequence.

**Root cause.** uniqueId and resetIdCounter operate on a process-global singleton counter and prefix. The singleton solves duplicate-module copies on one page but is not an SSR isolation boundary. The framework already has request-local state for core createId; this separate utility does not use it.

```typescript
let resume!: () => void;
const hold = new Promise<void>(resolve => { resume = resolve; });
const a = runInSSRContext(async () => {
  resetIdCounter();
  const first = uniqueId();
  await hold;
  return [first, uniqueId()];
});
const b = await runInSSRContext(async () => {
  resetIdCounter();
  return [uniqueId(), uniqueId()];
});
resume();
expect(await a).toEqual(b);
// A: ["sibu-0", "sibu-2"]. B: ["sibu-0", "sibu-1"].
```

**Recommended correction.** Use request-local counter/prefix state during SSR and a shared client counter outside a request. Consider unifying the two ID generators' underlying ownership rules while preserving any documented numbering or prefix compatibility. A lock around only resetIdCounter does not protect generation across awaited work.

**Regression and acceptance criteria.** Interleave requests with different generation counts and completion orders. Verify sequence determinism, isolation of custom prefixes, and matching SSR/client output. Also test duplicate bundle copies so the SSR correction does not reintroduce client-side duplicate counters.

### F19. P2 — DevTools retains disposed effects

**Affected source:** [devtools.ts:384](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/devtools/devtools.ts#L384).

**Trigger and impact.** DevTools is enabled while an application repeatedly creates and disposes effects. The inventory keeps effect nodes that are no longer alive. This retains callback references and makes graph snapshots and lifetime investigations report obsolete entries.

**Root cause.** initDevTools registers effect:create and effect:run handlers but does not remove the inventory entry on effect:destroy. Computed destruction has an explicit removal path, showing the inventory is intended to reflect at least those ended lifetimes. Clearing the entire inventory only on DevTools destruction is too late for a long-running debugging session.

```typescript
const devtools = initDevTools({ enabled: true, expose: false });
const stop = effect(() => {});
stop();
const effects = devtools.getSignals().filter(node => {
  return node.type === "effect";
});
devtools.destroy();
expect(effects).toHaveLength(0); // Observed: one entry.
```

**Recommended correction.** Subscribe to effect:destroy and delete the node associated with that effect identity. Use an identity that distinguishes independent effect instances even when they share the same callback function. Ensure any auxiliary indexes and inspection previews release the same references.

**Regression and acceptance criteria.** Verify create/run/destroy counts, two effects using the same callback, repeated mount/unmount cycles, and DevTools disable/destroy/reinitialize behavior. Test that snapshots remove ended nodes and that remaining effects still report execution counts correctly. The finding concerns development instrumentation and does not claim the production-disabled DevTools path retains these entries.

### F20. P2 — Service-worker updates already waiting are invisible

**Affected source:** [serviceWorker.ts:99](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/platform/serviceWorker.ts#L99).

**Trigger and impact.** register() resolves to an existing registration that already has a waiting update. The application is controlled by an earlier worker, but its update-available indicator stays false. Users can miss the application's intended reload/update prompt until another installation event occurs.

**Root cause.** Activation installs a listener for future updatefound events. It does not inspect registration.waiting or attach to a registration.installing worker that was already present when the wrapper adopted the registration. Event subscription alone does not reconstruct state changes that happened before subscription.

```typescript
const registration = Object.assign(new EventTarget(), {
  waiting: { state: "installed" },
  installing: null,
  update: async () => {},
  unregister: async () => true
});
// Replace navigator.serviceWorker for this test with:
// { controller: {}, register: async () => registration }
const state = serviceWorker("/sw.js");
await Promise.resolve();
await Promise.resolve();
await Promise.resolve();
const available = state.isUpdateAvailable();
await state.unregister();
expect(available).toBe(true); // Observed: false.
```

The navigator property descriptor must be saved and restored around this excerpt. The original reproduction used a controlled registration object; it did not depend on a live service-worker origin or deployment.

**Recommended correction.** On adoption, derive the initial update state from waiting/controller and observe an already-installing worker. Then install future-event listeners without creating a gap or duplicate listener registrations. Preserve the existing rules around unregister refusal, unregister failure, and registration arriving during an unregister request.

**Regression and acceptance criteria.** Test first installation, already-waiting update, already-installing update, repeated updatefound events, failed unregister, and successful unregister. Add a real-browser service-worker fixture to verify the mocked state machine matches browser timing.

### F21. P2 — Route splitting ignores Vite's project root

**Affected source:** [routeSplitting.ts:233](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/build/routeSplitting.ts#L233).

**Trigger and impact.** Vite is invoked with a root different from process.cwd(), as in a workspace, monorepo, programmatic build, or command using an explicit application root. Valid route files exist under the application root, but the plugin scans another directory. The build can succeed with an empty route table instead of exposing the mistake.

**Root cause.** The plugin initializes projectRoot from process.cwd() and never captures the resolved Vite configuration. Its broad scan catch converts a missing or unreadable directory into export const routes = []. This makes wrong-root discovery appear to be a legitimate empty application.

**Reproduction fixture.** Create a temporary application with src/routes/index.ts exporting a DOM component and entry.ts importing and logging routes from virtual:sibu-routes. Run the build from the repository working directory while passing the temporary application's absolute root. Configure the fixture's sibujs alias to the reviewed build so it does not resolve another package version.

```typescript
await build({
  root: applicationRoot,
  configFile: false,
  plugins: [sibuRouteSplitting()],
  resolve: {
    alias: { sibujs: reviewedDistIndex }
  },
  build: {
    outDir: applicationRoot + "/dist",
    rollupOptions: {
      input: applicationRoot + "/entry.ts"
    }
  }
});
// Keep process.cwd() outside applicationRoot.
```

**Observed versus expected.** The actual Vite fixture succeeded but emitted only a tiny entry chunk with no discovered route chunk. Running the same fixture after changing cwd to the application root emitted the expected route-index chunk. The review did not find that all relative virtual imports fail: the same-root control built successfully.

**Recommended correction.** Capture configResolved.root and resolve routesDir against it. Generate route import IDs consistently with that root, preferably as normalized resolved IDs. Distinguish an intentionally absent optional directory from other scan errors rather than silently treating every failure as an empty route set.

**Regression and acceptance criteria.** Build from a parent workspace, an unrelated cwd, and the application directory. Compare discovered routes and emitted route chunks. Cover absolute routesDir, nested route files, Windows path normalization, and root-aware hot-update invalidation.

### F22. P2 — Hydration test cleanup removes nodes without disposal

**Affected source:** [testing/ssr.ts:198](https://github.com/hexplus/sibujs/blob/18cb36a32fa4483554218ce693aef9886e9609f2/src/testing/ssr.ts#L198).

**Trigger and impact.** A test hydrates a component with reactive bindings and invokes the returned cleanup() method. The DOM disappears, but source subscriptions remain alive. Repeated tests against retained sources can accumulate bindings and produce updates outside the intended test lifetime.

**Root cause.** The helper's cleanup operation calls container.remove() only. Framework bindings are registered for disposal on the hydrated nodes; removing a container is not equivalent to executing those disposers. Waiting for lifecycle processing did not release the subscriber in the focused case.

```typescript
const [source] = signal("x");
const App = () => div(source);
const server = await renderOnServer(App);
const hydrated = await hydrateInTest(server.html, App);
hydrated.cleanup();
await new Promise(resolve => setTimeout(resolve, 20));
expect(subscribers(source)).toBe(0); // Observed: 1.
```

**Recommended correction.** Dispose the hydrated subtree or clear it with the safe disposal helper before removing the container. Make cleanup idempotent, and ensure it reaches both adopted and newly created nodes. Retain the helper's behavior when attach: false is used; detached test DOM still owns bindings.

**Regression and acceptance criteria.** Test both hydration strategies, attached and detached containers, repeated cleanup, and a source update after cleanup. Add a repeated-render baseline assertion using one retained source. Keep this separate from F11: successful hydration followed by incomplete teardown is a different trigger from failed construction.

### Fix F23 — P2: withSSR() restores SSR mode before an asynchronous callback finishes.

Problem:
In src/core/ssr-context.ts, withSSR() restores the SSR flag in a synchronous finally block. When the callback returns a Promise, restoration happens before the callback’s asynchronous work completes.

This must remain true after an await:

const result = await withSSR(async () => {
  await Promise.resolve();
  return isSSR();
});

expect(result).toBe(true);

Implementation requirements:
1. Preserve existing synchronous behavior and return types. A synchronous callback must continue returning its value synchronously.
2. Support asynchronous callbacks so SSR mode remains active throughout their asynchronous execution.
3. Preserve return values and propagate the original thrown errors or rejected reasons.
4. Restore the previous context correctly after success or failure.
5. Preserve nested withSSR() behavior.
6. Isolate overlapping asynchronous calls. Do not simply keep a process-global SSR flag enabled until a Promise settles: that can affect unrelated work or restore flags in the wrong order.
7. Inspect runInSSRContext() and reuse the existing request-local context mechanism where appropriate. Avoid inadvertently resetting an existing request’s caches, IDs, or other state.
8. Keep effect suppression consistent throughout the callback, including after awaits.
9. Update public declarations and documentation to describe synchronous and asynchronous behavior accurately.

Add regression tests covering:
- Synchronous return and synchronous throw.
- SSR state before and after multiple awaits.
- Async success and rejection.
- Nested synchronous and asynchronous calls.
- Concurrent calls completing in different orders.
- Unrelated execution remaining outside SSR mode.
- Effects created after an await remaining suppressed in SSR.
- Preservation of an existing request’s state.

Run the relevant regressions, source and test type checks, production build, and existing SSR/reactivity suites. Report the implementation, test results, and any runtime limitations. Do not mark this fixed based only on delaying a global flag reset.

## 5. Remediation sequence and implementation boundaries

### 5.1 Suggested order

First correct F03's invalidation semantics and F02's row-range ownership. These changes affect the core mechanisms many other features rely on, so their tests should establish stable behavior before related lifecycle changes are evaluated. In parallel planning, treat F01 and F04 as urgent server/data correctness work; they do not require changing the same internal mechanism.

Next address production parity and routing: F05, F07, F08, F09, F10, and F13. Keep F07 and F08 independently tested because depth selection inside an outlet and record selection at the cached root are distinct bugs. Keep F09's native URL assertions separate from intercepted-navigation assertions.

Then correct lifecycle and shared-state issues: F06, F11, F12, F15, F18, and F22. Audit the generic-value write sites systematically for F06. For F11, prefer a common transaction mechanism over separate ad hoc cleanup lists in every catch block.

Complete F14, F16, F17, F19, F20, and F21 with focused tests for their specific feature contracts. This sequence is a recommendation for managing dependencies, not an assignment of owners or a promised delivery schedule. An application relying heavily on accessibility, motion, or updates may reasonably promote those fixes.

### 5.2 Preserve related contracts while fixing the bugs

| Change | Contract to preserve | Evidence required |
| --- | --- | --- |
| Immediate derived invalidation | Batch effects still flush at the intended boundary. | Fresh reads plus stable effect-run assertions. |
| Full row ranges | Key identity and minimal correct movement remain intact. | Reorder, identity, disposal, and range-growth tests. |
| Router-owned cleanup | One request cannot tear down another. | Concurrent SSR isolation and ended-owner baselines. |
| Safer sync checkpoints | Failed commits do not advance synchronization state. | Crash/retry and intervening-write tests. |
| Scoped compiled creation | Runtime security and namespace behavior remain equivalent. | Compiled/runtime parity under production builds. |
| Function-value storage | Explicit signal updater callbacks still work. | Separate assignment and updater test families. |
| Abort-aware route guards | Late work cannot commit or reject unhandled. | Cancellation, timeout, and late-settlement tests. |
| Disposable deferred accessors | No queued work writes after teardown. | Subscriber and scheduler baselines. |

### 5.3 Avoid incomplete corrections

Do not fix the SSR registry by clearing all global entries after each request. Do not fix batch freshness by eagerly recomputing every derived value. Do not fix each() by capturing a directive's initial children once: the range can grow later. Do not fix the hydration finding by hiding mismatch warnings. Do not fix query fetching by starting independent requests for each observer. Do not fix synchronization completeness by advancing another client timestamp after the response.

These shortcuts can make the minimal example appear correct while violating ownership, laziness, isolation, or request deduplication. The acceptance criteria in each finding are intended to test those surrounding contracts.

## 6. Regression execution and recorded results

### 6.1 Existing repository checks

| Check | Recorded result | Interpretation |
| --- | --- | --- |
| Production build | Passed, including ESM/CJS, declarations, and CDN variants. | Artifacts were generated successfully. |
| Source TypeScript | Passed. | Declared source types passed the configured compiler checks. |
| Test TypeScript | Passed for the original repository tests. | The checked existing test calls were type-consistent. |
| Repository lint | Passed. | Existing checked source/test files met the configured lint rules. |
| Unit/integration suite | 658 files passed; 10,238 tests passed; 1 skipped. | Existing assertions passed after building dist. |
| Lifecycle/SSR soak | 2 files passed; 25 tests passed; 1 skipped. | The measured soak invariants passed. |
| Real-browser matrix | Not executed successfully. | Missing binaries and HTTP 403 download failures. |

The initial pre-build run reported declaration/export failures because dist was not yet built. Those were setup-order failures, not included as framework defects. The affected declaration tests were rerun successfully after the build, and the final complete existing suite passed against the built artifacts.

### 6.2 Focused review cases

| Review fixture | Cases | Purpose |
| --- | --- | --- |
| review-audit.test.ts | 4 failing cases. | Batch freshness, two each() range cases, shared fetching. |
| review-router-audit.test.ts | 4 failing cases. | Native base URL, nested depth, guard cancellation, cached parent layout. |
| review-cleanup-audit.test.ts | 6 failing cases. | Three function-value cases and three failed-render cleanup cases. |
| review-compiler-audit.test.ts | 1 failing case and 1 passing control. | Compiled adoption compared with runtime adoption. |
| review-additional-audit.test.ts | 10 failing cases. | Motion, lifetimes, focus, cached empty output, DevTools, sync, worker state, hydration cleanup, SSR IDs. |
| Instrumented SSR fixture | Registry grew from 0 to 5. | F01 retention after five completed requests. |
| Real Vite fixture | Different-root build omitted routes; same-root control emitted a route chunk. | F21 project-root handling. |

The focused files were review additions, not preexisting tests counted in the 10,238 passing baseline. Their 25 failing cases across 20 findings are expected failures against the defective revision. The fragment-root test also produced an uncaught NotFoundError, consistent with the invalid insertion reference in F02. The cached-parent test was subsequently run with the router cases and confirmed B rather than AB.

### 6.3 Commands for a correction branch

Run these from the repository root after installing the pinned dependencies. Build first because some existing suites inspect generated artifacts. Add the focused regression cases to the maintained suite with normal formatting and proper cleanup before treating them as CI gates.

```bash
npm ci --ignore-scripts
npm run build
npm run typecheck
npm run typecheck:tests
npm run lint
npx vitest run --reporter=dot
npx vitest run -c vitest.soak.config.ts
```

After browser binaries are available, install the supported engines and run the maintained browser suite. The original environment could not complete these commands successfully; they are follow-up validation instructions, not recorded passes.

```bash
npx playwright install chromium firefox webkit
npx playwright test
```

A complete correction should make each newly maintained correct-behavior regression pass, retain the passing runtime hydration control, and preserve the existing baseline. Then repeat the instrumented SSR and different-root Vite fixtures. Run the project's supported Node and bundler matrices when preparing the release; this report does not claim that every matrix combination was rerun during the review.

## 7. Completion criteria for closing the review

Close a finding only when its triggering example passes, the related edge cases listed in its regression criteria are covered, and the corrected ownership or state rule is clear in the implementation. Link the fix commit and maintained regression test to the finding ID. If an API contract changes, document the change and update the public declarations and examples together.

For lifecycle findings, visible DOM removal is not sufficient evidence: check that subscriptions, registered cleanup closures, pending tasks, and held callbacks stop belonging to the ended lifetime. For production-parity findings, source-level tests alone are not sufficient: use the built artifact or application pipeline that originally exposed the difference. For browser-facing findings, finish the real-engine checks once the browser tooling is available.
