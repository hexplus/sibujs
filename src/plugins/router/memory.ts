/** A router without the browser's history. */
import { createRouter } from "./create";
import type { SibuRouter } from "./sibuRouter";
import type { NavigationResult, RouteDef } from "./types";

/**
 * createMemoryRouter creates a `"memory"` router starting at `initialPath`: it
 * keeps its location and its history entries itself and never reads or writes
 * `window.location` or `history` (`back()`, `forward()` and `go()` move
 * through its own entries). Useful for testing and SSR.
 */
export function createMemoryRouter(
  routes: RouteDef[],
  initialPath = "/",
): {
  router: SibuRouter;
  currentPath: () => string;
  push: (path: string) => Promise<NavigationResult>;
} {
  // A memory router: a hash-mode router here wrote `history` on every push,
  // listened to `hashchange`, and ignored `initialPath`.
  const router = createRouter(routes, { mode: "memory", url: initialPath });

  return {
    router,
    currentPath: () => router.currentRoute.path,
    push: (path: string) => router.push(path),
  };
}
