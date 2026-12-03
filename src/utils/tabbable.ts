// The elements Tab stops at. Shared by `FocusTrap` and the `trapFocus` action,
// which must agree with the browser on which stop is first and which is last.

const CANDIDATES = "a[href],area[href],button,input,select,textarea,details>summary,[tabindex],[contenteditable]";

/** The `tabindex` written on an element, or `null` when it has none that counts. */
function ownTabIndex(el: Element): number | null {
  const value = Number.parseInt(el.getAttribute("tabindex") ?? "", 10);
  return Number.isNaN(value) ? null : value;
}

/** Whether the element, or anything around it, is hidden or inert. */
function isHidden(el: HTMLElement): boolean {
  const view = el.ownerDocument.defaultView;
  // "" where no style is computed.
  if (/hidden|collapse/.test(view?.getComputedStyle(el).visibility ?? "")) return true;
  let inside: Element | null = null;
  for (let node: Element | null = el; node; inside = node, node = node.parentElement) {
    if (node.hasAttribute("inert") || node.hasAttribute("hidden") || node.getAttribute("aria-hidden") === "true") {
      return true;
    }
    if (view?.getComputedStyle(node).display === "none") return true;
    // A closed `<details>` shows only its first `<summary>`.
    if (inside && node.matches("details:not([open])") && inside !== node.querySelector(":scope>summary")) return true;
  }
  return false;
}

/** Whether the text of the element can be edited, by its own `contenteditable` or an inherited one. */
function isEditable(el: Element | null): boolean {
  for (; el; el = el.parentElement) {
    const own = el.getAttribute("contenteditable")?.toLowerCase();
    if (own === "" || own === "true" || own === "plaintext-only") return true;
    if (own === "false") return false;
  }
  return false;
}

/** Whether Tab stops at the element. */
function isTabStop(el: HTMLElement): boolean {
  const index = ownTabIndex(el);
  // Focusable from code, but skipped by Tab, whatever the element is.
  if (index !== null && index < 0) return false;
  if (el.matches(":disabled")) return false;
  if (index === null) {
    // In an editor, Tab stops at the editor itself, not at editable parts or
    // links inside it. Form controls keep their stop.
    const inEditor = isEditable(el.parentElement);
    const native = el.matches("button,input,select,textarea,summary") || (el.matches("a,area") && !isEditable(el));
    if (!native && (inEditor || !isEditable(el))) return false;
  }
  if (el.localName === "input") {
    const input = el as HTMLInputElement;
    if (input.type === "hidden") return false;
    // Of a radio group, Tab stops only at the checked one.
    if (input.type === "radio" && input.name && !input.checked) {
      const root = input.getRootNode() as ParentNode;
      for (const other of root.querySelectorAll<HTMLInputElement>('input[type="radio"]')) {
        if (other.checked && other.name === input.name && other.form === input.form) return false;
      }
    }
  }
  return !isHidden(el);
}

/** The elements inside `container` that Tab stops at, in the order it visits them. */
export function tabStops(container: Element): HTMLElement[] {
  const stops = Array.from(container.querySelectorAll<HTMLElement>(CANDIDATES)).filter(isTabStop);
  // A positive tabindex comes before everything else, lowest first.
  const rank = (el: HTMLElement) => ownTabIndex(el) || Number.POSITIVE_INFINITY;
  return stops.sort((a, b) => {
    const left = rank(a);
    const right = rank(b);
    return left === right ? 0 : left - right;
  });
}

/**
 * Keep a Tab press inside `container`: from the last stop it goes to the first,
 * and from the first, with Shift, to the last. Focus on something Tab itself
 * skips wraps too, when no stop is left in that direction.
 *
 * @returns Whether there was anywhere to go: `false` for a container without stops.
 */
export function trapTab(event: KeyboardEvent, container: Element): boolean {
  const stops = tabStops(container);
  if (stops.length === 0) return false;
  const back = event.shiftKey;
  // The focus of the document the trap lives in: in an iframe, the global
  // `document` is another one.
  const active = container.ownerDocument.activeElement;
  let leaves = active === (back ? stops[0] : stops[stops.length - 1]);
  if (!leaves && active && container.contains(active) && !stops.includes(active as HTMLElement)) {
    const ahead = back ? 2 : 4; // DOCUMENT_POSITION_PRECEDING : DOCUMENT_POSITION_FOLLOWING
    leaves = !stops.some((stop) => (active.compareDocumentPosition(stop) & ahead) !== 0);
  }
  if (leaves) {
    event.preventDefault();
    stops[back ? stops.length - 1 : 0].focus();
  }
  return true;
}
