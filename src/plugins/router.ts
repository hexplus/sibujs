/**
 * The router. Its parts are in `./router/`; this is all that an application may import.
 */

export {
  __getNavigationEpoch,
  addRoute,
  afterEach,
  back,
  beforeEach,
  beforeResolve,
  buildURL,
  forward,
  getRouteInfo,
  go,
  hasRoute,
  navigate,
  push,
  removeRoute,
  replace,
  route,
  router,
  routerReady,
  routerState,
} from "./router/api";
export { __removeRouterPagehideHandler, createRouter, destroyRouter, setRoutes } from "./router/create";
export { KeepAliveRoute } from "./router/keepAliveRoute";
export { createMemoryRouter } from "./router/memory";
export { Outlet } from "./router/outlet";
export { lazy, preloadRoute } from "./router/preload";
export { Route } from "./router/route";
export { RouterLink } from "./router/routerLink";
export { type RouterPlugin, routerPlugin } from "./router/routerPlugin";
export { SibuRouter } from "./router/sibuRouter";
export { type RouterSuspenseProps, Suspense } from "./router/suspense";
export { getRouteTransition, type RouteTransitionOptions, setRouteTransition } from "./router/transition";
export type {
  AsyncComponent,
  AsyncRoute,
  Component,
  ComponentRoute,
  Guard,
  GuardResult,
  LazyComponent,
  LazyRoute,
  NavigationFailure,
  NavigationFailureReason,
  NavigationGuard,
  NavigationNext,
  NavigationQuery,
  NavigationResult,
  NavigationTarget,
  PageRoute,
  Params,
  QueryValues,
  RedirectRoute,
  RouteBase,
  RouteContext,
  RouteDef,
  RouteLoadingOptions,
  RouteMeta,
  RouterOptions,
  ScrollBehavior,
  ScrollPosition,
} from "./router/types";
