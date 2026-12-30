/** Route instances: the scope each page is built in, and the route it sees. */

import { notifyNavigation } from "../../browser/urlWrites";
import type { AdoptScope } from "../../core/rendering/adoptScope";
import { dispose, openDisposerTransaction, registerDisposer } from "../../core/rendering/dispose";
import { signal } from "../../core/signals/signal";
import { captureFrozen, getOwnerScope, runWithOwnerScope, structuralBinding, untracked } from "../../reactivity/track";
import type { StructuralBinding } from "../../reactivity/track-core";
import { globalSingleton } from "../../utils/globalSingleton";
import type { OutletWait } from "./bootstrap";
import type { PauseGate } from "./gate";
import { _routerRef } from "./instance";
import type { RoutePlan } from "./loader";
import type { SibuRouter } from "./sibuRouter";
import type { RouteContext, RouteDef } from "./types";
import { NOOP } from "./utils";

const ROUTE_SCOPE: unique symbol = Symbol.for("sibujs.routeScope.v1");

/**
 * The route one mounted route instance was committed with.
 *
 * A navigation commits the router's route first; the outlet swaps the
 * component afterwards — a microtask later for a synchronous page, a whole
 * chunk download later for a lazy one. If route instances read the
 * router-global route, the outgoing page re-runs its effects against the
 * INCOMING route's params in that window, and its teardown sees them too.
 *
 * So each instance reads its own scope instead. Outlets create one per
 * instance, run the component factory in it (an owner scope, see
 * reactivity/track-core.ts, so every computation the page creates — now or
 * later, through its directives — inherits it), and then:
 *
 * - an instance the outlet KEEPS across a navigation (same record and instance
 *   key: a query/hash-only change, or a layout whose child changed) is handed
 *   the new route — it follows the navigation, as before;
 * - an instance being REPLACED is never updated: it keeps observing its own
 *   route until it is disposed, and its teardown runs in its scope;
 * - a KeepAlive view keeps its route while cached and gets the new route when
 *   it is shown again.
 *
 * Once the instance is disposed the scope is released: a computation that
 * outlived it (an app-lifetime derived that happened to be created while the
 * page rendered) is not the page's, and falls back to the router-global route.
 */
export class RouteScope {
  /** Marks a scope of any copy of this module (see `activeRouteScope`). */
  readonly [ROUTE_SCOPE] = true;
  /** Creation scope the instance is built in (adopting hydration); see `adoptScope`. */
  adopt: AdoptScope | null = null;
  /**
   * The outlet's pause gate: while the branch holding the outlet is paused (it
   * began a leave and may still be taken back), a lazy module that resolves
   * does not get its factory invoked yet; instantiation waits for the branch
   * to resume, and is cancelled if it ends.
   */
  gate: PauseGate | null = null;
  /** Whether the outlet pass this instance is for is still the current one. */
  current: (() => boolean) | null = null;
  /** The outlet started another pass, or is gone, before this instance was there. */
  abandoned = false;
  /** Called when the component turns out to be async: its element is still to come. */
  waiting: (() => void) | null = null;
  /**
   * The instance's structural owner, nested under the outlet's: its factory
   * runs as it, so what it creates is paused with the branch holding the
   * outlet, and ends (`lifecycleScope()` work included) with the instance.
   */
  owner: StructuralBinding | null = null;
  /** Which record of `route.matched` the instance renders. */
  depth = 0;
  private readonly get: () => RouteContext | null;
  private readonly set: (route: RouteContext | null) => void;
  private released = false;

  constructor(route: RouteContext) {
    const [get, set] = signal<RouteContext | null>(route);
    this.get = get;
    this.set = set;
  }

  /** The instance's route, or `null` once released. Reactive. */
  read(): RouteContext | null {
    return this.get();
  }

  /** For `urlState()`: what the page has left behind is not of a page any more (see `notifyNavigation()`). */
  isGone(): boolean {
    return this.released;
  }

  /** The address is not the page's. */
  isLeft(): boolean {
    const own = untracked(() => this.get());
    return own !== null && (_routerRef.current?.isLeft?.(own) ?? false);
  }

  /** The same for one that the browser has moved to, before the router has. */
  isElsewhere(): boolean {
    const own = untracked(() => this.get());
    return own !== null && (_routerRef.current?.isElsewhere?.(own) ?? false);
  }

  /** Hand a kept instance the route of the navigation that kept it. */
  update(route: RouteContext): void {
    if (!this.released) this.set(route);
  }

  /**
   * Called when the instance is disposed. The switch to "no scope" is
   * published a microtask later, once the whole dispose has finished: a
   * teardown the instance registered after this one (an `onMount` effect, say)
   * may still be alive at this point, and must not re-run against the
   * router-global route on its way out.
   */
  release(): void {
    if (this.released) return;
    this.released = true;
    queueMicrotask(() => this.set(null));
  }
}

/**
 * `openDisposerTransaction` that also ends as failed when the structural owner
 * it is opened under ends first: content still pending when its outlet or
 * boundary is torn down, or its route left, gives back what it registered at
 * once, not when (or if) it settles.
 */
export function ownedTransaction<T>(build: () => T): [T, (ok: boolean) => void] {
  const owner = captureFrozen();
  const [made, end] = openDisposerTransaction(build);
  // Untracked: the owner may end inside a tracked run, and the rollback runs
  // teardowns, whose reads are no dependency of that run.
  const unwatch = owner.onEnd(() => untracked(() => end(false)));
  return [
    made,
    (ok) => {
      unwatch();
      end(ok);
    },
  ];
}

/** The route scope of whichever route instance owns the running code, if any. */
export function activeRouteScope(): RouteScope | null {
  const scope = getOwnerScope();
  // By mark, not `instanceof`: a duplicate copy of this module has its own class.
  return typeof scope === "object" && scope !== null && ROUTE_SCOPE in scope ? (scope as RouteScope) : null;
}

/**
 * The route as the caller should see it: its route instance's committed route
 * when it runs inside one, otherwise the router's current route.
 */
export function scopedRoute(router: SibuRouter): RouteContext {
  const scope = activeRouteScope();
  if (scope) {
    const committed = scope.read();
    if (committed !== null) return committed;
  }
  return router.currentRoute;
}

// What an outlet's level is read from (see `outletDepth`). Shared by duplicate
// copies of this module, as the router is: an outlet of one copy may sit in an
// instance that an outlet of another copy rendered, and must know its level.
export const { instanceScopes, building, outletLevels } = globalSingleton(
  Symbol.for("sibujs.router.instances.v1"),
  () => ({
    /** Scope of every mounted route instance, by the instance's root node. */
    instanceScopes: new WeakMap<Node, RouteScope>(),
    /** Per router: how many instances are being built, and the outlets waiting for one of them. */
    building: new WeakMap<SibuRouter, { count: number; adopting: number; waiting: Set<OutletWait> }>(),
    /** The level of each outlet that has been placed, by its anchor. */
    outletLevels: new WeakMap<Node, number>(),
  }),
);

/**
 * Create one route instance for `route`, inside a fresh scope, and bind the
 * scope's lifetime to the node: disposing the node releases it — after every
 * teardown the node owns has run, so the teardown still reads the instance's
 * own route.
 */
export async function instantiateScoped(
  router: SibuRouter,
  plan: RoutePlan,
  routeDef: RouteDef,
  routePath: string,
  route: RouteContext,
  adopt: AdoptScope | null = null,
  gate: PauseGate | null = null,
  current: (() => boolean) | null = null,
  depth = 0,
  waiting: (() => void) | null = null,
): Promise<Element> {
  const scope = new RouteScope(route);
  scope.depth = depth;
  scope.adopt = adopt;
  scope.gate = gate;
  scope.current = current;
  scope.waiting = waiting;
  // The instance's lifecycle: created now, under the outlet's structural
  // owner (re-entered explicitly — this runs after an `await`), and ended
  // with the instance, not with whatever shell encloses the outlet.
  const owner = gate ? gate.run(() => structuralBinding(NOOP)) : structuralBinding(NOOP);
  scope.owner = owner;
  let builds = building.get(router);
  if (builds === undefined) building.set(router, (builds = { count: 0, adopting: 0, waiting: new Set() }));
  builds.count++;
  if (adopt) builds.adopting++;
  // Abandoned with the pass it is for: a newer pass or the outlet's teardown
  // ends the lifecycle of an instance still being built, and with it what the
  // instance registered so far, without waiting for it to settle.
  const abandon = gate?.onNext(() => {
    scope.abandoned = true;
    owner.stop();
  });
  let node: Element;
  try {
    node = await router.instantiateComponent(plan, routeDef, routePath, scope);
    if (node) {
      instanceScopes.set(node, scope);
      registerDisposer(node, () => {
        owner.stop();
        scope.release();
      });
    } else owner.stop();
  } catch (error) {
    owner.stop();
    throw error;
  } finally {
    abandon?.();
    builds.count--;
    if (adopt) builds.adopting--;
    for (const wait of [...builds.waiting]) {
      // An earlier retry may have disposed this outlet or re-run it.
      if (wait.list !== builds.waiting) continue;
      wait.cancel();
      wait.retry();
    }
  }
  return node;
}

/**
 * The first matched record an outlet may render: the one below the route
 * instance the outlet is in, or `top` when it is in none.
 *
 * An outlet built after an `await` in an async component has no owner scope, so
 * it looks for the instance around its anchor instead. While an instance is
 * still being built that may be the one the outlet is in, so the answer is
 * `null` and `wait` retries once it is done. Guessing there could render the same
 * layout inside itself without end. An outlet that is already in the document is
 * in no unfinished instance, unless that instance adopts server markup.
 */
export function outletDepth(
  router: SibuRouter,
  scope: RouteScope | null,
  anchor: Node,
  top: number,
  wait: OutletWait,
): number | null {
  let level = outletLevels.get(anchor);
  if (level !== undefined) return level;
  for (let n = anchor.parentNode; scope === null && n !== null; n = n.parentNode) scope = instanceScopes.get(n) ?? null;
  if (scope === null) {
    const builds = building.get(router);
    if (builds && (anchor.isConnected ? builds.adopting : builds.count) > 0) {
      wait.join(builds.waiting);
      return null;
    }
  }
  level = scope === null ? top : scope.depth + 1;
  // Fixed once the outlet is placed: a slow page it builds itself must not make
  // its next pass wait.
  if (anchor.parentNode !== null) outletLevels.set(anchor, level);
  return level;
}

/**
 * The index of the record an outlet renders, from `depth` down, or -1. Records
 * without a component of their own (a redirect with children) are passed over.
 */
export function renderedIndex(matched: readonly RouteDef[], depth: number): number {
  for (let i = depth; i < matched.length; i++) if ("component" in matched[i]) return i;
  return -1;
}

/** Forward a kept instance the route of the navigation that kept it. */
export function updateInstanceRoute(node: Node | null, route: RouteContext): void {
  const scope = node && instanceScopes.get(node);
  if (!scope) return;
  scope.update(route);
  notifyNavigation(scope);
}

/**
 * `dispose()` for a node an outlet owns: a route instance is torn down in its
 * own scope, so a teardown reading `route()` sees the route it was created for.
 */
export function disposeOwned(node: Node): void {
  const scope = instanceScopes.get(node);
  if (scope) runWithOwnerScope(scope, () => dispose(node));
  else dispose(node);
}
