/** The second layer of `SibuRouter`: the history of the browser. */

import { notifyNavigation } from "../../browser/urlWrites";
import { untracked } from "../../reactivity/track";
import { acquireScrollRestorationMode, type ResourceLease } from "../../utils/documentResources";
import {
  type BrowserEntry,
  FULL_HISTORY,
  navigationApi,
  RESTORES_MARK,
  SCROLL_ENTRY_STATE_KEY,
  scrollKeyOf,
} from "./historyEntry";
import { NavigationController } from "./navigation";
import { RouterLocation } from "./routerLocation";
import {
  abandonedEntries,
  type BusyOutlet,
  isAtHash,
  type PendingScroll,
  type ReaderWatch,
  readScrollPositions,
  type ScrollPositions,
  scrollWindow,
} from "./scroll";
import type { RouteContext, ScrollPosition } from "./types";
import { samePath } from "./urls";
import { NOOP } from "./utils";

/** How long, in ms, a navigation waits for the browser to be back on the route's entry (see `whenReturned()`). */
const RETURN_PERIOD = 1000;
/** How long, in ms, a way back that the browser may have forgotten can still arrive (see `returnToEntry()`). */
const RETURN_GRACE = 200;

/**
 * The browser's history: which entry the route is on, the way back from a refused one, and the
 * position each entry was left at.
 */
export abstract class RouterHistory extends RouterLocation {
  /** Navigates to the address that the browser has moved to. */
  protected abstract handleLocationChange(
    skipHistory?: boolean,
    initialResolution?: boolean,
    savedPosition?: ScrollPosition | null,
  ): Promise<unknown>;
  protected abstract settleScroll(inFrame?: boolean): void;
  protected abstract endScroll(): void;

  protected navigator = new NavigationController();

  // Event listeners cleanup
  protected cleanup: Array<() => void> = [];

  // `scrollBehavior`'s `savedPosition`: each history entry the router writes
  // (or lands on) carries a key in its `history.state`, and the scroll position
  // of an entry is recorded under its key when the user leaves it. A
  // back/forward navigation hands the destination's position to the hook.
  // Kept for the life of the router, so a reload starts without positions.
  protected scrollEntryKey: string | null = null;
  // Three entries that are mostly the same one. `scrollEntryKey` is the browser's:
  // on Back / Forward it moves before the guards answer. `routeEntryKey` is the
  // current route's, since its commit. `shownEntryKey` is the one of the page on
  // screen, the reader's: it follows once the route's page has arrived (read it
  // through `entryOnScreen()`), and is `null` for a page whose entry was given to
  // another one (`replace`).
  protected routeEntryKey: string | null = null;
  /** Navigation API only: the application pushed an entry since, and `scrollEntryKey` is of the one before it. */
  protected pushedOver = false;
  /**
   * Navigation API only: what the route's entry was before one with another hash took
   * its place, until the next change. If a `popstate` follows it was a link or
   * `location.replace()`, whose guards have not answered.
   */
  protected replaced: { home: BrowserEntry | null; route: string | null; shown: string | null } | null = null;
  /** The address `scrollEntryKey` was given to. */
  private keyedHref = "";
  /** Without the Navigation API: where an entry without a key was found last (see `adoptEntry`). */
  private adoptedAt = "";
  /** `location.hash` as last seen. In hash mode, another one means that a `hashchange` is on its way. */
  protected seenHash = "";
  /** `history.length` then. */
  private seenLength = 0;
  /** There may be entries ahead: a push takes the place of those, and need not make the history longer. */
  private wentBack = false;
  /**
   * Hash mode: the browser is on an entry with another hash, of which it has said
   * nothing (yet). What the window shows is of that one, not of the route's entry.
   */
  protected strayed = false;
  protected shownEntryKey: string | null = null;
  /** The browser would restore scroll positions, and the router does it in its place. */
  protected restoresScroll = false;
  /** Held while the browser is kept from restoring scroll positions by itself. */
  private restorationLease: ResourceLease<ScrollRestoration> | null = null;
  /**
   * By entry key, those recorded by this router (see `savedPosition` for others).
   * `null`: the entry was given to another page.
   */
  protected readonly scrollPositions: ScrollPositions = new Map();
  private scrollKeySeq = 0;
  /** Unique for this router: other documents and frames share the stored positions. */
  private readonly scrollKeyPrefix = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  // The scroll of the committed navigation, from its commit until it is applied
  // or dropped, and the outlets that have not shown that navigation's page yet,
  // by their anchors (tracked only with a `scrollBehavior`).
  protected pendingScroll: PendingScroll | null = null;
  protected readonly busyOutlets = new Map<Node, BusyOutlet>();
  /** The route has changed, and what follows it is being told: the outgoing page is still on screen. */
  protected committing = false;
  /**
   * The page this document was opened with, for its first router, until that commits
   * anything or leaves the entry. If the browser restores it, with a `reader` and the
   * `position` it was left at (read before anything is recorded for a page that is
   * still short).
   */
  protected openedWith: { path: string; position: ScrollPosition | null; reader: ReaderWatch | null } | null = null;
  /** Undoes a wrong restoration of the document, once the browser is done with it (see `watchMisplacing`). */
  protected correctRestored: () => void = NOOP;
  /**
   * The browser followed a link to a fragment, and guards decide about it: the
   * window is where the link leads, not where the reader left the page.
   */
  private jumped = false;
  /** The browser's entry took the place of the current route's (`location.replace()`): there is none to return to. */
  private homeReplaced = false;
  /** Navigation API only: how the browser came to the entry it is on, until the router has looked at that. */
  protected entryChange: string | null = null;
  /** The document is loading, and the browser restores its position if there is one (see `manageRestoration`). */
  protected browserRestoring = false;
  /** The router is writing an entry: what the browser tells about it is no news. */
  protected writing = false;
  /** Navigation API only: the entry to return to, the one left last, and the one being returned to. */
  private homeKey: string | null = null;
  protected leftKey: string | null = null;
  /** The browser has moved to another hash, and its `hashchange`, which comes later, has not told yet. */
  protected leaving = false;
  protected returningTo: string | null = null;
  /** Settles once the browser is back on that entry, or will not be. */
  private returned: Promise<void> | null = null;
  private endReturn: () => void = NOOP;
  /** What the browser gave for the last way back, and whether the route has had its entry since. */
  private lastReturn: Promise<unknown> | null = null;
  private lastReturnOver = false;

  /**
   * Keep the browser from restoring scroll positions on Back / Forward: it does
   * that at once, to the page still on screen, and the router does it to the page
   * the position is for. The mode belongs to each history entry, and a pushed one
   * takes it from the entry before.
   *
   * Not before the document has loaded, which is when a browser restores the
   * position of a reload, and not across documents: the entry that is current
   * when the page is left gets its mode back, for the next reload. The others
   * cannot, so a later document that starts on one finds it switched off, and
   * tells by the key (`RESTORES_MARK`) that it was the router. An application that
   * switched it off itself is left alone.
   */
  protected manageRestoration(): void {
    const h = history;
    if (!("scrollRestoration" in h)) return;
    window.removeEventListener("popstate", abandonedEntries.onMove);
    const ours = !abandonedEntries.begun && scrollKeyOf(h.state)?.endsWith(RESTORES_MARK);
    if (!ours && h.scrollRestoration === "manual") return;
    abandonedEntries.begun = true;
    this.restoresScroll = true;
    this.browserRestoring = true;
    h.scrollRestoration = "auto";
    // In a task of its own: at `pageshow` (right after `load`, and when the document
    // is back from the cache) a browser may still have a reload to restore. And the
    // caller may switch restoration off itself after creating the router.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hold = () => {
      // Where the browser is by now: its `scroll` event comes later, maybe after the
      // application has scrolled away again.
      (this.openedWith ?? this.pendingScroll)?.reader?.moved();
      clearTimeout(timer);
      timer = setTimeout(() => {
        this.holdRestoration();
        this.browserRestoring = false;
        if (this.restoresScroll) this.correctRestored();
        if (this.pendingScroll?.resumes) {
          if (this.restoresScroll) this.settleScroll();
          else this.endScroll();
        }
      });
    };
    const release = () => {
      clearTimeout(timer);
      this.releaseRestoration();
    };
    if (document.readyState === "complete") hold();
    window.addEventListener("pageshow", hold);
    window.addEventListener("pagehide", release);
    this.cleanup.push(() => {
      window.removeEventListener("pageshow", hold);
      window.removeEventListener("pagehide", release);
      release();
      window.addEventListener("popstate", abandonedEntries.onMove);
    });
  }

  /**
   * Switch the browser off on the entry it is on, which may be older than the
   * lease. An entry without the router's key (its state is `null`, say) stays the
   * browser's: the router has no position for it, and could not tell later who
   * switched it off.
   */
  private holdRestoration(): void {
    if (!this.restoresScroll || this.destroyed) return;
    const key = scrollKeyOf(history.state);
    if (this.restorationLease === null && history.scrollRestoration === "manual") {
      // Still on the entry it was switched on for: the application did not want it.
      // One without a key tells only before the router has held any.
      if (key === null ? this.browserRestoring : key === this.scrollEntryKey) {
        this.restoresScroll = false;
        return;
      }
      // Moved to an entry that was switched off earlier. The lease gives back what
      // it finds.
      history.scrollRestoration = "auto";
    }
    const mode = key === null ? "auto" : "manual";
    if (this.restorationLease) this.restorationLease.set(mode);
    else if (mode === "manual") this.restorationLease = acquireScrollRestorationMode(mode);
  }

  /**
   * Whether the browser restores the position of the page at `path`, the first
   * one: not if a redirect led elsewhere, or the application keeps it from that.
   * The router itself may have switched it off by now, once it was done.
   */
  protected browserRestores(path: string): boolean {
    if (!this.openedWith?.reader || !samePath(this.openedWith.path, path)) return false;
    return this.restorationLease !== null || history.scrollRestoration !== "manual";
  }

  private releaseRestoration(): void {
    this.restorationLease?.release();
    this.restorationLease = null;
  }

  /** The browser moved to another history entry by itself: navigate to it. */
  protected followBrowser(): void {
    this.holdRestoration();
    const returning = this.returningTo;
    this.stopReturning();
    if (returning !== null && navigationApi()?.currentEntry?.key === returning) {
      // Back on the current route's entry (see `returnToEntry`): nothing to
      // navigate, and the position of the refused entry is not this one's.
      this.undoJump();
      this.enterHistoryEntry(false);
      this.acceptEntry();
      return;
    }
    // Moved again before the guards answered: the entry to return to stays.
    if (!this.away) {
      this.homeReplaced = this.entryChange === "replace";
      this.homeKey = this.homeReplaced ? null : this.leftKey;
    } else if (this.entryChange !== "replace") {
      // The browser is not on the entry that was replaced any more.
      this.homeReplaced = false;
    }
    this.away = true;
    const position = this.enterHistoryEntry(true);
    this.leaveOpened();
    void this.handleLocationChange(true, false, position);
  }

  /** The entry this document was opened on is not the browser's any more, or not of interest. */
  protected leaveOpened(): void {
    this.openedWith?.reader?.stop();
    this.openedWith = null;
  }

  /** The browser's entry is the current route's. */
  protected acceptEntry(): void {
    this.away = false;
    this.leaving = false;
    this.lastReturnOver = true;
    this.jumped = false;
    this.stopReturning();
    this.home = this.browserEntry();
    this.moveRouteEntry();
  }

  protected browserEntry(): BrowserEntry {
    const { history: h, location: loc } = globalThis as { history?: History; location?: Location };
    return { state: h?.state, href: loc?.href, at: this.getCurrentPath() };
  }

  /** What tells the browser's entry from another one later on. */
  private seeEntry(): void {
    const { history: h, location: loc } = globalThis as { history?: History; location?: Location };
    this.seenHash = loc?.hash ?? "";
    const length = h?.length ?? 0;
    // There is nothing ahead of an entry that was pushed.
    if (length > this.seenLength) this.wentBack = false;
    this.seenLength = length;
  }

  /** The current route is on the browser's entry from now on. */
  private moveRouteEntry(): void {
    // Settles which page is on screen, before the route has another entry.
    const shown = this.entryOnScreen();
    this.routeEntryKey = this.scrollEntryKey;
    this.seeEntry();
    // An entry has one page. The one on screen lost this entry to the new route,
    // or is the new route's page already, and gets it back as that.
    if (shown === this.routeEntryKey) this.shownEntryKey = null;
  }

  /**
   * A navigation failed and none is in flight: if the browser had already moved
   * for it, take it back to the entry of the route that stays.
   */
  protected returnToEntry(): void {
    if (!this.away || this.home === null || this.returningTo !== null) return;
    if (this.destroyed || this.navigator.isNavigating) return;
    const nav = navigationApi();
    const key = this.homeKey;
    try {
      if (nav && key !== null && nav.entries().some((entry) => entry.key === key)) {
        this.returningTo = key;
        const returned = new Promise<void>((resolve) => {
          this.endReturn = resolve;
        });
        this.returned = returned;
        const { committed, finished } = nav.traverseTo(key);
        // Another traversal took over, or it was refused: not returning any more.
        committed.catch(() => {
          if (this.returned === returned) this.stopReturning();
        });
        finished.catch(() => {});
        // Firefox forgets a way back when the reader presses Back meanwhile, never says so,
        // and gives the same one out from then on: nothing moves. Unless that is only late.
        if (committed === this.lastReturn) {
          setTimeout(
            () => {
              const keys = nav.entries().map((entry) => entry.key);
              const delta = keys.indexOf(key) - keys.indexOf(nav.currentEntry?.key ?? "");
              if (this.returned === returned && this.returningTo === key && delta !== 0) history.go(delta);
            },
            this.lastReturnOver ? 0 : RETURN_GRACE,
          );
        }
        this.lastReturn = committed;
        this.lastReturnOver = false;
        return;
      }
      this.undoJump();
      // The current viewport is not the refused entry's: nothing to save.
      this.scrollEntryKey = null;
      const route = untracked(() => this.currentRouteGetter());
      const { state, href, at } = this.home;
      // With what the application has added to the address, but not another page's.
      const same = samePath(this.createRouteContext(at).path, route.path);
      this.updateHistory(route, { state, href: same ? href : undefined, replace: this.homeReplaced });
      this.acceptEntry();
      notifyNavigation();
    } catch (error) {
      this.stopReturning();
      console.error("[Router] could not restore the address bar after a refused navigation:", error);
    }
  }

  protected stopReturning(): void {
    this.returningTo = null;
    this.endReturn();
  }

  /**
   * Waits for the browser to be back on the route's entry. What is written before that
   * takes the place of the entry that was refused, and may still be left for the route's:
   * not every browser gives up the way back for it, or tells that it has.
   */
  protected async whenReturned(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, RETURN_PERIOD);
    });
    await Promise.race([this.returned, late]);
    clearTimeout(timer);
  }

  /** The browser went to a fragment that a guard has refused: back to where the reader was. */
  private undoJump(): void {
    const position = this.jumped && this.routeEntryKey !== null ? this.savedPosition(this.routeEntryKey) : null;
    this.jumped = false;
    if (position) scrollWindow(position);
  }

  /** Whether the router records scroll positions per history entry (see `scrollEntryKey`). */
  protected tracksScroll(): boolean {
    return (
      this.options.scrollBehavior != null &&
      this.options.mode !== "memory" &&
      typeof window !== "undefined" &&
      (globalThis as { history?: History }).history != null
    );
  }

  /** A fresh scroll key for a history entry. */
  private nextScrollKey(): string {
    const mark = this.restoresScroll ? RESTORES_MARK : "";
    return `${this.scrollKeyPrefix}.${(++this.scrollKeySeq).toString(36)}${mark}`;
  }

  /**
   * Which part of the current route's page is still on its way: the `"page"`
   * itself, with the outgoing one on screen, or only an `"inner"` page of the
   * layout that is on screen.
   */
  protected missingPart(): "page" | "inner" | null {
    if (this.committing) return "page";
    let missing: "inner" | null = null;
    for (const [anchor, { gate, replaces }] of this.busyOutlets) {
      if (!anchor.isConnected || gate.held()) continue;
      if (replaces) return "page";
      missing = "inner";
    }
    return missing;
  }

  /** The key of the entry whose page is on screen (see `shownEntryKey`). */
  private entryOnScreen(): string | null {
    if (this.missingPart() !== "page") this.shownEntryKey = this.routeEntryKey;
    return this.shownEntryKey;
  }

  /**
   * Record where the reader leaves the page on screen, under its entry's key.
   *
   * Once the route's page is there but its own scroll is not finished, the
   * viewport is not where the reader chose to be, unless they have moved: it has
   * the previous page's position, or the closest one a layout allows before its
   * inner page is there. The entry gets the position it is about to scroll to, or
   * keeps what it had.
   */
  protected saveScrollPosition(): void {
    // Until the guards answer, a fragment the browser went to has the window.
    const key = this.jumped ? this.scrollEntryKey : this.entryOnScreen();
    // Before the first page is there, a position to be restored is still the one.
    if (key === null || this.strayed || this.openedWith?.reader?.moved() === false) return;
    const pending = this.pendingScroll;
    let position: ScrollPosition | null = { x: window.scrollX, y: window.scrollY };
    if (this.missingPart() === "page") position = { x: position.x, y: this.outgoingScroll(position.y) };
    // Asked, not only told: the event of the last scroll may still be on its way.
    else if (pending !== null && !pending.reader?.moved()) position = pending.position;
    if (position === null) return;
    this.scrollPositions.delete(key); // the latest ones last, for `storeScrollPositions()`
    this.scrollPositions.set(key, position);
  }

  /**
   * Keep the position of the page on screen up to date. When the browser moves
   * to another entry it is too late for one thing: the application may have
   * pushed an entry of its own since (`history.pushState()`, `urlState()`), and
   * what the window shows then is where the reader left that one.
   */
  protected recordScroll(): void {
    this.adoptEntry();
    this.saveScrollPosition();
  }

  /**
   * The browser may be on an entry the router did not write, and which it was not
   * told about: it has no key. The page on screen is the same one, so the route is
   * on that entry now, and the one before keeps the position it has.
   *
   * `known`: no `hashchange` is on its way that tells what the entry is.
   */
  protected adoptEntry(known = false): void {
    if (this.scrollEntryKey === null) return;
    // The application wrote another address with a copy of the state, and the
    // browser does not tell: an entry of its own.
    if (!navigationApi() && !this.away && location.href !== this.keyedHref) {
      if (scrollKeyOf(history.state) === this.scrollEntryKey && this.entryPlace() === this.adoptedAt) {
        // Or the one that was adopted last, at another address: see below.
        this.keyedHref = location.href;
        if (this.home !== null) this.home = this.browserEntry();
      } else this.splitEntryKey();
    }
    if (scrollKeyOf(history.state) !== null) return;
    if (!known && this.options.mode === "hash" && location.hash !== this.seenHash) {
      this.strayed = true;
      return;
    }
    // `null` may mean something to the application, and it is on this entry now.
    this.pushedOver = false;
    if (history.state === null) this.scrollEntryKey = null;
    else {
      // The one that was adopted last, again, most likely: an application that writes
      // its state while the reader scrolls must not leave a position behind each time.
      if (!navigationApi() && this.entryPlace() === this.adoptedAt) this.scrollPositions.delete(this.scrollEntryKey);
      this.tagEntry();
      this.adoptedAt = this.entryPlace();
    }
    this.holdRestoration();
    // The route is not on an entry its guards have not answered for.
    if (this.away) return;
    if (this.home !== null) this.home = this.browserEntry();
    this.moveRouteEntry();
  }

  /**
   * Two entries differ in this. A pushed one makes the history longer, unless it
   * took the place of what was ahead or the history is full: by its address then,
   * which may be the same entry's.
   */
  private entryPlace(): string {
    const grows = history.length < FULL_HISTORY && !this.wentBack;
    return `${this.scrollEntryKey} ${grows ? history.length : location.href}`;
  }

  /**
   * The application replaced the state of the entry the router is on, and its key
   * with it: it is the same entry, with the same position. Where the browser does
   * not tell, `adoptEntry()` finds out with the next scroll, and cannot tell it
   * from another entry.
   */
  protected keepEntryKey(): void {
    const key = this.scrollEntryKey;
    if (key === null || this.strayed) return;
    if (scrollKeyOf(history.state) !== null) {
      // Its address may be another one.
      if (!this.away && this.home !== null) this.home = this.browserEntry();
      return;
    }
    if (this.pushedOver) {
      this.adoptEntry();
      return;
    }
    if (this.options.mode === "hash" && location.hash !== this.seenHash) return;
    const next = history.state === null ? null : this.withScrollKey(history.state, key);
    if (next === null) {
      // It cannot carry one now: the browser restores it from here on.
      this.adoptEntry();
      return;
    }
    try {
      history.replaceState(next, "");
      if (!this.away && this.home !== null) this.home = this.browserEntry();
    } catch {
      // See `tagEntry()`.
    }
  }

  /**
   * The application pushed an entry with a copy of the state of the one the router
   * was on, key included. A key is one entry's: this one gets its own.
   */
  protected splitEntryKey(): void {
    const key = this.scrollEntryKey;
    if (key === null || scrollKeyOf(history.state) !== key) return;
    const { [SCROLL_ENTRY_STATE_KEY]: _copied, ...state } = history.state;
    this.writing = true;
    try {
      history.replaceState(state, "");
      // The page on screen, at another query say. Otherwise the route is not on it.
      const { path } = this.createRouteContext(this.getCurrentPath());
      this.adoptEntry(samePath(path, untracked(() => this.currentRouteGetter()).path));
    } catch {
      // See `tagEntry()`.
    } finally {
      this.writing = false;
    }
  }

  /**
   * A link to the hash the reader is at replaced the entry with one that has no
   * state. It is still the entry of the page on screen, where the reader is.
   */
  protected renewEntry(): void {
    this.entryChange = null;
    this.tagEntry();
    this.acceptEntry();
    this.saveScrollPosition();
    setTimeout(() => this.holdRestoration());
  }

  /** The position of the entry `key`, which an earlier document or router may have recorded. */
  protected savedPosition(key: string): ScrollPosition | null {
    const own = this.scrollPositions.get(key);
    return own === undefined ? (readScrollPositions().get(key) ?? null) : own;
  }

  /** Whether the browser is still on the entry it was on when the router last looked. */
  protected isSeenEntry(): boolean {
    const key = scrollKeyOf(globalThis.history?.state);
    return key !== null && key === this.scrollEntryKey && location.hash === this.seenHash;
  }

  /**
   * `y`, the window's scroll position, as it is without the loading view above
   * the outgoing page: that view goes with the wait. Where the browser keeps the
   * content in view in place (scroll anchoring), the view changed `y` by its
   * height, and what the reader sees has not moved.
   */
  private outgoingScroll(y: number): number {
    for (const [anchor, { page, replaces, ...before }] of this.busyOutlets) {
      // Without a view, the page comes right after the anchor.
      if (!replaces || !page?.isConnected || anchor.nextSibling === page) continue;
      return y === before.y ? y : Math.max(0, before.y + before.top - page.getBoundingClientRect().top);
    }
    return y;
  }

  /**
   * `state` carrying the scroll key `key`, or `null` when it cannot carry one:
   * only a plain object (or no state) can, and any other value is written as
   * given, so that entry simply has no saved position.
   */
  private withScrollKey(state: unknown, key: string): Record<string, unknown> | null {
    if (state == null) return { [SCROLL_ENTRY_STATE_KEY]: key };
    if (typeof state !== "object") return null;
    const proto = Object.getPrototypeOf(state);
    if (proto !== Object.prototype && proto !== null) return null;
    return { ...(state as Record<string, unknown>), [SCROLL_ENTRY_STATE_KEY]: key };
  }

  /**
   * The browser moved to another history entry (a back/forward `popstate`, a
   * `hashchange`), or the router starts on one: record the position of the
   * entry being left, adopt the destination's key (tagging an entry that has
   * none), and return the destination's saved position.
   */
  protected enterHistoryEntry(leaving: boolean): ScrollPosition | null {
    if (!this.tracksScroll()) return null;
    // At `popstate` the viewport still shows the entry being left: the browser
    // restores the destination's own scroll state after the event.
    let key = scrollKeyOf(history.state);
    const change = this.entryChange;
    this.entryChange = null;
    // `location.replace("#hash")` in WebKit keeps the state, and so the key. It is
    // another entry, as it is where the state is cleared. Back from an entry that the
    // application pushed looks the same, but for the length of the history (at times),
    // and for the window, which is at the element already.
    const isReplaced = () =>
      change === null
        ? history.length === this.seenLength && (this.options.mode === "hash" || isAtHash())
        : change === "replace";
    if (leaving && key === this.scrollEntryKey && location.hash !== this.seenHash && isReplaced()) key = null;
    this.seeEntry();
    if (leaving && key !== null && key !== this.scrollEntryKey) this.wentBack = true;
    this.pushedOver = false;
    // A link to the fragment the reader is at already: the entry is the same one,
    // and its position is what the link is to change.
    if (leaving && change === "replace" && key !== null && key === this.scrollEntryKey) return null;
    // Coming to the entry the router thought it was on, the browser comes from one
    // it does not know (see `adoptEntry`): the position is of that one. A link to a
    // fragment made a new entry, without a key: some browsers have scrolled to it
    // by now, and the position was saved when they said so.
    if (leaving && (key === null ? change === "traverse" : key !== this.scrollEntryKey)) this.saveScrollPosition();
    this.jumped = leaving && key === null && change !== "traverse" && this.options.mode === "history";
    this.strayed = false;
    if (key !== null) {
      this.scrollEntryKey = key;
      this.keyedHref = location.href;
      return this.savedPosition(key);
    }
    // An entry the router did not write (the first page, a fragment link, a
    // third-party `pushState`): give it a key from now on, and switch the browser
    // off on it, which an entry without one was not.
    this.tagEntry();
    // In a task of its own: a browser may restore the position after the event.
    if (leaving) setTimeout(() => this.holdRestoration());
    return null;
  }

  /** Give the browser's entry a key, if its state can carry one. */
  private tagEntry(): void {
    this.scrollEntryKey = null;
    this.keyedHref = location.href;
    const key = this.nextScrollKey();
    const next = this.withScrollKey(history.state, key);
    if (next === null) return;
    try {
      history.replaceState(next, "");
      this.scrollEntryKey = key;
    } catch {
      // A restricted history leaves the entry untagged: no saved position.
    }
  }

  /** `href`: the address of `to`, where the application has changed it. */
  protected updateHistory(to: RouteContext, options: { replace?: boolean; state?: unknown; href?: string }): void {
    // Of the entry that is left, while it is still the known one. Not while the
    // browser may still have to restore it (a redirect to the page's own path).
    const restored = options.replace === true && this.browserRestores(to.path);
    if (!restored) this.holdRestoration();
    // Hash mode keeps the document URL and carries the whole route in the
    // fragment, mirroring `getCurrentPath()`, which reads it back from
    // `location.hash`. Writing `base + path` here put the route in the pathname,
    // so after the first navigation the address bar and the router disagreed and
    // a reload resolved the wrong path. `pushState` does not fire `hashchange`,
    // so this cannot re-enter `handleLocationChange()`.
    const loc = (globalThis as { location?: Location }).location;
    const fullPath =
      options.href ??
      (this.options.mode === "hash" && loc ? loc.pathname + loc.search : "") + this.browserHref(this.routeUrl(to));

    // No browser history to write to. Reached whenever the router runs outside
    // a browser: bare Node, an SSR request, or a hand-wired jsdom test harness
    // running a "history" or "hash" router. (A "memory" router, which
    // `createMemoryRouter` builds, never gets here: it keeps its own entries.)
    //
    // A bare `history` reference threw `ReferenceError: history is not defined`
    // and failed the navigation. The route itself still commits; only the
    // address-bar side effect is skipped. (NODE-001)
    //
    // Checked via `globalThis` rather than a bare `typeof history` so this is
    // unambiguous about which binding is being probed.
    const h = (globalThis as { history?: History }).history;
    if (!h) return;

    // With a `scrollBehavior`, the entry being left keeps its scroll position
    // and a pushed entry gets a scroll key of its own; a replaced entry keeps
    // its key. Without one, the state is written exactly as given. Omitted
    // state is `{}`; an explicit falsy one (`null`, `false`, `0`, `""`) is
    // kept as given and, not being a plain object, carries no scroll key.
    let state: unknown = options.state === undefined ? {} : options.state;
    if (this.tracksScroll()) {
      this.pushedOver = false;
      if (!options.replace) {
        this.saveScrollPosition();
        this.leaveOpened();
      }
      // A replaced entry keeps its key, if it had one: its state may have been
      // `null`, or it is one of the application.
      if (!options.replace || this.scrollEntryKey === null || this.strayed) this.scrollEntryKey = this.nextScrollKey();
      this.strayed = false;
      const keyed =
        this.scrollEntryKey === null || state === null ? null : this.withScrollKey(state, this.scrollEntryKey);
      if (keyed !== null) state = keyed;
      else this.scrollEntryKey = null;
    }

    this.writing = true;
    try {
      if (options.replace) h.replaceState(state, "", fullPath);
      else h.pushState(state, "", fullPath);
    } finally {
      this.writing = false;
    }
    this.keyedHref = loc?.href ?? "";
    if (!restored) this.holdRestoration();
  }
}
