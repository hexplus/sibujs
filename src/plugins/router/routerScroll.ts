/** The third layer of `SibuRouter`: scrolling. */

import type { PauseGate } from "./gate";
import type { NavigateOptions } from "./navigation";
import { RouterHistory } from "./routerHistory";
import { needsInnerPage, type PendingScroll, type ScrollRequest, scrollWindow, watchReader } from "./scroll";
import type { RouteContext, ScrollPosition } from "./types";
import { samePath } from "./urls";
import { NOOP } from "./utils";

/**
 * The scroll of a navigation: when the page is there for it, and where it goes.
 */
export abstract class RouterScroll extends RouterHistory {
  // The path of the first page until an outlet shows it. Meanwhile the outlets
  // show nothing of their own: what is on screen is the server's markup of that
  // page, if anything.
  protected openingPath: string | null = null;

  /**
   * Take the configured `scrollBehavior` into account, if the runtime can
   * actually scroll. It is called, and its position applied, by `settleScroll()`:
   * now if the page is on screen, else once it has replaced the outgoing one.
   * The first navigation of the router replaces nothing: it is settled at the
   * commit, whether its page is loaded or not. A reader may already be scrolling
   * the server's markup of it, or the browser restoring a reload's position. Only
   * for an element of the hash that is not there, it is made once more when an
   * outlet has shown the page. Where the browser restores the position (a reload),
   * the hook is only told.
   *
   * `first` tells that navigation; `request` is what `scrollRequest()` made.
   *
   * This runs *after* the route has been committed, so an exception here does
   * not merely skip scrolling — it propagates out of `navigateInternal` and the
   * navigation is reported as `success: false` while the route state says it
   * succeeded. In a DOM-less runtime the bare `requestAnimationFrame` did
   * exactly that: a legal `scrollBehavior` option made every navigation report
   * failure under SSR and in memory-router-style tests. (MEM-001)
   *
   * Policy A, consistent with the history write in `updateHistory()` (NODE-001):
   * the route still commits, and only the browser-only side effect is skipped.
   *
   * Both primitives are probed, not just `window` — `requestAnimationFrame` and
   * `scrollTo` can be missing independently (jsdom without a rAF polyfill, a
   * partial DOM shim). `requestAnimationFrame` is invoked as a method on the
   * global object rather than through a detached reference, since browsers
   * reject a bare call with "Illegal invocation".
   */
  protected handleScrollBehavior(request: ScrollRequest, first: boolean): void {
    // Destroyed by what ran since the commit: the page is not this router's any more.
    if (!this.options.scrollBehavior || this.destroyed) return;
    const restores = this.browserRestores(request.to.path);
    const { openedWith } = this;
    this.openedWith = null;

    // ── Environment guard, BEFORE the user callback ───────────────────────
    // A `scrollBehavior` implementation is browser code by definition — it may
    // read `window.scrollY`, measure an element, or inspect `document`. Running
    // it in a runtime that cannot scroll gains nothing (its result would be
    // discarded) and gives it the chance to throw on a global that is not
    // there. Guarding only the framework's own use of these primitives, as the
    // first MEM-001 fix did, left the callback itself unprotected.
    //
    // Both primitives are probed because they can be missing independently: a
    // partial DOM shim, or jsdom without `pretendToBeVisual`.
    const g = globalThis as typeof globalThis & {
      requestAnimationFrame?: (cb: () => void) => unknown;
    };
    if (typeof g.requestAnimationFrame !== "function") return;
    if (typeof window === "undefined" || typeof window.scrollTo !== "function") return;

    this.endScroll();
    const pending: PendingScroll = {
      ...request,
      framed: false,
      reader: null,
      position: null,
      resumes: false,
      arrived: false,
    };
    this.pendingScroll = pending;
    // The page the document was opened with is on screen in some way: as the server's
    // markup, or the browser is restoring its position.
    const opened = openedWith !== null && samePath(openedWith.path, request.to.path) ? openedWith : null;
    if (restores && opened?.reader) {
      this.askHook(pending);
      pending.savedPosition = opened.position;
      // The browser cannot restore what is still to come: the router does it then.
      if (this.pendingScroll === pending && needsInnerPage(pending)) {
        pending.resumes = opened.position !== null;
        pending.reader = opened.reader;
        return;
      }
      opened.reader.stop();
      if (this.pendingScroll === pending) this.finishScroll(null);
      return;
    }
    openedWith?.reader?.stop();
    if (!first && opened === null) {
      this.settleScroll();
      return;
    }
    // An element of the page that no outlet has shown yet: asked for again then.
    const partial = needsInnerPage(pending);
    // Such markup starts at the top. If it is scrolled the reader did it, except
    // where the hash names something: then the browser did.
    if (opened && !opened.reader && (!request.to.hash || partial)) {
      const scrolled = () => window.scrollX !== 0 || window.scrollY !== 0;
      if (scrolled()) {
        this.askHook(pending);
        if (this.pendingScroll === pending) this.finishScroll(null);
        return;
      }
      if (!partial) pending.reader = { moved: scrolled, stop: NOOP };
    }
    this.runScroll(pending, false, partial);
  }

  /**
   * What the hook is called with for a navigation from `from` to `to`, which may
   * take the place of one whose scroll is not finished.
   *
   * If the page of that one never arrived, the reader still has the page before
   * on screen, where they left it, and for the hook the new navigation comes from
   * there. Otherwise `/late` adding a query to its own URL, while it loads, would
   * be a "same path" navigation that needs no scroll. The same goes for a page of
   * which only the layout is there, as long as the reader has not moved.
   */
  protected scrollRequest(to: RouteContext, from: RouteContext, options: NavigateOptions): ScrollRequest {
    const pending = this.pendingScroll;
    const savedPosition = this.keptPosition(to, options) ?? options.savedPosition ?? null;
    if (pending !== null) {
      const same = samePath(to.path, pending.to.path) && !pending.reader?.moved();
      const partial = pending.reader !== null && pending.position === null;
      if (this.missingPart() === "page" || (same && partial)) from = pending.from;
    }
    return { to, from, savedPosition };
  }

  /** The page on screen is where it should be, once it is at `position` if there is one. */
  private finishScroll(position: ScrollPosition | null | undefined): void {
    this.endScroll();
    if (position) scrollWindow(position);
    // There is no `scroll` event for a page that is there already.
    this.recordScroll();
  }

  /** The pending scroll is over: applied, dropped or replaced. */
  protected endScroll(): void {
    this.pendingScroll?.reader?.stop();
    this.pendingScroll = null;
  }

  /**
   * @internal An outlet started a pass: until it calls `outletIdle()`, its part
   * of the current route is not on screen (see `settleScroll`). `page` is what it
   * shows of an earlier pass.
   */
  outletBusy(anchor: Node, gate: PauseGate, page: Element | null): void {
    if (this.options.scrollBehavior == null) return;
    const before = this.busyOutlets.get(anchor);
    if (before && before.page === page) {
      // Takes over a wait: the page was measured before a loading view came, and
      // a pass repeated without a navigation still replaces it.
      before.gate = gate;
      return;
    }
    const measured = page !== null && this.tracksScroll();
    this.busyOutlets.set(anchor, {
      gate,
      page,
      y: measured ? window.scrollY : 0,
      top: measured ? page.getBoundingClientRect().top : 0,
      replaces: before?.replaces ?? false,
    });
  }

  /**
   * @internal The outlet's pass reached its outcome (or the outlet is gone). The
   * scroll is looked at a microtask later: the page's own nested outlets are in
   * place by then, a `destroyRouter()` tearing the outlets down is over, and it
   * is still before the page is painted. `gone`: it shows nothing, and will not.
   */
  outletIdle(anchor: Node, gone = false): void {
    if (!this.busyOutlets.delete(anchor)) return;
    this.openingPath = null;
    const pending = this.pendingScroll;
    if (pending === null) return;
    if (!gone && pending.to.matched.length > 0) pending.arrived = true;
    queueMicrotask(() => this.settleScroll());
  }

  /**
   * Carry out the pending scroll once the outgoing page is off the screen: when
   * no outlet that replaces it is still loading.
   *
   * An outlet inside the page they show is not waited for: a new layout would
   * stand at the old page's position, and jump when its inner page arrives. The
   * scroll is made for the layout, in the frame that first paints it (an inner
   * page that is already loaded is in by then). If it cannot be right without
   * the inner page (see `needsInnerPage`), it is made once more when that is
   * there, unless the page was scrolled in the meantime (see `watchReader`).
   *
   * An outlet that is not in the document, or whose branch is paused (playing a
   * leave), is not part of what the reader is waiting for.
   */
  protected settleScroll(inFrame = false): void {
    const pending = this.pendingScroll;
    if (pending === null || pending.position !== null) return;
    // Asked here too: the browser delivers the `scroll` event with the next
    // frame, and the inner page may have scrolled as it went in.
    if (pending.reader?.moved()) {
      this.endScroll();
      return;
    }
    const missing = this.missingPart();
    if (missing === "page" || (pending.reader && !pending.arrived && needsInnerPage(pending))) return;
    const innerPage = missing === "inner";
    if (innerPage && !inFrame) {
      if (pending.framed) return;
      pending.framed = true;
      globalThis.requestAnimationFrame(() => {
        pending.framed = false;
        if (this.pendingScroll === pending) this.settleScroll(true);
      });
      return;
    }
    // The browser gives up when anything else scrolls, and it is still trying, as
    // often as the page grows. What it could not do is done after that.
    if (pending.resumes && this.browserRestoring) return;
    const partial = innerPage && needsInnerPage(pending);
    // Made for the layout already, and what it lacks is not there yet.
    if (partial && pending.reader) return;
    this.runScroll(pending, inFrame, partial);
  }

  /** The position a pending scroll was given, if `to` replaces its entry with the same page: it stays that entry's. */
  protected keptPosition(to: RouteContext, { replace, traversal }: NavigateOptions): ScrollPosition | null {
    const pending = this.pendingScroll;
    if (pending === null || !replace || traversal) return null;
    return samePath(to.path, pending.to.path) && !pending.reader?.moved() ? pending.savedPosition : null;
  }

  /**
   * The page on screen is about to be left: make its scroll now, not in the frame
   * it is waiting for. That frame may come after the next page, or, in a hidden
   * tab, not at all. What is left pending afterwards waits for a page.
   */
  protected flushScroll(): void {
    const pending = this.pendingScroll;
    if (pending === null) return;
    if (pending.position === null) {
      // One that was made already, for as much of the page as there was, is not
      // made again for a page that is left.
      if (!pending.reader || pending.resumes) this.settleScroll(true);
    } else if (!pending.reader?.moved()) scrollWindow(pending.position);
  }

  /**
   * Call the `scrollBehavior` hook and apply its position: now if `inFrame`, else
   * in the next frame. A `partial` scroll stays pending, to be made again.
   */
  private runScroll(pending: PendingScroll, inFrame: boolean, partial: boolean): void {
    let position = pending.resumes ? pending.savedPosition : this.askHook(pending);
    // The hook is application code: it may have navigated or destroyed the router.
    if (this.pendingScroll !== pending) return;
    // A hook that returns nothing, or fails, leaves Back / Forward to the browser,
    // which would restore the position if the router had not taken that over.
    if (this.restoresScroll) position ||= pending.savedPosition;

    if (partial) {
      if (position) scrollWindow(position);
      pending.reader = watchReader(position || { x: window.scrollX, y: window.scrollY }, () => this.endScroll());
    } else if (!position || inFrame) {
      // Another frame would paint the page at the old position first.
      this.finishScroll(position);
    } else {
      const { x, y } = position;
      pending.position = { x, y };
      globalThis.requestAnimationFrame(() => {
        // A newer navigation committed (or the router was destroyed) meanwhile.
        if (this.pendingScroll !== pending) return;
        this.finishScroll(pending.reader?.moved() ? null : { x, y });
      });
    }
  }

  /** What the `scrollBehavior` hook returns for `pending`; `null` if it fails. */
  private askHook(pending: PendingScroll): ScrollPosition | null | undefined {
    // ── Fallible post-commit side effect ──────────────────────────────────
    // Everything below runs AFTER `currentRouteSetter(to)`. The route and
    // history are already authoritative, so an exception escaping here would
    // propagate out of `navigateInternal()` and report `success: false` for a
    // navigation that demonstrably succeeded — router state and the reported
    // result would disagree. Scrolling correctness is not navigation
    // correctness: report the failure and leave the navigation alone.
    try {
      return this.options.scrollBehavior(pending.to, pending.from, pending.savedPosition);
    } catch (error) {
      if (typeof console !== "undefined") console.error("[router] scrollBehavior failed:", error);
      return null;
    }
  }
}
