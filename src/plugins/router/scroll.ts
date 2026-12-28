/** Scroll positions: where they are kept, and who has moved the page, the reader or the browser. */
import { globalSingleton } from "../../utils/globalSingleton";
import type { PauseGate } from "./gate";
import { RESTORES_MARK, scrollKeyOf } from "./historyEntry";
import type { RouteContext, ScrollPosition } from "./types";

/** What `scrollBehavior` is called with (see `SibuRouter.scrollRequest`). */
export interface ScrollRequest {
  to: RouteContext;
  from: RouteContext;
  savedPosition: ScrollPosition | null;
}

/** A committed navigation's scroll (see `SibuRouter.settleScroll`). */
export interface PendingScroll extends ScrollRequest {
  /** A frame is on its way to settle this scroll with an inner page still loading. */
  framed: boolean;
  /**
   * Set once the hook has been called for a layout whose inner page is still to
   * come: tells whether the page was scrolled since, which ends the pending
   * scroll at any time before the second position is applied. For the page the
   * document was opened with, whether it was scrolled at all.
   */
  reader: ReaderWatch | null;
  /** What the hook returned, waiting for the next frame; `null` until it is called. */
  position: ScrollPosition | null;
  /** Goes to `savedPosition` in place of the browser, which could not (see `handleScrollBehavior`): no question for the hook. */
  resumes: boolean;
  /** An outlet has shown the page. One with `reader` set waits for that: there may be no outlet yet, or no route. */
  arrived: boolean;
}

/** An outlet whose pass has not reached its outcome yet (see `SibuRouter.outletBusy`). */
export interface BusyOutlet {
  gate: PauseGate;
  /** The page of an earlier pass (or its error view), still on screen. */
  page: Element | null;
  /** Where the window was scrolled to when the first pass left `page`, and where the top of `page` was in it. */
  y: number;
  top: number;
  /** What is on screen in its place is the page the committed navigation leaves. */
  replaces: boolean;
}

/** How far the document can be scrolled now. */
function scrollRange(): ScrollPosition {
  const root = document.scrollingElement ?? document.documentElement;
  return { x: root.scrollWidth - root.clientWidth, y: root.scrollHeight - root.clientHeight };
}

/**
 * Whether only a part of the page that is still loading can take the reader
 * where `pending` leads: the element of the hash is not there yet, or the
 * document is too short for the saved position.
 */
export function needsInnerPage({ to: { hash }, savedPosition: saved }: PendingScroll): boolean {
  if (typeof document === "undefined") return false;
  if (saved) {
    const range = scrollRange();
    // A pixel of tolerance: positions can be fractional, these sizes are rounded.
    return saved.y > range.y + 1 || Math.abs(saved.x) > range.x + 1;
  }
  return hash !== "" && !/^top$/i.test(hash) && hashTarget(hash) === null; // `#top` is the top of any page
}

/** What a browser takes a reader to: an element with the id, or an `<a>` with the name, as written or decoded. */
function hashTarget(hash: string): Element | null {
  const find = (id: string) => document.getElementById(id) ?? document.anchors?.namedItem(id) ?? null;
  try {
    return find(hash) ?? find(decodeURIComponent(hash));
  } catch {
    return null;
  }
}

/** Whether the window is where the browser goes for the hash in the address. */
export function isAtHash(): boolean {
  const target = hashTarget(location.hash.slice(1));
  if (!target) return false;
  const px = (value: string) => Number.parseFloat(value) || 0;
  const gap =
    px(getComputedStyle(target).scrollMarginTop) + px(getComputedStyle(document.documentElement).scrollPaddingTop);
  return isAt({ x: window.scrollX, y: Math.max(0, target.getBoundingClientRect().top + window.scrollY - gap) });
}

/** Whether a router has started on the page this document was opened with. */
export const openedDocument = globalSingleton(Symbol.for("sibujs.router.opened.v1"), () => ({ done: false }));

/**
 * Whether this document was opened by a reload or by Back / Forward from another
 * one: the browser then takes the reader to where they were, not to the hash. It
 * gives that up when anything else scrolls.
 */
export function browserRestoresDocument(): boolean {
  const [entry] = (globalThis.performance?.getEntriesByType?.("navigation") ?? []) as PerformanceNavigationTiming[];
  return entry?.type === "reload" || entry?.type === "back_forward";
}

/** Whether the window is at `position`, or as close as the document allows. A pixel of tolerance, for fractions. */
function isAt({ x, y }: ScrollPosition): boolean {
  const range = scrollRange();
  return (
    Math.abs(window.scrollY - Math.min(y, range.y)) <= 1 &&
    Math.abs(Math.abs(window.scrollX) - Math.min(Math.abs(x), range.x)) <= 1
  );
}

/** What a reader scrolls with. */
const SCROLL_INPUTS = ["wheel", "keydown", "pointerdown", "mousedown", "touchstart"];

/** See `watchMisplacing`. */
interface MisplacedWatch {
  misplaced(): boolean;
  stop(): void;
}

/**
 * Tells whether the browser restored the wrong position. Firefox does at times,
 * when it comes back to a document that had several history entries: the entry
 * `key` gets the position of another one instead of `target`. And after a reload it
 * may restore the position, and then go to the hash in the address. Only that
 * counts, and only until the reader does anything. The top does not: an application
 * that starts there with a `scrollTo(0, 0)` of its own looks the same.
 */
export function watchMisplacing(key: string, target: ScrollPosition): MisplacedWatch {
  let over = false;
  const others = [...readScrollPositions()].flatMap(([other, at]) => (other !== key && (at?.x || at?.y) ? [at] : []));
  const stop = (): void => {
    over = true;
    for (const type of SCROLL_INPUTS) window.removeEventListener(type, stop, true);
  };
  for (const type of SCROLL_INPUTS) window.addEventListener(type, stop, { capture: true, passive: true });
  return { misplaced: () => !over && !isAt(target) && (others.some(isAt) || isAtHash()), stop };
}

/**
 * Isolated: this may run on a frame callback, outside the navigation promise
 * entirely, so an exception here has no catcher at all; it would surface as an
 * uncaught async error.
 */
export function scrollWindow({ x, y }: ScrollPosition): void {
  try {
    window.scrollTo(x, y);
  } catch (error) {
    if (typeof console !== "undefined") console.error("[router] scroll failed:", error);
  }
}

export type ScrollPositions = Map<string, ScrollPosition | null>;

const SCROLL_STORAGE_KEY = "sibujs.router.scroll";

/** More than the entries a browser keeps for a tab. */
const MAX_STORED_POSITIONS = 100;

/**
 * The scroll positions documents of this tab have left behind. An entry outlives
 * the document that wrote it, and the browser does not restore its position (see
 * `SibuRouter.manageRestoration`), so a reload must not lose it. Without storage
 * (blocked, or full) the positions last as long as the document.
 */
export function readScrollPositions(): ScrollPositions {
  const positions: ScrollPositions = new Map();
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(SCROLL_STORAGE_KEY) ?? "[]");
    for (const [key, x, y] of stored as [unknown, unknown, unknown][]) {
      if (typeof key === "string" && Number.isFinite(x) && Number.isFinite(y)) {
        positions.set(key, { x: x as number, y: y as number });
      }
    }
  } catch {
    // Not there, or not ours.
  }
  return positions;
}

/** Adds to what is stored: a frame of the same origin shares the storage. */
export function storeScrollPositions(positions: ScrollPositions): void {
  try {
    const all = readScrollPositions();
    for (const [key, position] of positions) {
      all.delete(key); // the latest ones last
      all.set(key, position);
    }
    const kept = [...all].flatMap(([key, at]) => (at ? [[key, at.x, at.y]] : [])).slice(-MAX_STORED_POSITIONS);
    sessionStorage.setItem(SCROLL_STORAGE_KEY, JSON.stringify(kept));
  } catch {
    // See above.
  }
}

/**
 * The entries of a destroyed router, where the browser is still switched off (it can
 * only be switched on again on the one it is at). When the reader comes to one, and no
 * router has taken over, it gets its position, and is the browser's from then on.
 */
export const abandonedEntries = globalSingleton(Symbol.for("sibujs.router.abandoned.v1"), () => ({
  /**
   * A router has restored positions in this document. Where there is none, the browser
   * is switched on again since then: if it is not, that was the application.
   */
  begun: false,
  onMove: (): void => {
    const key = scrollKeyOf(history.state);
    if (history.scrollRestoration !== "manual" || !key?.endsWith(RESTORES_MARK)) return;
    history.scrollRestoration = "auto";
    const position = readScrollPositions().get(key);
    if (position) scrollWindow(position);
  },
}));

/** An element whose top edge is in view, and where that edge is in the window. */
interface Landmark {
  element: Element;
  top: number;
}

/** Whether an element stays in its place in the window when the page is scrolled. */
function isPinned(element: Element): boolean {
  for (let el: Element | null = element; el; el = el.parentElement) {
    if (/fixed|sticky/.test(getComputedStyle(el).position)) return true;
  }
  return false;
}

/**
 * Something in view to tell a scroll by. An element that starts above the window
 * will not do: content that goes in above the window may go into that element.
 * Nor will a pinned one, which never moves: what is behind it does.
 */
function findLandmark(): Landmark | null {
  if (typeof document.elementsFromPoint !== "function") return null;
  for (const part of [0.5, 0.3, 0.7, 0.1, 0.9]) {
    for (const element of document.elementsFromPoint(window.innerWidth / 2, window.innerHeight * part)) {
      const { top } = element.getBoundingClientRect();
      if (top >= 0 && !isPinned(element)) return { element, top };
    }
  }
  return null;
}

/**
 * Whether `landmark` is where it was in the window, so that a new scroll
 * position is the browser's doing: it moves the page along when content goes in
 * above what the reader is looking at (scroll anchoring).
 */
function staysInView({ element, top }: Landmark): boolean {
  return element.isConnected && Math.abs(element.getBoundingClientRect().top - top) <= 1;
}

export interface ReaderWatch {
  /** Whether the page was scrolled away. Up to date before the `scroll` event is delivered. */
  moved(): boolean;
  stop(): void;
}

/**
 * Call `onMove` when the page is scrolled away from `target`, where the router
 * has just sent it, by the reader or by the application. Coming closer is not
 * their doing, or does no harm: a smooth scroll on its way, the browser restoring
 * the same position, a page that was too short for it growing. Neither is the
 * browser keeping what is in view in place.
 */
export function watchReader(target: ScrollPosition, onMove: () => void): ReaderWatch {
  const distance = () => Math.abs(window.scrollX - target.x) + Math.abs(window.scrollY - target.y);
  let rest = distance();
  let landmark = findLandmark();
  const moved = (): boolean => {
    const now = distance();
    if (now === rest) return false;
    // A pixel of tolerance, for fractional positions.
    if (now > rest + 1) {
      if (!landmark || !staysInView(landmark)) return true;
    } else if (now > rest) return false;
    rest = now;
    landmark = findLandmark();
    return false;
  };
  const onScroll = (): void => {
    if (moved()) onMove();
  };
  window.addEventListener("scroll", onScroll, { passive: true });
  return { moved, stop: () => window.removeEventListener("scroll", onScroll) };
}

/**
 * Tells whether the reader has scrolled a page while the browser restores it to
 * `target`, which it does in its own time, and only as far as the document goes.
 * Any other movement is the reader's, and stays that, unless it is the browser's
 * mistake (see `watchMisplacing`).
 */
export function watchRestoring(target: ScrollPosition | null, watch: MisplacedWatch | null): ReaderWatch {
  let at: ScrollPosition = { x: window.scrollX, y: window.scrollY };
  let left = false;
  const moved = (): boolean => {
    const { scrollX: x, scrollY: y } = window;
    if (left || (x === at.x && y === at.y)) return left;
    left = target === null || !(isAt(target) || watch?.misplaced());
    at = { x, y };
    return left;
  };
  window.addEventListener("scroll", moved, { passive: true });
  return { moved, stop: () => window.removeEventListener("scroll", moved) };
}
