import { DEV, devWarn } from "../core/dev";
import * as core from "./track-core";

// ---------------------------------------------------------------------------
// Reactive core — duplicate-instance-resilient facade.
//
// Under bundler dependency pre-bundling (Vite optimizeDeps / esbuild, and
// similar) this module routinely gets materialized TWICE on one page — once
// with the optimizer's `?v=<hash>` query and once raw. With plain per-copy
// module state, the two copies form two independent reactive "worlds": a
// `signal()` write routed through copy A notifies copy A's queue/subscriber
// lists, while a `track()` binding registered itself via copy B's
// `currentSubscriber`. The dependency edge crosses the instance boundary, the
// notification never lands, and reactivity silently dies.
//
// The fix, WITHOUT touching the hot path: the FIRST copy to load publishes its
// implementations (from ./track-core) on a `globalThis` registry keyed by a
// versioned `Symbol.for`; every later copy re-exports THOSE functions instead
// of its own. So exactly one copy's `track-core` code ever runs — using plain
// module-local `let`/`const` state, byte-identical to a single-instance build,
// with no shared-object indirection and therefore no perf cost — and all copies
// funnel through that single source of truth.
//
// (An earlier attempt that shared the *state* behind property/box access
// measurably regressed binding/effect creation — the hottest paths read and
// write the tracking context per edge. Sharing the *functions* avoids that
// entirely, because the duplicate copies' code simply never runs.)
//
// The `.v1` suffix is the LAYOUT version: bump it only on an incompatible change
// to what these functions expect of each other / of signal & subscriber objects,
// so mixed-version pages that are still layout-compatible keep sharing. Keep it
// in lockstep with batch.ts's sibling registry key.
// ---------------------------------------------------------------------------

// Build version stamped onto the registry. Mirrors the `__SIBU_DEV__` define
// pattern: the bundler may inline `__SIBU_VERSION__`; under the test runner /
// raw ESM it is undefined, so we fall back to "dev". Only used to enrich the
// multi-instance dev warning.
declare const __SIBU_VERSION__: string | undefined;
// The `__SIBU_VERSION__` branch only runs when a bundler inlined the define; the
// source test runner always takes the "dev" fallback, so that side is excluded.
/* v8 ignore next */
const _runtimeVersion = typeof __SIBU_VERSION__ !== "undefined" ? __SIBU_VERSION__ : "dev";

// Defined as `true` in the server bundle the pre-renderer builds for itself
// (`src/build/prerenderServer.ts`), and nowhere else.
declare const __SIBU_PRERENDER_DRIVER__: boolean | undefined;

interface ReactiveApi {
  suspendTracking: typeof core.suspendTracking;
  resumeTracking: typeof core.resumeTracking;
  isTrackingSuspended: typeof core.isTrackingSuspended;
  untracked: typeof core.untracked;
  retrack: typeof core.retrack;
  track: typeof core.track;
  reactiveBinding: typeof core.reactiveBinding;
  recordDependency: typeof core.recordDependency;
  cleanup: typeof core.cleanup;
  setMaxSubscriberRepeats: typeof core.setMaxSubscriberRepeats;
  setMaxDrainIterations: typeof core.setMaxDrainIterations;
  drainNotificationQueue: typeof core.drainNotificationQueue;
  queueSignalNotification: typeof core.queueSignalNotification;
  notifySubscribers: typeof core.notifySubscribers;
  getSubscriberCount: typeof core.getSubscriberCount;
  getSubscriberDeps: typeof core.getSubscriberDeps;
  forEachSubscriber: typeof core.forEachSubscriber;
  // Added after the first `.v1` release. A page whose first-loaded copy
  // predates them has no such entries; see the fallback on the exports below.
  getOwnerScope?: typeof core.getOwnerScope;
  runWithOwnerScope?: typeof core.runWithOwnerScope;
  bindOwnerScope?: typeof core.bindOwnerScope;
  structuralBinding?: typeof core.structuralBinding;
  captureFrozen?: typeof core.captureFrozen;
  holdSubtree?: typeof core.holdSubtree;
  settleComputedInputs?: typeof core.settleComputedInputs;
  queueBatchedNotification?: typeof core.queueBatchedNotification;
  drainBatchedNotifications?: typeof core.drainBatchedNotifications;
  currentOwnerToken?: typeof core.currentOwnerToken;
  version: string;
  __dupWarned?: boolean;
}

const REGISTRY_KEY = Symbol.for("sibujs.reactive.v1");

function resolveReactiveApi(): ReactiveApi {
  const g = globalThis as typeof globalThis & { [REGISTRY_KEY]?: ReactiveApi };
  const existing = g[REGISTRY_KEY];
  if (existing) {
    // A prior copy already published its API. By construction a single instance
    // evaluates this module exactly once, so reaching here means a SECOND copy
    // of the reactive runtime was loaded on this page. We delegate to the first
    // copy (reactivity keeps working), but the duplication is wasteful and a
    // sign of a bundler misconfig.
    //
    // Not when the versions match and the second copy is there on purpose:
    //
    // - The pre-renderer's server bundle. `sibujs/build` brought a runtime into
    //   the Node process with the Vite config, and the app is bundled with its
    //   own copy. Nothing is downloaded twice, and the app cannot change it.
    // - A test runner. `vi.resetModules()` / `jest.resetModules()` evaluates
    //   this module again on purpose, the copies share one runtime (see above),
    //   and the only cost the warning reports, downloaded bytes, does not exist
    //   in a test process. Vitest and Jest set `VITEST` / `JEST_WORKER_ID` in
    //   every worker.
    //
    // A different version still warns in both. Written inline behind `DEV`, so
    // production builds drop it with the rest of the branch.
    if (
      DEV &&
      !existing.__dupWarned &&
      !(
        existing.version === _runtimeVersion &&
        ((typeof __SIBU_PRERENDER_DRIVER__ !== "undefined" && __SIBU_PRERENDER_DRIVER__) ||
          (typeof process !== "undefined" && (process.env?.VITEST != null || process.env?.JEST_WORKER_ID != null)))
      )
    ) {
      existing.__dupWarned = true;
      devWarn(
        "Multiple instances of the reactive runtime detected on this page " +
          `(active: ${existing.version}, duplicate: ${_runtimeVersion}). Reactivity is NOT ` +
          "broken and no bundler configuration is required: every copy routes through the " +
          "first one via a global registry, so signal writes still reach subscribers " +
          "registered by any copy. This is only a SIZE issue — the duplicate copy's bytes " +
          "are downloaded and parsed for nothing. If you want them back, de-duplicate " +
          "sibujs in your bundler (Vite: resolve.dedupe: ['sibujs']). Mismatched VERSIONS " +
          "above are worth fixing regardless, since only the first one loaded is used.",
      );
    }
    return existing;
  }
  const local: ReactiveApi = {
    suspendTracking: core.suspendTracking,
    resumeTracking: core.resumeTracking,
    isTrackingSuspended: core.isTrackingSuspended,
    untracked: core.untracked,
    retrack: core.retrack,
    track: core.track,
    reactiveBinding: core.reactiveBinding,
    recordDependency: core.recordDependency,
    cleanup: core.cleanup,
    setMaxSubscriberRepeats: core.setMaxSubscriberRepeats,
    setMaxDrainIterations: core.setMaxDrainIterations,
    drainNotificationQueue: core.drainNotificationQueue,
    queueSignalNotification: core.queueSignalNotification,
    notifySubscribers: core.notifySubscribers,
    getSubscriberCount: core.getSubscriberCount,
    getSubscriberDeps: core.getSubscriberDeps,
    forEachSubscriber: core.forEachSubscriber,
    getOwnerScope: core.getOwnerScope,
    runWithOwnerScope: core.runWithOwnerScope,
    bindOwnerScope: core.bindOwnerScope,
    structuralBinding: core.structuralBinding,
    captureFrozen: core.captureFrozen,
    holdSubtree: core.holdSubtree,
    settleComputedInputs: core.settleComputedInputs,
    queueBatchedNotification: core.queueBatchedNotification,
    drainBatchedNotifications: core.drainBatchedNotifications,
    currentOwnerToken: core.currentOwnerToken,
    version: _runtimeVersion,
  };
  g[REGISTRY_KEY] = local;
  return local;
}

// Resolved once at module init. In the single-instance case this IS this copy's
// own functions, so the exports below are exactly the local implementations.
const API: ReactiveApi = resolveReactiveApi();

export const suspendTracking: ReactiveApi["suspendTracking"] = API.suspendTracking;
export const resumeTracking: ReactiveApi["resumeTracking"] = API.resumeTracking;
export const isTrackingSuspended: ReactiveApi["isTrackingSuspended"] = API.isTrackingSuspended;
export const untracked: ReactiveApi["untracked"] = API.untracked;
export const retrack: ReactiveApi["retrack"] = API.retrack;
export const track: ReactiveApi["track"] = API.track;
export const reactiveBinding: ReactiveApi["reactiveBinding"] = API.reactiveBinding;
export const recordDependency: ReactiveApi["recordDependency"] = API.recordDependency;
export const cleanup: ReactiveApi["cleanup"] = API.cleanup;
export const setMaxSubscriberRepeats: ReactiveApi["setMaxSubscriberRepeats"] = API.setMaxSubscriberRepeats;
export const setMaxDrainIterations: ReactiveApi["setMaxDrainIterations"] = API.setMaxDrainIterations;
export const drainNotificationQueue: ReactiveApi["drainNotificationQueue"] = API.drainNotificationQueue;
export const queueSignalNotification: ReactiveApi["queueSignalNotification"] = API.queueSignalNotification;
export const notifySubscribers: ReactiveApi["notifySubscribers"] = API.notifySubscribers;
export const getSubscriberCount: ReactiveApi["getSubscriberCount"] = API.getSubscriberCount;
export const getSubscriberDeps: ReactiveApi["getSubscriberDeps"] = API.getSubscriberDeps;
export const forEachSubscriber: ReactiveApi["forEachSubscriber"] = API.forEachSubscriber;

// Owner scope. Additive to the `.v1` layout: when the active copy predates it,
// this copy's own implementation is used. That copy's `retrack` never
// reinstates a scope, so scoped reads degrade to "no scope" — the behaviour
// before owner scopes existed — rather than failing.
export const getOwnerScope: typeof core.getOwnerScope = API.getOwnerScope ?? core.getOwnerScope;
export const runWithOwnerScope: typeof core.runWithOwnerScope = API.runWithOwnerScope ?? core.runWithOwnerScope;
export const bindOwnerScope: typeof core.bindOwnerScope = API.bindOwnerScope ?? core.bindOwnerScope;

// Structural bindings. Additive the same way, but the fallback must NOT be
// this copy's own implementation: its subscriber would be drained by this
// copy's queue, which nothing on the page writes to. A page whose active copy
// predates structural ownership gets a plain binding through that copy — the
// branch-switch ordering of earlier versions, nothing worse.
export const structuralBinding: typeof core.structuralBinding =
  API.structuralBinding ??
  ((commit, ownerNode) => ({ stop: API.reactiveBinding(commit, ownerNode), run: (fn) => fn() }));

// Frozen-owner capture. Additive the same way. An older active copy has no
// frozen owners at all, so "never frozen" is exactly its behaviour.
export const captureFrozen: typeof core.captureFrozen =
  API.captureFrozen ??
  (() =>
    Object.assign(() => false, {
      state: () => 0 as const,
      wait: (onActive: () => void) => {
        onActive();
        return () => {};
      },
      onEnd: () => () => {},
      run: <T>(fn: () => T): T => fn(),
      onChange: () => () => {},
      within: () => false,
    }));
export const holdSubtree: typeof core.holdSubtree = API.holdSubtree ?? (() => () => {});
// The current structural owner's identity. Additive: an active copy older than
// 5.2.0 does not publish it, and every read is then `null`, so `owned()` cannot
// tell a structural owner entered synchronously inside an `each()` row's
// render from the row itself (a `when()` / `match()` there builds its branch
// once its anchor is attached, after the row's render, and is not affected).
// A declaration, not a `const` read of `API`, so bundles that never ask for it
// drop it.
export function currentOwnerToken(): unknown {
  return API.currentOwnerToken?.() ?? null;
}
export type { HeldCheck } from "./track-core";

// An older first-loaded copy does not publish the walk: use this copy's, which
// reads the same edge shape.
export const settleComputedInputs: typeof core.settleComputedInputs =
  API.settleComputedInputs ?? core.settleComputedInputs;

// An older first-loaded copy owns the only queue the page drains, so the
// fallback goes through it: computeds are invalidated at once there too, and
// effects wait in that copy's queue until the batch drains it.
export const queueBatchedNotification: typeof core.queueBatchedNotification =
  API.queueBatchedNotification ?? API.queueSignalNotification;
export const drainBatchedNotifications: typeof core.drainBatchedNotifications =
  API.drainBatchedNotifications ?? API.drainNotificationQueue;
