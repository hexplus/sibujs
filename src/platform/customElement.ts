// ============================================================================
// CUSTOM ELEMENTS (WEB COMPONENTS)
// ============================================================================

import { reportError } from "../core/errors";
import { dispose, disposeNodeOwn, replaceChildrenSafely } from "../core/rendering/dispose";
import { renderRoot } from "../core/rendering/root";
import { isBlockedElement } from "../utils/elementPolicy";
import { isEventHandlerAttr } from "../utils/sanitize";
import { setSafeAttribute } from "../utils/setSafeAttribute";

const SVG_NS = "http://www.w3.org/2000/svg";

export interface CustomElementOptions {
  shadow?: boolean;
  mode?: "open" | "closed";
  /** Stylesheet source for the element's shadow root, applied unsanitized — developer CSS, not runtime data. */
  styles?: string;
  observedAttributes?: string[];
  // NOTE: there is deliberately no `extends` option. Customized built-in
  // elements need the constructor to derive from the concrete element class
  // (`HTMLButtonElement`, …), `customElements.define(name, ctor, { extends })`,
  // and `is=""` at every call site — and Safari has never shipped them. The
  // option previously existed on this interface and was read nowhere, so it
  // advertised support that did not exist. Removed rather than faked.
}

/** Consecutive renders allowed while a component keeps changing its own observed attributes. */
const MAX_RENDER_PASSES = 10;

/**
 * Thrown inside a render transaction whose element was disconnected while the
 * component ran, so the transaction rolls back instead of committing. Private:
 * never reported, never observable outside this module.
 */
const ABANDONED_RENDER = Symbol("sibujs.defineElement.abandonedRender");

/**
 * defineElement creates a Web Component wrapping a SibuJS component function.
 */
export function defineElement(
  name: string,
  component: (props: Record<string, unknown>, element: HTMLElement) => HTMLElement,
  options: CustomElementOptions = {},
): void {
  if (customElements.get(name)) return;

  const observed = options.observedAttributes || [];

  class SibuElement extends HTMLElement {
    private _root: HTMLElement | ShadowRoot;

    static get observedAttributes(): string[] {
      return observed;
    }

    constructor() {
      super();
      if (options.shadow !== false) {
        this._root = this.attachShadow({ mode: options.mode || "open" });
      } else {
        this._root = this;
      }
    }

    // Re-rendering is keyed on connection, not on a previous render: a first render
    // that throws leaves nothing rendered, and the element must still re-render
    // when a later attribute change fixes the input.
    private _connected = false;
    // A render in progress, and whether an attribute changed during it. The
    // component may write its host's observed attributes while rendering; with
    // the old subtree kept during the build, rendering again from inside the
    // callback recursed until the stack overflowed.
    private _rendering = false;
    private _dirty = false;
    // How many teardowns are draining. A host teardown may reconnect the element
    // (and a nested disconnect may run inside it), and rendering the next
    // generation from inside that drain would let the drain tear down what the
    // new render registers. A counter, not a flag: a nested teardown returning
    // must not declare the outer one finished.
    private _teardownDepth = 0;
    // Disconnects so far. A render compares it across its old-subtree teardown
    // to detect a disconnect that happened inside it.
    private _disconnects = 0;

    /** Whether rendering must wait for work already in progress. */
    private get _busy(): boolean {
      return this._rendering || this._teardownDepth > 0;
    }

    connectedCallback(): void {
      this._connected = true;
      // Moved in the DOM by its own component while rendering, or reconnected
      // by its own teardown: finish that work first, then render, instead of
      // nesting inside it.
      if (this._busy) {
        this._dirty = true;
        return;
      }
      this._render();
    }

    disconnectedCallback(): void {
      this._connected = false;
      this._disconnects++;
      this._teardownDepth++;
      try {
        this._teardown();
      } finally {
        this._teardownDepth--;
        // A teardown reconnected the element: render the next generation now
        // that every teardown has finished draining (or let the running render
        // pick it up).
        if (this._teardownDepth === 0 && this._connected && this._dirty) {
          this._dirty = false;
          if (!this._rendering) this._render();
        }
      }
    }

    attributeChangedCallback(_name: string, oldValue: string | null, newValue: string | null): void {
      // Browsers call this even when the value is unchanged; a component that
      // mirrors state onto its host would otherwise re-render on every write.
      if (oldValue === newValue || !this._connected) return;
      // Also while a teardown drains: an attribute written by a disposer must
      // not render the next generation into that drain.
      if (this._busy) {
        this._dirty = true;
        return;
      }
      this._render();
    }

    private _teardown(): void {
      // Run reactive disposers attached to the rendered subtree before
      // detaching it. Without this, signals/effects/listeners created
      // inside the user component leak across reconnects. Routed through the
      // disposal-aware replacement primitive so the ordering guarantee lives in
      // one place rather than being re-derived per call site.
      replaceChildrenSafely(this._root);
      // Then the host's OWN teardowns: a component may register cleanup
      // directly against its host (`registerDisposer(host, …)`), which is not
      // part of the rendered subtree and would otherwise outlive the element.
      // Only the host's own queue — a recursive dispose() would also destroy
      // light-DOM children, which belong to the consumer (slotted content for a
      // shadow element), not to this render.
      disposeNodeOwn(this);
    }

    /**
     * Render as a transaction: build the replacement first, commit only if that
     * succeeds. Tearing the current subtree down before calling the factory
     * meant a throwing rerender (an invalid attribute, say) left the element
     * blank with its live state already disposed. Now a failure keeps the
     * working subtree, releases whatever the failed attempt registered, and is
     * reported with this element as its node so an enclosing ErrorBoundary can
     * claim it.
     */
    private _render(): void {
      this._rendering = true;
      try {
        // Attribute changes made during a render are applied by one more pass
        // after it commits. A component whose every render changes an observed
        // attribute would never settle, so the passes are bounded and reported.
        let passes = 0;
        do {
          this._dirty = false;
          if (++passes > MAX_RENDER_PASSES) {
            reportError(
              new Error(
                `[SibuJS] defineElement(${name}): the component changed its own observed attributes on ${MAX_RENDER_PASSES} consecutive renders; stopped re-rendering.`,
              ),
              { phase: "render", name: `defineElement(${name})`, node: this },
            );
            break;
          }
          this._renderOnce();
        } while (this._dirty && this._connected);
      } finally {
        this._rendering = false;
        this._dirty = false;
      }
    }

    private _renderOnce(): void {
      const props = this._getProps();

      let el: HTMLElement;
      try {
        el = renderRoot(() => {
          const built = component(props, this);
          // Disconnected while the component ran (it removed its own host): the
          // disconnect teardown has already run, so this render must not
          // commit. Aborting from INSIDE the transaction rolls back everything
          // it registered — on the returned tree, on intermediate nodes, and on
          // the host — instead of only disposing the returned element.
          if (!this._connected) throw ABANDONED_RENDER;
          return built;
        });
      } catch (err) {
        if (err !== ABANDONED_RENDER) {
          reportError(err, { phase: "render", name: `defineElement(${name})`, node: this });
        }
        return;
      }

      const next: Node[] = [];
      if (options.styles && this._root instanceof ShadowRoot) {
        const styleEl = document.createElement("style");
        styleEl.textContent = options.styles;
        next.push(styleEl);
      }
      next.push(el);

      // Dispose the previous subtree, then commit the new one — as two steps, so
      // the commit can be abandoned. A disposer of the previous subtree may
      // disconnect the host; that disconnect's teardown has already run the
      // host-own disposers the new generation registered, so installing it would
      // leave a generation half disposed and half live, with no later disconnect
      // to clean it up. Any disconnect during the teardown abandons the commit;
      // if the host was reconnected meanwhile, the render loop builds afresh.
      const disconnects = this._disconnects;
      for (const node of next) node.parentNode?.removeChild(node);
      replaceChildrenSafely(this._root);
      if (this._disconnects !== disconnects) {
        for (const node of next) dispose(node);
        if (this._connected) this._dirty = true;
        return;
      }
      this._root.replaceChildren(...next);
    }

    private _getProps(): Record<string, unknown> {
      const props: Record<string, unknown> = {};
      for (const attr of this.attributes) {
        props[attr.name] = attr.value;
      }
      return props;
    }
  }

  customElements.define(name, SibuElement);
}

/**
 * Creates an SVG element with proper namespace.
 *
 * Attribute writes go through the framework's shared commit primitive, so the
 * SVG helper enforces exactly the policy the HTML tag factory and the reactive
 * bindings enforce: `on*` strings are refused, `href` / `xlink:href` go through
 * the URL allowlist, and `style` goes through the declaration-list sanitizer.
 * Previously every non-function prop was a raw `setAttribute`, so
 * `svgElement("svg", { onload: "alert(1)" })` installed a live handler that the
 * equivalent HTML call had always refused.
 *
 * Function-valued `on*` props keep their existing meaning — `addEventListener`,
 * never an attribute.
 *
 * The TAG is policed like a tag factory's, through the shared element policy:
 * `svgElement("script", { href })` is refused. SVG has its own `<script>`, which
 * the browser fetches and runs when it is inserted, so an unrestricted tag name
 * here was a way around the tag factories' block on script elements.
 */
export function svgElement(
  tag: string,
  props: Record<string, unknown> = {},
  ...nodes: (SVGElement | string)[]
): SVGElement {
  if (isBlockedElement(tag)) {
    throw new Error(`svgElement: refusing to create <${tag}> — tag is blocked for security reasons.`);
  }
  const el = document.createElementNS(SVG_NS, tag);

  for (const [key, value] of Object.entries(props)) {
    if (key === "nodes") continue;
    if (typeof value === "function" && isEventHandlerAttr(key)) {
      el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
    } else if (value != null) {
      setSafeAttribute(el, key, value, { label: "svgElement" });
    }
  }

  for (const child of nodes) {
    if (typeof child === "string") {
      el.appendChild(document.createTextNode(child));
    } else if (typeof (child as { nodeType?: unknown } | null)?.nodeType === "number") {
      // `nodeType`, not `instanceof Node`: a node from another document or
      // realm (an iframe) failed that check and was silently dropped. Native
      // `appendChild` is the final validator — it adopts a foreign node and
      // throws a TypeError for anything that only looks like one.
      el.appendChild(child as Node);
    }
  }

  return el;
}
