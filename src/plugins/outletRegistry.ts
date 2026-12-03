import { requestSlot } from "../core/ssr-context";
import { globalSingleton } from "../utils/globalSingleton";

// The teardown of every live router outlet (`Route`, `KeepAliveRoute`,
// `Outlet`), so `destroyRouter()` can release the ones still mounted.
//
// Each server request has its own list, so one request can never tear down
// another's outlets and nothing a finished request built stays reachable. In a
// browser there is one list for the page, shared by duplicate copies of this
// module, as the router is: `destroyRouter()` of one copy releases the outlets
// of every copy. An outlet that is torn down earlier takes itself off its list.
const pageOutlets = /* @__PURE__ */ globalSingleton(
  /* @__PURE__ */ Symbol.for("sibujs.router.outlets.v1"),
  () => new Set<() => void>(),
);

function outlets(): Set<() => void> {
  return requestSlot("outlets", () => new Set<() => void>()) ?? pageOutlets;
}

/** Add an outlet's teardown. Returns how the outlet takes itself off the list. */
export function registerOutlet(teardown: () => void): () => void {
  const list = outlets();
  list.add(teardown);
  return () => {
    list.delete(teardown);
  };
}

/** Tear down the outlets of the current request, or of the page outside one. */
export function destroyOutlets(): void {
  const list = outlets();
  for (const teardown of [...list]) teardown();
  list.clear();
}

/** How many outlets the current list holds, for leak tests. */
export function outletCount(): number {
  return outlets().size;
}
