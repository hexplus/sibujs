import { dispose, registerDisposer } from "../core/rendering/dispose";
import { derived } from "../core/signals/derived";
import { signal } from "../core/signals/signal";
import { domBinding } from "../reactivity/domBinding";

// ============================================================================
// VIRTUAL SCROLLING
// ============================================================================

export interface VirtualListProps<T> {
  items: () => T[];
  itemHeight: number;
  containerHeight: number;
  overscan?: number;
  renderItem: (item: T, index: number) => HTMLElement;
  class?: string;
}

/**
 * VirtualList renders only visible items for efficient large-list rendering.
 *
 * Scope — it virtualizes ONE axis:
 *   - vertical only, inside a container of fixed `containerHeight`;
 *   - every item has the same fixed `itemHeight`;
 *   - when a scroll changes the first row of the window, or `items()` (or a
 *     getter-backed `itemHeight`) changes, the visible window is disposed and
 *     re-rendered through `renderItem` (no keyed reuse of item nodes); a scroll
 *     within the same row renders nothing;
 *   - no horizontal virtualization, frozen rows/columns or sticky headers.
 *
 * Two-axis content (spreadsheets, large grids with frozen headers) needs its
 * own windowing, typically a keyed `each()` over the visible row indices with a
 * nested keyed `each()` over the visible column indices.
 */
export function VirtualList<T>(props: VirtualListProps<T>): HTMLElement {
  const overscan = props.overscan ?? 3;
  const [scrollTop, setScrollTop] = signal(0);

  const container = document.createElement("div");
  container.style.overflow = "auto";
  container.style.height = `${props.containerHeight}px`;
  container.style.position = "relative";
  if (props.class) container.className = props.class;

  const spacer = document.createElement("div");
  spacer.style.position = "relative";

  const content = document.createElement("div");
  content.style.position = "absolute";
  content.style.left = "0";
  content.style.right = "0";

  spacer.appendChild(content);
  container.appendChild(spacer);

  const onScroll = () => setScrollTop(container.scrollTop);
  container.addEventListener("scroll", onScroll);
  registerDisposer(container, () => container.removeEventListener("scroll", onScroll));

  // The window's first index, derived from the scroll offset AND the item
  // height, so it follows a reactive `itemHeight` as well as scrolling. A
  // scroll that stays within the same row derives the same index, which wakes
  // nobody, so the window is only rebuilt when the rows it shows change.
  const startIndex = derived(() => Math.max(0, Math.floor(scrollTop() / props.itemHeight) - overscan));
  // A reactive `itemHeight` would otherwise keep the derived subscribed.
  registerDisposer(container, startIndex.dispose);

  const update = () => {
    const items = props.items();
    const totalHeight = items.length * props.itemHeight;
    spacer.style.height = `${totalHeight}px`;

    const first = startIndex();
    const visibleCount = Math.ceil(props.containerHeight / props.itemHeight) + 2 * overscan;
    const endIndex = Math.min(items.length, first + visibleCount);

    content.style.top = `${first * props.itemHeight}px`;

    // Clear and re-render visible items. Dispose the previous item nodes first —
    // `renderItem` may register reactive bindings/effects on them, and a bare
    // `innerHTML = ""` would detach them without running those disposers,
    // leaking a subscription per item on every scroll tick.
    while (content.firstChild) {
      dispose(content.firstChild);
      content.removeChild(content.firstChild);
    }
    for (let i = first; i < endIndex; i++) {
      const itemEl = props.renderItem(items[i], i);
      itemEl.style.height = `${props.itemHeight}px`;
      itemEl.style.boxSizing = "border-box";
      content.appendChild(itemEl);
    }
  };

  // Tie the render binding to the container's lifetime; disposing the container
  // (e.g. when its parent unmounts) stops the items()/scrollTop() subscription
  // instead of leaking the binding and the whole subtree. Owning it by the
  // container lets an enclosing ErrorBoundary claim a later `renderItem` throw.
  //
  // The first run happens here. If it throws (`renderItem()`, a props getter),
  // the container is never returned, so nobody else could dispose it: release
  // what it already holds (the derived's subscription, the listener, any rows
  // rendered before the throw) and rethrow.
  try {
    registerDisposer(container, domBinding(update, container));
  } catch (err) {
    dispose(container);
    throw err;
  }

  return container;
}
