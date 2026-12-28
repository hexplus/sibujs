/**
 * When a `RouterLink` preloads its target (`RouterOptions.preloadStrategy`).
 * What is preloaded, and which links qualify, is the router's business.
 */
import { globalSingleton } from "../utils/globalSingleton";

/** Preload the link's target, if there is anything to load. Resolves whether nothing is left to load. */
type Preload = () => Promise<boolean>;

/** See `preloadOnTrigger`. */
const MAX_VAIN = 3;

// ─── "visible": one observer for every link ─────────────────────────────────

interface Viewport {
  observer: IntersectionObserver;
  /** Weak, as the observer itself is: a link removed without being disposed is not kept. */
  moved: WeakMap<Element, (inView: boolean) => void>;
  size: number;
}

// Shared by duplicate copies of this module, as the router is: `addRoute()` of
// one copy must reach the links of another.
const shared = globalSingleton(Symbol.for("sibujs.router.linkPreload.v1"), () => ({
  viewport: null as Viewport | null,
  /**
   * What to do again for each link in view when the route table changes: the
   * observer has nothing new to say about a link that stays in view. A link that
   * is removed from the document leaves the view, and with it this set.
   */
  inView: new Set<() => void>(),
}));
const { inView } = shared;

function openViewport(): Viewport {
  const moved: Viewport["moved"] = new WeakMap();
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) moved.get(entry.target)?.(entry.isIntersecting);
  });
  return { observer, moved, size: 0 };
}

/** Call `move` each time `link` comes into view or leaves it, until the returned function is called. */
function watchViewport(link: Element, move: (inView: boolean) => void): () => void {
  if (typeof IntersectionObserver === "undefined") return () => {};
  const viewport = (shared.viewport ??= openViewport());
  viewport.moved.set(link, move);
  viewport.size++;
  viewport.observer.observe(link);
  return () => {
    if (!viewport.moved.delete(link)) return;
    viewport.observer.unobserve(link);
    if (--viewport.size === 0) {
      viewport.observer.disconnect();
      if (shared.viewport === viewport) shared.viewport = null;
    }
  };
}

/** Routes were added or replaced: links in view may have something to load now. */
export function routesChanged(): void {
  for (const again of [...inView]) again();
}

/** The reader asked for less data, or has a connection every extra request slows down. */
function savesData(): boolean {
  const connection = (navigator as { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  return connection?.saveData === true || /2g$/.test(connection?.effectiveType ?? "");
}

// ─── "hover": the reader points at the link ─────────────────────────────────

// `pointerdown` for touch, where nothing hovers before the tap; `focus` for the
// keyboard.
const POINTS_AT = ["pointerenter", "focus", "pointerdown"] as const;

/**
 * Preload on each trigger of `strategy`. `preload` decides whether there is
 * anything to load: a target can get another route at any time, so a link that
 * has loaded one is not finished. One preload runs at a time.
 *
 * A change of the routes makes a link in view preload again. A loader can be what
 * changes them, so when that has left something to load `MAX_VAIN` times in a row
 * (it fails, say), only the reader makes the link try again.
 *
 * Only "visible" gives way to the data saver and to 2g: it loads every link the
 * reader scrolls past. "hover" loads the one link the reader is pointing at,
 * which on a touch screen is the one being tapped: the same request, earlier.
 *
 * @returns Stops: removes the listeners, or the link from the observer.
 */
export function preloadOnTrigger(link: Element, strategy: "hover" | "visible", preload: Preload): () => void {
  let busy = false;
  let missed = false;
  let vain = 0;
  const trigger = (): void => {
    if (busy) return;
    busy = true;
    const settle = (complete: boolean): void => {
      busy = false;
      vain = complete ? 0 : vain + 1;
      if (missed) look();
    };
    preload().then(settle, () => settle(false));
  };

  if (strategy === "hover") {
    for (const type of POINTS_AT) link.addEventListener(type, trigger);
    return () => {
      for (const type of POINTS_AT) link.removeEventListener(type, trigger);
    };
  }

  // The link came into view, or the routes changed while it is. The preload
  // under way may have started with older routes: looked at again after it.
  const look = (): void => {
    missed = busy;
    if (!busy && vain < MAX_VAIN && inView.has(look) && !savesData()) trigger();
  };
  const unwatch = watchViewport(link, (visible) => {
    if (!visible) inView.delete(look);
    else {
      vain = 0;
      inView.add(look);
      look();
    }
  });
  return () => {
    inView.delete(look);
    unwatch();
  };
}
