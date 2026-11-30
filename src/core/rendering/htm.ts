import { DEV, devWarn } from "../../core/dev";
import { bindAttribute } from "../../reactivity/bindAttribute";
import { bindChildNode } from "../../reactivity/bindChildNode";
import { isCodeTextElement } from "../../utils/elementPolicy";
import { isNode } from "../../utils/isNode";
import { setSafeAttribute, setTrustedAttribute } from "../../utils/setSafeAttribute";
import { createScopedElement } from "./adoptScope";
import { registerDisposer } from "./dispose";
import { requireDocument } from "./requireDocument";
import { SVG_NS } from "./tagFactory";
import type { NodeChild } from "./types";

// TRUST MODEL — see docs/architecture/attribute-security.md § "Trust model".
//
//   template literal static source   developer-authored markup: tag names,
//                                    static attribute values and static text
//                                    mean what they say, as in an HTML file
//   `${…}` interpolations            runtime data, untrusted by default:
//                                    attribute values commit through
//                                    `setSafeAttribute`, children become text
//                                    nodes (or are appended as the Node the
//                                    application built), and never code
//
// Rules that hold REGARDLESS of source — the contextual element policy in
// `utils/elementPolicy.ts` (meta refresh, runtime `<script>` sources, SVG
// animation targets) — are applied to static attributes too, via
// `setTrustedAttribute`, because a static attribute combines with runtime ones
// on the same element.

// Void elements that cannot have children (self-closing by spec)
const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

// SVG tag names — created with SVG namespace for correct rendering
const SVG_TAGS = new Set([
  "svg",
  "circle",
  "ellipse",
  "g",
  "line",
  "path",
  "polygon",
  "polyline",
  "rect",
  "text",
  "tspan",
  "defs",
  "clipPath",
  "mask",
  "pattern",
  "linearGradient",
  "radialGradient",
  "stop",
  "use",
  "symbol",
  "marker",
]);

// ── Cached template tree types ──────────────────────────────────────────────

/** Attribute in a cached template — stores structure, not values */
type TmplAttr =
  | { t: 0 /* static */; name: string; value: string }
  | { t: 1 /* expr */; name: string; idx: number }
  | { t: 2 /* mixed */; name: string; statics: string[]; exprs: number[] }
  | { t: 3 /* event */; name: string; idx: number }
  | { t: 4 /* boolean */; name: string };

/** Child in a cached template */
type TmplChild =
  | { t: 0 /* element */; el: TmplElement }
  | { t: 1 /* text */; value: string }
  | { t: 2 /* expr */; idx: number };

interface TmplElement {
  tag: string;
  svg: boolean;
  attrs: TmplAttr[];
  children: TmplChild[];
}

// ── Template cache (WeakMap keyed by strings array identity) ────────────────

const cache = new WeakMap<TemplateStringsArray, TmplChild[]>();

// ── Parse phase: runs once per call site ────────────────────────────────────

function parseTemplate(strings: TemplateStringsArray): TmplChild[] {
  // Build template with expression markers: \x00<index>\x00
  const exprCount = strings.length - 1;
  let template = strings[0];
  for (let i = 0; i < exprCount; i++) {
    template += `\x00${i}\x00${strings[i + 1]}`;
  }

  let pos = 0;
  const len = template.length;

  // --- Helpers ---

  function skipWs(): void {
    while (
      pos < len &&
      (template[pos] === " " || template[pos] === "\t" || template[pos] === "\n" || template[pos] === "\r")
    )
      pos++;
  }

  /** Try to read an expression marker \x00<index>\x00. Returns expr index or -1. */
  function tryExprIdx(): number {
    if (template.charCodeAt(pos) !== 0) return -1;
    const start = pos;
    pos++;
    // Parse integer directly from chars — avoids string allocation
    let idx = 0;
    while (pos < len && template.charCodeAt(pos) !== 0) {
      idx = idx * 10 + (template.charCodeAt(pos) - 48);
      pos++;
    }
    if (pos < len) pos++; // skip closing \x00
    // Defensive: placeholder indices are generated internally from the tagged
    // template's expression slots, so an out-of-range index is unreachable.
    /* v8 ignore next 4 */
    if (idx < 0 || idx >= exprCount) {
      pos = start;
      return -1;
    }
    return idx;
  }

  function readTagName(): string {
    const start = pos;
    while (pos < len) {
      const c = template.charCodeAt(pos);
      // a-z: 97-122, A-Z: 65-90, 0-9: 48-57, -: 45
      if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 45) {
        pos++;
      } else break;
    }
    return template.slice(start, pos);
  }

  function parseAttrValue(): TmplAttr["t"] extends number
    ?
        | { kind: "static"; value: string }
        | { kind: "expr"; idx: number }
        | { kind: "mixed"; statics: string[]; exprs: number[] }
        | { kind: "bool" }
    : never {
    skipWs();
    if (template[pos] !== "=") return { kind: "bool" } as any;

    pos++; // skip =
    skipWs();

    // Expression value: attr=${expr}
    const exprIdx = tryExprIdx();
    if (exprIdx >= 0) return { kind: "expr", idx: exprIdx } as any;

    // Quoted value: attr="..." or attr='...'
    const quote = template[pos];
    if (quote === '"' || quote === "'") {
      pos++; // skip opening quote
      const statics: string[] = [];
      const exprs: number[] = [];
      let current = "";

      while (pos < len && template[pos] !== quote) {
        const innerIdx = tryExprIdx();
        if (innerIdx >= 0) {
          statics.push(current);
          current = "";
          exprs.push(innerIdx);
        } else {
          current += template[pos++];
        }
      }
      if (pos < len) pos++; // skip closing quote
      statics.push(current);

      if (exprs.length === 0) {
        // Purely static quoted value
        return { kind: "static", value: statics[0] } as any;
      }
      return { kind: "mixed", statics, exprs } as any;
    }

    // Unquoted value: read until whitespace or `>`. It may still embed
    // expression markers (e.g. `href=foo${bar}`), so parse statics + exprs the
    // same way as the quoted branch. Without this the interpolation is silently
    // dropped and the raw \x00 marker bytes leak into the attribute value.
    // NOTE: `/` is NOT a terminator (per the HTML spec, unquoted values may
    // contain `/`) — terminating on it truncated `href=http://x/y` to `http:`
    // and spilled the rest into the DOM as text.
    {
      const statics: string[] = [];
      const exprs: number[] = [];
      let current = "";
      while (pos < len) {
        const c = template.charCodeAt(pos);
        if (c === 32 || c === 9 || c === 10 || c === 13 || c === 62) break; // space/tab/nl/cr/>
        const innerIdx = tryExprIdx();
        if (innerIdx >= 0) {
          statics.push(current);
          current = "";
          exprs.push(innerIdx);
        } else {
          current += template[pos++];
        }
      }
      statics.push(current);
      if (exprs.length === 0) {
        return { kind: "static", value: statics[0] } as any;
      }
      return { kind: "mixed", statics, exprs } as any;
    }
  }

  function parseAttrs(): TmplAttr[] {
    const attrs: TmplAttr[] = [];

    while (pos < len) {
      skipWs();
      if (template[pos] === ">" || template[pos] === "/") break;

      const attrStart = pos;
      while (pos < len) {
        const c = template.charCodeAt(pos);
        // a-z: 97-122, A-Z: 65-90, 0-9: 48-57, -: 45, :: 58, _: 95, .: 46
        if (
          (c >= 97 && c <= 122) ||
          (c >= 65 && c <= 90) ||
          (c >= 48 && c <= 57) ||
          c === 45 ||
          c === 58 ||
          c === 95 ||
          c === 46
        ) {
          pos++;
        } else break;
      }
      const attrName = template.slice(attrStart, pos);
      if (!attrName) break;

      const val = parseAttrValue() as any;

      if (attrName.startsWith("on:")) {
        // Event handler — must be an expression
        if (val.kind === "expr") {
          attrs.push({ t: 3, name: attrName.slice(3), idx: val.idx });
        }
      } else if (val.kind === "bool") {
        attrs.push({ t: 4, name: attrName });
      } else if (val.kind === "static") {
        attrs.push({ t: 0, name: attrName, value: val.value });
      } else if (val.kind === "expr") {
        attrs.push({ t: 1, name: attrName, idx: val.idx });
      } else if (val.kind === "mixed") {
        attrs.push({ t: 2, name: attrName, statics: val.statics, exprs: val.exprs });
      }
    }

    return attrs;
  }

  /** Collapse whitespace runs to a single space, matching HTML whitespace rules. */
  function collapseWs(s: string): string {
    return s.replace(/\s+/g, " ");
  }

  function parseTextChildren(children: TmplChild[]): void {
    let text = "";
    while (pos < len && template[pos] !== "<") {
      const idx = tryExprIdx();
      if (idx >= 0) {
        // Collapse whitespace like HTML: runs of whitespace become a single space
        const collapsed = collapseWs(text);
        if (collapsed) children.push({ t: 1, value: collapsed });
        text = "";
        children.push({ t: 2, idx });
      } else {
        text += template[pos++];
      }
    }
    const collapsed = collapseWs(text);
    if (collapsed) children.push({ t: 1, value: collapsed });
  }

  function parseChildren(): TmplChild[] {
    const children: TmplChild[] = [];

    while (pos < len) {
      if (template[pos] === "<" && pos + 1 < len && template[pos + 1] === "/") break;

      if (template[pos] === "<") {
        const next = template[pos + 1];

        // Comments, CDATA, doctype declarations and processing instructions are
        // skipped, not parsed as elements (previously `<!-- -->` etc. produced
        // an empty tag name and crashed via createElement("")).
        if (next === "!") {
          if (template.startsWith("<!--", pos)) {
            const end = template.indexOf("-->", pos + 4);
            pos = end === -1 ? len : end + 3;
          } else if (template.startsWith("<![CDATA[", pos)) {
            const end = template.indexOf("]]>", pos + 9);
            pos = end === -1 ? len : end + 3;
          } else {
            const end = template.indexOf(">", pos);
            pos = end === -1 ? len : end + 1;
          }
          continue;
        }
        if (next === "?") {
          const end = template.indexOf(">", pos);
          pos = end === -1 ? len : end + 1;
          continue;
        }

        // Only a `<` immediately followed by an ASCII letter starts a tag.
        // A bare `<` ("a < b", "I <3 you") is literal text — emitting it as
        // such avoids crashing on createElement("").
        if (!(next >= "a" && next <= "z") && !(next >= "A" && next <= "Z")) {
          children.push({ t: 1, value: "<" });
          pos++;
          continue;
        }

        pos++; // skip <
        const tag = readTagName();
        const attrs = parseAttrs();
        skipWs();

        const isVoid = VOID_ELEMENTS.has(tag);
        const isSelfClosing = template[pos] === "/";
        if (isSelfClosing) pos++;
        if (pos < len) pos++; // skip >

        if (isVoid || isSelfClosing) {
          children.push({ t: 0, el: { tag, svg: SVG_TAGS.has(tag), attrs, children: [] } });
        } else {
          const inner = parseChildren();

          // Code-text contexts (<script>, <style>) cannot safely interpolate
          // dynamic values — their text is a program, the HTML parser treats
          // it as raw text, and escaping doesn't apply. Refuse at parse time.
          // The predicate is the shared one SSR also uses to strip them.
          if (isCodeTextElement(tag)) {
            for (let i = 0; i < inner.length; i++) {
              if (inner[i].t === 2) {
                throw new Error(
                  `html: dynamic \${...} expressions are not allowed inside <${tag}> (raw-text context). Build the content separately and append it as a Node.`,
                );
              }
            }
          }

          // Skip closing tag </tagName>
          if (template[pos] === "<" && pos + 1 < len && template[pos + 1] === "/") {
            pos += 2;
            readTagName();
            skipWs();
            if (pos < len && template[pos] === ">") pos++;
          }

          children.push({ t: 0, el: { tag, svg: SVG_TAGS.has(tag), attrs, children: inner } });
        }
      } else {
        parseTextChildren(children);
      }
    }

    return children;
  }

  return parseChildren();
}

// ── Execute phase: replays cached tree with fresh values ────────────────────

function executeElement(tmpl: TmplElement, values: unknown[]): Element {
  // Create element directly — avoids allocating a props object + passing through tagFactory
  const el = createScopedElement(tmpl.tag, tmpl.svg ? SVG_NS : undefined);

  // A runtime `value` on a `<select>` or `<textarea>` waits for the children:
  // a select's value picks among its options, which do not exist yet, and a
  // textarea's value replaces its text. (The tag factory gets this for free,
  // since it appends children before applying props.)
  const deferValue = !tmpl.svg && (tmpl.tag.toLowerCase() === "select" || tmpl.tag.toLowerCase() === "textarea");
  let deferred: TmplAttr[] | null = null;

  // Replay attributes directly on the element
  for (let i = 0; i < tmpl.attrs.length; i++) {
    const attr = tmpl.attrs[i];
    if (deferValue && (attr.t === 1 || attr.t === 2) && attr.name.toLowerCase() === "value") {
      (deferred ??= []).push(attr);
      continue;
    }
    applyAttribute(el, attr, values);
  }

  // Replay children directly
  for (let i = 0; i < tmpl.children.length; i++) {
    const child = tmpl.children[i];
    switch (child.t) {
      case 0: // element
        el.appendChild(executeElement(child.el, values));
        break;
      case 1: // static text
        el.appendChild(document.createTextNode(child.value));
        break;
      case 2: {
        // expression
        const val = values[child.idx];
        if (typeof val === "function") {
          const ph = document.createComment("");
          el.appendChild(ph);
          registerDisposer(el, bindChildNode(ph, val as () => NodeChild));
        } else if (isNode(val)) {
          el.appendChild(val);
        } else if (Array.isArray(val)) {
          for (let j = 0; j < val.length; j++) {
            const item = val[j];
            if (isNode(item)) {
              el.appendChild(item);
            } else if (item != null && typeof item !== "boolean") {
              el.appendChild(document.createTextNode(String(item)));
            }
          }
        } else if (val != null && typeof val !== "boolean") {
          el.appendChild(document.createTextNode(String(val)));
        }
        break;
      }
    }
  }

  if (deferred) for (const attr of deferred) applyAttribute(el, attr, values);

  return el;
}

/** Replay one cached attribute on `el` with this call's values. */
function applyAttribute(el: Element, attr: TmplAttr, values: unknown[]): void {
  switch (attr.t) {
    case 0: // static — developer-authored, but still subject to the contextual policy
      setTrustedAttribute(el, attr.name, attr.value);
      break;
    case 1: {
      // expr — runtime data, so it goes through the SHARED commit primitive.
      //
      // This path used to carry its own copy of the policy (srcset, then URL
      // attributes, then "just write it"). That copy was the shared list
      // minus `style`, so a dynamic `style=${…}` never reached the
      // declaration-list sanitizer — and it would have missed `srcdoc` too.
      // A duplicated policy is a policy that drifts; there is now one.
      const name = attr.name;
      const val = values[attr.idx];
      if (typeof val === "function") {
        registerDisposer(el, bindAttribute(el as HTMLElement, name, val as () => unknown));
      } else {
        // `syncValueProperty: false` matches the tag factory: on FIRST render
        // the content attribute is the correct sink for `value`, since it
        // seeds the control's default and survives a form reset.
        setSafeAttribute(el, name, val, { syncValueProperty: false, label: "html" });
      }
      break;
    }
    case 2: {
      // mixed — concatenate statics + expressions, then sanitize the whole
      // string for URL attributes so attacks like `href="java${x}:..."`
      // still get caught.
      let val = attr.statics[0];
      for (let j = 0; j < attr.exprs.length; j++) {
        const ev = values[attr.exprs[j]];
        val += (ev == null ? "" : String(ev)) + attr.statics[j + 1];
      }
      // Assembled from at least one expression, so the whole result is
      // runtime data and commits through the same primitive. Sanitizing the
      // ASSEMBLED string is what catches attacks split across the boundary,
      // like `href="java${x}:…"`.
      setSafeAttribute(el, attr.name, val, { syncValueProperty: false, label: "html" });
      break;
    }
    case 3: {
      // event — must be a function
      const fn = values[attr.idx];
      if (typeof fn === "function") {
        el.addEventListener(attr.name, fn as EventListener);
      } else if (DEV) {
        devWarn(`html: on:${attr.name} handler is not a function (got ${typeof fn}). Event listener was not attached.`);
      }
      break;
    }
    case 4: // boolean — static source, as above
      setTrustedAttribute(el, attr.name, "");
      break;
  }
}

// ── Public API ──────────────────────────────────────────────────────────────

/**
 * Tagged template literal for building Sibu elements with HTML-like syntax.
 * Runtime-only — no compiler or build step required.
 *
 * Templates are parsed once per call site and cached. Subsequent calls at the
 * same source location skip parsing entirely and only replay the cached
 * structure with fresh expression values.
 *
 * @returns The live DOM node (or fragment) the template describes — not a
 * string, and not a virtual node.
 */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Element {
  let tmpl = cache.get(strings);
  if (!tmpl) {
    tmpl = parseTemplate(strings);
    cache.set(strings, tmpl);
  }
  return renderTemplate(tmpl, values);
}

/**
 * Render a template the build-time compiler has ALREADY PARSED. Internal: the
 * entry point compiled `html` templates call, not an API for applications.
 *
 * The compiler emits most templates as straight-line DOM code. Some it cannot
 * reproduce exactly — an expression on `value` / `checked`, a top-level
 * `${expr}`, a `<meta>`, a static `srcdoc` — and those used to be left to this
 * module's parser at runtime. Passing the tree the compiler's line-for-line
 * port of that parser produced to the runtime's own executor compiles them too,
 * with output identical to the runtime BY CONSTRUCTION: it is the runtime.
 *
 * TRUST BOUNDARY: `tree` is template SOURCE. Its tag names and static
 * attributes are treated exactly like text typed into an `html` template, so it
 * must only ever be a constant the compiler emitted — never data built at
 * runtime. Interpolated `values` keep the runtime policy.
 *
 * @internal
 */
export function __renderParsedTemplate(tree: readonly unknown[], values: unknown[]): Element {
  return renderTemplate(tree as TmplChild[], values);
}

function renderTemplate(tmpl: TmplChild[], values: unknown[]): Element {
  requireDocument();
  // Fast path: single root element (most common case)
  if (tmpl.length === 1 && tmpl[0].t === 0) {
    return executeElement(tmpl[0].el, values);
  }

  // Multiple roots or non-element root — build wrapper inline (no intermediate array)
  const wrapper = createScopedElement("div");
  for (let i = 0; i < tmpl.length; i++) {
    const child = tmpl[i];
    switch (child.t) {
      case 0:
        wrapper.appendChild(executeElement(child.el, values));
        break;
      case 1:
        wrapper.appendChild(document.createTextNode(child.value));
        break;
      case 2: {
        const val = values[child.idx];
        if (isNode(val)) {
          wrapper.appendChild(val);
        } else if (typeof val === "function") {
          const ph = document.createComment("bind:htm");
          wrapper.appendChild(ph);
          registerDisposer(wrapper, bindChildNode(ph, val as () => NodeChild));
        } else if (Array.isArray(val)) {
          for (let j = 0; j < val.length; j++) {
            const item = val[j];
            if (isNode(item)) {
              wrapper.appendChild(item);
            } else if (item != null && typeof item !== "boolean") {
              wrapper.appendChild(document.createTextNode(String(item)));
            }
          }
        } else if (val != null && typeof val !== "boolean") {
          wrapper.appendChild(document.createTextNode(String(val)));
        }
        break;
      }
    }
  }
  // If the wrapper ended up with a single element child, unwrap it
  if (wrapper.childNodes.length === 1 && wrapper.firstChild instanceof Element) {
    return wrapper.firstChild;
  }
  return wrapper;
}
