/** The passes of an outlet, and what it shows while a page is on its way. */

import { dispose, openDisposerTransaction } from "../../core/rendering/dispose";
import { hydrationOwners } from "../../core/rendering/hydrationHooks";
import { beginLoading } from "../../core/rendering/range";
import { isServer } from "../../core/ssr-context";
import { bindOwnerScope, structuralBinding, untracked } from "../../reactivity/track";
import type { StructuralBinding } from "../../reactivity/track-core";
import { whenAnchorAttached } from "./attach";
import { type PauseGate, whenActive } from "./gate";
import type { SibuRouter } from "./sibuRouter";
import type { RouterOptions } from "./types";
import { NOOP, timerDelay } from "./utils";

/**
 * `beginLoading()` for an outlet, which also tells the router while a pass is on
 * its way to an outcome: `start()` at the beginning of each pass, `done()` once
 * its page (or what stands for it) is in place, `cancel()` when nothing will be.
 */
export function outletProgress(anchor: Node, gate: PauseGate, again: () => void = NOOP) {
  const first = beginLoading(anchor);
  let router: SibuRouter | null = null;
  const end = (gone = false): void => {
    const told = router;
    router = null;
    told?.outletIdle?.(anchor, gone);
  };
  let once = false;
  let failedOn: SibuRouter | null = null;
  const forgetFailure = (): void => {
    failedOn?.outletFailed?.(anchor, null);
    failedOn = null;
  };
  const failed = (): void => {
    failedOn = router;
    router?.outletFailed?.(anchor, again);
  };
  const done = (): void => {
    once = true;
    first.done();
    end();
  };
  return {
    /** `page`: what an earlier pass left on screen. */
    start: (next: SibuRouter, page: Node | null): void => {
      forgetFailure();
      if (router !== next) end(true);
      router = next;
      // Optional, as below: the router may be of an older copy (see `_routerRef`).
      next.outletBusy?.(anchor, gate, page as Element | null);
    },
    /** Whether a pass has reached its outcome yet. */
    once: (): boolean => once,
    done: (): void => {
      forgetFailure();
      done();
    },
    /** The pass failed, and an error view stands for its page. A navigation to the route tries `again`. */
    failShown: (): void => {
      failed();
      done();
    },
    cancel: (): void => {
      first.cancel();
      forgetFailure();
      end(true);
    },
    /**
     * The pass failed, and `page` is what an earlier one left on screen. It stays
     * there, so for the router the current route's page has still not come. A
     * navigation to that route makes the outlet try `again`.
     */
    fail: (page: Node | null): void => {
      first.cancel();
      failed();
      if (page === null) end(true);
    },
  };
}

/** Milliseconds `Route()` waits for a page before it shows a loading view. */
const LOADING_DELAY = 200;

/**
 * The default loading view. Unstyled, and in the document flow: the framework
 * ships no visual styles, and an inline `position` would win over the rules
 * applications write for these class names.
 */
function defaultLoadingView(): Element {
  const view = document.createElement("div");
  view.className = "route-loading";
  view.setAttribute("role", "status");
  view.setAttribute("aria-label", "Loading route");

  const spinner = document.createElement("div");
  spinner.className = "route-loading-spinner";
  spinner.setAttribute("aria-hidden", "true");

  const text = document.createElement("span");
  text.textContent = "Loading...";
  text.className = "route-loading-text";

  view.appendChild(spinner);
  view.appendChild(text);
  return view;
}

/** An outlet's loading view (see `RouterOptions.loading`). */
interface LoadingView {
  /** The pass waits for its page (the `first` of the outlet): show the view, once the delay has passed. Once per wait. */
  start(options: RouterOptions["loading"], first: boolean): void;
  /** The wait is over: the view is disposed and removed, or never shown. Runs application code. */
  stop(): void;
  /** The view on screen, if any. */
  node(): Node | null;
}

export function loadingView(anchor: Node, gate: PauseGate): LoadingView {
  let node: Node | null = null;
  let owner: StructuralBinding | null = null;
  // The wait in progress. Compared by identity, so a timer or a `render()` that
  // outlived its wait knows.
  interface Wait {
    timer?: ReturnType<typeof setTimeout>;
    /** Stops waiting for a place to show the view. */
    unplaced?: () => void;
  }
  let wait: Wait | null = null;
  // The adoptions this outlet is a part of, not every one on the page.
  const adopting = hydrationOwners();

  // In the outlet's owner scope: a delayed view is built from a timer.
  const show = bindOwnerScope((current: Wait, render: () => Element): void => {
    if (wait !== current) return;
    if (!anchor.parentNode) {
      current.unplaced = whenAnchorAttached(anchor, () => whenActive(gate, () => show(current, render)));
      return;
    }
    // The view's own lifecycle, nested under the branch holding the outlet, as
    // the fallback of a `Suspense` is; `stop()` ends it.
    const lifecycle = gate.run(() => structuralBinding(NOOP));
    owner = lifecycle;
    let view: Element | null = null;
    try {
      // Untracked: the outlet's pass may be the caller, and what the view reads
      // is no dependency of it.
      const [built, end] = untracked(() => lifecycle.run(() => openDisposerTransaction(render)));
      const valid = (built as Node | null)?.nodeType === 1;
      end(valid);
      if (!valid) throw new TypeError("`loading.render` must return an Element");
      view = built;
    } catch (error) {
      console.error("[Route] Loading view failed:", error);
    }
    // `render()` is application code: it may have ended the wait.
    const parent = wait === current ? anchor.parentNode : null;
    if (view === null || !parent) {
      if (view) dispose(view);
      if (owner === lifecycle) owner = null;
      lifecycle.stop();
      return;
    }
    // Recorded before the insertion, as a page is.
    node = view;
    parent.insertBefore(view, anchor.nextSibling);
  });

  return {
    start: (options, first) => {
      if (wait !== null || options === false) return;
      // Adopting server markup: the server's rendered route stays on screen
      // while its chunk loads, instead of a loading view beside it.
      if (first && adopting.some((session) => session.open)) return;
      const current: Wait = {};
      wait = current;
      const render = options?.render ?? defaultLoadingView;
      // A server render has no later: what is not there when it is serialized
      // is not in the markup.
      const delay = isServer() ? 0 : (options?.delay ?? LOADING_DELAY);
      // A branch paused when the delay ends keeps what it shows.
      if (delay > 0) current.timer = setTimeout(() => whenActive(gate, () => show(current, render)), timerDelay(delay));
      else show(current, render);
    },
    stop: () => {
      clearTimeout(wait?.timer);
      wait?.unplaced?.();
      wait = null;
      const view = node;
      const lifecycle = owner;
      node = null;
      owner = null;
      if (view === null && lifecycle === null) return;
      untracked(() => {
        if (view) {
          dispose(view);
          view.parentNode?.removeChild(view);
        }
        lifecycle?.stop();
      });
    },
    node: () => node,
  };
}
