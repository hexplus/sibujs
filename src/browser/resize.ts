import { effect } from "../core/signals/effect";
import { signal } from "../core/signals/signal";
import { batch } from "../reactivity/batch";

type ElementTarget = (() => HTMLElement | null) | { current: HTMLElement | null };
function resolveTarget(target: ElementTarget): () => HTMLElement | null {
  return typeof target === "function" ? target : () => target.current;
}

/**
 * resize tracks the dimensions of a target element reactively.
 * Uses the ResizeObserver API to monitor size changes.
 *
 * While the target is `null`, `width` and `height` are `0`.
 *
 * @param target Reactive getter or ref returning the HTMLElement to observe (or null)
 * @returns Object with reactive width/height getters and a dispose function
 */
export function resize(target: ElementTarget): {
  width: () => number;
  height: () => number;
  dispose: () => void;
} {
  const [width, setWidth] = signal(0);
  const [height, setHeight] = signal(0);
  let observer: ResizeObserver | null = null;
  let disposed = false;

  if (typeof window === "undefined" || typeof ResizeObserver === "undefined") {
    return { width, height, dispose: () => {} };
  }

  const getter = resolveTarget(target);
  const cleanup = effect(() => {
    const el = getter();
    // The target getter itself may have disposed this.
    if (disposed) return;
    if (observer) {
      observer.disconnect();
      observer = null;
    }

    if (!el) {
      // Nothing is measured: back to the initial 0 × 0. Returning with the
      // values as they were kept reporting the last element's size for as
      // long as the target stayed null.
      batch(() => {
        setWidth(0);
        setHeight(0);
      });
      return;
    }

    observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) {
        batch(() => {
          setWidth(entry.contentRect.width);
          setHeight(entry.contentRect.height);
        });
      }
    });

    observer.observe(el);
  });

  function dispose() {
    disposed = true;
    cleanup();
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  }

  return { width, height, dispose };
}
