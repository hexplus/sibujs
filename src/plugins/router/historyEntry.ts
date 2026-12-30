/** The browser's history entries, and what the router uses of the Navigation API. */

/** History-state property holding the router's scroll key for an entry (see `scrollBehavior`). */
export const SCROLL_ENTRY_STATE_KEY = "__sibuRouterScrollKey";

/** `history.length` grows no more from here on, in most browsers. */
export const FULL_HISTORY = 50;

/** Ends the key of an entry whose `history.scrollRestoration` the router switched off. */
export const RESTORES_MARK = "!";

/** The router's key in the state of a history entry, if it has one. */
export function scrollKeyOf(state: unknown): string | null {
  const key =
    state !== null && typeof state === "object" ? (state as Record<string, unknown>)[SCROLL_ENTRY_STATE_KEY] : null;
  return typeof key === "string" ? key : null;
}

/** What the router uses of the Navigation API, where there is one. */
interface NavigationApi {
  readonly currentEntry: { readonly key: string } | null;
  entries(): ReadonlyArray<{ readonly key: string }>;
  traverseTo(key: string): { readonly committed: Promise<unknown>; readonly finished: Promise<unknown> };
  addEventListener(type: "currententrychange", listener: (event: EntryChange) => void): void;
  removeEventListener(type: "currententrychange", listener: (event: EntryChange) => void): void;
}

export interface EntryChange {
  readonly navigationType: string | null;
  readonly from: { readonly key: string; readonly url: string | null } | null;
}

export function navigationApi(): NavigationApi | null {
  const nav = (globalThis as { navigation?: Partial<NavigationApi> }).navigation;
  return typeof nav?.traverseTo === "function" ? (nav as NavigationApi) : null;
}

/** What the browser has for a history entry. `at` is `href` as a route location. */
export interface BrowserEntry {
  state: unknown;
  href?: string;
  at: string;
}
