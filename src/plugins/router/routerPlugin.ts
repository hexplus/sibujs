/** Router plugins. */

import { devWarnLazy } from "../../core/dev";
import { _routerRef } from "./instance";
import type { RouteContext } from "./types";

export interface RouterPlugin {
  name: string;
  /** After every committed navigation (an `afterEach` hook). */
  onNavigate?: (to: RouteContext, from: RouteContext) => void;
  /**
   * When a navigation fails with an unexpected error (failure reason
   * `"error"`). A guard's refusal, a superseded navigation and a duplicate are
   * expected outcomes and do not call it.
   */
  onError?: (error: Error, to: RouteContext) => void;
  /**
   * Once the router's initial navigation has settled (committed or failed):
   * at once if it already has. Not called for a router destroyed or replaced
   * before then, nor after the plugin was removed.
   */
  onReady?: () => void;
}

const routerPlugins: RouterPlugin[] = [];

/**
 * Register a router plugin (analytics, breadcrumbs, permissions, etc.).
 *
 * Call it after `createRouter()`: the hooks attach to the router that exists
 * when the plugin is registered.
 *
 * @returns A function that unregisters the plugin and detaches its hooks.
 */
export function routerPlugin(plugin: RouterPlugin): () => void {
  routerPlugins.push(plugin);
  const router = _routerRef.current;
  let active = true;

  if (!router) {
    devWarnLazy(() => `routerPlugin("${plugin.name}"): no router exists yet. Call createRouter() first.`);
  }

  if (router && plugin.onReady) {
    const notifyReady = (): void => {
      // Revalidated when the wait ends: destroy() releases `whenNavigated()`
      // as well, and a destroyed or replaced router is not announced.
      if (!active || !router.initialNavigationSettled) return;
      try {
        // Called on the plugin, so a method can read `this`.
        plugin.onReady?.();
      } catch (error) {
        console.error("[Router] onReady hook error:", error);
      }
    };
    // `isReady` turns true before the initial guards run, so it is not the
    // signal: wait for the initial navigation's outcome unless it is in.
    if (router.initialNavigationSettled) notifyReady();
    else void router.whenNavigated().then(notifyReady);
  }

  // The hooks call the plugin's methods on the plugin, as `onNavigate` always
  // did, so a method can read `this`.
  const removeAfterEach =
    router && plugin.onNavigate ? router.afterEach((to, from) => plugin.onNavigate?.(to, from)) : null;
  const removeOnError =
    router && plugin.onError ? router.onNavigationError((error, to) => plugin.onError?.(error, to)) : null;

  return () => {
    active = false;
    const idx = routerPlugins.indexOf(plugin);
    if (idx !== -1) routerPlugins.splice(idx, 1);
    removeAfterEach?.();
    removeOnError?.();
  };
}
