/** The router: its navigations, its route table and what applications call. */

import { notifyNavigation, onUrlWrite } from "../../browser/urlWrites";
import { DEV, devWarn } from "../../core/dev";
import { signal } from "../../core/signals/signal";
import { getRequestStore } from "../../core/ssr-context";
import { recordServerHead } from "../../platform/serverHead";
import { untracked } from "../../reactivity/track";
import { prerenderWait } from "../../utils/prerenderHook";
import { routesChanged } from "../linkPreload";
import { createRouteHeadController, type RouteHeadController, routeHasHead, serverHeadLayer } from "../routeHead";
import { bootstrapRoutes, endBootstrap, placeholderRoutes } from "./bootstrap";
import { GuardManager } from "./guards";
import { type EntryChange, navigationApi, scrollKeyOf } from "./historyEntry";
import { componentOf } from "./instanceKey";
import { ComponentLoader, type RoutePlan } from "./loader";
import {
  ABORT_ROUTER_DESTROYED,
  abortReasonOf,
  type NavigateOptions,
  type NavigationAttempt,
  NavigationFailureError,
} from "./navigation";
import { normalizeRoutes } from "./normalizeRoutes";
import { preloadRecords } from "./preload";
import { RouterScroll } from "./routerScroll";
import type { RouteScope } from "./scope";
import {
  browserRestoresDocument,
  openedDocument,
  scrollWindow,
  storeScrollPositions,
  watchMisplacing,
  watchRestoring,
} from "./scroll";
import type {
  Component,
  NavigationFailure,
  NavigationFailureReason,
  NavigationGuard,
  NavigationResult,
  NavigationTarget,
  RouteContext,
  RouteDef,
  RouterOptions,
  ScrollPosition,
} from "./types";
import { classifyNavigationTarget, hasUnknownName, isRouterNavigable, samePath } from "./urls";
import { isRedirect } from "./utils";

/** How often a navigation starts over for other records that a guard has put at its address. */
const MAX_RESTARTS = 5;

/** The reasons for which a navigation fails that would be the same the next time. */
const ANSWERS: ReadonlySet<unknown> = new Set<NavigationFailureReason>(["guard", "redirect-loop", "unsafe-target"]);

/**
 * The milliseconds in which guards are asked about `MAX_REDIRECT_DEPTH` pages at most that
 * are added late. A guard that adds one each time does not keep the browser busy then, and
 * a page that an application adds after many others does not keep the reader waiting.
 */
const LATE_PERIOD = 500;

export class SibuRouter extends RouterScroll {
  private guards: GuardManager;
  private loader: ComponentLoader;
  private isReadyGetter: () => boolean;
  private isReadySetter: (value: boolean) => void;
  /** @internal Changes with the route table. */
  readonly tableRevision: () => number;
  private tableRevisionSetter: (next: (revision: number) => number) => void;

  // Told about every navigation that failed with an unexpected error (see
  // `routerPlugin`'s `onError`).
  private readonly errorHooks = new Set<(error: Error, to: RouteContext) => void>();

  // Monotonic navigation generation. Bumped by every committed navigation that
  // can acquire DOM ownership, and by destroy(). Async work that wants to
  // commit into the DOM captures this first and re-checks before committing:
  // unlike a URL comparison it distinguishes "/b" generation 10 from "/b"
  // generation 12, so an A→B→A round trip can never restore commit permission
  // to superseded work. The router's own initial location resolution is
  // excluded — it establishes the bootstrap route rather than superseding it.
  private navEpoch = 0;

  // Created the first time a committed route needs a managed <head>.
  private headController: RouteHeadController | null = null;

  // A memory router in a server request: the route its head layer describes,
  // and the layer's withdraw function (see `updateHead`).
  private serverHeadRoute: RouteContext | null = null;
  private withdrawServerHead: (() => void) | null = null;
  // A memory router's own history: every entry's location and the current
  // one's index. `back()`, `forward()` and `go()` move through it.
  private memoryEntries: string[] = [];
  private memoryIndex = 0;
  /** The move that is on its way there: another one counts from where it leads. */
  private memoryMove: { to: number } | null = null;
  /** Outlets that could not load the current route's page and show no error view with a retry: what tries again. */
  private readonly failedOutlets = new Map<Node, () => void>();
  /** @internal The top-level outlets that show the current route, or are about to. */
  readonly showing = new Set<Node>();
  /** @internal Those that show nothing since the table has another page (see `isOutdated`): what runs them again. */
  readonly held = new Map<Node, () => void>();
  /** See `settleBootstrap()`. */
  private locationRetries = 0;
  /** When the first of them was, for a route that is asked for its page late. */
  private retriesSince = 0;
  private latePeriod = LATE_PERIOD;
  private lateTimer: ReturnType<typeof setTimeout> | undefined;
  /** The route table changed since the current route was committed. */
  private tableStale = false;
  /** It changed, and `readTable()` has not run since. */
  private tableUnread = false;
  /** The records of the current address whose guards have refused, since then. */
  private refused: readonly RouteDef[] | undefined;

  /**
   * What the initial navigation did, for a server render's HTTP status: the
   * result, and the status of the first redirect hop it took (a `redirect`
   * record's `status`, 302 by default; 302 for a guard redirect).
   * @internal
   */
  initialOutcome: {
    result: NavigationResult | null;
    redirectStatus: number | null;
    /** Who redirected: a `redirect` record (the same for every visitor) or a guard (visitor-dependent). */
    redirectBy: "route" | "guard" | null;
  } = {
    result: null,
    redirectStatus: null,
    redirectBy: null,
  };

  // Settles once the initial location has been resolved (committed or failed).
  private readonly readyPromise: Promise<void>;
  private resolveReady!: () => void;
  // True once the initial navigation has settled. Unlike `isReady` (set before
  // the guards run) it means the outcome is in; destroy() resolves
  // `readyPromise` too, but never sets this.
  private initialSettled = false;
  // The latest navigation started. Each records the one started after it,
  // which is the one that superseded it if it was, so the initial outcome can
  // follow the navigation that took over the router's start.
  private latestNavigation: NavigationAttempt | null = null;
  // `readyPromise` plus the matched components loaded; created on the first
  // `routerReady()` call only, so an app that never asks pays nothing and its
  // outlets load exactly as before.
  private loadedPromise: Promise<void> | null = null;

  constructor(routes: RouteDef[], options: RouterOptions = {}) {
    super(routes, options);
    this.readyPromise = new Promise<void>((resolve) => {
      this.resolveReady = resolve;
    });
    const [isReadyState, setIsReadyState] = signal(false);
    [this.tableRevision, this.tableRevisionSetter] = signal(0);
    this.isReadyGetter = isReadyState;
    this.isReadySetter = setIsReadyState;

    if (this.options.mode === "memory") this.memoryEntries = [this.memoryLocation];
    this.guards = new GuardManager(this.options.guardTimeout, (to) => {
      if (hasUnknownName(this, to)) throw new Error(`[SibuJS Router] no route is named "${to.name}"`);
      return this.buildPath(to);
    });
    this.loader = new ComponentLoader(this.options.cacheSize, this.options.errorRetryDelay);

    this.initialize();
  }

  private initialize(): void {
    // Set up event listeners. Guarded so constructing a router under SSR (e.g.
    // createMemoryRouter, advertised for testing/SSR) doesn't throw on `window`.
    if (typeof window !== "undefined" && this.options.mode !== "memory") {
      // The entry the page started on gets its scroll key now, so the first
      // Back to it can be handed its position.
      if (this.tracksScroll()) {
        const keep = () => {
          this.saveScrollPosition();
          storeScrollPositions(this.scrollPositions);
        };
        window.addEventListener("pagehide", keep, true);
        // Also for a router that takes the place of this one.
        this.cleanup.push(() => {
          window.removeEventListener("pagehide", keep, true);
          storeScrollPositions(this.scrollPositions);
        });
        this.manageRestoration();
        const onScroll = () => this.recordScroll();
        window.addEventListener("scroll", onScroll, { passive: true });
        this.cleanup.push(() => window.removeEventListener("scroll", onScroll));
      }
      this.enterHistoryEntry(false);
      this.routeEntryKey = this.scrollEntryKey;
      if (!openedDocument.done && this.tracksScroll()) {
        const { path } = this.createRouteContext(this.getCurrentPath());
        const restored = browserRestoresDocument();
        const position = restored && this.routeEntryKey !== null ? this.savedPosition(this.routeEntryKey) : null;
        const key = this.routeEntryKey;
        const watch = position !== null && key !== null ? watchMisplacing(key, position) : null;
        this.openedWith = { path, position, reader: restored ? watchRestoring(position, watch) : null };
        this.cleanup.push(() => this.leaveOpened());
        if (watch) {
          this.cleanup.push(watch.stop);
          this.correctRestored = () => {
            // Not on another entry, nor on the page a redirect led to.
            const shown = this.openedWith ? path : untracked(() => this.currentRouteGetter()).path;
            if (key === this.routeEntryKey && samePath(shown, path) && watch.misplaced()) scrollWindow(position!);
            watch.stop();
          };
        }
      }
      openedDocument.done = true;
      // `urlState()` tells what it has written: the address to come back to, if a
      // guard refuses the next Back.
      const moved = this.options.mode === "history" ? "popstate" : "hashchange";
      const noteUrl = () => {
        if (!this.away && this.home !== null) this.home = this.browserEntry();
        // In hash mode the hash is the route's.
        const key = scrollKeyOf(globalThis.history?.state);
        if (key !== null && key === this.scrollEntryKey && moved === "popstate") this.seenHash = location.hash;
      };
      this.cleanup.push(onUrlWrite(noteUrl));
      const moveHandler = () => {
        this.leaving = false;
        // `popstate` has told already (see below).
        if (moved === "hashchange" && this.returningTo === null && this.isSeenEntry()) return;
        const { replaced } = this;
        this.replaced = null;
        if (replaced !== null) {
          this.home = replaced.home;
          this.scrollEntryKey = this.routeEntryKey = replaced.route;
          this.shownEntryKey = replaced.shown;
        }
        this.followBrowser();
      };
      window.addEventListener(moved, moveHandler);
      this.cleanup.push(() => window.removeEventListener(moved, moveHandler));
      if (this.options.mode === "hash" && this.tracksScroll()) {
        // Back / Forward between two entries with one hash (the application pushed
        // one of them itself) is no `hashchange`, but each has its own position.
        const samePageHandler = () => {
          if (location.hash !== this.seenHash) return;
          if (scrollKeyOf(history.state) !== null) this.followBrowser();
          else if (this.entryChange === "replace" && !this.away) this.renewEntry();
        };
        window.addEventListener("popstate", samePageHandler);
        this.cleanup.push(() => window.removeEventListener("popstate", samePageHandler));
      }
      const nav = navigationApi();
      if (nav) {
        // Delivered before `popstate`, whoever wrote the entry being left.
        const entryHandler = (event: EntryChange) => {
          const { from } = event;
          if (event.navigationType !== "replace" && !this.leaving) this.leftKey = from?.key ?? null;
          // Of several quick moves, the first one left the entry of the page that is shown.
          const isLate = moved === "hashchange" && from?.url?.replace(/^[^#]*/, "") !== location.hash;
          if (event.navigationType === "traverse" && isLate) this.leaving = true;
          this.replaced = null;
          if (this.writing) return;
          this.entryChange = event.navigationType;
          const isOther = moved === "popstate" && !this.away && location.hash !== this.seenHash;
          if (event.navigationType === "replace" && isOther) {
            this.replaced = { home: this.home, route: this.routeEntryKey, shown: this.shownEntryKey };
          }
          if (event.navigationType === "replace") this.keepEntryKey();
          else if (event.navigationType === "push") {
            this.saveScrollPosition();
            this.splitEntryKey();
            this.pushedOver = scrollKeyOf(history.state) === null;
          }
        };
        nav.addEventListener("currententrychange", entryHandler);
        this.cleanup.push(() => nav.removeEventListener("currententrychange", entryHandler));
      }
    }

    // Set initial route. This runs in a microtask so the caller can finish
    // wiring up (e.g. mount the tree) first. If the app already issued a
    // navigation before this fires, that navigation owns the initial route —
    // don't clobber it by re-navigating to the current location.
    queueMicrotask(() => {
      // Initial resolution: establishes the bootstrap route, so it must not
      // advance the generation and invalidate the bootstrap it is serving. An
      // app navigation already in flight owns the initial route instead. When
      // either is superseded, the initial outcome is that of its successor.
      if (!this.navigator.isNavigating && !this.destroyed) void this.handleLocationChange(true, true);
      const initial = this.followNavigation(this.latestNavigation);
      if (!this.destroyed) this.isReadySetter(true);
      // A pre-renderer serializes only once the initial route has committed (the
      // outlets register their own component loads); in a browser this
      // registration is a no-op.
      const settle = (): void => {
        if (!this.destroyed) this.initialSettled = true;
        this.resolveReady();
      };
      prerenderWait(initial.then(settle, settle), "router:navigation");
    });
  }

  /**
   * Settles once `owner` committed or failed, and records that as the initial
   * outcome. A supersession is not an outcome: the navigation that superseded
   * it is followed instead, and so on. One started after the outcome is in is
   * never waited for, and never changes it.
   */
  private async followNavigation(owner: NavigationAttempt | null): Promise<void> {
    while (owner) {
      const result = await owner.result;
      if (this.destroyed) return;
      if (result.success || !(result.reason === "superseded" || owner.yields) || !owner.next) {
        // The first redirect hop of the navigation that committed decides a
        // server render's status.
        const { redirectStatus = null, redirectBy = null } = result.success ? owner.options : {};
        this.initialOutcome = { result, redirectStatus, redirectBy };
        return;
      }
      owner = owner.next;
    }
  }

  /** Load the components the current route matched. */
  private preloadMatched(): Promise<void> {
    const current = untracked(() => this.currentRouteGetter());
    return preloadRecords(this, current.matched, current.path);
  }

  /** Settles once the initial navigation committed or failed (before component loads). @internal */
  whenNavigated(): Promise<void> {
    return this.readyPromise;
  }

  /** Settles after the initial navigation and its component loads; see `routerReady()`. */
  whenReady(): Promise<void> {
    this.loadedPromise ??= this.readyPromise.then(() => (this.destroyed ? undefined : this.preloadMatched()));
    return this.loadedPromise;
  }

  /**
   * Navigate to the browser's current location. `savedPosition` is given (a
   * position or `null`) only when the browser moved to another history entry.
   */
  protected handleLocationChange(
    skipHistory = true,
    initialResolution = false,
    savedPosition?: ScrollPosition | null,
  ): Promise<unknown> {
    const path = this.getCurrentPath();
    return this.navigate(path, {
      replace: true,
      skipHistory,
      initialResolution,
      savedPosition: savedPosition ?? null,
      traversal: savedPosition !== undefined,
    }).catch((err) => {
      console.error("[Router] Error during location change navigation:", err);
    });
  }

  /** A memory router's `go(delta)`: navigate to that entry of its own stack. */
  private memoryGo(delta: number): void {
    const target = (this.memoryMove?.to ?? this.memoryIndex) + delta;
    if (this.destroyed || delta === 0 || target < 0 || target >= this.memoryEntries.length) return;
    const move = { to: target };
    this.memoryMove = move;
    this.navigate(this.memoryEntries[target], { replace: true, traverseTo: target })
      .catch((err) => {
        console.error("[Router] Error during memory history navigation:", err);
      })
      .finally(() => {
        if (this.memoryMove === move) this.memoryMove = null;
      });
  }

  /** Commit `location` into a memory router's stack: a push, a replace, or a move to entry `traverseTo`. */
  private commitMemoryEntry(location: string, options: NavigateOptions): void {
    if (options.traverseTo !== undefined) {
      this.memoryIndex = options.traverseTo;
      this.memoryEntries[this.memoryIndex] = location;
    } else if (options.replace || options.skipHistory) {
      this.memoryEntries[this.memoryIndex] = location;
    } else {
      this.memoryEntries.length = this.memoryIndex + 1;
      this.memoryEntries.push(location);
      this.memoryIndex++;
    }
  }

  /**
   * Once no navigation is in flight: if the route is still the placeholder
   * the router started with — every navigation that could have replaced it
   * was cancelled by a guard, failed, or was a duplicate — that IS the
   * outcome, and the outlets that rendered nothing for it settle (see
   * `settleEmpty`). Checked when a navigation has definitively completed,
   * never from `isReady` (set before the guards run). A navigation still
   * pending — a newer one, or a guard that never resolves — keeps them
   * pending; an outlet's enter is bounded by its own deadline then.
   *
   * Not if that was a navigation of the application, made before the router's
   * own location was through (the browser's, or the first of a memory router): it took that one's place, and now gives it back.
   * As often as that happens, but not for ever: a guard of that location may start the
   * same navigation each time. And not if it was a navigation to that very location:
   * its guards have answered.
   *
   * The same for a route that is asked for its page late (see `askLate`).
   */
  private settleBootstrap(attempt: NavigationAttempt, to: NavigationTarget): void {
    // A replaced one may settle after the one that took its place.
    if (this.destroyed || this.navigator.isNavigating || attempt !== this.latestNavigation) return;
    const current = untracked(() => this.currentRouteGetter());
    if (!bootstrapRoutes.has(current)) return;
    const late = !placeholderRoutes.has(current);
    const hasLocation = typeof window !== "undefined" || (this.options.mode === "memory" && this.options.url != null);
    // The table may have changed again while the guards were asked.
    const waits = late
      ? this.recordsBelow(current) !== 0 && !this.hasRecords(current, attempt.options.asked)
      : hasLocation && !attempt.options.skipHistory && !this.isAddress(to, this.getCurrentPath());
    if (waits && (late || this.locationRetries < SibuRouter.MAX_REDIRECT_DEPTH)) {
      attempt.yields = true;
      if (late) this.askSoon(current);
      else {
        this.locationRetries++;
        void this.handleLocationChange(true, true);
      }
      return;
    }
    for (const wait of endBootstrap(current)) wait.retry();
  }

  /**
   * The route table changed. If there is a page now where the current route has none,
   * at its address or inside its layout, the guards of that page have not been asked:
   * they are, by a navigation to the same address, and the outlets show nothing until
   * then. A page that is on screen stays until the next navigation, whatever the
   * table has. Guards that refused are not asked again for the same page: a guard may
   * add routes itself each time.
   */
  private askLate(): void {
    const route = untracked(() => this.currentRouteGetter());
    if (this.destroyed || placeholderRoutes.has(route)) return;
    const below = this.recordsBelow(route);
    if (below === null) {
      // An outlet that shows nothing waits for the page the table has by now.
      if (this.held.size > 0) this.startLate(route);
      return;
    }
    // The table has the current page again.
    const held = [...this.held.values()];
    this.held.clear();
    for (const again of held) untracked(again);
    if (below > 0) this.startLate(route);
  }

  /** @internal */
  hasRecord(record: RouteDef): boolean {
    return this.matcher.has(record);
  }

  /**
   * @internal Whether an outlet that is about to show `route`, the current one, has to
   * wait: the table has another page for the address now, or none. As in `askLate()`,
   * the guards of that one are asked first. Not while another outlet shows the page:
   * it would be built again, and what the reader has entered there lost.
   */
  isOutdated(route: RouteContext): boolean {
    if (!this.tableStale || this.recordsBelow(route) !== null) return false;
    if ([...this.showing].some((anchor) => anchor.isConnected)) return false;
    this.startLate(route);
    return true;
  }

  /** Whether `records` are what the table has for `route`. */
  private hasRecords({ path }: RouteContext, records: readonly RouteDef[] | undefined): boolean {
    const now = this.matchPath(path)?.matched ?? [];
    return records?.length === now.length && now.every((record, i) => record === records[i]);
  }

  /**
   * How many records the table has below those of `route`, or `null` if it has not got
   * those. A record written again (`updateRoutes()`), with the same component, is the same.
   */
  private recordsBelow({ path, matched }: RouteContext): number | null {
    const now = this.matchPath(path)?.matched ?? [];
    const isSame = (a: RouteDef, b: RouteDef | undefined) =>
      a === b || (b !== undefined && a.path === b.path && componentOf(a) === componentOf(b));
    return matched.every((record, i) => isSame(record, now[i])) ? now.length - matched.length : null;
  }

  private startLate(route: RouteContext): void {
    // Under way already: `settleBootstrap()` looks at the table again.
    if (!bootstrapRoutes.has(route) && !this.hasRecords(route, this.refused)) this.askSoon(route);
  }

  /** A guard may add another page each time that it is asked: after `MAX_REDIRECT_DEPTH` times it is asked later, and later each time. */
  private askSoon(route: RouteContext): void {
    const now = Date.now();
    if (now - this.retriesSince >= this.latePeriod) {
      // Still no end to it: a guard that adds a page and refuses it goes on for ever.
      this.latePeriod = this.locationRetries > SibuRouter.MAX_REDIRECT_DEPTH ? this.latePeriod * 2 : LATE_PERIOD;
      this.retriesSince = now;
      this.locationRetries = 0;
    }
    const wait = this.locationRetries++ < SibuRouter.MAX_REDIRECT_DEPTH ? 0 : this.retriesSince + this.latePeriod - now;
    bootstrapRoutes.add(route);
    clearTimeout(this.lateTimer);
    if (wait === 0) void this.navigateLate(route);
    else this.lateTimer = setTimeout(() => this.navigateLate(route), wait);
  }

  private async navigateLate(route: RouteContext): Promise<void> {
    // Not at once: more routes may be added, or a navigation made. That goes first,
    // and `settleBootstrap()` comes back to this one if it leads nowhere. Nor while
    // the browser is on another entry.
    await (this.returningTo === null ? null : this.whenReturned());
    if (this.destroyed || this.navigator.isNavigating || this.currentRoute !== route) return;
    void this.navigate(this.routeUrl(route), { replace: true, skipHistory: true, initialResolution: true });
  }

  /** @internal Navigates to the current address again if the route table has another page for it now. */
  renew(): boolean {
    const route = untracked(() => this.currentRouteGetter());
    const url = this.routeUrl(route);
    if (this.isSameRoute(route, this.createRouteContext(url))) return false;
    // In place: the page may have written a query of its own (`urlState()`).
    void this.navigate(url, { replace: true, skipHistory: true });
    return true;
  }

  // Public API
  async navigate(to: NavigationTarget, options: NavigateOptions = {}): Promise<NavigationResult> {
    // Recorded before any guard runs: a navigation a guard starts must come
    // after this one. A copy, since the redirect hops are written into it.
    const attempt = { options: { ...options } } as NavigationAttempt;
    if (this.latestNavigation) this.latestNavigation.next = attempt;
    this.latestNavigation = attempt;
    if (options.traverseTo === undefined) this.memoryMove = null;
    // Untracked: an effect that navigates does not run again for what the guards
    // read, or for the route it changes.
    attempt.result = untracked(() => this.attemptNavigation(to, attempt.options));
    const result = await attempt.result;
    // First: what settles may navigate, and the browser is where it was then.
    if (!result.success) this.returnToEntry();
    // An error, or a navigation that took its place, is no answer of the guards.
    if (!result.success && attempt.options.asked && ANSWERS.has(result.reason)) this.refused = attempt.options.asked;
    this.settleBootstrap(attempt, to);
    // Only a genuine fault: a guard's refusal, a supersession or a duplicate is
    // an expected outcome, not an error.
    if (!result.success && result.reason === "error" && result.failure.error && this.errorHooks.size > 0) {
      for (const hook of [...this.errorHooks]) {
        try {
          hook(result.failure.error, result.failure.to);
        } catch (error) {
          console.error("[Router] onError hook error:", error);
        }
      }
    }
    return result;
  }

  /**
   * @internal Run `hook` for every navigation that fails with an unexpected
   * error (failure reason `"error"`). Used by `routerPlugin`'s `onError`.
   */
  onNavigationError(hook: (error: Error, to: RouteContext) => void): () => void {
    this.errorHooks.add(hook);
    return () => {
      this.errorHooks.delete(hook);
    };
  }

  private async attemptNavigation(to: NavigationTarget, options: NavigateOptions): Promise<NavigationResult> {
    try {
      if (this.destroyed) {
        const from = this.currentRouteGetter();
        const target = this.createRouteContext(this.failedTargetPath(to));
        throw new NavigationFailureError("aborted", from, target, undefined, "router-destroyed");
      }
      await this.navigator.navigate(async (signal) => {
        if (hasUnknownName(this, to)) throw new Error(`[SibuJS Router] no route is named "${to.name}"`);
        const targetPath = this.resolvePath(to);

        // Security: refuse anything the SPA router may not navigate — a
        // dangerous protocol (`javascript:`, `data:`, `vbscript:`, `blob:`,
        // which could end up stored in `history.state` and reflected into an
        // `<a href>` downstream) *and* an absolute or protocol-relative URL,
        // which is an open-redirect vector when derived from untrusted input.
        //
        // Validated here, before route resolution and before any history
        // mutation. A cross-origin `pushState` throwing `SecurityError` is not
        // the enforcement mechanism — it reports `error`, not `unsafe-target`,
        // and only after the navigation has already started. (NAV-001)
        if (!isRouterNavigable(targetPath)) {
          const from = this.currentRouteGetter();
          const toContext = this.createRouteContext(targetPath);
          throw new NavigationFailureError("aborted", from, toContext, undefined, "unsafe-target");
        }

        const from = this.currentRouteGetter();
        const toContext = this.createRouteContext(targetPath);

        // Check for duplicate navigation. A memory router moving to an entry
        // that holds the current location still moves to that entry, and a
        // back/forward between two browser entries with the same URL still
        // restores the destination's scroll position. Nor is it one where the page has
        // written another query meanwhile (`urlState()`): the target has not got that.
        // Nor one that has a page asked for again (see `askLate()`): the outlets wait for it.
        const isAsked = bootstrapRoutes.has(from) && !placeholderRoutes.has(from) && this.recordsBelow(from) !== 0;
        const isSame = !isAsked && this.isSameRoute(from, toContext);
        // The route is there, but its page may not be: this is how the reader asks again.
        // Now, not once `errorRetryDelay` is over: the same as the button of `Route()`.
        // Not in a page that `KeepAliveRoute()` has put away.
        // With the query that the page has written (`urlState()`), or the one it was opened with.
        const isShown = isSame || this.isSameRoute(this.liveRoute(), toContext);
        const failed = isShown ? [...this.failedOutlets].filter(([anchor]) => anchor.isConnected) : [];
        if (failed.length > 0) this.loader.clearErrors();
        if (isSame && this.isSameAddress(this.liveRoute(), toContext)) {
          if (options.traverseTo !== undefined && this.options.mode === "memory") {
            this.memoryIndex = options.traverseTo;
          }
          if (options.traversal) {
            this.acceptEntry();
            // The route has nothing new for a link to `#x`, but the address may have.
            notifyNavigation();
          }
          // A link to `#x` leads there again, once the reader has scrolled away.
          if (options.traversal || (toContext.hash && this.options.mode !== "memory")) {
            this.handleScrollBehavior(this.scrollRequest(toContext, from, options), false);
          }
          for (const [, again] of failed) again();
          throw new NavigationFailureError("duplicated", from, toContext, undefined, "duplicate");
        }

        await this.performNavigation(toContext, from, options, signal);
      });

      return { success: true, route: this.currentRouteGetter() };
    } catch (error) {
      if (error instanceof NavigationFailureError) {
        const failure = error.toFailure();
        return { success: false, type: failure.type, reason: failure.reason, failure };
      }

      // Guard runners reject with a plain Error("Navigation aborted") when the
      // signal fires, so classify that as supersession rather than a genuine
      // fault. `destroyed` is checked directly: the controller has already been
      // cleared by teardown, so no signal survives to carry the reason.
      const isAbort = error instanceof Error && error.message === "Navigation aborted";
      const reason: NavigationFailureReason = isAbort ? (this.destroyed ? "router-destroyed" : "superseded") : "error";

      const failure: NavigationFailure = {
        type: "aborted",
        reason,
        from: this.currentRouteGetter(),
        // The page that failed, as when a guard refuses: a redirect may have led to it.
        to: options.reached ?? this.createRouteContext(this.failedTargetPath(to)),
        error: error instanceof Error ? error : new Error(String(error)),
      };

      return { success: false, type: failure.type, reason, failure };
    }
  }

  private static readonly MAX_REDIRECT_DEPTH = 10;

  /** `to` with what the route table has for it now: the same object if that is what it has. */
  private matchedAgain(to: RouteContext): RouteContext {
    const match = this.matchPath(to.path);
    const now = match?.matched ?? [];
    if (now.length === to.matched.length && now.every((record, i) => record === to.matched[i])) return to;
    const { path, params, matched, route } = match ?? { ...to, params: {}, matched: [], route: null };
    return { ...to, path, params, matched, meta: route?.meta ?? {} };
  }

  private async performNavigation(
    to: RouteContext,
    from: RouteContext,
    options: NavigateOptions & {
      redirectStatus?: number;
      redirectBy?: "route" | "guard";
    },
    signal: AbortSignal,
    depth = 0,
    redirectChain: string[] = [],
    restarts = 0,
  ): Promise<void> {
    const chain = depth === 0 ? [to.path] : redirectChain;
    options.reached = to;
    if (this.isSameAddress(from, to)) options.asked = to.matched;

    if (depth >= SibuRouter.MAX_REDIRECT_DEPTH) {
      // Bounded either way, but a bare "aborted" tells the developer nothing
      // about *why*. Print the actual hop sequence — a cycle is obvious the
      // moment you can see a path repeat.
      if (DEV) {
        devWarn(
          `Router: redirect loop detected — navigation aborted after ${SibuRouter.MAX_REDIRECT_DEPTH} hops.\n  ${chain.map((p) => `"${p}"`).join(" -> ")}`,
        );
      }
      throw new NavigationFailureError("aborted", from, to, undefined, "redirect-loop");
    }

    // Run beforeEach guards
    const beforeEachResult = await this.guards.runBeforeEach(to, from, signal);
    if (beforeEachResult !== true) {
      if (typeof beforeEachResult === "string") {
        // Same policy as navigate(): a guard redirect is a navigation target.
        if (!isRouterNavigable(beforeEachResult)) {
          throw new NavigationFailureError("aborted", from, to, undefined, "unsafe-target");
        }
        options.redirectStatus ??= 302;
        options.redirectBy ??= "guard";
        return this.performNavigation(this.createRouteContext(beforeEachResult), from, options, signal, depth + 1, [
          ...chain,
          beforeEachResult,
        ]);
      }
      throw new NavigationFailureError("aborted", from, to, undefined, "guard");
    }

    // A guard may change the route table, and with it what is at the address. Then
    // every guard is asked about that: none has seen its records or their `meta`.
    // Only once for records that take the place of others with the same paths, and a
    // few times for others: a guard may change the table each time it is asked. The
    // page is then of the records that the guards know.
    const changed = (): RouteContext | null => {
      const fresh = this.matchedAgain(to);
      const samePaths =
        fresh.matched.length === to.matched.length && fresh.matched.every(({ path }, i) => path === to.matched[i].path);
      return fresh === to || restarts >= (samePaths ? 1 : MAX_RESTARTS) ? null : fresh;
    };
    const again = (fresh: RouteContext) =>
      this.performNavigation(fresh, from, options, signal, depth, chain, restarts + 1);
    let fresh = changed();
    if (fresh) return again(fresh);

    // Handle route-specific logic
    if (to.matched.length > 0) {
      // Run beforeEnter guards
      for (const matchedRoute of to.matched) {
        if ("beforeEnter" in matchedRoute && matchedRoute.beforeEnter) {
          const guards = Array.isArray(matchedRoute.beforeEnter)
            ? matchedRoute.beforeEnter
            : [matchedRoute.beforeEnter];
          for (const guard of guards) {
            if (signal.aborted) throw new Error("Navigation aborted");

            const result = await this.guards.runBeforeEnter(guard, to, from, signal);
            // Aborted while the answer was on its way: a stale navigation must
            // stop here rather than fall through to redirect resolution or the
            // commit boundary.
            if (signal.aborted) {
              throw new NavigationFailureError("aborted", from, to, undefined, abortReasonOf(signal));
            }
            if (result !== true) {
              if (typeof result === "string") {
                // Same policy as navigate(): a guard redirect is a navigation target.
                if (!isRouterNavigable(result)) {
                  throw new NavigationFailureError("aborted", from, to, undefined, "unsafe-target");
                }
                options.redirectStatus ??= 302;
                options.redirectBy ??= "guard";
                return this.performNavigation(this.createRouteContext(result), from, options, signal, depth + 1, [
                  ...chain,
                  result,
                ]);
              }
              throw new NavigationFailureError("aborted", from, to, undefined, "guard");
            }
          }
        }
      }

      fresh = changed();
      if (fresh) return again(fresh);
      const route = to.matched[to.matched.length - 1];

      // Handle redirects
      if (isRedirect(route)) {
        const redirectPath = typeof route.redirect === "function" ? route.redirect(to) : route.redirect;
        // Same policy as navigate(). This used to carry an extra, stricter
        // `^(https?:)?//` check that no other entrypoint had, so an absolute
        // target was refused as a route redirect but accepted by navigate()
        // and by every guard redirect. One classifier now serves all five.
        // (NAV-002)
        if (typeof redirectPath === "string" && !isRouterNavigable(redirectPath)) {
          if (classifyNavigationTarget(redirectPath) === "external" && typeof console !== "undefined") {
            console.error(
              `[SibuJS Router] Refusing absolute/protocol-relative redirect "${redirectPath}" — open-redirect risk.`,
            );
          }
          throw new NavigationFailureError("aborted", from, to, undefined, "unsafe-target");
        }
        options.redirectStatus ??= typeof route.status === "number" ? route.status : 302;
        options.redirectBy ??= "route";
        return this.performNavigation(this.createRouteContext(redirectPath), from, options, signal, depth + 1, [
          ...chain,
          redirectPath,
        ]);
      }
    }

    // Run beforeResolve guards
    const beforeResolveResult = await this.guards.runBeforeResolve(to, from, signal);
    if (beforeResolveResult !== true) {
      if (typeof beforeResolveResult === "string") {
        // Same policy as navigate(): a guard redirect is a navigation target.
        if (!isRouterNavigable(beforeResolveResult)) {
          throw new NavigationFailureError("aborted", from, to, undefined, "unsafe-target");
        }
        options.redirectStatus ??= 302;
        options.redirectBy ??= "guard";
        return this.performNavigation(this.createRouteContext(beforeResolveResult), from, options, signal, depth + 1, [
          ...chain,
          beforeResolveResult,
        ]);
      }
      throw new NavigationFailureError("aborted", from, to, undefined, "guard");
    }
    if (this.returningTo !== null) await this.whenReturned();
    fresh = changed();
    if (fresh) return again(fresh);

    // ---- Commit boundary -------------------------------------------------
    // INVARIANT: only the currently active navigation may commit router state.
    //
    // Every `await` above is a point where a newer navigation (or router
    // teardown) can supersede this one by aborting our signal. Guard runners
    // only test `signal.aborted` *inside* their loops, so a route with no
    // guards — or a `beforeEnter` that resolves after being superseded — can
    // reach here stale. Committing then would rewrite history, clobber the
    // newer route, and fire commit-only hooks for a navigation the user has
    // already moved on from.
    //
    // Everything below this line mutates shared state, so the check belongs
    // here rather than after any single await. The scroll of the page on screen
    // comes first: its hook is application code, which may navigate.
    //
    // The same address with another record for it takes the place of its history
    // entry, as a link to the current address does in a browser. Not one a redirect
    // led to: that was a navigation to another address. Nor while the browser is on
    // another entry, for a Back that has no answer yet: that one is not the route's.
    const redirected = options.redirectBy !== undefined;
    // Before there is a route it is the address: the first navigation may have been refused.
    const here = options.skipHistory ? from : this.liveRoute();
    if (!redirected && !this.away && !placeholderRoutes.has(here) && this.isSameAddress(here, to)) {
      // Nor is the state of the entry another one, unless the caller says so.
      const { state = (globalThis as { history?: History }).history?.state } = options;
      options = { ...options, replace: true, state };
    }
    const kept = this.keptPosition(to, options);
    this.flushScroll();
    if (signal.aborted) {
      throw new NavigationFailureError("aborted", from, to, undefined, abortReasonOf(signal));
    }

    this.adoptEntry();
    // An entry given to another page has nothing of the old one to restore: a
    // `replace`, or a redirect on the way back to it.
    if (options.skipHistory ? redirected : options.replace) {
      if (
        this.scrollEntryKey !== null &&
        !this.strayed &&
        !samePath(this.createRouteContext(this.getCurrentPath()).path, to.path)
      ) {
        this.scrollPositions.set(this.scrollEntryKey, null);
        options.savedPosition = null;
      }
    }

    // Update browser history (a memory router keeps its own location)
    if (this.options.mode === "memory") {
      this.memoryLocation = this.routeUrl(to);
      this.commitMemoryEntry(this.memoryLocation, options);
    } else if (!options.skipHistory) {
      this.updateHistory(to, options);
    } else if (redirected) {
      // The browser is already on the URL this navigation started from (the
      // initial location, a back/forward entry, a hashchange), but a guard or
      // a `redirect` record moved it somewhere else: the address bar must show
      // the route that commits. That entry is REPLACED, never pushed, and its
      // `history.state` (the router's scroll key included) is kept as it is.
      const h = (globalThis as { history?: History }).history;
      this.updateHistory(to, { replace: true, state: h ? h.state : undefined });
    }
    this.acceptEntry();
    // Advance the navigation generation. Anything asynchronous that captured
    // the previous value has now been superseded and permanently loses the
    // right to commit into the DOM.
    if (!options.initialResolution) this.navEpoch++;

    // This navigation replaces the one whose scroll may still be pending. Before
    // the route changes: that runs the outlets, and one that has nothing to load
    // would settle the old scroll.
    const scroll = this.scrollRequest(to, from, options);
    scroll.savedPosition ??= kept;
    // The page of an address that had none until now (see `askLate`): its scroll
    // was made when the reader came to it, or is waiting for this page.
    const late = bootstrapRoutes.has(from) && !placeholderRoutes.has(from) && this.isSameAddress(from, to);
    if (!late) this.endScroll();
    else if (this.pendingScroll) this.pendingScroll.to = to;

    // Update current route
    this.shownMatch = this.matchPath(to.path)?.matched ?? [];
    this.shownComponents = this.shownMatch.map(componentOf);
    this.tableStale = false;
    this.refused = undefined;
    this.locationRetries = 0;
    this.latePeriod = LATE_PERIOD;
    clearTimeout(this.lateTimer);
    this.committing = true;
    try {
      this.currentRouteSetter(to);

      // For every `urlState()`: no event tells of an address that is written.
      if (this.options.mode !== "memory" && (redirected || !options.skipHistory)) notifyNavigation();

      // Document head for the committed route (title, description, Open Graph).
      this.updateHead(to);

      // Run afterEach hooks
      this.guards.runAfterEach(to, from);
    } finally {
      this.committing = false;
    }

    // Every outlet this navigation concerns has started its pass by now. One
    // whose place on screen is empty (under a layout that never got its inner
    // page) replaces nothing. The server's markup of the first page counts as
    // that page.
    const first = bootstrapRoutes.has(from) && placeholderRoutes.has(from);
    if (first) this.openingPath = to.path;
    const leavesOpening = this.openingPath !== null && !samePath(this.openingPath, to.path);
    for (const outlet of this.busyOutlets.values()) outlet.replaces = outlet.page !== null || leavesOpening;

    // Handle scroll behavior
    if (!late) this.handleScrollBehavior(scroll, first);
  }

  private updateHead(to: RouteContext): void {
    if (this.destroyed) return;
    // A memory router inside a server request records the head for the render
    // result instead of writing into a document shared by every request.
    // ONE layer per router, resolved when the request collects its head: a
    // later navigation in the same request replaces the route it describes
    // (keeping its position), and its getters see the settled data.
    if (this.options.mode === "memory" && getRequestStore()) {
      this.serverHeadRoute = to;
      if (this.withdrawServerHead === null && routeHasHead(to.matched, this.options.head)) {
        this.withdrawServerHead = recordServerHead(() => {
          const route = this.serverHeadRoute;
          if (route === null || !routeHasHead(route.matched, this.options.head)) return null;
          return serverHeadLayer(route, this.options.head);
        });
      }
      return;
    }
    if (typeof document === "undefined") return;
    if (this.headController === null) {
      // Lazily, so an app that never declares a head keeps full control of it.
      if (!routeHasHead(to.matched, this.options.head)) return;
      this.headController = createRouteHeadController(this.options.head);
    }
    this.headController.update(to);
  }

  /** @internal The outlet has nothing to show for the current route, and no error view: `again` retries. */
  outletFailed(anchor: Node, again: (() => void) | null): void {
    if (again) this.failedOutlets.set(anchor, again);
    else this.failedOutlets.delete(anchor);
  }

  // Component loading
  /**
   * Resolve how this route's component will be produced, without instantiating
   * anything. Pair with {@link instantiateComponent} at the commit boundary.
   */
  async loadPlan(route: RouteDef, routePath: string): Promise<RoutePlan> {
    return prerenderWait(this.loader.loadPlan(route, routePath), `router:load ${route.path}`);
  }

  /**
   * Create exactly one real instance from an already-resolved plan. With a
   * `scope`, the factory runs in it (see `RouteScope`).
   *
   * When the scope belongs to an outlet whose branch is paused (playing a
   * leave it may still be taken back from), a lazy module that resolves does
   * not run its factory yet: the promise stays pending and continues once the
   * branch resumes. If the branch ends, or the outlet's pass was superseded
   * meanwhile, it rejects with a `DOMException` named `"AbortError"`. Genuine
   * loader and component failures reject with their own error, as before.
   */
  async instantiateComponent(
    plan: RoutePlan,
    route: RouteDef,
    routePath: string,
    scope?: RouteScope,
  ): Promise<Element> {
    return prerenderWait(this.loader.instantiate(plan, routePath, scope), `router:render ${route.path}`);
  }

  /** @internal Whether rendering `route` has to import a module first. */
  needsModule(route: RouteDef): boolean {
    return this.loader.needsModule(route);
  }

  /** Resolve a route's module/factory without creating any component instance. */
  async preloadPlan(route: RouteDef, routePath: string): Promise<void> {
    return this.loader.preloadPlan(route, routePath);
  }

  /** @internal The component of `route`, imported if it has to be, and not called. For `hydrateRouter()`. */
  loadFactory(route: RouteDef, routePath: string): Promise<Component> {
    return this.loader.loadFactory(route, routePath);
  }

  // Guards API
  beforeEach(guard: NavigationGuard): () => void {
    return this.guards.addBeforeEach(guard);
  }

  beforeResolve(guard: NavigationGuard): () => void {
    return this.guards.addBeforeResolve(guard);
  }

  afterEach(hook: (to: RouteContext, from: RouteContext) => void): () => void {
    return this.guards.addAfterEach(hook);
  }

  // Utility methods
  push(to: NavigationTarget): Promise<NavigationResult> {
    return this.navigate(to);
  }

  replace(to: NavigationTarget): Promise<NavigationResult> {
    return this.navigate(to, { replace: true });
  }

  /**
   * Move through history by `delta` entries. A memory router moves through its
   * own entries (running the guards, as any navigation does) and never touches
   * the global `history`; the other modes call `history.go()`, and the router
   * follows the resulting `popstate`. Without a global `history` (a server)
   * it does nothing.
   */
  go(delta: number): void {
    if (this.options.mode === "memory") this.memoryGo(delta);
    else (globalThis as { history?: History }).history?.go(delta);
  }

  /** Go back one entry; see {@link SibuRouter.go}. */
  back(): void {
    if (this.options.mode === "memory") this.memoryGo(-1);
    else (globalThis as { history?: History }).history?.back();
  }

  /** Go forward one entry; see {@link SibuRouter.go}. */
  forward(): void {
    if (this.options.mode === "memory") this.memoryGo(1);
    else (globalThis as { history?: History }).history?.forward();
  }

  // State getters
  get currentRoute(): RouteContext {
    return this.currentRouteGetter();
  }

  get isReady(): boolean {
    return this.isReadyGetter();
  }

  /**
   * @internal True once the initial navigation has settled (committed or
   * failed) on a router that is still live. `isReady` turns true before the
   * initial guards run, so it cannot tell that the outcome is in.
   */
  get initialNavigationSettled(): boolean {
    return this.initialSettled && !this.destroyed;
  }

  /** @internal Navigation generation — see `navEpoch`. Not a public API. */
  get navigationEpoch(): number {
    return this.navEpoch;
  }

  get isNavigating(): boolean {
    return this.navigator.isNavigating;
  }

  /**
   * @internal `hook` runs once, when this router is destroyed. For work that waits for
   * something which may never come: `afterEach` hooks are dropped then, not called.
   */
  onDestroy(hook: () => void): () => void {
    this.cleanup.push(hook);
    return () => {
      this.cleanup = this.cleanup.filter((fn) => fn !== hook);
    };
  }

  // Cleanup
  destroy(): void {
    this.destroyed = true;
    // Any async work holding an older epoch can never commit after teardown.
    this.navEpoch++;
    this.navigator.abort(ABORT_ROUTER_DESTROYED);
    this.stopReturning();
    for (const fn of this.cleanup) fn();
    this.cleanup = [];
    this.guards.clear();
    this.loader.clearCache();
    this.isReadySetter(false);
    this.headController?.dispose();
    this.headController = null;
    this.withdrawServerHead?.();
    this.withdrawServerHead = null;
    this.serverHeadRoute = null;
    this.scrollPositions.clear();
    this.endScroll();
    clearTimeout(this.lateTimer);
    this.busyOutlets.clear();
    this.failedOutlets.clear();
    this.showing.clear();
    this.held.clear();
    // Nothing is left to wait for. The waiting outlets are let go, not settled:
    // a router that replaces this one runs them again.
    endBootstrap(untracked(() => this.currentRouteGetter()));
    this.resolveReady();
  }

  // Cache management
  clearCache(): void {
    this.loader.clearCache();
  }

  clearErrorCache(): void {
    this.loader.clearErrors();
  }

  /**
   * The route table changed: a link to a named route may lead elsewhere now, and have
   * something else to preload, and the address may have another page. All looked at once
   * for the changes that are made together: each needs the whole table.
   */
  private tableChanged(): void {
    this.tableStale = true;
    if (this.tableUnread) return;
    this.tableUnread = true;
    queueMicrotask(() => {
      this.readTable();
      this.tableRevisionSetter((revision) => revision + 1);
      routesChanged();
    });
  }

  /** @internal Ask for the page that the table has for the address by now, if that has not been done. */
  readTable(): void {
    if (!this.tableUnread) return;
    this.tableUnread = false;
    this.askLate();
  }

  // Route management
  updateRoutes(routes: RouteDef[]): void {
    this.matcher.rebuild(normalizeRoutes(routes));
    this.clearCache();
    this.tableChanged();
  }

  /**
   * Add a route dynamically at runtime. The `{ path, lazy }` shorthand is
   * accepted here exactly as in `createRouter()`; `parentPath` is the full
   * path of the parent record to nest it under.
   *
   * One that has the path of a route that is there, under the same parent, takes its
   * place: the aliases and the name of that one lead to it from then on. The children of
   * that one keep the layout and the guards they were declared with, but for an index
   * route: the new one is what its path shows, so give it one of its own. To start
   * without the children, call `removeRoute()` first.
   */
  addRoute(route: RouteDef, parentPath?: string): void {
    const [record] = normalizeRoutes([route]);
    this.matcher.addRoute(record, parentPath);
    // The modules loaded so far stay, except for a record that was here before:
    // it may have another component now.
    this.loader.forget(record);
    this.clearErrorCache();
    this.tableChanged();
  }

  /**
   * Remove a route by path, with everything nested in it. Another route that has
   * the path as an alias keeps it; it is removed itself if the path is no route's own.
   * `""` is a layout without a path, `"/"` the page beside or in it.
   */
  removeRoute(path: string): void {
    this.matcher.removeRoute(path);
    this.clearErrorCache();
    // Another route may match a link's target now.
    this.tableChanged();
  }

  /**
   * Get the reactive route getter for tracking.
   */
  get routeGetter(): () => RouteContext {
    return this.currentRouteGetter;
  }
}
