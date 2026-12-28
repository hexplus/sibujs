import { devWarnLazy } from "../core/dev";

/**
 * Strip C0/C1 control characters and ASCII whitespace that browsers silently
 * ignore while parsing a URL/protocol (e.g. "java\tscript:" or a leading
 * "\x01"). Centralized so every URL/scheme guard normalizes identically.
 */
export function stripControlChars(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional — these chars are ignored by browsers during parsing
  return value.replace(/[\x00-\x20\x7f-\x9f]+/g, "");
}

const ASCII_UPPER = /[A-Z]/;
const ASCII_UPPER_G = /[A-Z]/g;

/**
 * Fold an attribute name to the form the HTML parser will use.
 *
 * ASCII-only, deliberately. The HTML parser lower-cases exactly `A`-`Z` and
 * leaves everything else alone, whereas `String.prototype.toLowerCase`
 * additionally maps some non-ASCII code points INTO ASCII letters (U+212A
 * KELVIN SIGN becomes `k`). Using the latter would let this function and the
 * browser disagree about what an attribute is called, which is precisely the
 * kind of gap every name comparison here exists to close.
 *
 * THE single fold. Every security-relevant attribute-name comparison in the
 * framework routes through it, so a value cannot be judged under one name and
 * committed under another.
 */
export function canonicalAttrName(name: string): string {
  // Already-lowercase names — nearly all of them — skip the callback replace.
  // This runs on every attribute commit via the contextual element policy.
  return ASCII_UPPER.test(name)
    ? name.replace(ASCII_UPPER_G, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32))
    : name;
}

/**
 * Is `name` an intrinsic event-handler attribute (`onclick`, `onerror`, …)?
 * Their value is evaluated as JavaScript on dispatch, so the framework never
 * sets them via `setAttribute`. Case-insensitive; matches `on` followed by an
 * ASCII letter. Single shared definition for every attribute-writing path.
 */
export function isEventHandlerAttr(name: string): boolean {
  if (name.length < 3) return false;
  const lower = name.toLowerCase();
  return lower[0] === "o" && lower[1] === "n" && lower.charCodeAt(2) >= 97 && lower.charCodeAt(2) <= 122;
}

/**
 * Escapes HTML entities in a string to prevent XSS injection.
 * Used internally by bindTextNode for safe text node updates.
 * Also exported as a user-facing utility.
 */
export function sanitize(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Allowlist of safe URL protocols. Anything else (including javascript:,
// data:, vbscript:, blob:, file:, etc.) is rejected.
const SAFE_URL_PROTOCOLS = ["http:", "https:", "mailto:", "tel:", "ftp:"];

/**
 * A URL between leading/trailing C0-C1 control characters and ASCII whitespace.
 * Browsers discard these when parsing a URL, so removing them changes nothing
 * semantically, unlike the INTERIOR characters `stripControlChars` removes.
 *
 * Read from the end of the text to its last other character. `/[\x00-\x20]+$/` scans a
 * long run of spaces inside the URL again from each of them: seconds for 100,000.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional: these chars are ignored by browsers during parsing
const TRIMMED = /^[\x00-\x20\x7f-\x9f]*([\s\S]*[^\x00-\x20\x7f-\x9f])/;

/**
 * Sanitizes a URL using a protocol allowlist. Accepts http:, https:,
 * mailto:, tel:, ftp:, and relative URLs. All other protocols are rejected.
 *
 * Security normalization and output normalization are deliberately separate.
 * The scheme check runs against an aggressively stripped PROBE copy so
 * obfuscated schemes (`java\tscript:`, a leading `\x01`) cannot slip past it,
 * but that probe is never returned: it is a detection artefact, not the user's
 * URL. Returning it corrupted legitimate values — `mailto:a@b.com?subject=Hello
 * World` came back as `...HelloWorld`, silently changing what the link does.
 *
 * The returned value is the input with only leading/trailing control
 * characters and whitespace removed, which browsers ignore anyway. Interior
 * characters are preserved verbatim: spaces get percent-encoded by the URL
 * parser, and interior tabs/newlines are dropped by it — either way the
 * meaning the author wrote is what survives.
 *
 * Security takes precedence over preservation: anything the probe identifies as
 * a disallowed scheme is rejected outright, even if the raw input would have
 * parsed differently.
 *
 * @param url URL string to sanitize
 * @returns The URL if safe, or empty string if dangerous
 */
export function sanitizeUrl(url: string): string {
  // PROBE: the most aggressive reading a browser could take — every character
  // it would ignore removed. Used ONLY to decide safe/unsafe.
  const probe = stripControlChars(url).trim();
  if (!probe) return "";

  // OUTPUT: the caller's value, minus only the outer padding.
  // The probe has a character that is none of those, so there is a match.
  const output = (TRIMMED.exec(url) as RegExpExecArray)[1];

  // A leading slash pair that contains a BACKSLASH (`\\host`, `\/host`,
  // `/\host`). The WHATWG parser reads these as protocol-relative, but
  // Chromium on Windows resolves `\\host\share` as a UNC path — a `file:` URL,
  // outside the allowlist, and an SMB credential-leak vector — even against an
  // `https:` page. No web URL needs this spelling (`//host` is the protocol-
  // relative form and stays allowed), so the ambiguity is refused rather than
  // resolved in the engine's favour. Found by tests-browser/, which checks the
  // engine's own reading of every kept URL.
  if (
    probe.length >= 2 &&
    (probe[0] === "\\" || probe[0] === "/") &&
    (probe[1] === "\\" || probe[1] === "/") &&
    (probe[0] === "\\" || probe[1] === "\\")
  ) {
    return "";
  }

  // Detect an explicit scheme: the first ":" before any "/", "?", or "#".
  // If there's no scheme, treat as relative URL (safe).
  const lower = probe.toLowerCase();
  let schemeEnd = -1;
  for (let i = 0; i < lower.length; i++) {
    const ch = lower.charCodeAt(i);
    if (ch === 58 /* : */) {
      schemeEnd = i;
      break;
    }
    // Stop if we hit a path/query/fragment separator — it's a relative URL.
    if (ch === 47 /* / */ || ch === 63 /* ? */ || ch === 35 /* # */) break;
  }

  if (schemeEnd === -1) return output; // relative URL

  const scheme = lower.slice(0, schemeEnd + 1);
  // Only chars [a-z0-9+.-] are valid scheme characters; anything else means
  // the ":" is part of a path/fragment, not a scheme.
  if (!/^[a-z][a-z0-9+.-]*:$/.test(scheme)) return output;

  if (SAFE_URL_PROTOCOLS.indexOf(scheme) === -1) return "";
  return output;
}

/**
 * The only descriptor a srcset candidate may carry: a width (`640w`) or a pixel
 * density (`2x`, `1.5x`). Anything else means the candidate is malformed.
 *
 * WHY THIS IS VALIDATED: a candidate's URL ends at the first whitespace, and
 * whitespace is exactly what an obfuscated scheme hides behind. Given
 * `java\tscript:alert(1) 1x`, the URL half is just `java` — which passes the
 * allowlist as a relative URL — and the dangerous remainder rides along in the
 * descriptor half. Requiring exactly one well-formed descriptor (or none) drops
 * such candidates instead of reassembling them. Stricter than the browser,
 * which also accepts `h` descriptors and exponent notation: a candidate this
 * check cannot read confidently is dropped, never guessed at.
 */
const SRCSET_DESCRIPTOR = /^\d+(\.\d+)?[wx]$/;

function isSrcsetWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

/**
 * Sanitizes a srcset attribute value: each candidate's URL goes through
 * `sanitizeUrl`, and invalid or refused candidates are dropped.
 *
 * STRUCTURAL, NOT `split(",")`. The browser splits a srcset with the WHATWG
 * "parse a srcset attribute" algorithm, in which a candidate's URL is the run
 * of NON-WHITESPACE characters — commas included — and only a comma that ends
 * that run (or follows its descriptors) separates candidates. Splitting on
 * every comma disagreed with the browser about where candidates begin and end:
 * `https://cdn.example/i.jpg?w=100,h=200 2x` was cut into two candidates and
 * republished as a different, broken list, and `data:image/svg+xml,… 1x` had
 * its tail promoted to a candidate of its own. Tokenizing exactly as the
 * browser does means the candidate judged is the candidate the browser loads.
 *
 * The output is rebuilt only from kept candidates, each a URL containing no
 * whitespace followed by at most one validated descriptor, so the browser's
 * reading of the OUTPUT is exactly the list this function approved.
 */
export function sanitizeSrcset(value: string): string {
  const input = String(value);
  const out: string[] = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    // Splitting loop: skip whitespace and separator commas.
    while (i < n && (isSrcsetWhitespace(input[i]) || input[i] === ",")) i++;
    if (i >= n) break;

    // URL: every non-whitespace code point, commas included.
    const urlStart = i;
    while (i < n && !isSrcsetWhitespace(input[i])) i++;
    let url = input.slice(urlStart, i);

    const descriptors: string[] = [];
    if (url.endsWith(",")) {
      // A URL ending in commas ends the candidate: no descriptors.
      // It starts with another character. Not `/,+$/`, which scans a run of commas
      // inside the URL from each of them.
      url = (/[\s\S]*[^,]/.exec(url) as RegExpExecArray)[0];
    } else {
      // Descriptor tokenizer: whitespace separates descriptors, a comma outside
      // parentheses ends the candidate, parentheses group.
      let current = "";
      let inParens = false;
      while (i < n) {
        const ch = input[i];
        if (inParens) {
          current += ch;
          if (ch === ")") inParens = false;
          i++;
          continue;
        }
        if (isSrcsetWhitespace(ch)) {
          if (current) descriptors.push(current);
          current = "";
          i++;
          continue;
        }
        if (ch === ",") {
          i++;
          break;
        }
        if (ch === "(") inParens = true;
        current += ch;
        i++;
      }
      if (current) descriptors.push(current);
    }

    if (url === "") continue;
    if (descriptors.length > 1) continue;
    if (descriptors.length === 1 && !SRCSET_DESCRIPTOR.test(descriptors[0])) continue;
    const safe = sanitizeUrl(url);
    if (!safe) continue;
    // `sanitizeUrl` trims outer control characters, which can expose a comma
    // at either end; the browser would then split the OUTPUT differently from
    // how it was judged. Such a candidate cannot be republished faithfully.
    if (safe.startsWith(",") || safe.endsWith(",")) continue;
    out.push(descriptors.length === 1 ? `${safe} ${descriptors[0]}` : safe);
  }
  return out.join(", ");
}

// Gate for the sanitizeCSSValue fast path: presence of any character that
// could begin (or, via `\`, escape-encode) a blocked CSS construct. Allocated
// once at module load, not per call.
const CSS_DANGER_GATE = /[(:@\\]/;

/** CSS whitespace, as the escape grammar defines it. */
function isCssWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

function isHexDigit(ch: string): boolean {
  return (ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "f") || (ch >= "A" && ch <= "F");
}

/**
 * Resolve CSS escape sequences to the characters a browser actually sees.
 *
 * WHY THIS EXISTS AS A UNIT: the danger-token scan below compares text against
 * literal spellings (`url(`, `expression(`, `@import`). That comparison is only
 * sound if the text has first been reduced to the form the CSS parser produces.
 * The escape grammar has THREE productions and the previous decoder implemented
 * one of them:
 *
 *   hex escape       `\75 rl(…)`     1–6 hex digits, optionally closed by a
 *                                    single whitespace character
 *   simple escape    `u\rl(…)`       `\` + any other character IS that
 *                                    character — the backslash simply vanishes
 *   escaped newline  `u\<LF>rl(…)`   `\` + LF / CR / CRLF / FF is a line
 *                                    continuation; both halves vanish
 *
 * Only the first was decoded, so the other two carried a blocked construct past
 * the scan intact: `u\rl(https://attacker.example/…)` reads as `url(` to every
 * browser but matched nothing in the danger list.
 *
 * This is an INSPECTION transform. Its output decides safe/unsafe and is never
 * returned to the caller — `sanitizeCSSValue` emits the author's original text,
 * so legitimate escapes (`content: "\201C"`) reach CSS exactly as written.
 *
 * Invalid code points become U+FFFD, matching what a CSS parser substitutes.
 * That is deliberate over deleting them: deletion would splice the surrounding
 * characters together and could manufacture a token the browser never sees,
 * rejecting safe values.
 */
function decodeCssEscapes(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }

    // A trailing lone backslash escapes nothing and cannot complete a token.
    if (i + 1 >= value.length) break;
    const next = value[i + 1];

    // Escaped newline — a line continuation. CRLF counts as ONE newline.
    if (next === "\n" || next === "\f") {
      i += 1;
      continue;
    }
    if (next === "\r") {
      i += value[i + 2] === "\n" ? 2 : 1;
      continue;
    }

    if (isHexDigit(next)) {
      let hex = "";
      let j = i + 1;
      while (j < value.length && hex.length < 6 && isHexDigit(value[j])) {
        hex += value[j];
        j++;
      }
      // At most ONE whitespace character terminates a hex escape; CRLF is one.
      if (j < value.length && isCssWhitespace(value[j])) {
        j += value[j] === "\r" && value[j + 1] === "\n" ? 2 : 1;
      }
      const code = Number.parseInt(hex, 16);
      const invalid = code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff);
      out += invalid ? "�" : String.fromCodePoint(code);
      i = j - 1;
      continue;
    }

    // Simple escape: `\` + anything else is literally that character.
    out += next;
    i += 1;
  }
  return out;
}

/**
 * Where a dropped declaration came from, so the dev warning can point at it.
 *
 * Every field is optional: the sanitizers are public and are called from
 * contexts that know nothing about an element. More context means a more useful
 * warning, never a different security decision.
 */
export interface StyleSanitizerContext {
  /** The CSS property the value belongs to, e.g. `background-image`. */
  property?: string;
  /** The element the style was being applied to, for locating it on the page. */
  element?: Element;
}

// The blocked constructs, in the order `sanitizeCSSValue` tests them.
//
// Needles and explanations live in SEPARATE arrays, indexed in lockstep, and
// that separation is a size decision rather than a style one. The needles are
// load-bearing in production; the explanations are dev-only prose. Pairing them
// in one table made the prose reachable from the production code path — the
// table is indexed by the live matcher — so ~600 bytes of English shipped to
// every consumer to explain warnings production can never print. Split, the
// reasons are referenced only from inside a `devWarnLazy` callback, which the
// bundler drops whole, taking the array with it.
//
// KEEP THE NEEDLES ALIGNED WITH the `reasons` array in `warnDroppedDeclaration`.
// `blockedCssReason` returns an index into both.
const BLOCKED_CSS_NEEDLES = [
  "url(",
  "expression(",
  "javascript:",
  "vbscript:",
  "-moz-binding",
  "behavior:",
  "@import",
  "image-set(",
  "filter:progid",
  // CSS Images 4 `image("…")` and CSS Values 5 `src("…")` take a URL as a
  // plain STRING, so they fetch without ever spelling `url(`. Support is thin
  // today, which is exactly when a blocklist should get ahead of it.
  "image(",
  "src(",
] as const;

// Indices of the property-qualified constructs, for `blockedDeclarationReason`.
const CSS_REASON_MOZ_BINDING = 4;
const CSS_REASON_BEHAVIOR = 5;
const CSS_REASON_PROGID = 8;

/**
 * Describe an element well enough to find it in a page full of similar ones.
 * Dev-only: every caller is inside a {@link DEV} guard, so this and the strings
 * it builds are eliminated from production builds.
 */
function describeElement(el: Element | undefined): string {
  if (!el) return "an element";
  let out = el.tagName.toLowerCase();
  const id = el.getAttribute("id");
  if (id) out += `#${id}`;
  const cls = el.getAttribute("class");
  if (cls) out += `.${cls.trim().split(/\s+/).slice(0, 3).join(".")}`;
  return `<${out}>`;
}

/**
 * Announce a dropped declaration, naming what went, from where, why, and what
 * to do instead. Dev-only.
 *
 * The "what to do instead" half is not politeness — a silent drop taught
 * consumers that the library was broken, because the honest alternative was
 * never stated anywhere they would look. It is stated here, in the warning.
 */
// Declarations already announced, so a reactive style that recomputes on every
// frame reports its blocked value ONCE instead of flooding the console with the
// same ~700-character message.
//
// Keyed on ELEMENT + declaration, not declaration alone. The flooding case is
// one element recomputing the same blocked value, which this still collapses;
// but the same bad declaration on a different element is a different site in
// the source, and the whole point of the warning is to say which element. A
// declaration-only key would report the first `background-image` on the page
// and silently swallow every other one.
//
// Dev-only: every write is inside a `DEV` guard, so the Set and its contents
// are eliminated in production.
const warnedDeclarations = new Set<string>();
// A page with pathological churn (a blocked value derived from a signal that
// takes thousands of distinct values) must not turn this cache into a leak.
// Past the cap reporting STOPS, after one notice saying so. An earlier version
// of this comment claimed warnings should keep printing past the cap because
// "noisy beats silent" — but combined with no longer inserting keys, that made
// every declaration after the hundredth warn on every recomputation, which is
// the unbounded flood the cache exists to prevent rather than a considered
// trade-off.
const MAX_WARNED_DECLARATIONS = 100;
let declarationCapAnnounced = false;

function warnDroppedDeclaration(value: string, reason: number, ctx?: StyleSanitizerContext): void {
  // EVERYTHING — the dedupe bookkeeping included — happens inside the callback.
  // Hoisting even the key construction out to an `if (DEV)` block would put
  // these string literals back on the production code path; see `devWarnLazy`.
  devWarnLazy(() => {
    // Declared HERE, inside the callback, and that placement is load-bearing.
    //
    // Tree-shaking decides what to keep from the module graph BEFORE the
    // `__SIBU_DEV__` define folds this callback away, so any TOP-LEVEL binding
    // the callback names — a `const REASONS = [...]`, or a function wrapping
    // it — is already marked live by the time its last reference disappears,
    // and ships. Only what is textually inside the callback dies with it.
    // Re-allocating per warning is irrelevant: development only, and only when
    // a declaration was actually dropped.
    const reasons = [
      "url() in an inline style is an exfiltration channel: the browser fetches it immediately and the URL's path or query can carry page data off-origin",
      "expression() executes arbitrary script in legacy engines",
      "the javascript: scheme executes script",
      "the vbscript: scheme executes script",
      "-moz-binding loads and runs remote XBL",
      "behavior: loads and runs a remote HTC script",
      "@import pulls in a remote stylesheet",
      "image-set() fetches remote images, the same exfiltration channel as url()",
      "filter:progid activates legacy scriptable filters",
      "image() fetches its string argument as a URL, the same exfiltration channel as url()",
      "src() fetches its string argument as a URL, the same exfiltration channel as url()",
    ];
    const declaration = ctx?.property ? `${ctx.property}: ${value}` : value;
    const where = describeElement(ctx?.element);
    const key = `${where}|${declaration}`;
    if (warnedDeclarations.has(key)) return "";
    // See `MAX_WARNED_DECLARATIONS`: reaching the cap must suppress, not just
    // stop remembering, or a reactive style recomputing per frame reports its
    // blocked value on every frame once the cache is full.
    if (warnedDeclarations.size >= MAX_WARNED_DECLARATIONS) {
      if (declarationCapAnnounced) return "";
      declarationCapAnnounced = true;
      return (
        `${MAX_WARNED_DECLARATIONS} distinct dropped style declarations have been reported; suppressing further ` +
        "ones for the rest of this session so they cannot flood the console. The declarations are still dropped — " +
        "only the reporting stops. Fix the reported ones and reload to see any that remain."
      );
    }
    warnedDeclarations.add(key);
    return (
      `style declaration "${declaration}" was dropped by the style sanitizer on ${where} — ` +
      `${reasons[reason]}. The element renders without it, which usually looks like a missing image ` +
      "rather than an error. Sanctioned alternatives: for a content image use an <img> element (or a <picture>); " +
      "for decoration, put the rule in a stylesheet and set a class instead — stylesheet CSS is not sanitized, only " +
      "inline style attributes are. If this declaration is not yours, it came from untrusted data and the drop just " +
      "prevented an exfiltration."
    );
  });
}

/**
 * Sanitizes a CSS value to prevent data exfiltration via url(), expression(),
 * or other injection vectors. Strips url() and expression() calls entirely.
 *
 * A dropped value is announced via `console.warn` in development, naming the
 * property, the element and the reason — the drop used to be completely silent,
 * which is how a blocked `background-image` reads as a rendering bug rather
 * than a security decision. The warning and its strings are eliminated from
 * production builds.
 *
 * @param value CSS property value to sanitize
 * @param context Optional property/element used only to enrich the dev warning.
 * Passing it never changes the security decision.
 * @returns The sanitized value, or empty string if dangerous
 */
/**
 * The security decision, with no reporting attached: which blocked construct
 * does `value` contain, if any?
 *
 * Separated from `sanitizeCSSValue` so a caller that makes more than one check
 * per declaration — `blockedDeclarationReason` adds the property-qualified
 * rules — can decide ONCE whether to announce it. With the warning built into
 * the check, one dropped declaration produced two identical console messages.
 *
 * @param value CSS value (or `property:value` pair) to judge.
 * @returns Index into {@link BLOCKED_CSS_NEEDLES} of the construct that blocks
 * it, or `-1` when the value is safe. An index rather than the reason text, so
 * production never touches the prose.
 */
function normalizeCssForScan(value: string): string {
  const normalized = value.includes("\\") ? decodeCssEscapes(value) : value;
  return normalized.toLowerCase().replace(/\s+/g, "");
}

function blockedCssReason(value: string): number {
  // Fast path: every blocked construct is gated by one of `(` (url/expression/
  // image-set), `:` (javascript:/vbscript:/behavior:/filter:progid), or `@`
  // (@import) — and a CSS escape that could synthesize them requires `\`. A
  // value containing none of those four characters is provably safe, so we
  // skip the decode + lower-case + whitespace-strip allocations and the nine
  // substring scans. This is the overwhelmingly common case for style values
  // ("red", "14px", "#fff", "1px solid black", "flex").
  if (!CSS_DANGER_GATE.test(value)) return -1;

  // Normalize to what the CSS parser sees BEFORE looking for blocked tokens —
  // every escape production, not just the hex one. See `decodeCssEscapes`.
  // Without a `\` there is nothing to decode, and skipping the scan keeps the
  // decoder off the path of the values that reach here most often: legitimate
  // functional notation like `calc(…)`, `rgba(…)`, `var(…)`, gradients.
  const lower = normalizeCssForScan(value);
  // Scanning the table costs one pass over the same needles the inlined `||`
  // chain tested, and it yields WHICH construct matched so the dev warning can
  // name it. Only values that already passed CSS_DANGER_GATE get here, so this
  // is off the hot path either way.
  for (let i = 0; i < BLOCKED_CSS_NEEDLES.length; i++) {
    if (lower.includes(BLOCKED_CSS_NEEDLES[i])) return i;
  }
  return -1;
}

/**
 * Functions that fetch (or, in legacy engines, execute) their argument — the
 * functional forms among {@link BLOCKED_CSS_NEEDLES}. `-webkit-image-set` is
 * matched by the optional vendor prefix in `stripCssFunctions`.
 */
const STYLESHEET_BLOCKED_FUNCTIONS = ["url", "image-set", "image", "src", "expression"] as const;

/**
 * Remove every call to a blocked function from stylesheet text, with its whole
 * argument list.
 *
 * Scanned rather than regex-matched: a regex that stops at the first `)`
 * leaves the rest of `image-set(url(a) 1x, "https://…" 2x)` behind, string URL
 * included. Parentheses are balanced and quoted strings skipped, so the call is
 * removed exactly. An unterminated call removes everything to the end of the
 * text — fail closed.
 */
function stripCssFunctions(css: string): string {
  // Built from the list, so the list is the single spelling of "blocked function". `image-set` precedes
  // `image` in it, which is what makes the alternation pick the longer name.
  const pattern = new RegExp(`(?:-webkit-)?(${STYLESHEET_BLOCKED_FUNCTIONS.join("|")})\\s*\\(`, "gi");
  let out = "";
  let last = 0;
  for (let match = pattern.exec(css); match !== null; match = pattern.exec(css)) {
    // Part of a longer identifier (`my-url(`, `background-image(`)? Not a call
    // to a blocked function; only a boundary before the name counts.
    const before = match.index > 0 ? css[match.index - 1] : "";
    if (/[\w-]/.test(before)) continue;
    let depth = 1;
    let i = pattern.lastIndex;
    let quote = "";
    for (; i < css.length && depth > 0; i++) {
      const ch = css[i];
      if (quote) {
        if (ch === "\\") i++;
        else if (ch === quote) quote = "";
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === "(") depth++;
      else if (ch === ")") depth--;
    }
    out += `${css.slice(last, match.index)}/* ${match[1].toLowerCase()}() removed */`;
    last = i;
    pattern.lastIndex = i;
  }
  return out + css.slice(last);
}

/**
 * Sanitize the TEXT of a stylesheet (not an inline `style` attribute): the
 * policy behind `scopedStyle()`.
 *
 * It is the same policy as the inline-style one, applied to a different
 * grammar: the canonical escape decoder (`decodeCssEscapes`, all three escape
 * productions) and the same blocked constructs — every fetching or executing
 * function in {@link STYLESHEET_BLOCKED_FUNCTIONS}, `@import`, and the
 * property-qualified `behavior`, `-moz-binding` and `progid:` filters. It used
 * to be a private copy inside `scopedStyle.ts` that had drifted: its decoder
 * missed the escaped-newline production, it knew nothing of `image-set()`,
 * `image()` or `src()`, an `@import` without a trailing `;` survived, and its
 * `behavior` pattern also stripped `scroll-behavior`.
 *
 * Blocked constructs are replaced by a comment naming what was removed, so the
 * remaining rules keep their structure. The returned text is the DECODED form
 * (escapes resolved), which is what the scan judged.
 */
export function sanitizeStylesheetText(css: string): string {
  let text = css.includes("\\") ? decodeCssEscapes(css) : css;
  // `@import` up to its terminating `;`, or to the next block or the end when
  // the author (or attacker) left the `;` off.
  text = text.replace(/@import\b[^;{}]*;?/gi, "/* @import removed */");
  text = stripCssFunctions(text);
  // Property-qualified constructs match only a whole property NAME, never the
  // tail of a longer one (`scroll-behavior`). The capture keeps the boundary
  // character; lookbehind is avoided for the Safari 15.4 support floor.
  text = text.replace(/(^|[;{\s])behavior\s*:[^;}]*;?/gi, "$1/* behavior removed */");
  text = text.replace(/(^|[;{\s])-moz-binding\s*:[^;}]*;?/gi, "$1/* -moz-binding removed */");
  text = text.replace(/(^|[;{\s])(-ms-)?filter\s*:[^;}]*progid[^;}]*;?/gi, "$1/* filter:progid removed */");
  return text;
}

export function sanitizeCSSValue(value: string, context?: StyleSanitizerContext): string {
  const reason = blockedCssReason(value);
  if (reason === -1) return value;
  warnDroppedDeclaration(value, reason, context);
  return "";
}

/**
 * Sanitize ONE declaration — a property and its value — for the object-style
 * APIs (`style: { prop: value }`, reactive per-property getters).
 *
 * Some blocked constructs are property-qualified (`behavior`, `-moz-binding`,
 * a `progid:` filter). The object form used to judge the value alone, so
 * `style: "behavior: x.htc"` was dropped while `style: { behavior: "x.htc" }`
 * was written — one authoring intent, two verdicts. Both forms now reach the
 * same decision through `blockedDeclarationReason`.
 *
 * @returns The value when the declaration is allowed, or `""` when it is
 * dropped (which removes the property when handed to `setProperty`).
 */
export function sanitizeCSSDeclaration(property: string, value: string, context?: StyleSanitizerContext): string {
  const reason = blockedDeclarationReason(property, value);
  if (reason === -1) return value;
  warnDroppedDeclaration(value, reason, { property, element: context?.element });
  return "";
}

/**
 * The security decision for one DECLARATION: the value's own verdict, then the
 * property-qualified constructs — judged on the EXACT property name.
 *
 * Matching a needle such as `behavior:` against the joined `property:value`
 * text was a substring test, so `scroll-behavior: smooth` and
 * `overscroll-behavior: contain` were dropped as if they were IE's `behavior`.
 * Comparing the name exactly removes those false positives, and it keeps the
 * common case cheap: no joined string is built, so a value that fails the
 * `CSS_DANGER_GATE` fast path costs one string comparison per rule.
 *
 * @returns Index into {@link BLOCKED_CSS_NEEDLES}, or `-1` when allowed.
 */
function blockedDeclarationReason(property: string, value: string): number {
  const reason = blockedCssReason(value);
  if (reason !== -1) return reason;
  const name = canonicalAttrName(property);
  if (name === "behavior") return CSS_REASON_BEHAVIOR;
  if (name === "-moz-binding") return CSS_REASON_MOZ_BINDING;
  if ((name === "filter" || name === "-ms-filter") && normalizeCssForScan(value).includes("progid:")) {
    return CSS_REASON_PROGID;
  }
  return -1;
}

/** One declaration of a `style` attribute: `[property, value, important]`. */
export type StyleDeclaration = [property: string, value: string, important: boolean];

/**
 * The declarations of a list that the policy allows, joined. One warning for
 * each it drops, in development.
 */
function joinAllowedDeclarations(declarations: StyleDeclaration[], context?: StyleSanitizerContext): string {
  const kept: string[] = [];
  for (const [property, value, important] of declarations) {
    // The same decision the object form uses: the value on its own, then the
    // property-qualified constructs on the exact property name. An empty value
    // on a blocked property is judged too.
    const reason = blockedDeclarationReason(property, value);
    if (reason !== -1) warnDroppedDeclaration(value, reason, { property, element: context?.element });
    else kept.push(`${property}: ${value}${important ? " !important" : ""}`);
  }
  return kept.join("; ");
}

/**
 * Split a `style` attribute into `[property, value, important]` declarations
 * without a CSS engine, or return `null` when the text cannot be read
 * unambiguously.
 *
 * Structural, not `split(";")`: a `;` ends a declaration only outside quoted
 * strings, parentheses and brackets, so `background: url('a;b.png')` and
 * `content: "a;b"` stay whole. Escapes are carried through untouched (the
 * verdict decodes them later), comments are removed, and `!important` is
 * recognised. A declaration that is not one — no colon, an empty or malformed
 * property name, an empty value — is skipped, as CSSOM skips it.
 *
 * FAIL CLOSED: an unterminated string or comment, unbalanced parentheses or
 * brackets, and braces (which have no place in a declaration list) make the
 * whole attribute unreadable, and `null` drops it. Guessing where a broken
 * string ends is how a declaration the sanitizer never saw would reach the
 * browser.
 */
function parseStyleDeclarations(css: string): StyleDeclaration[] | null {
  const chunks: string[] = [];
  let buf = "";
  let depth = 0;
  let quote = "";
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (quote) {
      buf += ch;
      if (ch === "\\" && i + 1 < css.length) buf += css[++i];
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === "\\") {
      buf += ch;
      if (i + 1 < css.length) buf += css[++i];
      continue;
    }
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      if (end === -1) return null;
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") {
      if (--depth < 0) return null;
    } else if (ch === "{" || ch === "}") return null;
    else if (ch === ";" && depth === 0) {
      chunks.push(buf);
      buf = "";
      continue;
    }
    buf += ch;
  }
  if (quote || depth !== 0) return null;
  chunks.push(buf);

  const out: StyleDeclaration[] = [];
  for (const chunk of chunks) {
    const colon = chunk.indexOf(":");
    if (colon === -1) continue;
    const rawName = chunk.slice(0, colon).trim();
    if (!/^(--[\w-]+|-?[a-zA-Z_][\w-]*)$/.test(rawName)) continue;
    let value = chunk.slice(colon + 1).trim();
    const bang = /!\s*important\s*$/i.exec(value);
    if (bang) value = value.slice(0, bang.index).trim();
    if (value === "") continue;
    // Custom properties are case-sensitive; every other name folds, as the
    // HTML parser and CSSOM fold it.
    const property = rawName.startsWith("--") ? rawName : canonicalAttrName(rawName);
    out.push([property, value, bang !== null]);
  }
  return out;
}

/**
 * Sanitize a `style` attribute WITHOUT a DOM, declaration by declaration.
 *
 * The no-DOM half of {@link sanitizeStyleAttribute}, and exported so the two
 * halves can be compared in one process. It used to judge the whole list as
 * one value, so a single blocked declaration dropped every sibling with it:
 * the server rendered `color: red; background: url(…); margin: 1rem` with no
 * style at all while the client kept the color and margin. Each declaration
 * now receives the same verdict the DOM path gives it — `blockedDeclarationReason`,
 * property-qualified rules included — and only the blocked ones are dropped.
 *
 * Input the parser cannot read unambiguously yields `""`: nothing is guessed.
 */
export function sanitizeStyleDeclarationList(cssText: string, context?: StyleSanitizerContext): string {
  const input = String(cssText);
  const declarations = parseStyleDeclarations(input);
  if (declarations === null) {
    // Announced like a dropped declaration, naming the whole list: there is no
    // single declaration to blame when the list itself is unreadable.
    if (blockedCssReason(input) !== -1) warnDroppedDeclaration(input, blockedCssReason(input), context);
    return "";
  }
  return joinAllowedDeclarations(declarations, context);
}

/**
 * Sanitize a WHOLE `style` attribute — a declaration list, not one value.
 *
 * `sanitizeCSSValue` judges a single property value. A style attribute is a
 * list of them, so the two are not interchangeable: applied to a whole
 * declaration list, `sanitizeCSSValue` can only answer all-or-nothing, and
 * applied to nothing at all the list is simply trusted. String-valued `style`
 * props took the latter path while object-valued ones were sanitized per
 * property, so the same authoring intent had two different security policies:
 *
 *   style: { background: dangerous }   → sanitized
 *   style: "background: dangerous"     → raw
 *
 * This closes that gap by splitting the list properly and applying the EXISTING
 * per-value policy to each declaration. Both authoring forms now behave alike.
 *
 * Parsing is delegated to the engine's own `CSSStyleDeclaration` rather than a
 * hand-rolled split on `;`, which would corrupt declarations that legitimately
 * contain semicolons inside quoted strings or functions (`url('a;b.png')`,
 * `content: 'a;b'`). Custom properties and `!important` survive. The probe
 * element is created detached and never inserted, so assigning to it parses
 * without fetching anything or affecting layout.
 *
 * The built-in server DOM has no CSS engine: it does not know which values a
 * browser supports, so its probe hands over every declaration in order, the
 * repeated ones included (`color: red; color: oklch(…)`), and the browser picks.
 *
 * Without a DOM (SSR in a bare runtime) there is no CSSOM, so the list is split
 * by {@link sanitizeStyleDeclarationList} instead and each declaration receives
 * the same verdict — only the blocked declarations are dropped, and input the
 * parser cannot read unambiguously is dropped whole.
 *
 * Every dropped declaration is announced via `console.warn` in development —
 * exactly one warning per declaration, naming the property, the value, the
 * element and the reason. Production builds eliminate the warning entirely.
 *
 * @param cssText The whole `style` attribute value, a `;`-separated list.
 * @param context Optional element used only to enrich the dev warning. It never
 * changes which declarations survive.
 * @returns The surviving declarations, re-joined. Safe declarations are kept
 * even when a sibling declaration in the same list is dropped.
 */
export function sanitizeStyleAttribute(cssText: string, context?: StyleSanitizerContext): string {
  const input = String(cssText);
  if (input.trim() === "") return "";

  // No CSSOM (SSR in a bare runtime): the structural declaration parser below,
  // with the same per-declaration verdicts.
  if (typeof document === "undefined") return sanitizeStyleDeclarationList(input, context);

  const probe = document.createElement("div");
  try {
    probe.style.cssText = input;
    /* v8 ignore next 3 -- assigning cssText does not throw in supported engines */
  } catch {
    return "";
  }

  // A list only on this version's server DOM: another copy of sibujs in the
  // process may have registered an older one, which keeps a Map there.
  const style = probe.style as CSSStyleDeclaration & { _decls?: unknown };
  let declarations = style._decls as StyleDeclaration[];
  if (!Array.isArray(declarations)) {
    declarations = [];
    for (let i = 0; i < style.length; i++) {
      const property = style[i];
      declarations.push([property, style.getPropertyValue(property), style.getPropertyPriority(property) !== ""]);
    }
  }
  return joinAllowedDeclarations(declarations, context);
}

/**
 * Sanitizes HTML by stripping all tags, leaving only text content.
 *
 * A naive `replace(/<[^>]*>/g, "")` is NOT safe: it leaves dangerous residue
 * for nested (`<scr<script>ipt>`) and unclosed (`<img onerror=...` with no
 * `>`) tags, which become a live XSS vector if the result is later assigned
 * to `innerHTML`. So we prefer a real HTML parser (browser/jsdom) — reading
 * `textContent` never executes scripts or loads resources and correctly
 * neutralizes malformed markup — and fall back to a scan of the text only where
 * no DOM exists (e.g. Node SSR, where the output is serialized as text anyway).
 *
 * @param html HTML string to strip
 * @returns Plain text with all HTML tags removed
 */
export function stripHtml(html: string): string {
  const input = String(html);
  if (typeof DOMParser !== "undefined") {
    try {
      return new DOMParser().parseFromString(input, "text/html").body.textContent ?? "";
    } catch {
      // fall through to the regex fallback
    }
  }
  // No-DOM fallback: a `<` goes with all up to the next `>`, or to the end if there is
  // none (`<img onerror=...`), so one pass leaves no `<`, whatever was nested.
  return input.replace(/<[^>]*>?/g, "");
}

// Default safe attributes that can be set without sanitization
const SAFE_ATTRIBUTES = new Set([
  "id",
  "class",
  "style",
  "title",
  "alt",
  "role",
  "tabindex",
  "hidden",
  "disabled",
  "readonly",
  "required",
  "placeholder",
  "name",
  "type",
  "value",
  "checked",
  "selected",
  "multiple",
  "min",
  "max",
  "step",
  "rows",
  "cols",
  "width",
  "height",
  "for",
  "aria-label",
  "aria-hidden",
  "aria-expanded",
  "aria-selected",
  "aria-describedby",
  "aria-labelledby",
  "aria-live",
  "data-*",
]);

// Attributes that hold URLs and need URL sanitization.
// `xlink:href` is a legacy SVG alias for `href` and has historically been a
// javascript: vector on `<a>` / `<use>`. `formtarget` / `ping` / `data`
// (on `<object>`) are additional URL sinks enumerated by the HTML spec.
const URL_ATTRIBUTES = new Set([
  "href",
  "xlink:href",
  "src",
  "action",
  "formaction",
  "formtarget",
  "cite",
  "poster",
  "background",
  "srcset",
  "ping",
  "data",
  // `<html manifest>` is a URL sink too. It was carried only by the SSR
  // serializers' private copy of this set; folding that copy into this one would
  // otherwise have silently dropped its coverage.
  "manifest",
]);

/**
 * Attributes whose value the browser parses as a nested HTML DOCUMENT rather
 * than storing as inert text.
 *
 * There is exactly one today: `<iframe srcdoc>`. The browser decodes the
 * attribute value and parses the result as a full document, and without a
 * sandbox its scripts run with the embedding page's origin.
 *
 * This breaks the assumption the rest of the attribute policy rests on. HTML
 * attribute escaping is the correct treatment for an attribute *value* and does
 * nothing here, because the escaping is undone before the parse:
 *
 *     srcdoc="&lt;script&gt;…&lt;/script&gt;"   →   <script>…</script>
 *
 * So escaping is not a weaker fix, it is the wrong layer. Generic attribute
 * writers refuse the attribute outright instead. Sanitizing arbitrary HTML is a
 * different and much larger problem, deliberately not attempted here; a trusted
 * iframe document would need its own explicit API backed by a runtime-verifiable
 * wrapper (or browser Trusted Types), not a compile-time brand.
 *
 * Single source of truth: every writer and every SSR serializer consults this
 * rather than carrying its own spelling of the rule.
 */
const HTML_CONTENT_ATTRIBUTES = new Set(["srcdoc"]);

/**
 * Is `name` an attribute the browser parses as nested HTML?
 *
 * Case-insensitive: HTML attribute names are, and `SRCDOC` reaches the parser
 * as `srcdoc`.
 */
export function isHtmlContentAttribute(name: string): boolean {
  return HTML_CONTENT_ATTRIBUTES.has(name.toLowerCase());
}

/**
 * Checks if an attribute name is safe to set without sanitization.
 */
export function isSafeAttribute(attr: string): boolean {
  if (SAFE_ATTRIBUTES.has(attr)) return true;
  if (attr.startsWith("data-")) return true;
  if (attr.startsWith("aria-")) return true;
  return false;
}

/**
 * Checks if an attribute holds a URL that needs sanitization.
 *
 * HTML attribute names are case-insensitive, so we lower-case before the
 * lookup. Without this, a reactively-bound `HREF`/`SRC`/`xlink:HREF` would
 * skip URL sanitization (the set is all-lowercase) and a `javascript:` value
 * would reach the live DOM — the browser treats `HREF` as `href`.
 */
export function isUrlAttribute(attr: string): boolean {
  return URL_ATTRIBUTES.has(attr.toLowerCase());
}

/**
 * Does this attribute name carry a value the policy inspects, rather than inert
 * text the browser stores verbatim?
 *
 * The distinction matters for one specific reason: for a policy sink, an empty
 * sanitizer result means REJECTED and the attribute must be omitted; for every
 * other attribute an empty string is simply a legitimate value. Callers that
 * conflate the two end up publishing `href=""` in place of a refused URL, which
 * is not the same thing as not publishing it at all.
 *
 * Case-insensitive, like every other name comparison here.
 */
export function isPolicyAttribute(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === "style" || URL_ATTRIBUTES.has(lower);
}

/**
 * Resolve the sanitized string for a plain (non-boolean) attribute write,
 * applying the correct sink-specific policy:
 *
 *   - `srcset` is a comma-separated candidate list, so each URL is split out
 *     and validated individually (a single `sanitizeUrl` over the whole list
 *     would see the commas/descriptors and pass it through unchecked).
 *   - single-URL attributes (`href`, `src`, `xlink:href`, …) get protocol
 *     allowlist validation.
 *   - `srcdoc` is REFUSED by the callers of this function: the browser parses
 *     it as a nested HTML document, so no string treatment makes it safe. See
 *     `isHtmlContentAttribute`.
 *   - everything else passes through — `setAttribute` stores it as inert text.
 *     That is true of every remaining attribute, but it is a claim about the
 *     attributes NOT listed above, not a general property of `setAttribute`.
 *
 * Single source of truth shared by the static write path (`tagFactory`) and
 * the reactive write paths (`bindAttribute` / `bindDynamic`) so the two can
 * never drift on which attribute gets which treatment.
 */
export function sanitizeAttributeString(attr: string, value: string, context?: StyleSanitizerContext): string {
  const lower = attr.toLowerCase();
  if (lower === "srcset") return sanitizeSrcset(value);
  if (URL_ATTRIBUTES.has(lower)) return sanitizeUrl(value);
  // `style` being an allowed attribute NAME does not make an arbitrary style
  // VALUE trusted. Every generic writer (reactive bindings, html`` expressions,
  // prop spreads) funnels through here, so the declaration-list policy applies
  // to all of them rather than only to the tag factory.
  if (lower === "style") return sanitizeStyleAttribute(value, context);
  return value;
}

/**
 * The value that will actually be committed for attribute `attr`, or `null`
 * when the attribute must be OMITTED.
 *
 * THE single answer to "what does a refused value become?", shared by every
 * DOM writer (`setSafeAttribute`), every `<head>` path (`utils/headEntry.ts`)
 * and every SSR serializer. It used to have three answers: `Head()` and both
 * servers omitted a refused URL, while the generic DOM writers published it as
 * `href=""` — and the SSR serializer then dropped that empty attribute again,
 * so the server HTML and the hydrated DOM disagreed about the same element.
 *
 * Omission is the correct answer because `href=""` is not "no href": an empty
 * URL attribute resolves against the current document, so `<a href="">` links
 * to the page itself and `<link href="">` / `<script src="">` reference it.
 *
 * `""` is only ever a rejection for a POLICY sink (`isPolicyAttribute`: URL
 * attributes, `srcset`, `style`). For inert text attributes an empty string is
 * a legitimate value and is returned as authored. (The live DOM writers keep an
 * AUTHORED empty value — see `setSafeAttribute`.)
 */
export function resolveAttributeValue(attr: string, value: string, context?: StyleSanitizerContext): string | null {
  if (!isPolicyAttribute(attr)) return value;
  const safe = sanitizeAttributeString(attr, value, context);
  return safe === "" ? null : safe;
}

/**
 * Sanitizes an attribute value based on its name.
 * URL attributes get URL sanitization; others get HTML entity escaping.
 *
 * @public Exported for user-facing API — not used internally by the framework.
 * The framework uses setAttribute() directly (which is XSS-safe) and only
 * calls sanitizeUrl() for URL attributes.
 */
export function sanitizeAttribute(attr: string, value: string): string {
  if (isUrlAttribute(attr)) {
    return sanitizeUrl(value);
  }
  return sanitize(value);
}
