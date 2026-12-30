/** `Outlet()`: the place of the nested page in a layout. */

import { captureScope, keyedScope } from "../../core/rendering/adoptScope";
import { registerDisposer } from "../../core/rendering/dispose";
import { registerNodesRange } from "../../core/rendering/range";
import { bindOwnerScope, captureFrozen, reactiveBinding } from "../../reactivity/track";
import { registerOutlet } from "../outletRegistry";
import { attachRetry } from "./attach";
import { outletWait, settleEmpty } from "./bootstrap";
import { cancellations, commitPass, pauseGate, whenActive } from "./gate";
import { _routerRef, routerRevision } from "./instance";
import { type InstanceKey, instanceKey, isSameInstance } from "./instanceKey";
import { outletProgress } from "./loading";
import {
  activeRouteScope,
  disposeOwned,
  instantiateScoped,
  outletDepth,
  renderedIndex,
  scopedRoute,
  updateInstanceRoute,
} from "./scope";

/**
 * Outlet renders the child route component within a layout.
 * Use inside a parent route's component to render matched children. Each
 * level renders the next one: with three nested records, `Route()` renders the
 * first, its `Outlet()` the second, and the second's `Outlet()` the third.
 *
 * The child is remounted when the matched child record changes or when its
 * instance key does: by default the params that record declares, so a
 * child-only param change remounts the child and leaves the layout in place
 * (see `RouteBase.key`).
 */
export function Outlet(): Node {
  const anchor = document.createComment("route-outlet-nested");
  const parentScope = activeRouteScope();
  const adoptScope = captureScope();
  // Captured while the outlet is created, in its structural context: whether
  // the branch holding it has since frozen (begun its leave). Every async
  // continuation re-checks it before running a component factory or
  // committing, and leaves the outgoing content as it is when it has.
  const frozen = captureFrozen();
  const gate = pauseGate(frozen);
  let currentNode: Node | null = null;
  // Instance key (see `RouteBase.key`) of the mounted child.
  let currentKey: InstanceKey | null = null;
  // Mirror Route()'s "latest wins" guard so a superseded child load cannot
  // resurrect stale content after a newer navigation.
  let navSeq = 0;
  // Declared before `update` so the update pass can actually consult it. A
  // pending child load that resolves after teardown must lose ownership
  // permanently — including the right to run user component code. (OUT-002)
  let outletTorn = false;
  // Pending until the current pass commits (see `Route`).
  const again = bindOwnerScope(() => whenActive(gate, update));
  const loaded = outletProgress(anchor, gate, again);
  // Re-runs a pass that could not tell its level yet (see `outletDepth`).
  const built = outletWait(again);
  // Settles a pass that has nothing to show (see `settleEmpty`).
  const empty = outletWait(() => loaded.done());

  const clearCurrent = () => {
    if (currentNode) {
      // Dispose first so the child's reactive bindings/listeners are released —
      // a bare removeChild would leak them on every nested navigation.
      disposeOwned(currentNode);
      if (currentNode.parentNode) currentNode.parentNode.removeChild(currentNode);
      currentNode = null;
    }
    currentKey = null;
  };

  /**
   * The parent `seq` may still commit into, or `null` if this pass has lost
   * ownership — outlet torn down, superseded by a newer pass, or the anchor
   * detached. Read fresh at every check: a parent captured before user code ran
   * is not evidence that the outlet is still mounted now.
   */
  const commitTarget = (seq: number): (Node & ParentNode) | null =>
    outletTorn || seq !== navSeq ? null : anchor.parentNode;

  /** As in `Route()`: a pass blocked only by a detached anchor re-runs on attach. */
  const retryIfDetached = (seq: number) => {
    if (!outletTorn && seq === navSeq && !anchor.parentNode) attachWait.request();
  };

  /** As in `Route()`. */
  let detachedSeq = 0;
  const mayBuild = (seq: number): boolean => {
    if (commitTarget(seq)) return true;
    if (!outletTorn && seq === navSeq) detachedSeq = seq;
    return false;
  };

  /** Lifecycle-safe discard of a node this pass built but may not commit. */
  const release = (node: Node | null) => {
    if (!node) return;
    disposeOwned(node);
    node.parentNode?.removeChild(node);
  };

  const update = async () => {
    routerRevision();
    const router = _routerRef.current;
    if (outletTorn || !router) return;
    built.cancel();
    empty.cancel();
    const seq = ++navSeq;
    // A pass still building the previous instance is abandoned now, by
    // application code that may end this pass (see `Route`).
    gate.next();
    if (outletTorn || seq !== navSeq || _routerRef.current !== router) return;
    loaded.start(router, currentNode);
    // The enclosing layout instance's route. It changes only when the layout's
    // outlet keeps the layout across a navigation — an outgoing layout's
    // Outlet never sees the next route, so it leaves its child alone until
    // the layout itself is disposed.
    const route = scopedRoute(_routerRef.current);

    // Left the nested area (or matched a flat route): drop any stale child so
    // the layout doesn't keep rendering the previous page's content.
    const depth = outletDepth(_routerRef.current, parentScope, anchor, 1, built);
    if (depth === null) return;
    if (route.matched.length <= depth) {
      clearCurrent();
      settleEmpty(route, empty, !outletTorn && seq === navSeq);
      return;
    }

    // Render the next matched record down: a layout, whose own Outlet renders
    // the one after it, or the page itself.
    const index = renderedIndex(route.matched, depth);
    const childRoute = route.matched[index];
    if (!childRoute || !("component" in childRoute)) {
      clearCurrent();
      loaded.done();
      return;
    }

    // Same child instance still applies — nothing to do. The key covers the
    // params declared by the record this outlet renders (and any record it
    // passed over to reach it). Which outlet remounts depends on where a param is
    // declared: with `/users` → child `/:id/posts`, `/users/1/posts` →
    // `/users/2/posts` remounts only this child and the layout keeps its
    // instance; with `/users/:id` → child `/posts`, the id is the LAYOUT's own
    // param, so `Route()` remounts the layout and this outlet with it.
    try {
      const key = instanceKey(childRoute, route.matched.slice(depth, index + 1), route);
      if (isSameInstance(router, key, currentKey) && currentNode) {
        // Kept across this navigation: the child follows it.
        updateInstanceRoute(currentNode, route);
        loaded.done();
        return;
      }

      // Use a composite cache key so parent and child don't collide
      const cacheKey = `${route.path}\0${index}\0${childRoute.path}`;
      // Resolving the plan never invokes the component factory. (LOAD-001)
      const plan = await _routerRef.current.loadPlan(childRoute, cacheKey);

      // A paused branch (playing a leave) builds nothing until it resumes; the
      // checks below then revalidate the pass. Re-checked after every
      // notification.
      while (gate.held()) if (!(await gate.until())) return;

      // First ownership check: a newer navigation superseded us while loading,
      // or the outlet was disposed. Deliberately *before* instantiation so
      // stale work never invokes user code at all. (OUT-002)
      if (!commitTarget(seq)) {
        retryIfDetached(seq);
        return;
      }

      // Create exactly one instance. Arbitrary user code: it may synchronously
      // navigate, dispose this outlet's owner, or otherwise invalidate the
      // generation — an `await` is not the only way ownership moves.
      const node = await instantiateScoped(
        _routerRef.current,
        plan,
        childRoute,
        cacheKey,
        route,
        keyedScope(adoptScope, childRoute.path),
        gate,
        () => mayBuild(seq),
        index,
      );

      // Ownership is checked again at every step before the insertion (the
      // node's catch-up, the outgoing child's teardown), and the parent
      // re-read right before it. The node already exists and owns lifecycle
      // resources by now, so a stale pass disposes it instead of dropping
      // the reference. (OUT-001)
      await commitPass(gate, {
        node,
        owned: () => !outletTorn && seq === navSeq,
        discard: () => release(node),
        teardown: () => {
          if (!node || !anchor.parentNode || !currentNode) return false;
          clearCurrent();
          return true;
        },
        insert: () => {
          const parent = commitTarget(seq);
          if (!parent) {
            release(node);
            retryIfDetached(seq);
            return;
          }
          if (node) {
            // Recorded before the insertion, as in `Route`: a custom
            // element's `connectedCallback` may tear the outlet down.
            currentNode = node;
            currentKey = key;
            try {
              parent.insertBefore(node, anchor.nextSibling);
            } catch (error) {
              if (currentNode === node) {
                currentNode = null;
                currentKey = null;
              }
              release(node);
              throw error;
            }
          }
          if (!outletTorn && seq === navSeq) loaded.done();
        },
      });
    } catch (error) {
      // Reported when observed; a cancellation is not a failure.
      if (cancellations.has(error as object)) {
        if (!outletTorn && seq === navSeq && seq === detachedSeq) attachWait.request();
        return;
      }
      if (outletTorn || seq !== navSeq) return;
      console.error("[Outlet] Failed to render child route:", error);
      // No error view: the failure is the current pass's terminal outcome.
      // Nothing was committed for it, so it releases the readiness without
      // content.
      loaded.fail(currentNode);
    }
  };

  const attachWait = attachRetry(anchor, () => whenActive(gate, update));
  // Anchored, as in `Route`.
  const outletTeardown = reactiveBinding(() => {
    void update();
  }, anchor);
  if (!anchor.parentNode) {
    // The deferred first pass must read the same route the binding does: the
    // enclosing instance's, carried by the owner scope.
    // Not inside a branch that froze (began its leave) before this ran.
    queueMicrotask(
      bindOwnerScope(() => {
        whenActive(
          gate,
          bindOwnerScope(() => {
            if (anchor.parentNode) update();
          }),
        );
      }),
    );
  }
  const outletCleanup = () => {
    if (outletTorn) return;
    unregister();
    // Order matters: mark torn and invalidate the generation *first*, so every
    // pending continuation permanently loses ownership before anything else is
    // released.
    outletTorn = true;
    navSeq++;
    gate.close();
    loaded.cancel();
    outletTeardown();
    attachWait.cancel();
    built.cancel();
    empty.cancel();
    if (currentNode) {
      disposeOwned(currentNode);
      if (currentNode.parentNode) currentNode.parentNode.removeChild(currentNode);
      currentNode = null;
    }
    currentKey = null;
  };
  // What the outlet renders sits after its anchor; a `when` / `match` branch
  // holding this anchor takes it along (see core/rendering/range.ts).
  registerNodesRange(anchor, () => [currentNode]);
  registerDisposer(anchor, outletCleanup);
  const unregister = registerOutlet(outletCleanup);
  return anchor;
}
