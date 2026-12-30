/** Loads the components of routes, and remembers what has loaded or failed. */

import { inScope } from "../../core/rendering/adoptScope";
import { runWithOwnerScope } from "../../reactivity/track";
import { unlessClosed } from "./gate";
import { LAZY_MARKER } from "./preload";
import { ownedTransaction, type RouteScope } from "./scope";
import type { AsyncComponent, Component, LazyComponent, RouteDef } from "./types";

/**
 * LRU Cache implementation with automatic cleanup
 */
class LRUCache<K, V> {
  private cache = new Map<K, V>();
  private readonly maxSize: number;

  constructor(maxSize: number = 100) {
    this.maxSize = Math.max(1, maxSize);
  }

  get(key: K): V | undefined {
    const value = this.cache.get(key);
    if (value !== undefined) {
      // Move to end (most recently used)
      this.cache.delete(key);
      this.cache.set(key, value);
    }
    return value;
  }

  set(key: K, value: V): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= this.maxSize) {
      // Remove least recently used
      const firstKey = this.cache.keys().next().value;
      if (firstKey !== undefined) {
        this.cache.delete(firstKey);
      }
    }
    this.cache.set(key, value);
  }

  has(key: K): boolean {
    return this.cache.has(key);
  }

  delete(key: K): boolean {
    return this.cache.delete(key);
  }

  clear(): void {
    this.cache.clear();
  }

  get size(): number {
    return this.cache.size;
  }
}

/**
 * Component loader with caching and error recovery
 */
/**
 * How the router will produce an instance of a route's component.
 *
 * Deliberately never holds an `Element`: an instance produced by one invocation
 * must never become a reusable factory. (LOAD-002)
 *
 * The two kinds are structural, not provisional:
 *
 * - `factory` — invoke once per instance, only when an instance is needed.
 *   Everything unbranded lands here: synchronous, `async`, and
 *   Promise-returning component factories alike.
 * - `deferred` — an **explicitly branded** `lazy()` module loader. This is the
 *   only kind preload may execute. (LOAD-004)
 */
export type RoutePlan = FactoryPlan | DeferredPlan;

interface PlanKey {
  /** The record's place in the cache, also if it has been forgotten since (see `ComponentLoader.forget`). */
  key: string;
}

interface FactoryPlan extends PlanKey {
  kind: "factory";
  component: Component;
}

interface DeferredPlan extends PlanKey {
  kind: "deferred";
  load: AsyncComponent | LazyComponent;
}

/** An import in flight, and whether a preload started it (see `resolveModuleFactory`). */
interface ModuleLoad {
  promise: Promise<unknown>;
  hint: boolean;
}

export class ComponentLoader {
  private static readonly MAX_ERROR_ENTRIES = 256;
  private planCache: LRUCache<string, RoutePlan>;
  private errorCache = new Map<string, { timestamp: number; count: number }>();
  private loadingPromises = new Map<string, Promise<RoutePlan>>();
  // In-flight *module* resolutions for deferred plans, so concurrent first
  // mounts of a lazy route do not each run the loader arrow.
  private moduleLoads = new Map<string, ModuleLoad>();
  private retryDelay: number;
  // Stable per-route-definition id. Caching by the RESOLVED path (e.g.
  // /users/123) gave the cache one entry per visited URL, so parameterized
  // routes thrashed/evicted and the component was reloaded every navigation.
  // Keying by route-definition identity makes the cache effective again.
  private routeKeys = new WeakMap<RouteDef, string>();
  private keyCounter = 0;
  // Advanced by `clearCache()`. A load that started before keeps its result
  // for its own caller, but writes no cache or error state of the new epoch.
  private epoch = 0;

  constructor(cacheSize = 50, retryDelay = 1000) {
    this.planCache = new LRUCache(cacheSize);
    this.retryDelay = retryDelay;
  }

  private keyFor(route: RouteDef): string {
    let key = this.routeKeys.get(route);
    if (key === undefined) {
      key = `route#${this.keyCounter++}`;
      this.routeKeys.set(route, key);
    }
    return key;
  }

  /**
   * Resolve the route's **plan** — how to produce an instance — without ever
   * instantiating a component to inspect it.
   *
   * Loading a route component and instantiating one are separate operations.
   * The loader never invokes a user component factory merely to validate its
   * return type; validation happens on the instance that will actually be
   * mounted. (LOAD-001)
   *
   * `hint` is set for a preload, whose failure is not recorded (see `noteError`).
   */
  async loadPlan(route: RouteDef, routePath: string, hint = false): Promise<RoutePlan> {
    if (!("component" in route)) {
      throw new Error(`Route ${routePath} does not have a component`);
    }

    const comp = route.component;
    const cacheKey = this.keyFor(route);

    const cached = this.planCache.get(cacheKey);
    if (cached) return cached;

    const existingPromise = this.loadingPromises.get(cacheKey);
    if (existingPromise) return existingPromise;

    this.assertNotHot(cacheKey);

    const epoch = this.epoch;
    const loadingPromise = this.doLoadPlan(comp, routePath, cacheKey);
    this.loadingPromises.set(cacheKey, loadingPromise);

    try {
      const plan = await loadingPromise;
      if (epoch === this.epoch) {
        this.planCache.set(cacheKey, plan);
        this.errorCache.delete(cacheKey); // Clear error on success
      }
      return plan;
    } catch (error) {
      if (!hint && epoch === this.epoch) this.noteError(cacheKey);
      throw error;
    } finally {
      // Only its own: `clearCache()` may have made room for a newer load.
      if (this.loadingPromises.get(cacheKey) === loadingPromise) this.loadingPromises.delete(cacheKey);
    }
  }

  /** Load `route` and its children anew the next time. What they are loading now is not kept. */
  forget(route: RouteDef): void {
    this.routeKeys.delete(route);
    for (const child of route.children ?? []) this.forget(child);
  }

  /** Whether rendering `route` has to import a module first. Decided by the `lazy()` brand and the cache. */
  needsModule(route: RouteDef): boolean {
    return (
      "component" in route &&
      this.isDeferredModule(route.component) &&
      this.planCache.get(this.keyFor(route))?.kind !== "factory"
    );
  }

  /** Reject early while a recent load failure for this route is still hot. */
  private assertNotHot(cacheKey: string): void {
    const errorInfo = this.errorCache.get(cacheKey);
    if (errorInfo && Date.now() - errorInfo.timestamp < this.retryDelay) {
      throw new Error(`Component loading failed recently, retry in ${this.retryDelay}ms`);
    }
  }

  /**
   * Record a load failure, which holds back the next load of the route for
   * `errorRetryDelay`. Only a load that something was waiting to render: a
   * preload is a hint, and one that failed must not decide what the navigation
   * after it shows. Keyed by route-definition id, so the map is bounded
   * by the number of route definitions; still capped defensively, evicting the
   * oldest.
   */
  private noteError(cacheKey: string): void {
    const currentError = this.errorCache.get(cacheKey) || { timestamp: 0, count: 0 };
    if (!this.errorCache.has(cacheKey) && this.errorCache.size >= ComponentLoader.MAX_ERROR_ENTRIES) {
      const oldest = this.errorCache.keys().next().value;
      if (oldest !== undefined) this.errorCache.delete(oldest);
    }
    this.errorCache.set(cacheKey, { timestamp: Date.now(), count: currentError.count + 1 });
  }

  /**
   * Classify without instantiating.
   *
   * The `lazy()` brand decides, and nothing else: a branded loader is
   * `deferred`, everything else is a `factory`. No inspection of the function's
   * type or source is involved, so an unbranded factory can never become
   * preload-executable. (LOAD-004)
   *
   * An unbranded factory that happens to resolve to a module — an un-marked
   * `async () => ({ default: Page })` — still works: that is unwrapped during
   * real instantiation, where the produced value is used rather than discarded.
   */
  private async doLoadPlan(
    comp: Component | AsyncComponent | LazyComponent,
    routePath: string,
    key: string,
  ): Promise<RoutePlan> {
    if (typeof comp !== "function") {
      throw new Error(`Component for route "${routePath}" must be a function, got ${typeof comp}`);
    }
    // Only a *module loader* is deferred, because only a module loader has
    // something to fetch that is separable from running the component.
    // Everything else — a synchronous factory, a direct `AsyncComponent`, a
    // plain arrow returning a promise — is a factory whose sole job is to
    // produce an instance, so there is nothing to preload without invoking user
    // code. Those become preload no-ops by construction. (LOAD-003)
    //
    // Runtime thenable detection at instantiation handles every async shape,
    // applied to the real invocation rather than to a probe. (RC-003)
    if (!this.isDeferredModule(comp)) {
      return { kind: "factory", component: comp as Component, key };
    }
    return { kind: "deferred", load: comp as AsyncComponent | LazyComponent, key };
  }

  /**
   * Create **one** real route component instance, validating what will actually
   * be mounted.
   *
   * A `deferred` plan is upgraded once its module has resolved, so the import
   * happens once and later mounts call the module's factory directly.
   */
  async instantiate(plan: RoutePlan, routePath: string, scope?: RouteScope): Promise<Element> {
    if (plan.kind === "factory") {
      return this.instantiateFactory(plan.component, plan.key, routePath, scope);
    }

    const factory = await unlessClosed(this.resolveModuleFactory(plan, routePath, scope), scope?.gate);
    return this.instantiateFactory(factory, plan.key, routePath, scope);
  }

  /**
   * Resolve a deferred plan's module and cache the factory it exports —
   * **without invoking that factory**.
   *
   * Shared by instantiation and preloading, so a preload racing a navigation to
   * the same route imports the module once. A deferred plan is only ever a
   * module loader (see `isDeferredModule`), so a resolution that is not
   * module-shaped is a configuration error and is reported as one.
   *
   * A preload (`hint`) that fails concerns nobody but its caller: it is not
   * recorded, and an instantiation that had joined its import loads the module
   * once more, on its own, before failing. Unless the reader has gone elsewhere
   * (`scope.abandoned`): nobody is waiting then.
   */
  private async resolveModuleFactory(
    plan: DeferredPlan,
    routePath: string,
    scope?: RouteScope,
    hint = false,
    retry = false,
  ): Promise<Component> {
    const cacheKey = plan.key;

    // Someone (a preload, or an earlier mount) may already have upgraded it.
    const cached = this.planCache.get(cacheKey);
    if (cached && cached.kind === "factory") return cached.component;

    this.assertNotHot(cacheKey);

    const epoch = this.epoch;
    let load = this.moduleLoads.get(cacheKey);
    if (load === undefined || (retry && load.hint)) {
      // Reserved before the loader runs: one that calls `clearCache()` and asks
      // for the route again gets a load of the new epoch, not this one put back
      // after the clear. A preload it starts without clearing joins this one.
      let begin!: (load: unknown) => void;
      const promise = new Promise<unknown>((resolve) => {
        begin = resolve;
      });
      load = { promise, hint };
      this.moduleLoads.set(cacheKey, load);
      try {
        begin(plan.load());
      } catch (error) {
        begin(Promise.reject(error));
      }
    }

    let resolved: unknown;
    try {
      resolved = await load.promise;
    } catch (error) {
      if (!hint && !retry && load.hint) {
        this.dropLoad(cacheKey, load);
        if (scope?.abandoned) throw error;
        return this.resolveModuleFactory(plan, routePath, scope, false, true);
      }
      if (!hint && epoch === this.epoch) this.noteError(cacheKey);
      throw error;
    } finally {
      this.dropLoad(cacheKey, load);
    }

    const factory = this.extractFactory(resolved, routePath);
    if (epoch === this.epoch) this.planCache.set(cacheKey, { kind: "factory", component: factory, key: cacheKey });
    return factory;
  }

  /** Forget a settled import. Only that one: `clearCache()` or a retry may have made room for a newer load. */
  private dropLoad(cacheKey: string, load: ModuleLoad): void {
    if (this.moduleLoads.get(cacheKey) === load) this.moduleLoads.delete(cacheKey);
  }

  /** The factory of `route`, its module imported first. As for a preload, a failure is not recorded. */
  async loadFactory(route: RouteDef, routePath: string): Promise<Component> {
    const plan = await this.loadPlan(route, routePath, true);
    return plan.kind === "factory" ? plan.component : this.resolveModuleFactory(plan, routePath, undefined, true);
  }

  /**
   * Invoke a factory exactly once and validate the instance it produced.
   *
   * A factory may turn out to resolve to a *module* rather than an Element —
   * an un-marked `async () => ({ default: Page })` is indistinguishable from a
   * component factory until it runs. That is settled here, on the real
   * invocation, and the plan is upgraded so later mounts skip the extra hop.
   * `depth` bounds that unwrapping; a module whose default is itself a module
   * is a configuration error, not something to chase.
   */
  private async instantiateFactory(
    component: Component,
    cacheKey: string,
    routePath: string,
    scope: RouteScope | undefined,
    depth = 0,
  ): Promise<Element> {
    // Every user factory call passes the scope's gate first — a cached plan's
    // factory, one a module just resolved to, one unwrapped from a module a
    // factory returned. While the outlet's branch is paused the call waits
    // (the module stays cached) and runs once the branch resumes; if it ends,
    // or the outlet's pass was superseded meanwhile, the instantiation is
    // cancelled with an `AbortError` — never shown as a component failure.
    // With no wait, nothing is awaited: an active scope invokes synchronously.
    //
    // A resume notification is a reason to look again, not a permission: the
    // branch may pause again before this continuation runs. So the state is
    // re-read after every wait, and the factory is invoked synchronously after
    // the last check — paused, ended, superseded and current are all decided
    // in the same turn as the call.
    const epoch = this.epoch;
    const gate = scope?.gate;
    if (gate) {
      while (gate.held()) if (!(await gate.until())) throw gate.cancellation();
      if (scope?.current?.() === false) throw gate.cancellation();
    }

    // The factory runs in the instance's route scope, so everything it creates
    // reads the route this instance was committed with (see `RouteScope`), and
    // as the instance's structural owner, so a `lifecycleScope()` it captures
    // is the instance's: paused with the branch holding the outlet, ended when
    // the instance is replaced. Nothing stays installed across an `await`:
    // both are entered around this synchronous call only.
    const owner = scope?.owner;
    //
    // And as a transaction, which stays undecided until the instance is known:
    // a component that throws, rejects or produces no instance gives back what
    // it registered, because the error view takes its place. For an async one,
    // that is what it registered before its first `await`. So does one whose
    // instance is abandoned first (see `ownedTransaction`).
    let end: ((ok: boolean) => void) | undefined;
    const invoke = () => {
      const [made, finish] = ownedTransaction(() => (scope ? runWithOwnerScope(scope, component) : component()));
      end = finish;
      return made;
    };
    const build = owner ? () => owner.run(invoke) : invoke;

    let ok = false;
    try {
      const result = scope?.adopt ? inScope(scope.adopt, build) : build();
      // Runtime thenable detection on the *real* invocation — never a second,
      // speculative call made only to classify. (RC-003)
      let value: Element = result;
      if (this.isThenable(result)) {
        scope?.waiting?.();
        value = await (result as unknown as Promise<Element>);
      }
      if (this.isElement(value)) {
        ok = true;
        return value;
      }

      // A module in place of an instance. What this call registered may be
      // what the export mounts (a view it built and hands over), so the
      // instance the export produces decides for both.
      if (depth === 0 && this.isFactoryLike(value)) {
        const factory = this.extractFactory(value, routePath);
        if (epoch === this.epoch) this.planCache.set(cacheKey, { kind: "factory", component: factory, key: cacheKey });
        const instance = await this.instantiateFactory(factory, cacheKey, routePath, scope, depth + 1);
        ok = true;
        return instance;
      }

      return this.notAnElement(routePath, value);
    } finally {
      end?.(ok);
    }
  }

  private notAnElement(routePath: string, value: unknown): never {
    throw new Error(`Component for route "${routePath}" must return Element, got ${typeof value}`);
  }

  /**
   * Something `extractFactory` can turn into a component factory: a bare
   * callable, or a module namespace carrying a callable `default`. Both are
   * long-supported shapes for an async loader's resolution.
   */
  private isFactoryLike(value: unknown): boolean {
    if (typeof value === "function") return true;
    return (
      typeof value === "object" && value !== null && typeof (value as { default?: unknown }).default === "function"
    );
  }

  /**
   * Pull a factory out of a resolved lazy module **without calling it**. Only
   * what can be checked without running user code is checked here: that a
   * default export exists and is callable.
   */
  private extractFactory(result: unknown, routePath: string): Component {
    if (typeof result === "function") return result as Component;
    if (
      typeof result === "object" &&
      result !== null &&
      typeof (result as { default?: unknown }).default === "function"
    ) {
      return (result as { default: Component }).default;
    }
    throw new Error(`Invalid component module for route "${routePath}"`);
  }

  /**
   * Prepare explicitly deferred route code without creating a component
   * instance or any DOM.
   *
   * Only routes explicitly branded as deferred — a loader wrapped in `lazy()` —
   * are resolved during preload. Direct component factories, whether
   * synchronous, `async`, or Promise-returning, are `factory` plans and
   * therefore require no preload work at all.
   *
   * ```text
   * factory plan   → preload no-op
   * deferred plan  → resolve module → cache factory → no component invocation
   * ```
   *
   * Deferred module resolution caches the component factory the module exports
   * **without invoking it**. (LOAD-004)
   *
   * Rejects when the module cannot be loaded, and leaves no trace of that.
   */
  async preloadPlan(route: RouteDef, routePath: string): Promise<void> {
    const plan = await this.loadPlan(route, routePath, true);
    // A directly supplied factory — synchronous, `async`, or plain
    // promise-returning — has no separately loadable code. Invoking it to
    // "warm" anything would run application code and create an instance, which
    // is precisely what preloading must not do. No-op. (LOAD-003)
    if (plan.kind === "factory") return;

    // Import the module and cache its factory *uninvoked*. Shares the in-flight
    // load with any concurrent navigation to the same route.
    await this.resolveModuleFactory(plan, routePath, undefined, true);
  }

  private isThenable(value: unknown): boolean {
    return (
      (typeof value === "object" || typeof value === "function") &&
      value !== null &&
      typeof (value as { then?: unknown }).then === "function"
    );
  }

  /**
   * Is this route component an **explicitly declared module loader**?
   *
   * Preload is the only place SibuJS executes a route function before the
   * router needs an instance, so permission to do that must be explicit. The
   * brand stamped by `lazy()` is the sole authority.
   *
   * Everything the loader once inferred is deliberately *not* a signal:
   *
   * - `constructor.name === "AsyncFunction"` — cannot distinguish
   *   `async () => import("./Page")` from `async () => div()`. Treating the
   *   latter as a module loader is what made preload invoke user
   *   components. (LOAD-003)
   * - `toString().includes("import(")` — source text is a representation, not
   *   semantics. An ordinary component with `"import('./x')"` in a string, a
   *   template literal, or a comment was executed during preload; and the same
   *   text can vanish under a bundler that rewrites dynamic imports into its
   *   own chunk-loader calls. Both directions are wrong, and no better regex
   *   fixes that — the defect is source inspection itself. (LOAD-004)
   *
   * A brand is metadata: it survives TypeScript, every bundler, and
   * minification, because it is part of runtime behaviour rather than syntax.
   */
  private isDeferredModule(comp: Component | AsyncComponent | LazyComponent): boolean {
    return (comp as { [LAZY_MARKER]?: boolean })[LAZY_MARKER] === true;
  }

  private isElement(value: unknown): value is Element {
    return value instanceof Element;
  }

  clearErrors(): void {
    this.errorCache.clear();
  }

  clearCache(): void {
    this.epoch++;
    // A plan handed out before this keeps its key, which is nobody's from now on.
    this.routeKeys = new WeakMap();
    this.planCache.clear();
    this.errorCache.clear();
    this.loadingPromises.clear();
    this.moduleLoads.clear();
  }
}
