/** `RouterLink()`. */

import { onUrlWrite } from "../../browser/urlWrites";
import { createScopedElement } from "../../core/rendering/adoptScope";
import { registerDisposer } from "../../core/rendering/dispose";
import {
  appendChildren,
  resolveClassValue,
  type TagEventHandlers,
  type TagProps,
} from "../../core/rendering/tagFactory";
import type { NodeChildren } from "../../core/rendering/types";
import { signal } from "../../core/signals/signal";
import { isServer } from "../../core/ssr-context";
import { bindAttribute } from "../../reactivity/bindAttribute";
import { reactiveBinding } from "../../reactivity/track";
import { setSafeAttribute } from "../../utils/setSafeAttribute";
import { preloadOnTrigger } from "../linkPreload";
import { placeholderRoutes } from "./bootstrap";
import { _routerRef } from "./instance";
import { isCurrentTarget, preloadPath } from "./preload";
import type { SibuRouter } from "./sibuRouter";
import type { NavigationTarget } from "./types";
import {
  classifyNavigationTarget,
  hasUnknownName,
  isPathnameAncestor,
  isRelativeTarget,
  normalizePathname,
  queryIdentity,
  samePath,
  splitRouteUrl,
} from "./urls";

/**
 * A link the router navigates in place: an `<a>` whose click routes instead of
 * loading the page, and which carries the active classes.
 *
 * - `linkActiveClass` (or `activeClass`) while the current route is the
 *   target or below it; `linkExactActiveClass` (or `exactActiveClass`) while
 *   it is exactly the target, query and hash included.
 * - `aria-current="page"` while it is exactly the target, removed otherwise,
 *   so assistive technology announces the current page. An `aria-current`
 *   prop (static or a getter) replaces this behaviour.
 * - Other props become attributes, with the tag factories' rules: a getter
 *   (`title`, `data-*`, `aria-*`) is bound reactively; `href` and `on*`
 *   names are refused (listeners go through `on`).
 *
 * The classes and `aria-current` are rendered on the server too, and an
 * adopting hydration takes over the server's `<a>`.
 */
export function RouterLink(
  props: {
    to: NavigationTarget;
    replace?: boolean;
    activeClass?: string;
    exactActiveClass?: string;
    /** @deprecated Pass children positionally: `RouterLink(props, children)`. */
    nodes?: NodeChildren;
    target?: string;
    rel?: string;
    /**
     * Listeners for the anchor, as on a tag factory. A `click` listener runs
     * before the router's own click handling; `preventDefault()` in it keeps
     * the router from navigating.
     */
    on?: TagEventHandlers;
    /** Called with the anchor once it is built, as on a tag factory. */
    onElement?: (el: HTMLAnchorElement) => void;
    [key: string]: unknown;
  },
  children?: NodeChildren,
  // Returns the concrete anchor type. `RouterLink` always builds an `<a>`, so
  // declaring `HTMLElement` was needlessly lossy: reading back the very props
  // this function sets (`.href`, `.target`, `.rel`) did not type-check for
  // consumers or for the router's own tests. Widening a return type is
  // backwards-compatible. (TYPE-003)
): HTMLAnchorElement {
  if (!_routerRef.current) throw new Error("Router not initialized. Call createRouter() first.");

  const {
    to,
    replace = false,
    activeClass,
    exactActiveClass,
    nodes,
    target,
    rel,
    class: classAttr,
    on,
    onElement,
    ...attrs
  } = props;
  // Children pass positionally (the framework-wide convention); `nodes` is kept
  // only as a deprecated fallback for existing callers.
  const content = children !== undefined ? children : nodes;
  // A `class` prop is resolved with the SAME rules the tag factories use, so a
  // getter or a conditional map works here exactly as it does on a `div`.
  // Reading it with `typeof classAttr === "string"` meant a reactive class fell
  // through to `""` — the attribute was never written and nothing said so.
  // Resolution happens inside the active-class effect below, which is what
  // makes a getter reactive rather than merely accepted.

  const owner = _routerRef.current;
  const routeGetter = owner.routeGetter;
  // Never write an unsanitized URL into the live DOM. A `to` derived from user
  // data (a record field, a "return URL", an API value) could be
  // `javascript:…`/`data:…` — clicking the rendered link would execute it
  // (click-to-XSS). navigate() guards every other entry point; the link must
  // too. Unsafe targets collapse to "#".
  const resolveTarget = () => {
    const rawHref = owner["resolvePath"](to);
    const kind = classifyNavigationTarget(rawHref);
    const href = kind === "unsafe" ? "#" : rawHref;
    // Split exactly as `createRouteContext()` does — hash first, then query — so
    // both sides of every active-state comparison are normalized the same way.
    const { path, query, hash } = splitRouteUrl(href);
    return {
      kind,
      href,
      // As the route has it: `/docs//intro` is the page `/docs/intro`, but `/proxy/a//b` is not
      // `/proxy/a/b` for a param that takes several segments.
      path: normalizePathname(kind === "internal" ? owner["createRouteContext"](href).path : path),
      query: queryIdentity(query),
      hash,
      lost: hasUnknownName(owner, to),
    };
  };
  // Resolved again when the route table changes: a name can get another path, or
  // its first one, after the link was built, and a click goes there.
  let shown = resolveTarget();
  let shownRevision = 0;
  const isRelative = isRelativeTarget(to);
  // The address may change without the route (`urlState()`).
  const [addressRevision, setAddressRevision] = signal(0);
  /** Where the link leads now: to the last path of a name that is gone, nowhere (`null`) if it never had one. */
  const destination = (router: SibuRouter): NavigationTarget | null =>
    !hasUnknownName(router, to) ? to : shown.lost ? null : shown.href;

  // Through the adopt scope, as a tag factory's element: an adopting hydration
  // takes over the server's `<a>` instead of replacing it.
  const link = createScopedElement("a") as HTMLAnchorElement;
  // The browser's URL, not the route's: open-in-new-tab, copy-link and
  // middle-click follow the href itself, so it carries the base (or, in hash
  // mode, the fragment) that a routed click adds on its own.
  // Written as attributes, not through the `href` / `target` / `rel` properties:
  // only a browser reflects those, so on the server DOM they never reached the
  // markup and the link was a bare `<a>`.
  const writeHref = () => {
    const { kind, href } = shown;
    // Without a target it is no link: an empty `href` is the current page.
    if (shown.lost) link.removeAttribute("href");
    else link.setAttribute("href", kind === "internal" ? owner["browserHref"](href) : href);
  };
  writeHref();

  // Set target and rel for security
  if (target) {
    link.setAttribute("target", target);
    // Security: Add rel="noopener noreferrer" for external links
    if (target === "_blank") {
      link.setAttribute("rel", rel ? `${rel} noopener noreferrer` : "noopener noreferrer");
    } else if (rel) {
      link.setAttribute("rel", rel);
    }
  } else if (rel) {
    link.setAttribute("rel", rel);
  }

  // `aria-current` is the caller's if they passed a value for it, in any case.
  let ownsAriaCurrent = true;
  for (const key in attrs) {
    if (key.toLowerCase() === "aria-current" && attrs[key] !== undefined) ownsAriaCurrent = false;
  }

  // Reactively update active classes when route changes. A binding owned by
  // the link rather than an effect: it also runs in a server render (as a tag
  // factory's getter attribute does), so the server's markup carries the
  // classes and `aria-current` the browser computes, and a failure in a later
  // run reaches the enclosing ErrorBoundary.
  const options = owner["options"];
  const linkBinding = reactiveBinding(() => {
    // A router of an older copy (see `_routerRef`) has no revision.
    const revision = owner["tableRevision"]?.() ?? 0;
    const route = routeGetter();
    if (isRelative) addressRevision();
    if (revision !== shownRevision || isRelative) {
      shownRevision = revision;
      try {
        const now = resolveTarget();
        if (!now.lost) {
          shown = now;
          writeHref();
        }
      } catch {
        // Params the route does not take. The link stays as it is, and a click reports it.
      }
    }
    const { path: targetPath, query: targetQuery, hash: hrefHash } = shown;
    // Nor is any link the current page before there is one: the path of a
    // placeholder is not where the reader is.
    const navigable = shown.kind === "internal" && !shown.lost && !placeholderRoutes.has(route);
    const currentPath = normalizePathname(route.path);
    // Ancestor matching, on segment boundaries. Raw prefix matching made
    // `/user` active on `/users`. (LINK-001)
    // Active classes are router state, so only a target the router would
    // actually navigate can carry them. An unsafe target's href is collapsed to
    // "#", whose pathname parses as "/" — without this gate it would be
    // exact-active on every root route. (LINK-003)
    const isActive = navigable && isPathnameAncestor(targetPath, currentPath);
    // Exact-active is full normalized target identity: pathname *and* query
    // *and* hash. `/search?q=a` and `/search?q=b` are distinct navigation
    // targets, as are `/docs#one` and `/docs#two`. (LINK-002)
    // A link to a part of the page is to what the address has by now, as its `href`.
    const { queryAll, hash } = isRelative ? (owner["liveRoute"]?.() ?? route) : route;
    const isExactActive =
      navigable && currentPath === targetPath && queryIdentity(queryAll) === targetQuery && samePath(hash, hrefHash);

    const classes: string[] = [];
    if (isActive) {
      if (activeClass) classes.push(activeClass);
      else if (options.linkActiveClass) classes.push(options.linkActiveClass);
    }
    if (isExactActive) {
      if (exactActiveClass) classes.push(exactActiveClass);
      else if (options.linkExactActiveClass) classes.push(options.linkExactActiveClass);
    }
    const className = [resolveClassValue(classAttr as TagProps["class"]), ...classes].filter(Boolean).join(" ");
    // No empty `class=""` on a link without classes, in server markup too.
    if (className) link.className = className;
    else link.removeAttribute("class");
    // Only "page", the token the router can know; set and removed with the
    // exact-active class.
    if (ownsAriaCurrent) {
      if (isExactActive) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
  }, link);
  registerDisposer(link, linkBinding);
  if (isRelative && !isServer()) {
    registerDisposer(
      link,
      onUrlWrite(() => setAddressRevision((n) => n + 1)),
    );
  }

  // Set other attributes through the framework's ONE attribute primitive.
  //
  // This loop used to carry a private copy of the policy — its own URL check,
  // its own style branch, its own `on*` test — which is the shape every drift in
  // this codebase has started from: a rule added to `setSafeAttribute` (srcdoc,
  // the contextual element policy) never reached RouterLink. The name check is
  // case-insensitive: HTML attribute names are, so `HREF`/`ONCLICK` must be
  // treated like `href`/`onclick` — otherwise a spread prop would bypass the
  // href sanitization above or set a live event-handler attribute.
  Object.entries(attrs).forEach(([key, value]) => {
    const lkey = key.toLowerCase();
    // Skip the canonical href (already sanitized) and anything `on`-prefixed:
    // stricter than the shared `on[a-z]` guard, and kept so no name the link
    // previously refused becomes writable. Listeners come through `on`.
    if (lkey === "href" || (lkey[0] === "o" && lkey[1] === "n")) return;
    // A getter is bound reactively, through the same primitive as a tag
    // factory's getter attribute.
    if (typeof value === "function") {
      registerDisposer(link, bindAttribute(link, key, value as () => unknown));
      return;
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      // Stringified first: RouterLink has always written `download: true` as
      // the text "true", not with boolean-attribute presence semantics.
      setSafeAttribute(link, key, String(value), { syncValueProperty: false, label: "RouterLink" });
    }
  });

  // Set content with the tag factories' child rules. A hand-rolled string/Node
  // switch dropped getters silently, so `RouterLink({ to }, translated("nav.home"))`
  // or a live cart count rendered an empty link; numbers were dropped too.
  if (content !== undefined) appendChildren(link, content);

  // The caller's listeners, attached BEFORE the router's click handler so a
  // `click` listener runs first and a `preventDefault()` in it is honoured
  // (`onLinkClick` checks `defaultPrevented`). Dropping `on` left a
  // `pointerenter` preload or a click tracker silently unattached.
  if (on) {
    for (const ev in on) {
      if (!Object.hasOwn(on, ev)) continue;
      const handler: unknown = on[ev];
      if (typeof handler === "function") link.addEventListener(ev, handler as EventListener);
    }
  }

  // Handle click for internal navigation
  const onLinkClick = (e: MouseEvent) => {
    // `defaultPrevented` first: if app code (or an outer handler) already
    // cancelled this click, the router must not perform its own navigation.
    // Ignoring it meant a link the app had explicitly neutralised still routed.
    if (e.defaultPrevented || target || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
      return;
    }
    // `download` means the anchor is a file transfer, not a navigation: the
    // browser saves the resource and never leaves the page. Routing it instead
    // swallowed the download entirely and pushed a history entry for a URL that
    // was never meant to become a view.
    //
    // Presence, not truthiness — `download`, `download=""` and
    // `download="report.pdf"` all carry the same meaning, and the empty-string
    // form is the common one.
    if (link.hasAttribute("download")) return;
    // An external absolute URL is a legitimate `<a href>`, and RouterLink is
    // not an external-navigation API: leave the browser's own behaviour alone
    // rather than feeding an off-origin URL into SPA routing, where it would be
    // refused and the click would silently do nothing at all. (NAV-001)
    if (shown.kind === "external") return;
    e.preventDefault();
    // Unsafe target: the href is already collapsed to "#". Swallow the click so
    // it neither routes nor scrolls to the top of the document.
    if (shown.kind === "unsafe") return;
    const router = _routerRef.current;
    const next = router && destination(router);
    if (!router || next === null) return;
    router.navigate(next, { replace }).catch((err) => {
      if (typeof console !== "undefined") console.error("[router] link navigate failed:", err);
    });
  };
  link.addEventListener("click", onLinkClick);
  registerDisposer(link, () => {
    link.removeEventListener("click", onLinkClick);
  });

  // Only what a click on this link would make the router load.
  const strategy = options.preloadStrategy;
  if ((strategy === "hover" || strategy === "visible") && shown.kind === "internal" && !target && !isServer()) {
    registerDisposer(
      link,
      preloadOnTrigger(link, strategy, async () => {
        const router = _routerRef.current;
        // As the click does it: the link itself may still wait for the end of a batch.
        const next = router && destination(router);
        if (!router || next === null) return true;
        const href = router["resolvePath"](next);
        if (link.hasAttribute("download") || isCurrentTarget(router, href)) return true;
        // Asked each time, layouts included: `addRoute()` and `updateRoutes()` can
        // give the target a route, or another one, at any time.
        const complete = () => {
          const { matched } = router["createRouteContext"](href);
          const leaf = matched[matched.length - 1];
          // A router of an older copy (see `_routerRef`) cannot tell, but loads nothing twice.
          return !leaf || !("component" in leaf) || !matched.some((record) => router.needsModule?.(record) ?? true);
        };
        if (complete()) return true;
        await preloadPath(router, href);
        return complete();
      }),
    );
  }

  if (typeof onElement === "function") onElement(link);

  return link;
}
