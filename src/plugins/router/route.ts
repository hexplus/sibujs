/** `Route()`: the outlet of the top level. */
import { captureScope, keyedScope } from "../../core/rendering/adoptScope";
import { dispose, registerDisposer } from "../../core/rendering/dispose";
import { registerNodesRange } from "../../core/rendering/range";
import { bindOwnerScope, captureFrozen, reactiveBinding } from "../../reactivity/track";
import { registerOutlet } from "../outletRegistry";
import { attachRetry } from "./attach";
import { forgetOutlet, matchShown, outletWait, settleEmpty } from "./bootstrap";
import { cancellations, commitPass, pauseGate, whenActive } from "./gate";
import { _routerRef, routerRevision } from "./instance";
import { type InstanceKey, instanceKey, isSameInstance } from "./instanceKey";
import { loadingView, outletProgress } from "./loading";
import { disposeOwned, instantiateScoped, renderedIndex, scopedRoute, updateInstanceRoute } from "./scope";
import type { RouteDef } from "./types";
import { isRedirect } from "./utils";

/**
 * The route outlet: renders whichever component matches the current route, and
 * swaps it when the top-level matched record or its instance key changes. By
 * default the key is that record's own path params, so `/records/1` →
 * `/records/2` mounts a fresh instance while a query- or hash-only change keeps
 * the current one (see `RouteBase.key`).
 *
 * @returns A Comment anchor that manages the matched component. Like every
 * factory here it hands back a live node the caller can insert directly.
 *
 * TRAP — a navigation REBUILDS the outlet's subtree, so focus and selection
 * inside the outgoing route are discarded. The runtime restores focus when the
 * incoming route contains an element with the same `id`, `name` or
 * `data-focus-key`, and warns in dev when it cannot.
 */
export function Route(): Node {
  const anchor = document.createComment("route-outlet");
  const adoptScope = captureScope();
  // Captured while the outlet is created, in its structural context: whether
  // the branch holding it has since frozen (begun its leave). Every async
  // continuation re-checks it before running a component factory or
  // committing, and leaves the outgoing content as it is when it has.
  const frozen = captureFrozen();
  const gate = pauseGate(frozen);
  let currentNode: Node | null = null;
  let errorNode: Node | null = null;
  const loading = loadingView(anchor, gate);
  // Monotonic navigation sequence. Every update() invocation claims the next
  // number; after an `await`, a resolution only commits if it is still the
  // latest. This replaces the old `isUpdating` / `pendingUpdate` flags, which
  // could (a) wedge `isUpdating === true` forever if a load was superseded
  // mid-flight and (b) insert STALE route content because the
  // `route.path === currentPath` guard compared shared mutable state. With a
  // per-invocation token, superseded loads are simply dropped — "latest wins".
  let navSeq = 0;
  // Instance key of the mounted top-level component (see `instanceKey`). A
  // navigation that changes it remounts it.
  let currentKey: InstanceKey | null = null;
  // Declared before `update` so an in-flight pass can consult it. A component
  // load that resolves after teardown must lose ownership permanently,
  // including the right to run user component code. (OUT-003)
  let routeTorn = false;
  // The initial content is pending until the CURRENT pass commits its page,
  // its error view or a terminal empty outcome — never when a pass merely
  // returns (superseded, detached and waiting to be attached, cancelled) — or
  // until teardown. Later navigations never make it pending again.
  const again = bindOwnerScope(() => whenActive(gate, update));
  const loaded = outletProgress(anchor, gate, again);
  // Settles a pass that has nothing to show (see `settleEmpty`).
  const empty = outletWait(() => loaded.done());

  /**
   * The parent this `seq` may still commit into, or `null` if it has lost
   * ownership — outlet torn down, superseded, or the anchor detached. Read
   * fresh at every check: a parent captured before user code ran is not
   * evidence that the outlet is still mounted now.
   */
  const commitTarget = (seq: number): (Node & ParentNode) | null =>
    routeTorn || seq !== navSeq ? null : anchor.parentNode;

  /**
   * A pass that lost its commit target ONLY because the anchor is detached —
   * still the latest, outlet still alive — re-runs once the anchor is attached.
   */
  const retryIfDetached = (seq: number) => {
    if (!routeTorn && seq === navSeq && !anchor.parentNode) attachWait.request();
  };

  /** The last pass that was cancelled for that reason. The anchor may be attached again when it learns. */
  let detachedSeq = 0;
  const mayBuild = (seq: number): boolean => {
    if (commitTarget(seq)) return true;
    if (!routeTorn && seq === navSeq) detachedSeq = seq;
    return false;
  };

  /** Lifecycle-safe discard of a node this pass built but may not commit. */
  const release = (node: Node | null) => {
    if (!node) return;
    disposeOwned(node);
    node.parentNode?.removeChild(node);
  };

  /** Whether there is anything to take off the screen before a new view goes in. */
  const occupied = () => currentNode !== null || loading.node() !== null || errorNode !== null;

  const cleanupNodes = () => {
    loading.stop();
    [currentNode, errorNode].forEach((node) => {
      if (!node) return;
      // Run reactive disposers attached during route render BEFORE detaching.
      // Without dispose(), every effect/binding/listener inside the route
      // subtree leaks across navigations.
      disposeOwned(node);
      if (node.parentNode) {
        node.parentNode.removeChild(node);
      }
    });
    currentNode = null;
    errorNode = null;
  };

  /**
   * Show `seq`'s failure in place of the outgoing views. Their teardown is
   * application code: ownership is checked again after it, and the parent
   * re-read (see `commitPass`). A view that lost its parent meanwhile is
   * held for the next attach, as `fail` does.
   */
  const showError = (seq: number, error: Error, routeDef?: RouteDef) => {
    if (!anchor.parentNode) return;
    const view = errorView(error, routeDef);
    void commitPass(gate, {
      node: view,
      owned: () => !routeTorn && seq === navSeq,
      discard: () => dispose(view),
      teardown: () => {
        if (!anchor.parentNode || !occupied()) return false;
        cleanupNodes();
        return true;
      },
      insert: () => {
        const parent = anchor.parentNode;
        if (!parent) {
          dispose(view);
          unshownFailure = { seq, error, routeDef };
          attachWait.request();
          return;
        }
        // Recorded before the insertion, as a page is (see `update`).
        errorNode = view;
        try {
          parent.insertBefore(view, anchor.nextSibling);
        } catch (err) {
          if (errorNode === view) errorNode = null;
          release(view);
          throw err;
        }
        // The error view is the outcome that stands for the content.
        if (!routeTorn && seq === navSeq) loaded.failShown();
      },
    }).catch((err) => console.error("[Route] Error view failed:", err));
  };

  /** The error view for a failed pass. Builds DOM only: no application code runs. */
  const errorView = (error: Error, routeDef?: RouteDef): HTMLElement => {
    const errorNode = document.createElement("div");
    errorNode.className = "route-error";
    errorNode.setAttribute("role", "alert");
    errorNode.setAttribute("aria-live", "assertive");

    // Attach component source info so the app layer can display it: best-effort
    // extraction of an import path from the function's source, e.g.
    // import("./pages/Features.ts").
    //
    // A *diagnostic hint* only: reading source text here decides what an error
    // node displays and nothing else. It never grants permission to execute a
    // component, and never decides what a pass does. Preload authority
    // comes solely from the `lazy()` brand; see `isDeferredModule`. (LOAD-004)
    if (routeDef && "component" in routeDef) {
      const src = routeDef.component.toString();
      const importMatch = src.match(/import\(["']([^"']+)["']\)/);
      if (importMatch) {
        errorNode.setAttribute("data-component-source", importMatch[1]);
      }
      if (routeDef.component.name) {
        errorNode.setAttribute("data-component-name", routeDef.component.name);
      }
    }

    // Stash the original error so the app layer can access the real
    // stack trace and cause chain (DOM only carries text otherwise).
    (errorNode as HTMLElement & { __routeError?: Error }).__routeError = error;

    // SECURITY FIX: Use textContent instead of innerHTML to prevent XSS
    const title = document.createElement("h3");
    title.textContent = "Route Error";
    title.className = "route-error-title";

    const message = document.createElement("p");
    message.textContent = error.message || "Failed to load route component";
    message.className = "route-error-message";

    const retryButton = document.createElement("button");
    retryButton.textContent = "Retry";
    retryButton.className = "route-error-retry";
    retryButton.type = "button";
    const onRetryClick = () => {
      if (_routerRef.current) {
        _routerRef.current.clearErrorCache();
        // Another page may have taken the place of the one that failed.
        if (!_routerRef.current.renew?.()) update();
      }
    };
    retryButton.addEventListener("click", onRetryClick);
    // Pair the listener with a disposer so replacing the error node via
    // cleanupNodes() -> dispose() actually releases the closure capturing
    // _routerRef.current/update.
    registerDisposer(retryButton, () => retryButton.removeEventListener("click", onRetryClick));

    errorNode.appendChild(title);
    errorNode.appendChild(message);
    errorNode.appendChild(retryButton);
    return errorNode;
  };

  const update = async () => {
    // Tracked, so an outlet built before `createRouter()` renders once it runs.
    routerRevision();
    const router = _routerRef.current;
    if (routeTorn || !router) return;
    empty.cancel();

    // Claim the latest navigation slot. Any update still in flight for an
    // earlier slot becomes stale and must not mutate the DOM when it resolves.
    const seq = ++navSeq;
    // A pass still building the previous instance is abandoned now. Its
    // teardown is application code: it may tear this outlet down, start a
    // newer pass or destroy the router, and then this pass is over.
    // A loading view on screen stays until this pass knows its outcome: removed
    // and shown again after another delay, it would move the page twice. One
    // that is not on screen yet starts over, if this pass has to wait at all.
    gate.next();
    if (loading.node() === null) loading.stop();
    if (routeTorn || seq !== navSeq || _routerRef.current !== router) return;
    loaded.start(router, currentNode ?? errorNode);
    // The route as this outlet's owner sees it: the router's route for a
    // top-level outlet, the enclosing instance's route for a nested one.
    const route = scopedRoute(_routerRef.current);

    try {
      const match = matchShown(_routerRef.current, route, anchor, again);

      if (!match) {
        currentKey = null;
        cleanupNodes();
        // A terminal empty outcome: nothing will render.
        settleEmpty(route, empty, !routeTorn && seq === navSeq);
        return;
      }

      // For nested routes, render the top-level parent (which uses Outlet for children).
      // For flat routes that is the route itself.
      const index = renderedIndex(match.matched, 0);
      const routeDef = match.matched[index] ?? match.route;

      // Skip re-render if the same top-level instance still applies. The key covers only this record's own
      // params, so a child-only param change is left to the child's Outlet and
      // a query/hash-only change never remounts.
      const key = instanceKey(routeDef, match.matched.slice(0, index + 1), route);
      if (isSameInstance(router, key, currentKey) && currentNode) {
        // Nothing to wait for: the reader is back on the page still on screen.
        // Disposing the view runs application code, which may end this pass.
        loading.stop();
        if (routeTorn || seq !== navSeq) return;
        // Kept across this navigation: the instance follows it.
        updateInstanceRoute(currentNode, route);
        loaded.done();
        return;
      }

      // Handle redirect routes (should be handled by router, but safety check)
      const leaf = match.route;
      if (isRedirect(leaf)) {
        loading.stop();
        const redirectPath = typeof leaf.redirect === "function" ? leaf.redirect(route) : leaf.redirect;

        queueMicrotask(() => {
          _routerRef.current?.navigate(redirectPath).catch((err) => {
            if (typeof console !== "undefined") console.error("[router] redirect failed:", err);
          });
        });
        return;
      }

      // Handle component routes
      if ("component" in routeDef) {
        try {
          // Only for what has to be waited for: a module not imported yet, known
          // before it is asked for, or a component that returned a promise,
          // known when it does (`waiting` below). Never guessed from source text.
          const waiting = () => {
            if (commitTarget(seq)) loading.start(router["options"].loading, !loaded.once());
          };
          if (router.needsModule?.(routeDef)) waiting();

          // Resolve *how* to build the component. This never invokes a user
          // component factory — loading and instantiating are separate
          // operations. (LOAD-001)
          const plan = await _routerRef.current.loadPlan(routeDef, route.path);

          // Its branch is paused (playing a leave): no factory runs, and the
          // current page or loading view stays. The pass resumes if the branch
          // is taken back — revalidated below, so a navigation made meanwhile
          // (whose pass re-runs on the resume) supersedes it — and ends here
          // if the branch is released. Re-checked after every notification.
          while (gate.held()) if (!(await gate.until())) return;

          // A newer navigation superseded us while loading, or the outlet was
          // disposed — drop this result. The newer update() owns the DOM and
          // will (or already did) render. Checked *before* instantiation so
          // stale work never invokes user code at all. (OUT-003)
          if (!commitTarget(seq)) {
            retryIfDetached(seq);
            return;
          }
          // The outlet may have been put in place only now.
          if (router.needsModule?.(routeDef)) waiting();

          // Create exactly one instance. This runs arbitrary user code, which
          // may synchronously navigate, dispose this outlet's owner, or
          // otherwise invalidate the generation — and for a direct
          // AsyncComponent it also awaits, so ownership can move either way.
          const node = await instantiateScoped(
            _routerRef.current,
            plan,
            routeDef,
            route.path,
            route,
            keyedScope(adoptScope, routeDef.path),
            gate,
            () => mayBuild(seq),
            index,
            waiting,
          );

          // Ownership is checked again at every step before the insertion —
          // the node's catch-up and the outgoing page's teardown run
          // application code — and the parent re-read right before it. The
          // node already owns lifecycle resources by now, so a stale pass
          // disposes it instead of dropping the reference. (OUT-003) A paused
          // branch holds the node until it resumes, or ends (then it is
          // disposed, once).
          await commitPass(gate, {
            node,
            owned: () => !routeTorn && seq === navSeq,
            discard: () => release(node),
            // The outgoing views go first — only when there is a page to
            // show, and a parent to show it in.
            teardown: () => {
              if (!node || !anchor.parentNode || !occupied()) return false;
              cleanupNodes();
              return true;
            },
            insert: () => {
              // A view whose delay has not passed yet is not shown any more.
              loading.stop();
              const parent = commitTarget(seq);
              if (!parent) {
                release(node);
                retryIfDetached(seq);
                return;
              }
              if (node) {
                // Recorded BEFORE the insertion, which runs the node's
                // `connectedCallback` when it is a custom element: a teardown
                // from there (`routeCleanup`, a navigation's) must reach it.
                currentKey = key;
                currentNode = node;
                try {
                  parent.insertBefore(node, anchor.nextSibling);
                } catch (error) {
                  // Nothing was inserted: the pass fails, its node released.
                  if (currentNode === node) {
                    currentNode = null;
                    currentKey = null;
                  }
                  release(node);
                  throw error;
                }
              }
              // The current pass committed (or has nothing to show): settled —
              // unless the insertion ended or superseded it.
              if (!routeTorn && seq === navSeq) loaded.done();
            },
          });
        } catch (error) {
          // Cancelled with its branch, or for want of a place to show it: not a
          // failure of the component.
          if (cancellations.has(error as object)) {
            if (!routeTorn && seq === navSeq && seq === detachedSeq) attachWait.request();
            return;
          }
          if (routeTorn || seq !== navSeq) return;
          // Reported when observed, once. Only the presentation waits: a
          // paused branch keeps its page and shows the error view if it
          // resumes (still current); an ended one never shows it.
          console.error("[Route] Component error:", error);
          while (gate.held()) if (!(await gate.until())) return;
          if (routeTorn || seq !== navSeq) return;
          loading.stop();
          if (routeTorn || seq !== navSeq) return;
          fail(seq, error, routeDef);
        }
      } else {
        // A record without a page of its own: as without a match.
        currentKey = null;
        cleanupNodes();
        settleEmpty(route, empty, !routeTorn && seq === navSeq);
      }
    } catch (error) {
      if (seq !== navSeq) return;
      if (routeTorn) return;
      console.error("[Route] Update failed:", error);
      fail(seq, error);
    }
  };

  // A failure that `showError()` had nowhere to render, because the anchor was
  // detached when the pass failed. Shown once the anchor is attached.
  let unshownFailure: { seq: number; error: Error; routeDef?: RouteDef } | null = null;

  /**
   * Show the latest pass's failure, or hold it while the anchor is detached.
   * Without the hold, a pass that failed detached left an outlet attached
   * later empty instead of showing the error an attached outlet shows.
   */
  const fail = (seq: number, error: unknown, routeDef?: RouteDef) => {
    const err = error instanceof Error ? error : new Error(String(error));
    if (anchor.parentNode) {
      showError(seq, err, routeDef);
      return;
    }
    unshownFailure = { seq, error: err, routeDef };
    attachWait.request();
  };

  /**
   * Once attached: show the held failure if no pass has started since, rather
   * than loading again — a reload inside `errorRetryDelay` would only report
   * "failed recently" in place of the real error. Otherwise re-run the pass.
   */
  const onAttached = (): void => {
    if (gate.held()) {
      void gate.until().then((active) => active && onAttached());
      return;
    }
    const failure = unshownFailure;
    unshownFailure = null;
    if (failure && failure.seq === navSeq) showError(failure.seq, failure.error, failure.routeDef);
    else update();
  };

  // Set up reactive tracking — track synchronously to register deps,
  // with microtask fallback if anchor isn't connected yet.
  let routeInitialized = false;
  const originalUpdate = update;
  const wrappedUpdate = async () => {
    await originalUpdate();
    routeInitialized = true;
  };
  // Before the first tracked pass, so no pass can reach it uninitialized.
  const attachWait = attachRetry(anchor, onAttached);
  // Owner-stamped with the anchor: errors on a later run are located there,
  // and a held subtree (see `holdSubtree`) holding the anchor holds this too.
  const routeTeardown = reactiveBinding(wrappedUpdate, anchor);
  if (!routeInitialized) {
    // Not inside a branch that froze (began its leave) before this ran.
    queueMicrotask(
      bindOwnerScope(() => {
        whenActive(
          gate,
          bindOwnerScope(() => {
            if (!routeInitialized && anchor.parentNode) wrappedUpdate();
          }),
        );
      }),
    );
  }

  const routeCleanup = () => {
    if (routeTorn) return;
    unregister();
    // Order matters: mark torn and invalidate the generation *first*, so every
    // pending continuation permanently loses ownership before anything else is
    // released.
    routeTorn = true;
    navSeq++;
    gate.close();
    forgetOutlet(anchor);
    loaded.cancel();
    routeTeardown();
    attachWait.cancel();
    empty.cancel();
    unshownFailure = null;
    cleanupNodes();
    currentKey = null;
  };
  // Tie cleanup to the anchor so removing this outlet's subtree (e.g. a parent
  // layout change) releases its tracking + nodes immediately — not only on
  // destroyRouter(). Idempotent, so the destroyRouter() drain stays safe.
  // What the outlet renders sits after its anchor; a `when` / `match` branch
  // holding this anchor takes it along (see core/rendering/range.ts).
  registerNodesRange(anchor, () => [currentNode, loading.node(), errorNode]);
  registerDisposer(anchor, routeCleanup);
  const unregister = registerOutlet(routeCleanup);

  return anchor;
}
