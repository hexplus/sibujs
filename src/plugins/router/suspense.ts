/** `Suspense()`: a fallback until everything in it is there. */
import { devAssert } from "../../core/dev";
import { dispose, openDisposerTransaction, registerDisposer } from "../../core/rendering/dispose";
import { type CommitSlot, commitWhenActive } from "../../core/rendering/heldCommit";
import { beginLoading, registerNodesRange } from "../../core/rendering/range";
import { bindOwnerScope, captureFrozen, structuralBinding } from "../../reactivity/track";
import type { StructuralBinding } from "../../reactivity/track-core";
import { ownedTransaction } from "./scope";
import { NOOP } from "./utils";

/**
 * Async boundary for code-split / deferred content.
 *
 * **Ownership contract.** The boundary owns every node it creates or installs.
 * A node that leaves the boundary — replaced by resolved content, or dropped on
 * teardown — is lifecycle-disposed exactly once. Native detachment alone is not
 * cleanup: a detached subtree keeps its effects, listeners and registered
 * disposers alive, firing against DOM nobody can see. (SUS-001)
 *
 * **Async completion grants no commit permission.** A resolution that arrives
 * after the boundary was torn down, or after a newer generation superseded it,
 * may never insert into the DOM. Because the promise typically resolves with an
 * *already constructed* Element — whose effects and listeners were created
 * before the boundary discovered it lost ownership — the stale result is
 * disposed rather than merely dropped. (SUS-002)
 *
 * The content is the second argument: `Suspense({ fallback }, () => content)`.
 *
 * The boundary is **single-shot**: the content factory is invoked exactly once, so
 * only one async generation is reachable in practice. The generation token is
 * kept anyway because teardown must be able to invalidate the in-flight one, and
 * because ownership is the correct primitive to express that with.
 */
export interface RouterSuspenseProps {
  /** Shown while the content is pending. An element, or a function returning one. */
  fallback?: (() => HTMLElement) | HTMLElement;
  /**
   * The content, when it is not passed as `Suspense`'s second argument. May be
   * an element, or any thenable resolving to one: `PromiseLike`, not
   * `Promise`, because a promise from another realm or a custom thenable is
   * awaited just the same.
   */
  nodes: () => HTMLElement | PromiseLike<HTMLElement>;
}

export function Suspense(
  props: Omit<RouterSuspenseProps, "nodes">,
  content: () => HTMLElement | PromiseLike<HTMLElement>,
): Node;

export function Suspense(props: RouterSuspenseProps): Node;

export function Suspense(
  input: Omit<RouterSuspenseProps, "nodes"> & { nodes?: RouterSuspenseProps["nodes"] },
  content?: RouterSuspenseProps["nodes"],
): Node {
  // The content factory is the second argument; the `nodes` prop is the
  // older spelling, used when no second argument is given.
  const props = { fallback: input.fallback, nodes: (content ?? input.nodes) as RouterSuspenseProps["nodes"] };
  devAssert(typeof props.nodes === "function", "Suspense: pass the content factory as the second argument.");
  const anchor = document.createComment("suspense-boundary");
  let currentNode: Node | null = null;
  let fallbackNode: Node | null = null;
  // Captured while the boundary is created, in its structural context: whether
  // the branch holding it has since frozen (begun its leave). Every async
  // continuation re-checks it before running a component factory or
  // committing, and leaves the outgoing content as it is when it has.
  const frozen = captureFrozen();
  // The lifecycles of what the boundary's factories build, nested under the
  // branch holding it: `nodes()` and `fallback()` run as these owners, so what
  // they create — a `lifecycleScope()` they capture included — pauses with
  // that branch, and ends with the boundary (the content) or when the
  // fallback is replaced (the fallback). Entered around the synchronous calls
  // only; nothing stays installed across the `await`.
  let contentOwner: StructuralBinding | null = structuralBinding(NOOP);
  let fallbackOwner: StructuralBinding | null = null;
  /**
   * End the content's lifecycle: the boundary is torn down, or its content was
   * permanently abandoned — `nodes()` threw or rejected, or what it returned
   * was never inserted (`nodes()` is never called again). What it registered
   * through a captured `lifecycleScope()` is disposed then, once: its effects
   * and watches stop, a registration still waiting for a paused lifecycle to
   * resume never starts, and a `pendingContent()` on it is cancelled. The
   * boundary itself, its fallback and its error view are not affected. Cleared
   * before it runs: a teardown it runs may tear the boundary down, and that
   * finds nothing left to end.
   */
  const endContent = () => {
    const owner = contentOwner;
    contentOwner = null;
    owner?.stop();
  };
  // Settled once the outcome is shown, or dropped (see `settle`, teardown).
  const loaded = beginLoading(anchor);
  let isLoading = false;
  let generation = 0;
  let tornDown = false;

  /**
   * Lifecycle-safe removal. `dispose()` runs the node's teardowns (and its
   * descendants'); the detach afterwards is what a bare `removeChild` used to
   * do on its own.
   */
  const release = (node: Node | null) => {
    if (!node) return;
    dispose(node);
    node.parentNode?.removeChild(node);
  };

  /**
   * The parent `myGeneration` may still commit into, or `null` if it has lost
   * ownership — torn down, superseded, or the anchor was detached natively.
   */
  const commitTarget = (myGeneration: number): (Node & ParentNode) | null =>
    tornDown || myGeneration !== generation ? null : anchor.parentNode;

  const cleanupNodes = () => {
    release(currentNode);
    release(fallbackNode);
    currentNode = null;
    fallbackNode = null;
    endFallback();
  };

  const endFallback = () => {
    const owner = fallbackOwner;
    fallbackOwner = null;
    owner?.stop();
  };

  /**
   * Build and mount the fallback for `myGeneration`.
   *
   * The fallback factory is arbitrary user code and may synchronously tear the
   * boundary down or supersede it. A parent read *before* the factory runs is
   * therefore not evidence that the boundary still exists after it returns, so
   * ownership is revalidated — and the parent re-read — before the returned
   * node is adopted. A fallback that loses the race is disposed, not dropped.
   * (SUS-003)
   */
  const showFallback = (myGeneration: number) => {
    if (fallbackNode || !props.fallback || tornDown) return;
    // Cheap pre-check: nothing to mount into yet, so don't run user code.
    if (!anchor.parentNode) return;

    let fallback: HTMLElement | (() => HTMLElement) | undefined;
    let end: ((ok: boolean) => void) | undefined;
    try {
      const factory = props.fallback;
      if (typeof factory === "function") {
        const owner = (fallbackOwner = frozen.run(() => structuralBinding(NOOP)));
        // A transaction, like the content below: a fallback that throws, or is
        // no element, gives back what it registered.
        [fallback, end] = owner.run(() => openDisposerTransaction(factory));
      } else fallback = factory;
    } catch (error) {
      console.error("[Suspense] Fallback error:", error);
      endFallback();
      return;
    }

    // Realm-agnostic, for the same reason the async check below is: an element
    // from an iframe or another jsdom realm fails `instanceof HTMLElement`, and
    // the fallback was then dropped in silence while the promise stayed
    // pending — a boundary showing nothing at all. `nodeType === 1` is what
    // "is an element" actually means, in any realm.
    const isElement = !!fallback && (fallback as unknown as Node).nodeType === 1;
    end?.(isElement);
    if (!isElement) {
      endFallback();
      return;
    }

    const parent = commitTarget(myGeneration);
    if (!parent) {
      release(fallback);
      endFallback();
      return;
    }

    fallbackNode = fallback;
    parent.insertBefore(fallbackNode, anchor.nextSibling);
  };

  const render = async () => {
    if (tornDown || isLoading) return;
    isLoading = true;
    const myGeneration = ++generation;
    let end: ((ok: boolean) => void) | undefined;

    try {
      const owner = contentOwner;
      // Ended before the render: the boundary is gone (see the guard above).
      if (owner === null) return;
      // A transaction, undecided until the content is known: content that
      // throws, rejects or is no node gives back what it registered, because
      // the error view takes its place.
      // Ended with the content's lifecycle too: a boundary torn down while the
      // content is pending releases what it registered at once.
      const [result, finish] = owner.run(() => ownedTransaction(props.nodes));
      end = finish;
      let element: HTMLElement;
      // Thenable by SHAPE, not `instanceof Promise`.
      //
      // `instanceof` asks which realm built the object. A promise from an
      // iframe, a `vm` context, a worker bridge or a polyfill is a perfectly
      // good promise and fails that test — it was then treated as a DOM node,
      // `insertBefore` threw, and the boundary rendered its error branch for
      // work that was about to succeed. Worse, the element the promise went on
      // to resolve to was never inserted and never disposed: live reactive
      // bindings attached to nothing.
      //
      // `await` already accepts any thenable, so shape is both the safer test
      // and the one that matches what the next line actually does.
      // A DOM node is never async work, even if it happens to expose `then`.
      // Custom elements can define one, and `nodeType` is the realm-agnostic
      // way to ask — `instanceof Node` would fail for a node from an iframe,
      // reintroducing the very cross-realm blindness this check replaced.
      const isNode = typeof (result as { nodeType?: unknown } | null)?.nodeType === "number";
      if (!isNode && result != null && typeof (result as PromiseLike<HTMLElement>).then === "function") {
        showFallback(myGeneration);
        element = await (result as PromiseLike<HTMLElement>);
      } else {
        element = result as HTMLElement;
      }
      end(typeof (element as { nodeType?: unknown } | null)?.nodeType === "number");
      settle(myGeneration, true, element);
    } catch (error) {
      end?.(false);
      console.error("[Suspense] Nodes error:", error);
      // A failed `nodes()` is final: the content's lifecycle ends now — not
      // when the error view is shown, which waits for a paused branch to
      // resume — so nothing it registered is caught up on that resume.
      endContent();
      settle(myGeneration, false, error);
    } finally {
      isLoading = false;
    }
  };

  // The commit of the settled outcome in progress, if any (see `settle`), and
  // the wait for the first render.
  const committing: CommitSlot = { cancel: NOOP };
  let dropWait: (() => void) | null = null;

  /**
   * Adopt the generation's outcome: the content (`ok`) or the error view.
   *
   * The single-shot `nodes()` is never called again. While the branch holding
   * the boundary is PAUSED, the fallback stays and the outcome waits: kept
   * detached, its bindings held so they do not react to state the outgoing
   * branch no longer owns, and adopted once the branch resumes. If the branch
   * ENDS instead, or the boundary is torn down, it is disposed, once. The
   * outcome's catch-up and the fallback's teardown run application code:
   * everything is checked again after each (see `commitWhenActive`), and the
   * parent re-read right before the insertion.
   */
  const settle = (myGeneration: number, ok: boolean, value: unknown): void => {
    let view: HTMLElement;
    if (ok) view = value as HTMLElement;
    else {
      view = document.createElement("div");
      view.className = "suspense-error";
      view.textContent = value instanceof Error ? value.message : "Failed to load";
    }
    commitWhenActive(committing, {
      held: frozen,
      node: view,
      owned: () => !tornDown && myGeneration === generation,
      // Never shown: the content (or what is left of it) is abandoned.
      discard: () => {
        release(view);
        endContent();
        loaded.cancel();
      },
      teardown: () => {
        if (!anchor.parentNode || !(currentNode || fallbackNode || fallbackOwner)) return false;
        cleanupNodes();
        return true;
      },
      insert: () => {
        const parent = commitTarget(myGeneration);
        if (!parent) {
          // Nowhere to show it: disposed, not dropped. Anything this
          // generation installed (the fallback) goes with it.
          release(view);
          cleanupNodes();
          endContent();
          loaded.cancel();
          return;
        }
        // Recorded before the insertion, which runs a custom element's
        // `connectedCallback`: the boundary's teardown from there reaches it.
        currentNode = view;
        try {
          parent.insertBefore(view, anchor.nextSibling);
        } catch (error) {
          // Nothing was inserted: released, its lifecycle ended, and the
          // outcome is the error view, as for a failing `nodes()`.
          if (currentNode === view) currentNode = null;
          release(view);
          endContent();
          console.error("[Suspense] Nodes error:", error);
          if (ok) settle(myGeneration, false, error);
          else loaded.cancel();
          return;
        }
        if (!tornDown && myGeneration === generation) loaded.done();
      },
    });
  };

  // Teardown. Invalidating the generation *before* releasing nodes is what
  // makes a late resolution permanently non-committing rather than merely
  // late: `commitTarget` fails closed from here on.
  // What the outlet renders sits after its anchor; a `when` / `match` branch
  // holding this anchor takes it along (see core/rendering/range.ts).
  registerNodesRange(anchor, () => [currentNode, fallbackNode]);
  registerDisposer(anchor, () => {
    tornDown = true;
    generation++;
    dropWait?.();
    dropWait = null;
    committing.cancel();
    cleanupNodes();
    endContent();
    loaded.cancel();
  });

  // Rendered in a microtask, in the owner scope the boundary was created in —
  // content built inside a route instance belongs to that instance's route.
  // In a branch that froze (began its leave) before this ran, the render
  // waits for it to resume, and never runs if it ends.
  const renderInScope = bindOwnerScope(() => {
    if (!tornDown) render();
  });
  queueMicrotask(
    bindOwnerScope(() => {
      dropWait = frozen.wait(renderInScope, NOOP);
    }),
  );

  return anchor;
}
