/** Route transitions. */
import { globalSingleton } from "../../utils/globalSingleton";

export interface RouteTransitionOptions {
  enterClass?: string;
  leaveClass?: string;
  duration?: number;
}

// Shared by duplicate copies of this module, as the router is.
const _routeTransition = globalSingleton(Symbol.for("sibujs.router.transition.v1"), () => ({
  options: null as RouteTransitionOptions | null,
}));

/**
 * Configure route transition animations.
 */
export function setRouteTransition(options: RouteTransitionOptions): void {
  _routeTransition.options = options;
}

/**
 * Get current route transition options.
 */
export function getRouteTransition(): RouteTransitionOptions | null {
  return _routeTransition.options;
}
