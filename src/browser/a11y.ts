import { registerDisposer, unregisterDisposer } from "../core/rendering/dispose";
import { onMount } from "../core/rendering/lifecycle";
import { signal } from "../core/signals/signal";
import { track } from "../reactivity/track";
import { globalSingleton } from "../utils/globalSingleton";

// ============================================================================
// ACCESSIBILITY
// ============================================================================

/**
 * aria applies reactive ARIA attributes to an element.
 */
export function aria(element: HTMLElement, attrs: Record<string, string | boolean | (() => string | boolean)>): void {
  for (const [key, value] of Object.entries(attrs)) {
    const ariaKey = key.startsWith("aria-") ? key : `aria-${key}`;

    if (typeof value === "function") {
      const getter = value as () => string | boolean;
      // Register the teardown so the subscription (and the captured element)
      // are released when the element is disposed — otherwise every reactive
      // aria() call leaks a subscriber for the page's lifetime. Mirrors focus().
      registerDisposer(
        element,
        track(() => {
          element.setAttribute(ariaKey, String(getter()));
        }),
      );
    } else {
      element.setAttribute(ariaKey, String(value));
    }
  }
}

/**
 * focus manages focus state for an element.
 */
export function focus(): {
  isFocused: () => boolean;
  focus: () => void;
  blur: () => void;
  bind: (element: HTMLElement) => () => void;
} {
  const [isFocused, setIsFocused] = signal(false);
  let currentElement: HTMLElement | null = null;

  /**
   * Attach focus/blur listeners to the given element. Returns a `dispose()`
   * function that removes the listeners. The returned disposer is also
   * registered with the element so SPA unmounts clean it up automatically.
   */
  function bind(element: HTMLElement): () => void {
    currentElement = element;
    const onFocus = () => setIsFocused(true);
    const onBlur = () => setIsFocused(false);
    element.addEventListener("focus", onFocus);
    element.addEventListener("blur", onBlur);

    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      // Drop the node-level registration on a manual dispose so re-binding a
      // long-lived element does not accumulate dead closures. A no-op when
      // dispose(node) is the caller — its entry is already removed.
      unregisterDisposer(element, dispose);
      element.removeEventListener("focus", onFocus);
      element.removeEventListener("blur", onBlur);
      if (currentElement === element) currentElement = null;
    };
    registerDisposer(element, dispose);
    return dispose;
  }

  function focus(): void {
    currentElement?.focus();
  }

  function blur(): void {
    currentElement?.blur();
  }

  return { isFocused, focus, blur, bind };
}

/**
 * FocusTrap traps focus within a container element.
 * Tab cycling stays inside the container.
 *
 * The trap follows the element's lifecycle. When the container becomes
 * connected to the document (immediately or at any later time) it records
 * the element that had focus and, unless `autoFocus` is `false`, focuses the
 * first focusable element inside. When it leaves the page, through
 * `dispose()` or a plain DOM removal, it stops trapping and, unless
 * `restoreFocus` is `false`, gives focus back to the recorded element. Leaving
 * the page ends the trap; a trap disposed before it was ever connected moves
 * no focus at all.
 */
export function FocusTrap(
  nodes: HTMLElement,
  options: { autoFocus?: boolean; restoreFocus?: boolean } = {},
): HTMLElement {
  const container = document.createElement("div");
  container.setAttribute("data-sibu-focus-trap", "true");
  container.appendChild(nodes);

  // Fallback for the element to restore: the focus at construction. Used when
  // focus has already moved inside the trap by the time it mounts.
  const focusedAtCreation = document.activeElement as HTMLElement | null;
  let previouslyFocused: HTMLElement | null = null;

  // Base selector — narrowed further by tree-walker filters below.
  const FOCUSABLE_SELECTOR =
    'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"]), [contenteditable]';

  function isEffectivelyVisible(el: HTMLElement): boolean {
    // Walk ancestors to detect hidden/inert/aria-hidden/display:none.
    let node: HTMLElement | null = el;
    while (node) {
      if (node.hasAttribute("inert")) return false;
      if (node.getAttribute("aria-hidden") === "true") return false;
      if (node.hidden) return false;
      // `offsetParent` is null for display:none (except on <body> / fixed).
      // Use getClientRects as a secondary check.
      node = node.parentElement;
    }
    if (el.offsetParent === null && el.getClientRects().length === 0) return false;
    return true;
  }

  function getFocusable(): HTMLElement[] {
    const raw = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
    const out: HTMLElement[] = [];
    for (const el of raw) {
      if (el.hasAttribute("disabled")) continue;
      if (el.getAttribute("aria-hidden") === "true") continue;
      if (el.hasAttribute("inert")) continue;
      // `contenteditable="false"` should not be focusable via this path.
      const ce = el.getAttribute("contenteditable");
      if (ce !== null && ce === "false") continue;
      if (!isEffectivelyVisible(el)) continue;
      out.push(el);
    }
    return out;
  }

  const onTrapKeydown = (e: KeyboardEvent) => {
    if (e.key !== "Tab") return;
    const focusable = getFocusable();
    if (focusable.length === 0) {
      e.preventDefault();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey) {
      if (document.activeElement === first) {
        e.preventDefault();
        last.focus();
      }
    } else {
      if (document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };
  container.addEventListener("keydown", onTrapKeydown);

  // Terminal lifetime flag. `dispose(trap)` does not detach the element, so
  // `isConnected` alone cannot tell a live trap from a dead one.
  let disposed = false;

  function restoreFocusAndCleanup(): void {
    // Idempotent: the unmount path and dispose() can both reach this, and focus
    // must be restored exactly once.
    if (disposed) return;
    disposed = true;
    // When the unmount path runs first, drop the node registration too; when
    // dispose(node) is the caller its entry is already gone and this is a no-op.
    unregisterDisposer(container, restoreFocusAndCleanup);
    container.removeEventListener("keydown", onTrapKeydown);
    // `previouslyFocused` is only set once the trap mounted: a trap that never
    // reached the page never took focus, so it has nothing to give back.
    if (options.restoreFocus !== false) previouslyFocused?.focus();
    previouslyFocused = null;
  }

  // onMount waits for the container to be connected, however late, instead of
  // checking once on the next microtask. The cleanup it returns runs once when
  // the container is disposed OR removed from the document natively.
  onMount(() => {
    if (disposed) return;
    const active = document.activeElement as HTMLElement | null;
    previouslyFocused = active && !container.contains(active) ? active : focusedAtCreation;
    if (options.autoFocus !== false) getFocusable()[0]?.focus();
    return restoreFocusAndCleanup;
  }, container);

  // Integrate with dispose() so SPA navigations and when()/match()/each()
  // end the trap even before it mounted.
  registerDisposer(container, restoreFocusAndCleanup);

  return container;
}

function isApplePlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  return /mac|iphone|ipad|ipod/i.test(nav.userAgentData?.platform || nav.platform || "");
}

/**
 * hotkey registers a keyboard shortcut handler.
 *
 * Returns a `dispose()` cleanup function — call it from the owning
 * component's unmount path to remove the `keydown` listener from
 * `document`. The returned function is idempotent only via the
 * browser's default `removeEventListener` semantics, so callers
 * should invoke it exactly once.
 *
 * Supports two calling styles:
 * - String combo:   hotkey("ctrl+shift+z", handler)
 * - Explicit flags: hotkey("z", handler, { ctrl: true, shift: true })
 *
 * Combo modifiers: `ctrl`/`control`, `shift`, `alt`/`option`,
 * `meta`/`cmd`/`command`, and `mod` — Cmd on Apple platforms, Ctrl
 * everywhere else. An unknown modifier throws, because dropping it would
 * make the shortcut fire on the bare key. The `+` key is written as a
 * trailing plus: `hotkey("+", h)`, `hotkey("ctrl++", h)`.
 */
export function hotkey(
  combo: string,
  handler: (e: KeyboardEvent) => void,
  options: {
    ctrl?: boolean;
    shift?: boolean;
    alt?: boolean;
    meta?: boolean;
    preventDefault?: boolean;
  } = {},
): () => void {
  let key = combo;
  let needCtrl = options.ctrl ?? false;
  let needShift = options.shift ?? false;
  let needAlt = options.alt ?? false;
  let needMeta = options.meta ?? false;

  // Parse "ctrl+shift+z" combo syntax. The `+` key itself is written as a
  // trailing "+" ("+", "ctrl++"); splitting would otherwise yield empty parts
  // that read as an unknown modifier.
  if (combo === "+") {
    key = "+";
  } else if (combo.includes("+")) {
    const literalPlus = combo.endsWith("++");
    const parts = (literalPlus ? combo.slice(0, -2) : combo).toLowerCase().split("+");
    if (literalPlus) parts.push("+");
    key = parts[parts.length - 1];
    if (key === "") throw new Error(`hotkey("${combo}"): missing key`);
    for (let i = 0; i < parts.length - 1; i++) {
      const mod = parts[i];
      if (mod === "ctrl" || mod === "control") needCtrl = true;
      else if (mod === "shift") needShift = true;
      else if (mod === "alt" || mod === "option") needAlt = true;
      else if (mod === "meta" || mod === "cmd" || mod === "command") needMeta = true;
      else if (mod === "mod") {
        if (isApplePlatform()) needMeta = true;
        else needCtrl = true;
      } else {
        throw new Error(`hotkey("${combo}"): unknown modifier "${mod}"`);
      }
    }
  }

  const listener = (e: Event) => {
    const ke = e as KeyboardEvent;
    if (ke.key.toLowerCase() !== key.toLowerCase()) return;
    if (needCtrl !== ke.ctrlKey) return;
    if (needShift !== ke.shiftKey) return;
    if (needAlt !== ke.altKey) return;
    if (needMeta !== ke.metaKey) return;

    if (options.preventDefault) ke.preventDefault();
    handler(ke);
  };

  document.addEventListener("keydown", listener);

  return () => document.removeEventListener("keydown", listener);
}

/**
 * announce creates a screen reader announcement using ARIA live regions.
 *
 * Rapid successive calls are serialized through an internal per-priority
 * queue so that each message has a chance to be read before the next one
 * overwrites the live region.
 */
// Shared via globalSingleton: the queues and the draining flags both target the
// single `#sibu-announce-*` live region in the DOM, so a duplicated copy of this
// module must not run its own parallel drain loop against the same region.
const _announce = globalSingleton(Symbol.for("sibujs.a11y.announce.v1"), () => ({
  queues: { polite: [] as string[], assertive: [] as string[] },
  draining: { polite: false, assertive: false },
}));
const announceQueues: Record<"polite" | "assertive", string[]> = _announce.queues;
const announceDraining: Record<"polite" | "assertive", boolean> = _announce.draining;
const ANNOUNCE_INTERVAL_MS = 150;

function ensureLiveRegion(priority: "polite" | "assertive"): HTMLElement {
  let region = document.getElementById(`sibu-announce-${priority}`);
  if (!region) {
    region = document.createElement("div");
    region.id = `sibu-announce-${priority}`;
    region.setAttribute("aria-live", priority);
    region.setAttribute("aria-atomic", "true");
    region.setAttribute("role", priority === "assertive" ? "alert" : "status");
    region.style.cssText =
      "position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; border: 0;";
    document.body.appendChild(region);
  }
  return region;
}

function drainAnnounceQueue(priority: "polite" | "assertive"): void {
  if (announceDraining[priority]) return;
  const queue = announceQueues[priority];
  if (queue.length === 0) return;
  announceDraining[priority] = true;

  const region = ensureLiveRegion(priority);
  const next = queue.shift() as string;

  region.textContent = "";
  requestAnimationFrame(() => {
    if (!region.isConnected) {
      announceDraining[priority] = false;
      return;
    }
    region.textContent = next;
    setTimeout(() => {
      announceDraining[priority] = false;
      drainAnnounceQueue(priority);
    }, ANNOUNCE_INTERVAL_MS);
  });
}

/**
 * Announce a message to screen readers through a shared live region.
 *
 * @param message Text to announce.
 * @param priority `"polite"` waits for a pause; `"assertive"` interrupts.
 * @returns Nothing. A no-op without a DOM, so it is safe under SSR.
 */
export function announce(message: string, priority: "polite" | "assertive" = "polite"): void {
  if (typeof document === "undefined") return;
  announceQueues[priority].push(message);
  drainAnnounceQueue(priority);
}
