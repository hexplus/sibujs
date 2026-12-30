/** Outlets that run before they are in the document. */
import { bindOwnerScope } from "../../reactivity/track";

// ─── Waiting for an outlet anchor to be attached ────────────────────────────
//
// An outlet renders its content as SIBLINGS of its comment anchor, so it can
// only commit while the anchor has a parent. Built in place (`div([Route()])`)
// the anchor gets one synchronously. Built ahead of time and attached later —
// `const page = Route()` handed to `when(() => ready(), () => page)` — it has
// none when its pass resolves, and nothing used to re-run the pass once
// something attached it: the outlet stayed empty until the next navigation.

// Anchors still detached after the first check, each with the pass to re-run.
const awaitingParent = new Map<Node, Set<() => void>>();

let parentObserver: MutationObserver | null = null;

function stopParentObserverIfIdle(): void {
  if (parentObserver && awaitingParent.size === 0) {
    parentObserver.disconnect();
    parentObserver = null;
  }
}

/**
 * Run `run` once `anchor` has a parent, checked first a microtask from now —
 * the common case, an anchor its caller attaches right after creating it —
 * and then on every document mutation, through one shared observer that exists
 * only while some anchor is waiting. An anchor attached inside a detached
 * subtree is picked up when that subtree joins the document.
 *
 * @returns A cancel function.
 */
export function whenAnchorAttached(anchor: Node, run: () => void): () => void {
  let cancelled = false;
  const attached = (): void => {
    if (cancelled) return;
    cancelled = true;
    run();
  };
  queueMicrotask(() => {
    if (cancelled) return;
    if (anchor.parentNode) {
      attached();
      return;
    }
    if (typeof MutationObserver === "undefined" || typeof document === "undefined") return;
    // An outlet may wait for more than one reason: its pass, its loading view.
    const waits = awaitingParent.get(anchor) ?? new Set();
    awaitingParent.set(anchor, waits.add(attached));
    if (!parentObserver) {
      parentObserver = new MutationObserver(() => {
        for (const [node, waits] of awaitingParent) {
          if (!node.parentNode) continue;
          awaitingParent.delete(node);
          for (const wait of waits) wait();
        }
        stopParentObserverIfIdle();
      });
      parentObserver.observe(document, { childList: true, subtree: true });
    }
  });
  return () => {
    if (cancelled) return;
    cancelled = true;
    const waits = awaitingParent.get(anchor);
    if (waits?.delete(attached) && waits.size === 0) awaitingParent.delete(anchor);
    stopParentObserverIfIdle();
  };
}

/**
 * Per-outlet handle onto {@link whenAnchorAttached}. `request()` is called by a
 * pass that could not commit only because the anchor was detached, and is
 * idempotent while a wait is pending; `cancel()` belongs in the outlet's
 * teardown. Must be created synchronously in the outlet factory, so the re-run
 * carries the owner scope the outlet was created in.
 */
export function attachRetry(anchor: Node, rerun: () => void): { request: () => void; cancel: () => void } {
  const run = bindOwnerScope(rerun);
  let cancelWait: (() => void) | null = null;
  return {
    request: () => {
      if (cancelWait) return;
      cancelWait = whenAnchorAttached(anchor, () => {
        cancelWait = null;
        run();
      });
    },
    cancel: () => {
      cancelWait?.();
      cancelWait = null;
    },
  };
}
