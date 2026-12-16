// ============================================================================
// ROLE AND TEXT MATCHING FOR THE TESTING QUERIES
// ============================================================================
//
// What `getByRole` / `queryByRole` / `findByRole` and `getByText` /
// `queryByText` / `findByText` match. A practical subset of the HTML-AAM
// implicit roles and the accessible-name computation, enough for component
// tests; not a full implementation of either specification.

/** Options of the role queries (`getByRole`, `queryByRole`, `findByRole`). */
export interface ByRoleOptions {
  /**
   * The accessible name to match: a string is compared with the normalized
   * name (whitespace collapsed, trimmed) for equality, a RegExp is tested
   * against it. See {@link accessibleName} for where the name comes from.
   */
  name?: string | RegExp;
  /** For `"heading"`: the level, from `h1`–`h6` or `aria-level`. */
  level?: number;
}

/** Options of the text queries (`getByText`, `queryByText`, `findByText`). */
export interface ByTextOptions {
  /**
   * `true`: the element's own text, normalized, must equal the normalized
   * `text` (the Testing Library default). Default `false`: it must contain it.
   */
  exact?: boolean;
}

/** Collapse runs of whitespace and trim, as Testing Library's default normalizer. */
export function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The element's own text: its direct text-node children, joined. */
function ownText(el: Element): string {
  let text = "";
  for (const node of Array.from(el.childNodes)) if (node.nodeType === 3) text += node.textContent ?? "";
  return text;
}

const SKIPPED_TEXT_TAGS = new Set(["SCRIPT", "STYLE", "TEMPLATE"]);

/**
 * The first element in `root` (itself included, then in document order) whose
 * text matches `text`.
 *
 * Without `exact`, two passes keep earlier results stable: first an element
 * whose ONLY child is a text node containing `text` (the rule these queries
 * always had); then, only if there is none, an element whose own text (its
 * direct text nodes joined, normalized) contains the normalized `text`. The
 * second pass is what finds `p(["Count: ", () => n()])` (two text nodes) and
 * `button([icon, "Save"])` (an element and a text node). With `exact: true`,
 * one pass: the own text, normalized, must equal the normalized `text`.
 * The own-text match skips `<script>`, `<style>` and `<template>`.
 */
export function findByTextMatch(root: Element, text: string, options: ByTextOptions = {}): HTMLElement | null {
  const elements = [root, ...Array.from(root.querySelectorAll("*"))];
  const wanted = normalizeText(text);
  if (!options.exact) {
    // The original rule, unchanged (no element skipped), so what it found it still finds.
    for (const el of elements) {
      if (el.childNodes.length === 1 && el.childNodes[0].nodeType === 3 && el.textContent?.includes(text)) {
        return el as HTMLElement;
      }
    }
  }
  for (const el of elements) {
    if (SKIPPED_TEXT_TAGS.has(el.tagName)) continue;
    const own = normalizeText(ownText(el));
    if (options.exact ? own === wanted : own.includes(wanted)) return el as HTMLElement;
  }
  return null;
}

const TEXTBOX_TYPES = new Set(["", "text", "email", "tel", "url"]);
const BUTTON_TYPES = new Set(["button", "submit", "reset", "image"]);

/**
 * The element's implicit ARIA role, from its tag and attributes, or `null`.
 * Covers the common interactive, landmark and structural elements.
 */
export function implicitRole(el: Element): string | null {
  const tag = el.tagName.toLowerCase();
  switch (tag) {
    case "button":
      return "button";
    case "a":
    case "area":
      return el.hasAttribute("href") ? "link" : null;
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6":
      return "heading";
    case "input": {
      const type = (el.getAttribute("type") ?? "").toLowerCase();
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (BUTTON_TYPES.has(type)) return "button";
      if (type === "range") return "slider";
      if (type === "number") return "spinbutton";
      if (type === "search") return el.hasAttribute("list") ? "combobox" : "searchbox";
      if (TEXTBOX_TYPES.has(type)) return el.hasAttribute("list") ? "combobox" : "textbox";
      return null;
    }
    case "textarea":
      return "textbox";
    case "select": {
      const size = Number(el.getAttribute("size") ?? 0);
      return el.hasAttribute("multiple") || size > 1 ? "listbox" : "combobox";
    }
    case "option":
      return "option";
    case "li":
      return "listitem";
    case "ul":
    case "ol":
    case "menu":
      return "list";
    case "nav":
      return "navigation";
    case "main":
      return "main";
    case "aside":
      return "complementary";
    case "dialog":
      return "dialog";
    case "output":
      return "status";
    case "img":
      return el.getAttribute("alt") === "" ? "presentation" : "img";
    case "progress":
      return "progressbar";
    case "hr":
      return "separator";
    case "fieldset":
      return "group";
    case "article":
      return "article";
    case "table":
      return "table";
    case "tr":
      return "row";
    case "td":
      return "cell";
    case "th": {
      // By `scope` (ASCII case-insensitive). Without one, a column header.
      const scope = (el.getAttribute("scope") ?? "").toLowerCase();
      return scope === "row" || scope === "rowgroup" ? "rowheader" : "columnheader";
    }
    case "form":
      // A landmark only when it is named (HTML-AAM); otherwise no role.
      return hasAuthoredName(el) ? "form" : null;
    default:
      return null;
  }
}

/** The element's role: the first token of an explicit `role` attribute, else its implicit role. */
export function roleOf(el: Element): string | null {
  return explicitRole(el) ?? implicitRole(el);
}

/** The first token of `el`'s `role` attribute, or `null`. */
function explicitRole(el: Element): string | null {
  const explicit = el.getAttribute("role")?.trim();
  return explicit ? explicit.split(/\s+/)[0] : null;
}

/** Roles whose accessible name comes from their content when nothing else names them. */
const NAME_FROM_CONTENT = new Set([
  "button",
  "link",
  "heading",
  "checkbox",
  "radio",
  "option",
  "listitem",
  "cell",
  "columnheader",
  "rowheader",
  "row",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "switch",
  "treeitem",
  "tooltip",
]);

/**
 * The element with `id` in `el`'s tree: its document, shadow root or fragment,
 * or, in a detached subtree, the topmost element, which is checked first
 * because `querySelectorAll` does not return the element it is called on.
 * Compared exactly, never through a selector, so any id is safe.
 */
function byId(el: Element, id: string): Element | null {
  if (!id) return null;
  const root = el.getRootNode() as Document | ShadowRoot | Element;
  if ("getElementById" in root && typeof root.getElementById === "function") return root.getElementById(id);
  if (root.nodeType === 1 && (root as Element).id === id) return root as Element;
  for (const candidate of Array.from((root as ParentNode).querySelectorAll("[id]"))) {
    if (candidate.id === id) return candidate;
  }
  return null;
}

/**
 * Whether `el` is hidden from assistive technology, as far as its markup says:
 * `aria-hidden="true"`, the `hidden` attribute, or an inline `display: none` /
 * `visibility: hidden` (the rule `toBeVisible` follows; stylesheets are not
 * consulted).
 */
function isHidden(el: Element): boolean {
  if (el.getAttribute("aria-hidden") === "true" || el.hasAttribute("hidden")) return true;
  const style = (el as HTMLElement).style as CSSStyleDeclaration | undefined;
  return style?.display === "none" || style?.visibility === "hidden";
}

/**
 * The text a name is read from: `node`'s text, without
 *  - the subtree of `self`, the element being named, when it sits inside: a
 *    `<select>` in its own `<label>` is named by the label's words, not by its
 *    options (nor a `<textarea>` by what it holds). A space stands where `self`
 *    was, so the words either side stay apart;
 *  - hidden descendants (`isHidden`), `<script>` and `<style>`: the icon in
 *    `<button><span aria-hidden="true">×</span> Close</button>` is not read.
 *    A `node` that is hidden itself (one `aria-labelledby` points at, say) is
 *    read whole, as the accessible name computation does.
 * An icon (`isIcon`), there or as `node` itself, gives its own name
 * (`iconName`); a `role="img"` icon without one is read through. `inReference`: this is read for an
 * `aria-labelledby`, so no icon's `aria-labelledby` is followed again, which
 * is what makes every chain of references end. Reads only.
 */
function nameText(node: Node, self: Element | null, inReference = false): string {
  if (node.nodeType === 1 && isIcon(node as Element)) {
    const name = iconName(node as Element, self, inReference);
    if (name || (node as Element).localName === "img") return ` ${name} `;
  }
  return collectText(node, self, !(node.nodeType === 1 && isHidden(node as Element)), inReference);
}

/** An `<img>`, or an element whose explicit role is `img` (an icon). */
function isIcon(el: Element): boolean {
  // Explicit role only: an implicit one could ask for a name again (a
  // `<form>`'s role does).
  return el.localName === "img" || explicitRole(el) === "img";
}

/**
 * An icon's own name: what its `aria-labelledby` points at (unless already
 * inside a reference), else its `aria-label`, else an `<img>`'s `alt`, else
 * its `title`; `""` if none gives one. An `<img>` with `alt=""` is decorative
 * and gives nothing, its `title` included (HTML-AAM); no `alt` never gives
 * the `src`.
 */
function iconName(icon: Element, self: Element | null, inReference: boolean): string {
  const ids = inReference ? null : icon.getAttribute("aria-labelledby");
  const aria = (ids ? referencedText(icon, ids, self) : "") || normalizeText(icon.getAttribute("aria-label") ?? "");
  if (aria) return aria;
  if (icon.localName === "img" && icon.hasAttribute("alt")) return normalizeText(icon.getAttribute("alt") ?? "");
  return normalizeText(icon.getAttribute("title") ?? "");
}

/**
 * The text of the elements `ids` names, looked up in `from`'s tree, in order,
 * normalized. Each gives its own `aria-label`, else its content (without
 * `self`, the element being named, unless it is that element), and no
 * `aria-labelledby` is followed again: the accessible name computation's order
 * for a referenced node.
 */
function referencedText(from: Element, ids: string, self: Element | null): string {
  return normalizeText(
    ids
      .split(/\s+/)
      .map((id) => {
        const referenced = byId(from, id);
        if (!referenced) return "";
        const label = normalizeText(referenced.getAttribute("aria-label") ?? "");
        return label || nameText(referenced, referenced === self ? null : self, true);
      })
      .join(" "),
  );
}

function collectText(node: Node, self: Element | null, skipHidden: boolean, inReference: boolean): string {
  let text = "";
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 1) {
      const el = child as Element;
      if (el === self) text += " ";
      else if (SKIPPED_TEXT_TAGS.has(el.tagName.toUpperCase()) || (skipHidden && isHidden(el))) continue;
      else {
        // An icon with a name gives it, as a word of its own, not its content;
        // an `<img>` without one gives nothing (it has no content).
        const name = isIcon(el) ? iconName(el, self, inReference) : "";
        if (name || el.localName === "img") text += ` ${name} `;
        else text += collectText(el, self, skipHidden, inReference);
      }
    } else if (child.nodeType === 3 || child.nodeType === 4) {
      text += (child as CharacterData).data;
    }
  }
  return text;
}

/**
 * The elements a `<label>` can label (HTML's "labelable elements"). Both the
 * label lookup and `accessibleName()` go by this one list.
 */
const LABELABLE = "button, input:not([type=hidden]), meter, output, progress, select, textarea";

/** Whether `label` labels `el`: by `for`, else as its first labelable descendant. */
function labels(label: Element, el: Element, id: string | null): boolean {
  if (label.hasAttribute("for")) return id !== null && label.getAttribute("for") === id;
  return label.querySelector(LABELABLE) === el;
}

/**
 * The text of every `<label>` of `el`, in document order: those pointing at it
 * with `for`, and the one wrapping it (unless that one's `for` names another
 * element). Each label is read once, so one that both wraps the control and
 * points at it is not counted twice.
 */
function labelText(el: Element): string {
  const parts: string[] = [];
  const id = el.getAttribute("id") || null;
  let candidates: Array<Element | null>;
  if (id) {
    const root = el.getRootNode() as ParentNode;
    candidates = Array.from(root.querySelectorAll?.("label") ?? []);
    // A detached <label> is its own root, and `querySelectorAll` does not
    // return the element it is called on: it is the first label in order.
    if ((root as Node).nodeType === 1 && (root as Element).localName === "label") {
      candidates.unshift(root as Element);
    }
  } else {
    // Without an id only a wrapping label can label it.
    candidates = [el.closest("label")];
  }
  for (const label of candidates) {
    if (label && labels(label, el, id)) parts.push(nameText(label, el));
  }
  return parts.join(" ");
}

/** The name `aria-labelledby`, then `aria-label`, give `el`, normalized; `""` if none. */
function ariaName(el: Element): string {
  const labelledBy = el.getAttribute("aria-labelledby");
  const text = labelledBy ? referencedText(el, labelledBy, el) : "";
  return text || normalizeText(el.getAttribute("aria-label") ?? "");
}

/**
 * Whether the author named `el` (`aria-labelledby`, `aria-label`, `title`):
 * what makes a `<form>` a landmark. Asks nothing of its role.
 */
function hasAuthoredName(el: Element): boolean {
  return ariaName(el) !== "" || normalizeText(el.getAttribute("title") ?? "") !== "";
}

/**
 * The element's accessible name, normalized: `aria-labelledby` (the referenced
 * elements' text), then `aria-label`, then, for an element a `<label>` can
 * label (`button`, `input` but a hidden one, `meter`, `output`, `progress`,
 * `select`, `textarea`), the `alt` of an `input type="image"`, its labels, and
 * the `value` of an input button; then the `alt` of an `img`, the text content
 * for roles named by their content (button, link, heading, checkbox, option,
 * listitem, cell, tab, menuitem, …), then `title`, then a form control's
 * `placeholder`. Labels come before a `<button>`'s content and an input
 * button's `value`, as HTML-AAM orders them. Text is read without the named
 * element's own subtree and without hidden descendants (see `nameText`).
 */
export function accessibleName(el: Element): string {
  const aria = ariaName(el);
  if (aria) return aria;
  const tag = el.tagName.toLowerCase();
  if (el.matches(LABELABLE)) {
    const type = (el.getAttribute("type") ?? "").toLowerCase();
    if (tag === "input" && type === "image") {
      const alt = el.getAttribute("alt");
      if (alt && normalizeText(alt)) return normalizeText(alt);
    }
    const label = normalizeText(labelText(el));
    if (label) return label;
    // An input button's `value` comes after its labels (HTML-AAM).
    if (tag === "input" && (type === "button" || type === "submit" || type === "reset")) {
      const value = el.getAttribute("value");
      if (value && normalizeText(value)) return normalizeText(value);
    }
  }
  if (tag === "img" || tag === "area") {
    const alt = el.getAttribute("alt");
    if (alt && normalizeText(alt)) return normalizeText(alt);
  }
  const role = roleOf(el);
  if (role && NAME_FROM_CONTENT.has(role)) {
    const content = normalizeText(nameText(el, null));
    if (content) return content;
  }
  const title = el.getAttribute("title");
  if (title && normalizeText(title)) return normalizeText(title);
  // The form controls this always covered (unchanged by the label rule above).
  if (tag === "input" || tag === "select" || tag === "textarea" || tag === "meter" || tag === "progress") {
    const placeholder = el.getAttribute("placeholder");
    if (placeholder && normalizeText(placeholder)) return normalizeText(placeholder);
  }
  return "";
}

function headingLevel(el: Element): number | null {
  const aria = Number(el.getAttribute("aria-level"));
  if (Number.isInteger(aria) && aria > 0) return aria;
  const match = /^h([1-6])$/i.exec(el.tagName);
  return match ? Number(match[1]) : null;
}

function matchesFilters(el: Element, options: ByRoleOptions): boolean {
  if (options.level !== undefined && headingLevel(el) !== options.level) return false;
  if (options.name !== undefined) {
    const name = accessibleName(el);
    if (typeof options.name === "string") {
      if (name !== normalizeText(options.name)) return false;
    } else {
      options.name.lastIndex = 0;
      if (!options.name.test(name)) return false;
    }
  }
  return true;
}

/**
 * Every descendant of `root` (in document order, `root` itself excluded) with
 * `role`, explicit or implicit, that passes the `name` / `level` filters.
 *
 * Elements whose `role` attribute is exactly `role` come first, in document
 * order, then the rest: the rule these queries always had keeps its earlier
 * results, and a native `<button>` before a `div role="button"` does not take
 * its place. An explicit role replaces the implicit one (`<button
 * role="tab">` is a tab, not a button). Hidden elements are not excluded.
 */
export function findAllByRoleMatch(root: ParentNode, role: string, options: ByRoleOptions = {}): HTMLElement[] {
  const elements = Array.from(root.querySelectorAll("*"));
  const legacy: HTMLElement[] = [];
  const rest: HTMLElement[] = [];
  for (const el of elements) {
    if (el.getAttribute("role") === role) {
      if (matchesFilters(el, options)) legacy.push(el as HTMLElement);
    } else if (roleOf(el) === role && matchesFilters(el, options)) {
      rest.push(el as HTMLElement);
    }
  }
  return legacy.concat(rest);
}
