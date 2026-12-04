import { registerDisposer, replaceChildrenSafely, withDisposerRollback } from "../core/rendering/dispose";
import { reactiveBinding, untracked } from "../reactivity/track";

// ============================================================================
// COMPONENT PATTERNS
// ============================================================================
//
// Note: `composable()` was removed in 1.4.0 — it was an identity wrapper
// (`return setup`) that added nothing over calling the setup function
// directly. Plain functions are already composables in SibuJS.

/**
 * RenderProp implements the render-prop pattern.
 *
 * `data` is a reactive getter: whenever the value it returns changes, `render`
 * runs again with the new value, and the previous output is disposed and
 * replaced. Signals read inside `render` itself are not tracked, so only
 * `data` decides when the output is rebuilt. The output is placed in a
 * `display: contents` wrapper, which is what this function returns; disposing
 * the wrapper stops the updates and disposes the current output.
 */
export function RenderProp<T>(props: { data: () => T; render: (data: T) => HTMLElement }): HTMLElement {
  const container = document.createElement("div");
  container.style.display = "contents";
  // Sentinel, so the first run always renders whatever `data()` returns.
  const NONE = {};
  let shown: unknown = NONE;

  const untrack = reactiveBinding(
    () => {
      const value = props.data();
      // A getter that recomputes to the same value keeps the current output
      // and its DOM state.
      if (shown !== NONE && Object.is(value, shown)) return;
      // Untracked, so a signal `render` reads belongs to the output, not to this
      // binding; and a transaction, so a render that throws releases what it
      // registered while the current output stays.
      const el = untracked(() => withDisposerRollback(() => props.render(value)));
      shown = value;
      replaceChildrenSafely(container, el);
    },
    container,
    true,
  );
  registerDisposer(container, untrack);

  return container;
}

/**
 * withBoundary creates an isolated component boundary for debugging.
 * Wraps component output in a named container with error isolation.
 */
export function withBoundary(
  name: string,
  component: (props?: unknown) => HTMLElement,
): (props?: unknown) => HTMLElement {
  return (props?: unknown) => {
    const wrapper = document.createElement("div");
    wrapper.setAttribute("data-sibu-boundary", name);

    try {
      // A transaction: a component that throws gives back what it registered.
      // The fallback replaces it, so nothing could dispose it later.
      withDisposerRollback(() => wrapper.appendChild(component(props)));
    } catch (error) {
      const errorEl = document.createElement("div");
      errorEl.setAttribute("data-sibu-boundary-error", name);
      errorEl.style.cssText = "color: red; border: 1px solid red; padding: 8px; margin: 4px;";
      errorEl.textContent = `[${name}] ${error instanceof Error ? error.message : String(error)}`;
      wrapper.appendChild(errorEl);
    }

    return wrapper;
  };
}

/**
 * Slot pattern — provides named slots for component composition.
 */
export function createSlots(slots: Record<string, () => HTMLElement | HTMLElement[] | null>): {
  renderSlot: (name: string, fallback?: () => HTMLElement) => HTMLElement | null;
  hasSlot: (name: string) => boolean;
} {
  return {
    renderSlot(name: string, fallback?: () => HTMLElement): HTMLElement | null {
      // Own keys only: a bare `slots[name]` for name="toString"/"constructor"
      // would resolve to an Object.prototype member and be invoked as a slot,
      // returning a wrong-typed value and bypassing the fallback.
      const slotFn = Object.hasOwn(slots, name) ? slots[name] : undefined;
      if (slotFn) {
        const result = slotFn();
        if (Array.isArray(result)) {
          const fragment = document.createElement("div");
          fragment.style.display = "contents";
          for (const el of result) fragment.appendChild(el);
          return fragment;
        }
        return result;
      }
      return fallback ? fallback() : null;
    },
    hasSlot(name: string): boolean {
      // `in` walks the prototype chain (hasSlot("toString") would be true);
      // only count slots that were actually provided.
      return Object.hasOwn(slots, name);
    },
  };
}
