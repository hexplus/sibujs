import { structuralBinding } from "../../reactivity/track";
import { openDisposerTransaction, registerDisposer, withDisposerRollback } from "./dispose";

const NOOP = (): void => {};

/**
 * Build a root: run `component` as a lifecycle of its own (see `owned` and
 * `lifecycleScope`), nested in the one it is called from, then `commit` the
 * node it returned (insert it). One render transaction: if either throws,
 * every registration is rolled back and the lifecycle ends.
 *
 * The lifecycle ends when the root is disposed, after the root's own
 * teardowns. A `DocumentFragment` empties itself when it is inserted, so its
 * first child carries the end for it. An empty one is given an empty comment
 * to carry it: the fragment object itself is left behind, where disposing the
 * container never reaches it.
 *
 * @internal
 */
export function renderRoot<T extends Node>(component: () => T, commit?: (root: T) => void): T {
  const own = structuralBinding(NOOP);
  try {
    return withDisposerRollback(() => {
      const root = own.run(component);
      endWith(root, own.stop);
      commit?.(root);
      return root;
    });
  } catch (err) {
    own.stop();
    throw err;
  }
}

/** The lifecycle that `stop` ends goes with `root`. Anything that is not a node is the caller's to reject. */
function endWith(root: Node, stop: () => void): void {
  if (!root?.nodeType) return;
  const carrier =
    root.nodeType === 11
      ? root.firstChild || root.appendChild((root.ownerDocument as Document).createComment(""))
      : root;
  registerDisposer(carrier, stop);
}

/** A root whose node may come later (see `openRoot`). */
export interface OpenRoot {
  /** What the component returned: a node, or the promise of an `async` one. */
  readonly made: unknown;
  /** `node` is what the component came to: its lifecycle is the node's from now on. */
  keep(node: Node): void;
  /** It comes to nothing, or nobody waits for it: what it has registered so far ends now. */
  drop(): void;
}

/**
 * `renderRoot()` for a component that may be `async`: its lifecycle and what it registers
 * are left open until the caller knows the node.
 *
 * @internal
 */
export function openRoot(component: () => unknown): OpenRoot {
  const own = structuralBinding(NOOP);
  try {
    const [made, end] = own.run(() => openDisposerTransaction(component));
    return {
      made,
      keep(node) {
        end(true);
        endWith(node, own.stop);
      },
      drop() {
        end(false);
        own.stop();
      },
    };
  } catch (err) {
    own.stop();
    throw err;
  }
}
