/**
 * When a `RouterLink` preloads its target (`RouterOptions.preloadStrategy`).
 * What is preloaded, and which links qualify, is the router's business.
 */

/** Preload the link's target; resolves `true` once there is nothing left to load. */
type Preload = () => Promise<boolean>;

// ─── "visible": one observer for every link ─────────────────────────────────

interface Viewport {
  observer: IntersectionObserver;
  /** Weak, as the observer itself is: a link removed without being disposed is not kept. */
  entered: WeakMap<Element, () => void>;
  size: number;
}

let viewport: Viewport | null = null;

function openViewport(): Viewport {
  const entered: Viewport["entered"] = new WeakMap();
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) if (entry.isIntersecting) entered.get(entry.target)?.();
  });
  return { observer, entered, size: 0 };
}

/** Call `enter` each time `link` comes into view, until the returned function is called. */
function onEnterViewport(link: Element, enter: () => void): () => void {
  if (typeof IntersectionObserver === "undefined") return () => {};
  const shared = (viewport ??= openViewport());
  shared.entered.set(link, enter);
  shared.size++;
  shared.observer.observe(link);
  return () => {
    if (!shared.entered.delete(link)) return;
    shared.observer.unobserve(link);
    if (--shared.size === 0) {
      shared.observer.disconnect();
      if (viewport === shared) viewport = null;
    }
  };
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
 * Preload on each trigger of `strategy` until a preload succeeds; one that
 * fails is tried again on the next trigger.
 *
 * Only "visible" gives way to the data saver and to 2g: it loads every link the
 * reader scrolls past. "hover" loads the one link the reader is pointing at,
 * which on a touch screen is the one being tapped: the same request, earlier.
 *
 * @returns Stops: removes the listeners, or the link from the observer.
 */
export function preloadOnTrigger(link: Element, strategy: "hover" | "visible", preload: Preload): () => void {
  let busy = false;
  let stop = (): void => {};
  const trigger = (): void => {
    if (busy) return;
    busy = true;
    const settle = (loaded: boolean): void => {
      busy = false;
      if (loaded) stop();
    };
    preload().then(settle, () => settle(false));
  };

  if (strategy === "visible") {
    stop = onEnterViewport(link, () => {
      if (!savesData()) trigger();
    });
  } else {
    for (const type of POINTS_AT) link.addEventListener(type, trigger);
    stop = () => {
      for (const type of POINTS_AT) link.removeEventListener(type, trigger);
    };
  }
  return () => stop();
}
