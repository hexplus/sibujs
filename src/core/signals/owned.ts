import { captureFrozen, currentOwnerToken } from "../../reactivity/track";
import { globalSingleton } from "../../utils/globalSingleton";
import { reportError } from "../errors";

/** What {@link owned} releases: a stop function, or an object with `dispose()`. */
export type Releasable = (() => void) | { dispose(): void };

/**
 * The `each()` row being rendered right now, if its own render is on the
 * stack. A row is not a structural owner (the list is one, for all of its
 * rows): this records the row so work created by its render can still end
 * with it. @internal
 */
export interface RowFrame {
  /**
   * Release callbacks, oldest first; `null` once the row was released (removed,
   * or its list's owner ended).
   */
  ends: Array<() => void> | null;
}

interface RowSlot {
  /** The structural owner the row renders under (see `currentOwnerToken`). */
  token: unknown;
  /**
   * The row's frame: `undefined` while no row's render is on the stack, `null`
   * in one until something registers on it (created on first use).
   */
  frame: RowFrame | null | undefined;
}

// Shared by every copy of this module on a page, as the reactive runtime is:
// a row rendered by one copy of `each()` and an `owned()` from another copy
// must meet. Bump the key's version only on an incompatible shape change.
const row = /* @__PURE__ */ globalSingleton<RowSlot>(Symbol.for("sibujs.owned.row.v1"), () => ({
  token: null,
  frame: undefined,
}));

/**
 * Render a row of `each()`: `render` runs as the row, and what it returns is
 * handed to `attach` together with the row's release function when anything
 * was registered on the row, so the list can call it when the row goes away.
 * When `render` throws, what it registered is released at once. @internal
 */
export function renderAsRow<T>(render: () => T, attach: (result: T, release: () => void) => void): T {
  const { token, frame } = row;
  row.token = currentOwnerToken();
  row.frame = null;
  let result!: T;
  let done = false;
  try {
    result = render();
    done = true;
  } finally {
    const f = row.frame;
    row.token = token;
    row.frame = frame;
    if (f) {
      const release = () => releaseRowFrame(f);
      if (done) attach(result, release);
      else release();
    }
  }
  return result;
}

/**
 * Run `fn` as the row `frame`'s own code, under the structural owner current
 * now: what `owned()` or `lifecycleScope()` ties to its lifecycle in `fn` ends
 * with the row. With `frame` `null`, `fn` runs as no row's, even inside a
 * row's render. `lifecycleScope()` runs its registrations through it, so a
 * scope captured elsewhere never inherits the row it is used in. @internal
 */
export function inRowFrame<T>(frame: RowFrame | null, fn: () => T): T {
  const { token, frame: outer } = row;
  row.token = currentOwnerToken();
  row.frame = frame ?? undefined;
  try {
    return fn();
  } finally {
    row.token = token;
    row.frame = outer;
  }
}

/**
 * The frame of the `each()` row whose own render is running, or `null`: not in
 * a row, or inside a directive branch (or another structural owner) the row's
 * render built, which ends on its own. @internal
 */
export function currentRowFrame(): RowFrame | null {
  const frame = row.frame;
  if (frame === undefined || row.token !== currentOwnerToken()) return null;
  return frame ?? (row.frame = { ends: [] });
}

/**
 * Call `end` when the row `frame` is released (at once if it already was).
 * Returns a function that drops it sooner. @internal
 */
export function onRowEnd(frame: RowFrame, end: () => void): () => void {
  const ends = frame.ends;
  if (ends === null) {
    end();
    return () => {};
  }
  ends.push(end);
  return () => {
    const list = frame.ends;
    if (list === null) return;
    const i = list.indexOf(end);
    if (i !== -1) list.splice(i, 1);
  };
}

function releaseRowFrame(frame: RowFrame): void {
  const ends = frame.ends;
  if (ends === null) return;
  frame.ends = null;
  // Newest first, as cleanups run everywhere else.
  for (let i = ends.length - 1; i >= 0; i--) {
    try {
      ends[i]();
    } catch (err) {
      reportError(err, { phase: "cleanup" });
    }
  }
}

/**
 * Tie `resource` to the lifecycle it is created in, so it is released when
 * that lifecycle ends instead of living until someone calls `dispose()`.
 *
 * `resource` is anything with a `dispose()` method (`query()`,
 * `infiniteQuery()`, `resource()`, `mutation()`, `asyncDerived()`,
 * `derived()`, a store of your own) or a stop function (what `effect()` and
 * `watch()` return). A function that also has `dispose()`, as a `derived()`
 * getter does, is released through `dispose()`, never called. It is returned
 * as given, so `owned()` wraps the call that creates it.
 *
 * The lifecycle is the innermost of:
 * - the `each()` row whose render is running: released when the row is
 *   removed (its key leaves the list) or the list is disposed (a list moved
 *   out of the branch that built it is disposed with its new parent);
 * - the `when()` / `match()` branch: released when the branch is replaced
 *   (with a `transition`, when its leave ends);
 * - the route instance: released when the outlet replaces or disposes it;
 * - `Suspense` content: released with the boundary, or as soon as the content
 *   is abandoned;
 * - the root: what `mount()`, `hydrate()`, `createMicroApp()`, a
 *   `defineElement()` element, a server render or `render()` of
 *   `sibujs/testing` rendered. Released by `unmount()`, or whatever else
 *   disposes the root.
 *
 * Outside all of them (module level, an event handler, after an `await`, an
 * effect or watch callback running again, a tree built before it is handed to
 * `mount()`: `mount(App(), el)`) there is no lifecycle, and
 * `resource` keeps living as it does without `owned()`. In an effect or watch
 * body, release per run with the run's `onCleanup` instead: only its first
 * run sees the enclosing lifecycle. A view `DynamicComponent` swaps is not a
 * lifecycle of its own: there, `resource` lives until the `DynamicComponent`
 * (or the lifecycle around it) ends. To own work created
 * after an `await`, capture the lifecycle first with `lifecycleScope()` and
 * create it in `scope.own(() => ...)`, where `owned()` also binds to the
 * captured lifecycle (to the row, in an `each()` row). Work an effect creates
 * on each run is released with the run's `onCleanup`.
 *
 * Its `dispose()` is called once, when the lifecycle ends; calling it yourself
 * sooner is fine, as every built-in `dispose()` is idempotent.
 *
 * @param resource A stop function or an object with `dispose()`.
 * @returns `resource` itself.
 *
 * @example
 * ```ts
 * function TenantStatus(id: string) {
 *   const status = owned(query(`status:${id}`, fetchStatus, { refetchInterval: 10_000 }));
 *   owned(effect(() => console.log(status.data())));
 *   return span(() => status.data()?.label ?? "");
 * }
 * each(tenants, (t) => TenantStatus(t.peek().id), { key: (t) => t.id }); // polling stops with each row
 * ```
 */
export function owned<T extends Releasable>(resource: T): T {
  // `dispose` first: a `derived()` getter is a function too, and calling it
  // only reads the value.
  const dispose = (resource as { dispose?: unknown }).dispose;
  const release =
    typeof dispose === "function" ? () => (resource as { dispose(): void }).dispose() : (resource as () => void);
  const frame = currentRowFrame();
  if (frame !== null) onRowEnd(frame, release);
  else captureFrozen().onEnd(release);
  return resource;
}
