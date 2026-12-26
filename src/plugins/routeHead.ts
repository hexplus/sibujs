import { effect } from "../core/signals/effect";
import { signal } from "../core/signals/signal";
import type { ServerHeadLayer } from "../platform/serverHead";
import { untracked } from "../reactivity/track";
import { acquireTitle, type ResourceLease } from "../utils/documentResources";
import { planHeadElementEntry, planMetaEntry, STATIC_VALUE_RESOLVER, serializeHeadEntry } from "../utils/headEntry";
import { sanitizeUrl } from "../utils/sanitize";
import type { RouteContext, RouteDef } from "./router";

// ---------------------------------------------------------------------------
// Per-route <head>: title, description, canonical URL and Open Graph tags that
// follow the committed route.
//
// The values go through the SAME entry policy `Head()` and both SSR paths use
// (`utils/headEntry.ts`): names are canonicalized, URL attributes pass the
// protocol allowlist, and a refused value is omitted rather than emptied. Open
// Graph `og:image` / `og:url` are URLs carried in `content`, which the shared
// policy treats as free text, so they are passed through `sanitizeUrl` here.
// ---------------------------------------------------------------------------

/**
 * One head value: a string, nothing, or a getter evaluated reactively against
 * the committed route — so route params (`(r) => \`Order ${r.params.id}\``) and
 * translated strings (`() => t("pricing.title")`) both work and stay current.
 * `null` explicitly clears a value a parent route or the defaults set.
 */
export type RouteHeadValue = string | null | undefined | ((route: RouteContext) => string | null | undefined);

/** A head value that may also be a number (a width in pixels). */
export type RouteHeadSize =
  | string
  | number
  | null
  | undefined
  | ((route: RouteContext) => string | number | null | undefined);

/**
 * The Open Graph image with its details. The object is ONE value: a deeper
 * record's `image` replaces all of it, so a page with its own image never
 * inherits the size or the `alt` of another one.
 */
export interface RouteHeadImage {
  /** `og:image`: an ABSOLUTE URL. Without an accepted URL the details are left out too. */
  url: RouteHeadValue;
  /** `og:image:type`, e.g. `"image/png"`. */
  type?: RouteHeadValue;
  /** `og:image:width`, in pixels. */
  width?: RouteHeadSize;
  /** `og:image:height`, in pixels. */
  height?: RouteHeadSize;
  /** `og:image:alt`: a description of the image. */
  alt?: RouteHeadValue;
}

/** Open Graph tags a route can set. */
export interface RouteHeadOpenGraph {
  /** `og:title`. Defaults to the route's title (without `titleTemplate`). */
  title?: RouteHeadValue;
  /** `og:description`. Defaults to the route's description. */
  description?: RouteHeadValue;
  /**
   * `og:image` — use an ABSOLUTE URL; link-preview bots do not resolve relative
   * ones. An object adds `og:image:type`, `:width`, `:height` and `:alt`.
   */
  image?: RouteHeadValue | RouteHeadImage;
  /** `og:url`. Defaults to the canonical URL. */
  url?: RouteHeadValue;
  /** `og:type`, e.g. `"website"` or `"article"`. */
  type?: RouteHeadValue;
  /** `og:site_name`. */
  siteName?: RouteHeadValue;
  /** `og:locale`, in the `language_TERRITORY` form Open Graph uses: `"en_US"`. */
  locale?: RouteHeadValue;
}

/** Twitter card tags a route can set (`twitter:*`). Declaring any turns on the fallbacks below. */
export interface RouteHeadTwitter {
  /** `twitter:card`, e.g. `"summary_large_image"`. */
  card?: RouteHeadValue;
  /** `twitter:site`, the site's handle. */
  site?: RouteHeadValue;
  /** `twitter:creator`. */
  creator?: RouteHeadValue;
  /** `twitter:title`. Defaults to the Open Graph title. */
  title?: RouteHeadValue;
  /** `twitter:description`. Defaults to the Open Graph description. */
  description?: RouteHeadValue;
  /** `twitter:image` (absolute URL). Defaults to `og:image`. */
  image?: RouteHeadValue;
  /**
   * `twitter:image:alt`. Defaults to the `alt` of `og.image` when the Twitter
   * image is that same image. It belongs to the image of its record: a deeper
   * record that sets another one does not inherit it.
   */
  imageAlt?: RouteHeadValue;
}

/** One `<link rel="alternate" hreflang>` translation of the page. */
export interface RouteHeadAlternate {
  /** BCP 47 language tag, or `"x-default"`. */
  hreflang: string;
  /** Absolute URL of the translated page. */
  href: RouteHeadValue;
}

/**
 * A JSON-LD object (`{ "@context": "https://schema.org", "@type": "Product", … }`).
 * Serialized with `JSON.stringify` and the script escaping `serializeState`
 * uses, so `</script>`, `<!--` and U+2028/U+2029 in the data cannot leave the
 * script element.
 *
 * A property may be `undefined`: `JSON.stringify` leaves it out. That is what
 * an optional value is, and what TypeScript adds to each element of an array of
 * differently shaped objects. An array ELEMENT may not: it would be published
 * as `null`.
 */
export type JsonLd = { [key: string]: JsonLdValue | undefined };
type JsonLdValue = string | number | boolean | null | JsonLdValue[] | JsonLd;

/**
 * The `head` of a route record (and of `createRouter({ head })`, as defaults).
 *
 * Nested records merge field by field, the deepest record winning; the router
 * defaults sit underneath every route.
 */
export interface RouteHead {
  /** `document.title`. */
  title?: RouteHeadValue;
  /** `<meta name="description">`. */
  description?: RouteHeadValue;
  /** `<link rel="canonical">` — use an absolute URL. */
  canonical?: RouteHeadValue;
  /** Open Graph tags. */
  og?: RouteHeadOpenGraph;
  /**
   * Any other `<meta>` entries (`{ name: "robots", content: "noindex" }`,
   * `{ name: "twitter:card", content: "summary_large_image" }`). Identified by
   * their `name` or `property`; an entry with neither is ignored.
   */
  meta?: Record<string, RouteHeadValue>[];
  /** `<meta name="robots">`, e.g. `"noindex, nofollow"`. A `noindex` route is left out of the sitemap. */
  robots?: RouteHeadValue;
  /** Twitter card tags. */
  twitter?: RouteHeadTwitter;
  /** Translations of the page (`<link rel="alternate" hreflang>`), identified by `hreflang`. */
  alternates?: RouteHeadAlternate[] | ((route: RouteContext) => RouteHeadAlternate[]);
  /** Structured data: one or more JSON-LD objects, or a getter returning them. */
  jsonLd?: JsonLd | JsonLd[] | ((route: RouteContext) => JsonLd | JsonLd[] | null | undefined);
}

/** Router-level head options: defaults for every route, plus the title template. */
export interface RouterHeadOptions extends RouteHead {
  /**
   * Wraps every route title: `"%s · Studio"` or `(title) => \`${title} · Studio\``.
   * Not applied to the default title itself.
   */
  titleTemplate?: string | ((title: string) => string);
}

/** One resolved `<head>` element, keyed by what it describes. */
export interface ResolvedHeadTag {
  /** Identity used to replace / remove the tag across navigations. */
  key: string;
  tag: "meta" | "link" | "script";
  attrs: Record<string, string>;
  /** Text content (the escaped JSON of a JSON-LD script). */
  text?: string;
}

/** The head a route resolves to. */
export interface ResolvedRouteHead {
  title: string | null;
  tags: ResolvedHeadTag[];
}

const OG_FIELDS: [keyof RouteHeadOpenGraph, string][] = [
  ["title", "og:title"],
  ["description", "og:description"],
  ["image", "og:image"],
  ["url", "og:url"],
  ["type", "og:type"],
  ["siteName", "og:site_name"],
  ["locale", "og:locale"],
];

/** The details of an Open Graph image, in the order they follow `og:image`. */
const IMAGE_DETAILS: [Exclude<keyof RouteHeadImage, "url">, string][] = [
  ["type", "og:image:type"],
  ["width", "og:image:width"],
  ["height", "og:image:height"],
  ["alt", "og:image:alt"],
];

/** Open Graph properties whose content is a URL. */
const OG_URL_PROPERTIES = new Set(["og:url", "twitter:image"]);

const TWITTER_FIELDS: [keyof RouteHeadTwitter, string][] = [
  ["card", "twitter:card"],
  ["site", "twitter:site"],
  ["creator", "twitter:creator"],
  ["title", "twitter:title"],
  ["description", "twitter:description"],
  ["image", "twitter:image"],
  ["imageAlt", "twitter:image:alt"],
];

/** Marker identifying a JSON-LD script the router publishes (its index). */
const JSON_LD_ATTR = "data-sibu-ld";

/**
 * Serialize JSON-LD for a `<script type="application/ld+json">` body: `<`, `>`,
 * `&`, U+2028 and U+2029 become `\u` escapes, which JSON parsers read back as
 * the original characters, so the data can never close the script element.
 *
 * @param data One JSON-LD object or a list of them.
 * @returns The escaped JSON text.
 */
export function serializeJsonLd(data: JsonLd | JsonLd[]): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * A complete JSON-LD `<script>` element, for a backend template or a static
 * page. The only non-executable script SibuJS emits: its type is
 * `application/ld+json` and its body is {@link serializeJsonLd}'s output.
 *
 * @param data One JSON-LD object or a list of them.
 * @returns `<script type="application/ld+json">…</script>`.
 */
export function jsonLdScript(data: JsonLd | JsonLd[]): string {
  return `<script type="application/ld+json">${serializeJsonLd(data)}</script>`;
}

/** Marker on every head element the router publishes (and the pre-renderer writes). */
export const ROUTE_HEAD_ATTR = "data-sibu-head";

/** Marker on a pre-rendered `<title>` carrying the template's own title. */
const BASE_TITLE_ATTR = "data-sibu-base-title";

/** Does any record in `matched`, or the defaults, declare a head? */
export function routeHasHead(matched: readonly RouteDef[], defaults: RouterHeadOptions | undefined): boolean {
  if (defaults) return true;
  for (const record of matched) if ((record as { head?: RouteHead }).head) return true;
  return false;
}

function resolveValue(value: RouteHeadValue | RouteHeadSize, route: RouteContext): string | null {
  if (value == null) return null;
  const v = typeof value === "function" ? value(route) : value;
  return v == null ? null : String(v);
}

/** The object form of `og.image`, or null for a plain URL (or none). */
function imageObject(image: RouteHeadOpenGraph["image"]): RouteHeadImage | null {
  return typeof image === "object" ? image : null;
}

/** Copy the fields `from` sets. */
function mergeFields<T extends object>(fields: readonly [keyof T, string][], into: T, from: T): void {
  for (const [field] of fields) if (from[field] !== undefined) into[field] = from[field];
}

/** Merge the defaults and the matched chain, deepest record winning per field. */
function mergeHeads(route: RouteContext, defaults: RouterHeadOptions | undefined): RouteHead {
  const layers: RouteHead[] = [];
  if (defaults) layers.push(defaults);
  for (const record of route.matched) {
    const head = (record as { head?: RouteHead }).head;
    if (head) layers.push(head);
  }
  const merged: RouteHead = {};
  const og: RouteHeadOpenGraph = {};
  const meta = new Map<string, Record<string, RouteHeadValue>>();
  let twitter: RouteHeadTwitter | undefined;
  for (const layer of layers) {
    if (layer.title !== undefined) merged.title = layer.title;
    if (layer.description !== undefined) merged.description = layer.description;
    if (layer.canonical !== undefined) merged.canonical = layer.canonical;
    if (layer.robots !== undefined) merged.robots = layer.robots;
    if (layer.alternates !== undefined) merged.alternates = layer.alternates;
    if (layer.jsonLd !== undefined) merged.jsonLd = layer.jsonLd;
    // An inherited `imageAlt` describes the inherited Twitter image, which is
    // the Open Graph one unless a record set its own.
    if (
      twitter &&
      (layer.twitter?.image !== undefined || (layer.og?.image !== undefined && twitter.image === undefined))
    ) {
      twitter.imageAlt = undefined;
    }
    if (layer.og) {
      mergeFields(OG_FIELDS, og, layer.og);
      // `meta` entries of outer records describe the image this one replaces.
      // Only for the object form: a plain URL keeps them, as it always has.
      if (imageObject(layer.og.image)) {
        for (const id of Array.from(meta.keys())) if (/^property:og:image(:|$)/.test(id)) meta.delete(id);
      }
    }
    if (layer.twitter) {
      twitter ??= {};
      mergeFields(TWITTER_FIELDS, twitter, layer.twitter);
    }
    for (const entry of layer.meta ?? []) {
      const id = metaIdentity(entry);
      if (id) meta.set(id, entry);
    }
  }
  merged.og = og;
  merged.twitter = twitter;
  merged.meta = Array.from(meta.values());
  return merged;
}

/** `name=…` / `property=…` identity of a free-form meta entry, or null. */
function metaIdentity(entry: Record<string, RouteHeadValue>): string | null {
  const name = typeof entry.name === "string" ? entry.name : null;
  if (name) return `name:${name.toLowerCase()}`;
  const property = typeof entry.property === "string" ? entry.property : null;
  if (property) return `property:${property.toLowerCase()}`;
  return null;
}

function applyTemplate(title: string, template: RouterHeadOptions["titleTemplate"]): string {
  if (!template) return title;
  // A callback: a title is text, and `$&` / `$'` in it are not replacement patterns.
  return typeof template === "function" ? template(title) : template.replace("%s", () => title);
}

/**
 * Resolve the head a committed route renders: the router defaults, then every
 * matched record from the root down. Getters are invoked here, so calling this
 * inside an effect subscribes to whatever they read.
 *
 * @param route The committed route.
 * @param defaults `createRouter({ head })`, if any.
 * @returns The title and the tags, after the shared head policy.
 */
export function resolveRouteHead(route: RouteContext, defaults?: RouterHeadOptions): ResolvedRouteHead {
  const merged = mergeHeads(route, defaults);
  const ownTitle = resolveValue(merged.title, route);
  // The template wraps a ROUTE title, never the default one: the default is
  // usually the bare site name, and "Studio · Studio" is not a title.
  const routeSetTitle = route.matched.some((r) => (r as { head?: RouteHead }).head?.title != null);
  const title = ownTitle === null ? null : routeSetTitle ? applyTemplate(ownTitle, defaults?.titleTemplate) : ownTitle;
  const description = resolveValue(merged.description, route);
  const canonical = resolveValue(merged.canonical, route);

  // Resolved first: an explicit entry decides which image the tags describe.
  const metaEntries = new Map<string, Record<string, string>>();
  for (const entry of merged.meta ?? []) {
    const id = metaIdentity(entry);
    if (!id) continue;
    const attrs: Record<string, string> = {};
    for (const [name, v] of Object.entries(entry)) {
      const resolved = resolveValue(v, route);
      if (resolved !== null) attrs[name] = resolved;
    }
    metaEntries.set(id, attrs);
  }
  /** The image URL the page ends up with: the explicit entry's, else `url`. */
  const publishedImage = (id: string, url: string): string => {
    const explicit = metaEntries.get(id);
    return explicit ? sanitizeUrl(explicit.content ?? "") : url;
  };

  const tags: ResolvedHeadTag[] = [];
  /** Keys whose tag is replaced where it stands; any other moves to the end. */
  const pinned = new Set<string>();
  const push = (key: string, tag: "meta" | "link", attrs: Record<string, string>): void => {
    // A free-form `meta` entry for the same key replaces a field-derived one.
    const existing = tags.findIndex((t) => t.key === key);
    if (existing !== -1) tags.splice(existing, 1);
    const plan =
      tag === "meta" ? planMetaEntry(attrs, STATIC_VALUE_RESOLVER) : planHeadElementEntry(attrs, STATIC_VALUE_RESOLVER);
    if (plan.kind === "drop") return;
    const planned = Object.fromEntries(plan.attributes);
    // A link whose URL the policy refused describes nothing; drop it rather
    // than publish `<link rel="canonical">` with no href.
    if (tag === "link" && !planned.href) return;
    tags.splice(existing !== -1 && pinned.has(key) ? existing : tags.length, 0, { key, tag, attrs: planned });
  };

  if (description !== null) push("meta:name:description", "meta", { name: "description", content: description });
  const robots = resolveValue(merged.robots, route);
  if (robots !== null) push("meta:name:robots", "meta", { name: "robots", content: robots });
  if (canonical !== null) push("link:rel:canonical", "link", { rel: "canonical", href: canonical });

  const alternates = typeof merged.alternates === "function" ? merged.alternates(route) : merged.alternates;
  for (const alt of alternates ?? []) {
    const href = resolveValue(alt.href, route);
    if (href === null || !alt.hreflang) continue;
    push(`link:hreflang:${alt.hreflang.toLowerCase()}`, "link", { rel: "alternate", hreflang: alt.hreflang, href });
  }

  const og = merged.og ?? {};
  const image = imageObject(og.image);
  const imageUrl = sanitizeUrl(resolveValue(image ? image.url : (og.image as RouteHeadValue), route) ?? "");
  // Read only for an image that is published: a refused one has no details.
  const imageDetails = imageUrl && image ? IMAGE_DETAILS.map(([f]) => resolveValue(image[f], route)) : [];
  for (const [field, property] of OG_FIELDS) {
    if (field === "image") {
      if (imageUrl === "") continue;
      const key = `meta:property:${property}`;
      if (image) pinned.add(key);
      push(key, "meta", { property, content: imageUrl });
      if (publishedImage(`property:${property}`, imageUrl) !== imageUrl) continue;
      imageDetails.forEach((content, i) => {
        if (content === null) return;
        const detail = IMAGE_DETAILS[i][1];
        pinned.add(`meta:property:${detail}`);
        push(`meta:property:${detail}`, "meta", { property: detail, content });
      });
      continue;
    }
    let value = og[field] === undefined ? undefined : resolveValue(og[field], route);
    // Fallbacks keep the common case to one declaration per fact: a page's
    // title, description and canonical URL are also what a link preview shows.
    if (value === undefined) {
      if (field === "title") value = ownTitle;
      else if (field === "description") value = description;
      else if (field === "url") value = canonical;
      else value = null;
    }
    if (value === null) continue;
    if (OG_URL_PROPERTIES.has(property)) {
      value = sanitizeUrl(value);
      if (value === "") continue;
    }
    push(`meta:property:${property}`, "meta", { property, content: value });
  }

  if (merged.twitter) {
    const tw = merged.twitter;
    const ogValue = (field: "title" | "description"): string | null => {
      const fromOg = og[field] === undefined ? undefined : resolveValue(og[field], route);
      if (fromOg !== undefined) return fromOg;
      return field === "title" ? ownTitle : description;
    };
    let twitterImage = "";
    for (const [field, name] of TWITTER_FIELDS) {
      let value = tw[field] === undefined ? undefined : resolveValue(tw[field], route);
      if (field === "title" || field === "description") value = value === undefined ? ogValue(field) : value;
      else if (field === "image") {
        if (value === undefined) value = imageUrl;
        twitterImage = publishedImage(`name:${name}`, sanitizeUrl(value ?? ""));
      } else if (field === "imageAlt") {
        if (twitterImage === "") continue;
        // `alt` is the last of the details.
        if (value === undefined && twitterImage === imageUrl) value = imageDetails[IMAGE_DETAILS.length - 1];
      }
      if (value == null) continue;
      if (OG_URL_PROPERTIES.has(name)) {
        value = sanitizeUrl(value);
        if (value === "") continue;
      }
      push(`meta:name:${name}`, "meta", { name, content: value });
    }
  }

  for (const [id, attrs] of metaEntries) push(`meta:${id}`, "meta", attrs);

  const ld = typeof merged.jsonLd === "function" ? merged.jsonLd(route) : merged.jsonLd;
  const ldList = ld == null ? [] : Array.isArray(ld) ? ld : [ld];
  ldList.forEach((data, i) => {
    let text: string;
    try {
      text = serializeJsonLd(data);
    } catch {
      return;
    }
    tags.push({
      key: `script:${JSON_LD_ATTR}:${i}`,
      tag: "script",
      attrs: { type: "application/ld+json", [JSON_LD_ATTR]: String(i) },
      text,
    });
  });

  return { title, tags };
}

/** One resolved tag as HTML, with the router's ownership marker. */
function tagToHTML(t: ResolvedHeadTag): string {
  if (t.tag === "script") {
    return `<script type="application/ld+json" ${JSON_LD_ATTR}="${t.attrs[JSON_LD_ATTR]}" ${ROUTE_HEAD_ATTR}="">${t.text ?? ""}</script>`;
  }
  const html = serializeHeadEntry(t.tag, t.attrs);
  return html ? html.replace(/ \/>$/, ` ${ROUTE_HEAD_ATTR}="" />`) : "";
}

/**
 * The head a committed route contributes to a server render: its title (`null`
 * when a declared title resolves to nothing, which clears an earlier layer's;
 * `undefined` when none is declared) and each tag as HTML keyed for
 * deduplication.
 * @internal
 */
export function serverHeadLayer(route: RouteContext, defaults: RouterHeadOptions | undefined): ServerHeadLayer {
  const head = resolveRouteHead(route, defaults);
  // A title that resolves to nothing is `null` — "clear it" — when the defaults
  // or the matched routes declare one (an explicit `null`, or a getter with
  // nothing to say), and `undefined` — "not this layer's" — when none does.
  // Turning every `null` into `undefined` let a cleared title fall back to an
  // earlier layer's in the rendered page.
  const declared =
    defaults?.title !== undefined || route.matched.some((r) => (r as { head?: RouteHead }).head?.title !== undefined);
  return {
    title: head.title ?? (declared ? null : undefined),
    tags: head.tags.map((t) => ({ key: t.key, html: tagToHTML(t) })).filter((t) => t.html !== ""),
  };
}

function escapeText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Serialize a resolved head to HTML, for SSR or a static page. Each tag carries
 * the `data-sibu-head` marker so the client router adopts it on start-up
 * instead of duplicating it.
 *
 * @param head The result of {@link resolveRouteHead}.
 * @returns `<title>` plus one element per tag.
 */
export function routeHeadToHTML(head: ResolvedRouteHead): string {
  const parts: string[] = [];
  if (head.title !== null) parts.push(`<title>${escapeText(head.title)}</title>`);
  for (const t of head.tags) {
    const html = tagToHTML(t);
    if (html) parts.push(html);
  }
  return parts.join("\n");
}

/** CSS selector for elements describing the same thing as `key`. */
function selectorFor(key: string): string {
  // key: "meta:name:description" | "meta:property:og:title" | "link:rel:canonical"
  const [tag, attr, ...rest] = key.split(":");
  const value = rest.join(":").replace(/["\\]/g, "\\$&");
  return `${tag}[${attr}="${value}" i]`;
}

/**
 * Keeps `document.title` and the route's head tags in step with the committed
 * route. Created by the router the first time a route (or the router) declares
 * a head, so an app that never uses `head` is never touched.
 * @internal
 */
export interface RouteHeadController {
  /** Show the head of `route`. */
  update(route: RouteContext): void;
  /** Stop, remove the published tags and give the title back. */
  dispose(): void;
}

/** @internal */
export function createRouteHeadController(defaults: RouterHeadOptions | undefined): RouteHeadController {
  const [current, setCurrent] = signal<RouteContext | null>(null);
  const owned = new Map<string, Element>();
  // Head elements that existed before the router took over — the HTML
  // template's static tags, or a pre-rendered page's route tags. The router
  // replaces one the first time it publishes the same key. Elements added
  // later (a component's `Head()`) are never touched.
  const initial = new Set<Element>(Array.from(document.head.children));
  const titleEl = document.head.querySelector("title");
  // On a pre-rendered page `<title>` holds that route's title; the template's
  // own title travels in an attribute so a route without a title restores it.
  const baseTitle = titleEl?.getAttribute(BASE_TITLE_ATTR) ?? document.title;
  let titleLease: ResourceLease<string> | null = null;
  let firstApply = true;

  const publish = (tag: ResolvedHeadTag): void => {
    const existing = owned.get(tag.key);
    if (existing && sameAttrs(existing, tag.attrs) && (tag.text === undefined || existing.textContent === tag.text))
      return;
    if (!existing) {
      for (const el of Array.from(document.head.querySelectorAll(selectorFor(tag.key)))) {
        if (initial.has(el)) {
          el.remove();
          initial.delete(el);
        }
      }
    }
    // Built detached and swapped in with one operation, as `Head()` does, so no
    // half-updated element is ever connected.
    const next = document.createElement(tag.tag);
    for (const [name, value] of Object.entries(tag.attrs)) next.setAttribute(name, value);
    // JSON-LD only: a non-executable data block, its text already escaped.
    if (tag.tag === "script" && tag.attrs.type === "application/ld+json") next.textContent = tag.text ?? "";
    next.setAttribute(ROUTE_HEAD_ATTR, "");
    if (existing?.parentNode) existing.replaceWith(next);
    else document.head.appendChild(next);
    owned.set(tag.key, next);
  };

  const apply = (head: ResolvedRouteHead): void => {
    if (firstApply) {
      firstApply = false;
      // Pre-rendered route tags are this router's by construction; any the
      // current route does not set again would otherwise linger forever.
      for (const el of Array.from(document.head.querySelectorAll(`[${ROUTE_HEAD_ATTR}]`))) {
        if (initial.has(el) && !head.tags.some((t) => el.matches(selectorFor(t.key)))) {
          el.remove();
          initial.delete(el);
        }
      }
    }
    const keep = new Set<string>();
    for (const tag of head.tags) {
      keep.add(tag.key);
      publish(tag);
    }
    for (const [key, el] of owned) {
      if (keep.has(key)) continue;
      el.remove();
      owned.delete(key);
    }
    const title = head.title ?? baseTitle;
    if (titleLease) titleLease.set(title);
    else titleLease = acquireTitle(title);
  };

  const stop = effect(() => {
    const route = current();
    if (route === null) return;
    const head = resolveRouteHead(route, defaults);
    untracked(() => apply(head));
  });

  return {
    update(route) {
      setCurrent(route);
    },
    dispose() {
      stop();
      for (const el of owned.values()) el.remove();
      owned.clear();
      titleLease?.release();
      titleLease = null;
    },
  };
}

function sameAttrs(el: Element, attrs: Record<string, string>): boolean {
  const names = Object.keys(attrs);
  // +1 for the marker attribute.
  if (el.attributes.length !== names.length + 1) return false;
  for (const name of names) if (el.getAttribute(name) !== attrs[name]) return false;
  return true;
}
