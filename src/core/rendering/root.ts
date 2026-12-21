import { structuralBinding } from "../../reactivity/track";
import { registerDisposer, withDisposerRollback } from "./dispose";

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
      // Anything that is not a node is the caller's to reject, as before.
      if (root?.nodeType) {
        const carrier =
          root.nodeType === 11
            ? root.firstChild || root.appendChild((root.ownerDocument as Document).createComment(""))
            : root;
        registerDisposer(carrier, own.stop);
      }
      commit?.(root);
      return root;
    });
  } catch (err) {
    own.stop();
    throw err;
  }
}
