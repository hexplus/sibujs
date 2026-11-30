/**
 * Realm-safe DOM node checks.
 *
 * `value instanceof Node` compares against THIS realm's `Node` constructor, so
 * a node created in an iframe (or another jsdom window, or by the server DOM
 * when a different global is installed) fails it and gets stringified as
 * `"[object HTMLDivElement]"` instead of inserted. Every child-rendering path
 * classifies values through these helpers instead.
 *
 * A node is recognised by its numeric `nodeType` and string `nodeName`, which
 * every `Node` carries in every realm; a plain data object would need both to
 * be mistaken for one.
 */
export function isNode(value: unknown): value is Node {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { nodeType?: unknown }).nodeType === "number" &&
    typeof (value as { nodeName?: unknown }).nodeName === "string"
  );
}

/** A `DocumentFragment` (or `ShadowRoot`) from any realm. */
export function isDocumentFragment(value: unknown): value is DocumentFragment {
  return isNode(value) && value.nodeType === 11;
}
