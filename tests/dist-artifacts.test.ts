// @vitest-environment node
//
// Nothing here needs a DOM: it reads built files and inspects strings.

import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { createContext, runInContext } from "node:vm";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";

// ---------------------------------------------------------------------------
// Assertions against the REAL published artifacts, not against source.
//
// `treeshaking-dev-diagnostics.test.ts` proves that dev diagnostics CAN be
// compiled out: it bundles source with `__SIBU_DEV__: false` and checks the
// strings are gone. That is the right test for the ESM/CJS entry points, which
// are handed to a consumer's bundler to make that decision.
//
// It proves nothing about the CDN bundle, because nobody rebundles a
// `<script src="…/cdn.global.js">` — the published bytes ARE what runs. And it
// was in exactly that gap that the diagnostics shipped: the CDN build applied
// no `__SIBU_DEV__` define at all, so every warning string in the library rode
// along as dead weight (with no define and no `process` in a browser, the dev
// gate resolves to `false` at runtime — the text could never even print).
//
// So these tests read `dist/` directly. A define that silently stops being
// applied is not visible from source, and this is the only place it shows up.
// ---------------------------------------------------------------------------

const ROOT = resolve(__dirname, "..");
const budgets = JSON.parse(readFileSync(resolve(ROOT, "scripts/size-budgets.json"), "utf8")) as {
  cdn: { rawMax: number; gzipMax: number };
};
const PROD_CDN = resolve(ROOT, "dist/cdn.global.js");
const DEV_CDN = resolve(ROOT, "dist/cdn.dev.global.js");
const FULL_CDN = resolve(ROOT, "dist/cdn.full.global.js");
const FULL_DEV_CDN = resolve(ROOT, "dist/cdn.full.dev.global.js");

// Every diagnostic, identified by a literal only it emits, which survives
// minification verbatim. Keep in step with the marker list in
// `treeshaking-dev-diagnostics.test.ts`.
const DIAGNOSTIC_MARKERS = {
  "lone-string class heuristic": "looks like a class list",
  "duplicate node in reactive array": "duplicate node reference",
  "dropped style declaration": "was dropped by the style sanitizer",
  "blocked-construct explanation": "exfiltration channel",
  "focus lost on rebuild": "discarded the focused element",
  "ambiguous focus identity": "several elements in the rebuilt subtree",
  "when()/match() element-branch reuse": "branch was given as an element",
  "duplicate reactive runtime": "Multiple instances of the reactive runtime",
  "warning cap notice": "suppressing further",
  "thenable-setup explanation": "an unwrapped loader is called as a setup",
  "post-rollback context use": "was called after this enhancement was rolled back",
  "setup rejection explanation": "the promise returned by the setup also rejected",
} as const;

// Diagnostics that live in `sibujs/patterns`, so they only appear in the
// bundles that carry it. `validateProps` gated on `process.env.NODE_ENV`
// until 4.4.0 — not a `define` target, and absent in a browser, so the check
// ran and warned in every browser build. Nothing caught it because this list
// is hand-maintained; the behavioural tests below are the real guard.
const PATTERNS_DIAGNOSTIC_MARKERS = {
  "prop validation errors": "Prop validation errors",
  // The assertion body, which survived the first fix: gating on the imported
  // `DEV` const folded the condition to `!1` but left `if (!1) { … }` standing,
  // because the const is substituted after dead-code elimination has run.
  "contract assertion": "[SibuJS Contract]",
} as const;

// NOT markers, and worth saying so: `validators.required` and `validators.oneOf`
// build the strings "… is required" and "… must be one of:" as their RETURN
// VALUES. They are exported API that runs in production, so those strings must
// ship. Asserting their absence would be asserting the library is broken.

// `dist/` only exists after `npm run build`. Skipping locally keeps a plain
// `vitest` run working on a fresh clone; on CI a missing artifact is a failure,
// because CI always builds first and a silent skip there would hide exactly the
// regression this file exists to catch.
const built = existsSync(PROD_CDN) && existsSync(DEV_CDN);
const onCI = !!process.env.CI;

describe.skipIf(!built && !onCI)("published CDN artifacts", () => {
  it("both CDN bundles exist (run `npm run build` first)", () => {
    expect(existsSync(PROD_CDN), `missing ${PROD_CDN}`).toBe(true);
    expect(existsSync(DEV_CDN), `missing ${DEV_CDN}`).toBe(true);
  });

  it("the production CDN bundle contains NO diagnostic text", () => {
    const source = readFileSync(PROD_CDN, "utf8");
    for (const [name, marker] of Object.entries(DIAGNOSTIC_MARKERS)) {
      expect(
        source.includes(marker),
        `${name}: ${JSON.stringify(marker)} leaked into dist/cdn.global.js — a <script> consumer cannot strip it`,
      ).toBe(false);
    }
  });

  it("the development CDN bundle keeps every diagnostic", () => {
    // The counterpart guarantee. A no-build consumer opts into warnings by
    // loading this file instead; if the define were inverted, or this artifact
    // silently became a copy of the production one, the warnings would be gone
    // and nothing else would notice.
    const source = readFileSync(DEV_CDN, "utf8");
    for (const [name, marker] of Object.entries(DIAGNOSTIC_MARKERS)) {
      expect(source.includes(marker), `${name}: ${JSON.stringify(marker)} missing from dist/cdn.dev.global.js`).toBe(
        true,
      );
    }
  });

  it("the production CDN bundle is smaller than the development one", () => {
    // A cheap structural check that the two builds really are different
    // artifacts built with different defines, rather than the same bytes
    // written twice under two names.
    const prod = statSync(PROD_CDN).size;
    const dev = statSync(DEV_CDN).size;
    expect(prod).toBeLessThan(dev);
  });

  it("keeps the enhancement guard's own error message in production", () => {
    // The thenable guard is behaviour, not a diagnostic: it stops a broken
    // enhancement being reported as successful, so it must throw in production
    // too. Only its long explanation is traded away. If this string ever
    // disappears, the guard went with it.
    const source = readFileSync(PROD_CDN, "utf8");
    expect(source).toContain("setup returned a promise");
  });

  it("the production CDN bundle still self-registers on window", () => {
    // Stripping diagnostics must not strip the entry behaviour that makes this
    // artifact a CDN bundle at all.
    const source = readFileSync(PROD_CDN, "utf8");
    expect(source).toContain("Sibu");
  });
});

// ---------------------------------------------------------------------------
// What each CDN global actually carries, and where the boundary sits.
//
// `cdn.ts` used to re-export `./index` and nothing else, which made the
// no-build story quietly incomplete: islands are sold as "one script tag, no
// bundler", but an island reaching for `machine` found it missing, because it
// lives in the `sibujs/patterns` entry point that only a bundler can resolve.
//
// The UI-behaviour layer (`sibujs/ui` until 5.0, now split between
// `sibujs/browser`, `sibujs/performance` and `sibujs/patterns`, with the visual
// pieces left to sibujs-ui) is deliberately NOT in that bundle. These tests pin
// the boundary in both directions: the helpers that belong in core are present,
// and the rest is absent.
//
// They execute the published IIFEs and inspect the objects installed, rather
// than grepping for names — a string can survive minification while the export
// it belongs to does not.
// ---------------------------------------------------------------------------

/**
 * Run a published CDN bundle and return the global object it installs.
 *
 * The context object IS the global and `window` points back at it, matching a
 * browser where `window === globalThis`. That equivalence is the entire point:
 * an IIFE built with esbuild's `globalName` emits `var Sibu = <the module's
 * export namespace>` AFTER the module body has run. Against a separate `window`
 * stand-in the two land in different slots, so the test passes while the browser
 * gets the namespace instead of what the body installed — which is exactly the
 * bug this shape was written to catch.
 */
function loadCdnGlobal(file: string): Record<string, unknown> {
  const context = createContext({ console }) as Record<string, unknown>;
  context.window = context;
  runInContext(readFileSync(file, "utf8"), context);
  return context.Sibu as Record<string, unknown>;
}

const fullBuilt = existsSync(FULL_CDN) && existsSync(FULL_DEV_CDN);

describe.skipIf(!built && !onCI)("the default CDN global", () => {
  it("self-registers an object on window", () => {
    expect(typeof loadCdnGlobal(PROD_CDN)).toBe("object");
  });

  it("carries core and nothing else", () => {
    // This is the file every no-build page downloads, so anything merged in is
    // paid for by consumers who never call it. `patterns` cost +13% gzip on its
    // own, which is why it ships as `cdn.full.global.js` instead.
    const Sibu = loadCdnGlobal(PROD_CDN);
    expect(typeof Sibu.signal).toBe("function");
    expect(Sibu.machine).toBeUndefined();
    expect(Sibu.patterns).toBeUndefined();
    expect(Sibu.ui).toBeUndefined();
    expect(Sibu.createDialogAria).toBeUndefined();
  });

  it("stays within its byte budget, over the wire and on disk", () => {
    // 80,202 B raw / 26,330 B gzip was the size before patterns was merged in
    // and then split back out. The default bundle must not drift above that
    // without someone deciding to; a review caught exactly that drift once.
    //
    // The gzip baseline was deliberately raised to 26,450 B for the audit
    // correctness fixes in core (disposal rollback, error ownership, request-
    // scoped ids), which added ~570 B gzip while raw stayed under 80,202 B.
    // It was raised again to 26,500 B for reported `copyOnClick` clipboard
    // failures and the duplicate-instance-safe component registry (+64 B after
    // trimming), which otherwise left under 5 B of headroom. It was raised to
    // 26,600 B for `transition()` adopting hostile thenables safely (single
    // `then` read, deferred invocation, reported failures) and the reentrancy
    // guards in `imageLoader` (+106 B), and to 26,800 B for per-subscriber
    // render-transaction ownership in the disposal/reactive core, including the
    // forwarding of a successful nested transaction to its parent (+111 B).
    // Keeping the transaction helpers out of the root barrel then gave ~250 B
    // back, so the baseline is 26,600 B again. It was raised to 27,000 B when
    // root `mount()` became a render transaction (a throwing component used to
    // leave its bindings subscribed), which brings `withDisposerRollback()` into
    // the default bundle (+276 B), and for the marker-checked range teardown of
    // a mounted fragment plus contained DevTools create/update emits (+179 B).
    // The headroom is deliberate: at under 10 B, every core comment or rename
    // moved the gate.
    //
    // The raw cap stayed at 80,202 B through all of that until the same
    // `mount()` work: the transaction, the fragment range teardown (checked
    // markers, a ceiling that counts only nodes teardowns add, and a linear
    // order check) and the contained emits took raw to ~80,290 B, so it is now
    // 80,400 B.
    //
    // Both were raised again (raw 81,000 B, gzip baseline 27,600 B) when the tag
    // factory learned reactive `id`, style-object getters and falsy `class`
    // getters (a getter `id` used to be written as the function's source text),
    // and `when()` / `DynamicComponent` gained their rebuild guards (plus the
    // registry version that lets a late `registerComponent()` render): raw went to
    // ~80,930 B and gzip to ~27,700 B.
    //
    // Raised again (raw 85,500 B, gzip baseline 29,000 B) for the contextual
    // element policy. The meta-refresh parser used to live only behind `Head()`
    // and SSR; every generic writer now consults it — with the element
    // snapshot, the runtime `<script>` source rule and the SVG animation rule
    // (`utils/elementPolicy.ts`) — so `meta({ "http-equiv": "refresh", content })`
    // can no longer publish what `Head()` refuses. With the browser-accurate
    // srcset tokenizer and the object-form style check that brought raw to
    // ~85,080 B and gzip to ~29,030 B, after the parser's refusal reasons were
    // folded out of production.
    //
    // The raw cap moved to 86,000 B (gzip unchanged) when `when()` / `match()`
    // began releasing their branch from the anchor's teardown, so unmounting a
    // directive root no longer leaves its content on the page, and the root
    // barrel gained `__renderParsedTemplate`, the entry compiled templates use
    // for the cases direct DOM code cannot reproduce: raw ~85,540 B.
    //
    // Raised again (raw 87,500 B, gzip baseline 29,650 B) when the contextual
    // policy gained its stylesheet rule — a runtime `href` never lands on a
    // `<link>` whose `rel` holds the `stylesheet` token, in either attribute
    // order and across reactive transitions — and the no-DOM `style` path
    // gained its structural declaration parser, so a server without a DOM drops
    // only the blocked declarations instead of the whole attribute: raw
    // ~87,070 B, gzip ~29,650 B. The parser is dead weight in a browser, but it
    // is the same policy entry the tag factory calls, so it cannot be split
    // out without giving the no-DOM path a second, weaker policy.
    //
    // Raw cap raised to 88,500 B (gzip baseline unchanged) when the reactive
    // core gained the owner scope: every subscriber stamps the scope it was
    // created in and reinstates it on each run, effect cleanups run in it, and
    // the deferred first renders of `when`/`match`/`each`/`KeepAlive`, `lazy()`,
    // `Suspense`, `Portal` and `onMount`/`onUnmount` carry it — the mechanism
    // that keeps an outgoing route page on its own route. Raw ~87,990 B, gzip
    // ~30,060 B, still inside the 2% tolerance of the gzip baseline.
    //
    // Raised again (raw 89,700 B, gzip baseline 30,100 B) in 4.13 for
    // structural ownership in the scheduler: every subscriber records the
    // `when` / `match` / `each` / `KeepAlive` / `DynamicComponent` / reactive
    // child binding that created it, and the drain runs a pending owner before
    // its descendants, so a branch being replaced is disposed before its
    // bindings re-run against the state that removed it (they used to throw,
    // once per binding). Plus the directives' `focus` option. Measured with the
    // same minifier: +1,072 B raw, +339 B gzip; raw ~89,460 B, gzip ~30,550 B.
    // Its dev warning text is compiled out.
    //
    // Raised again (raw 90,600 B, gzip baseline 30,350 B) in 4.14 for server
    // rendering: `isServer()` / `isClient()`, `ClientOnly`, the request-scoped
    // pending-work registry `lazy()` reports its chunk to, the request error
    // sink in `reportError`, `effect`'s `server` option, the SSR gate on
    // `onMount` / `onUnmount`, and the hydration-session slot `ClientOnly`
    // reads. Measured: raw ~90,260 B, gzip ~30,900 B (+~800 B raw, +~350 B gzip).
    //
    // Raised again (raw 91,800 B, gzip baseline 30,900 B) for adopting
    // hydration: the creation-scope ids every tag factory / `html` element,
    // `when` / `match` / `each` row / reactive child / `lazy()` / `Suspense`
    // takes part in (`core/rendering/adoptScope.ts`), the in-place guards that
    // keep adopted nodes from being detached (`replaceChildrenSafely`, a
    // branch already after its anchor, the server's `each:end`), and the
    // hydration-session work registry. The claiming engine itself ships in
    // `sibujs/ssr`, not here. Measured: raw ~91,490 B, gzip ~31,440 B
    // (+~1,230 B raw, +~550 B gzip).
    //
    // Raw 92,000 B, gzip baseline 31,000 B for streaming `Suspense`: the
    // boundary slot `Suspense` and `lazy()` report to, so a streaming render
    // flushes each boundary on its own (`core/rendering/streamBoundary.ts`).
    // Measured: raw ~91,770 B, gzip ~31,560 B (+~280 B raw, +~110 B gzip).
    //
    // Raw 92,500 B, gzip baseline 31,200 B for concurrent adopting
    // hydrations: one session per hydration with its own waiters and end
    // callbacks, work attributed to the session whose scope started it
    // (`hydrationHooks.ts`), and lossless `each` / route key segments in
    // place of a 32-bit hash, so `1` and `"1"` (or two colliding strings)
    // never share a scope (`adoptScope.ts`). Measured: raw ~92,320 B, gzip
    // ~31,790 B (+~480 B raw, +~220 B gzip).
    //
    // Raw 97,800 B, gzip baseline 33,300 B in 4.15 for `when()` / `match()`
    // transitions and multi-node branches: the enter/leave engine (computed
    // timings, end events, the 5 s cap, custom JS phases;
    // `core/rendering/branchTransition.ts`), leaving-branch bookkeeping and the
    // `out-in` / `in-out` sequencing in the directives, fragment branches whose
    // reactive children keep rendering after insertion, the frozen-owner check
    // in the scheduler, the shared style-key mapping and `each` rows' `peek()`.
    // The transition engine cannot be shaken out: `transition` is a plain
    // options object, so every `when` / `match` references it. Measured: raw
    // ~97,480 B, gzip ~33,875 B (+~5,160 B raw, +~2,090 B gzip; about 4,400 B
    // raw of it the transitions).
    //
    // Raw 98,700 B, gzip baseline 33,550 B for the 4.15 review fixes, which are
    // correctness, not features: a branch is tracked as the RANGE its starts
    // render (`core/rendering/range.ts` — `each()` rows, nested directive
    // branches, fragment function children, so they are made inert, animated,
    // removed and re-attached with the branch), an owned fragment's own
    // cleanup runs on release, and leave timing follows CSS list matching
    // (`transition-property` / `animation-name` decide how many transitions and
    // animations run; one end event per entry). Measured: raw ~98,320 B, gzip
    // ~34,190 B (+~840 B raw, +~310 B gzip).
    //
    // Raw 99,600 B, gzip baseline 33,850 B for the follow-ups that close the
    // documented limits of those fixes: a leave waits for what
    // `getAnimations()` says actually started (a listed property that does not
    // change no longer holds the branch until the fallback), a range that grows
    // while its branch leaves (a caller-owned `each()`) is watched so late nodes
    // turn inert too, and `KeepAlive` registers its range (the router outlets
    // do as well, in `sibujs/plugins`). Measured: raw ~99,230 B, gzip
    // ~34,490 B (+~910 B raw, +~300 B gzip).
    //
    // Raw 100,700 B, gzip baseline 34,250 B for the third review round's
    // correctness fixes: deferred first renders (`each`, `when` / `match`,
    // `KeepAlive`, `out-in` builds) check the captured structural owner and do
    // not run inside a branch that froze (`captureFrozen`); rows that join a
    // leaving range are enrolled in the running phase under its absolute
    // deadline; a hidden caller-owned range is parked in a detached fragment so
    // it keeps reconciling; an enter waits (a bounded number of microtask
    // turns) for nested first renders. Measured: raw ~100,290 B, gzip
    // ~34,850 B (+~1,060 B raw, +~365 B gzip).
    //
    // Gzip baseline 34,300 B (raw cap unchanged) for the fourth round: a
    // renderer's first render waits for its anchor to be attached when it had
    // none (`queueFirstRender` / `resumePending`), an already-rendered anchor
    // moves with its whole range on first attachment, and a deferred enter does
    // not start inside a frozen ancestor. Measured: raw ~100,510 B, gzip
    // ~34,945 B (+~220 B raw, +~90 B gzip).
    //
    // Raw 102,200 B, gzip baseline 34,800 B for paused-vs-ended ownership: a
    // frozen branch can be taken back, so the scheduler records the
    // subscribers it skipped and re-runs them on `thaw`, deferred work waits on
    // resume / end notifications instead of being dropped (`captureFrozen` →
    // `HeldCheck.wait`), and a detached result can be held (`holdSubtree`).
    // Measured: raw ~101,780 B, gzip ~35,425 B (+~1,270 B raw, +~480 B gzip).
    //
    // Raw 102,900 B, gzip baseline 35,100 B for the suspension follow-ups: the
    // public `lifecycleScope()` (effects created after an `await` owned by the
    // render's lifecycle), end watches and owner-scoped runs on `HeldCheck`,
    // anchored `each` / `KeepAlive` bindings, and the replay of an enter a
    // paused ancestor kept from starting. Measured: raw ~102,520 B, gzip
    // ~35,720 B (+~740 B raw, +~300 B gzip).
    //
    // Raw 104,700 B, gzip baseline 35,800 B for lifecycle ownership: the
    // synchronous end of scoped work, `lifecycleScope().watch()` / `.own()`,
    // a leaving branch holding its DOM, and `waitForContent` (initial async
    // content joining a branch enter, with the enter's open window and
    // late-element enrolment). Measured: raw ~104,430 B, gzip ~36,440 B
    // (+~1,910 B raw, +~720 B gzip).
    //
    // Raw 106,800 B, gzip baseline 36,500 B for the readiness and lifecycle
    // follow-ups: counted readiness registrations and the public
    // `pendingContent()`, dependencies re-taken as content reveals more,
    // no compounded enter on content inside an element still animating,
    // core `Suspense` / `lazy()` readiness, a lifecycle for every owned
    // branch, `onPause()` / `onResume()`, exception-safe registration.
    // Measured: raw ~106,540 B, gzip ~37,120 B (+~2,100 B raw, +~690 B gzip).
    //
    // Raw 109,200 B, gzip baseline 37,300 B for the second round: cancelled
    // readiness kept apart from committed content, branch-local membership
    // observation while an enter waits, a timer-driven readiness budget, the
    // lifecycle gates of core `lazy()` / `Suspense()`, hooks delivered in the
    // captured context, the router's bootstrap outcome, and the per-element
    // animation fallback. Measured: raw ~108,950 B, gzip ~37,960 B
    // (+~2,410 B raw, +~840 B gzip).
    //
    // Raw 110,600 B, gzip baseline 37,750 B for the third round: commits that
    // re-check after every step running application code (the held result's
    // catch-up, the outgoing teardown), a staged replacement for them, a
    // lifecycle for every `lazy()` instance (cached ones included) and for the
    // core `Suspense` fallback. Measured: raw ~110,270 B, gzip ~38,410 B
    // (+~1,330 B raw, +~450 B gzip).
    //
    // Raw 111,200 B, gzip baseline 37,950 B for the fourth round: commits that
    // re-check after every teardown call and record what they insert before a
    // custom element's reactions can run, the range / readiness / disposer
    // bookkeeping shared between separately bundled entry points, and the
    // cleanup of a `lazy()` component's fragment root. Measured: raw ~110,910
    // B, gzip ~38,650 B (+~640 B raw, +~240 B gzip).
    //
    // Raw 112,500 B, gzip baseline 38,400 B for the fifth round: `when()` /
    // `match()` publish the incoming branch (and its lifecycle) before its
    // first insertion and re-check liveness between insertions, a disposal
    // from any transition callback, cleanup, blur or factory is terminal (a
    // phase that comes back after it is cancelled through a placeholder), and
    // a leaving bare branch is taken back from its live range. Measured: raw
    // ~112,130 B, gzip ~39,100 B (+~1,220 B raw, +~450 B gzip).
    //
    // Gzip baseline 38,500 B for the sixth round (raw unchanged): a switch's
    // build publishes only while that switch is the latest one, and each
    // enter / leave runs under a handle of its own that its completion checks
    // before touching the branch. Measured: raw ~112,230 B, gzip ~39,200 B
    // (+~100 B raw, +~105 B gzip).
    //
    // Gzip baseline 38,550 B (raw unchanged) for reactive-child fragment
    // ownership: a reactive child owns a returned fragment's children and the
    // ranges they render (`rangeStarts` / `liveRange`, now shared with
    // `KeepAlive` and `when` / `match`, which shrank them), a commit is
    // current before its outgoing cleanup runs and stops adopting once that
    // cleanup — or an inserted custom element — disposes the binding, and a
    // `Fragment` function child releases its children before the fragment's
    // own cleanup. Measured: raw ~112,250 B, gzip ~39,310 B (−~140 B raw,
    // +~60 B gzip).
    //
    // Gzip baseline 38,630 B (raw unchanged) for disposal during a commit:
    // `Portal`, `DynamicComponent` and `KeepAlive` factories and `each()` row
    // renders run as rollback transactions, `Portal` and `KeepAlive` commit
    // nothing after their factory disposed the anchor, a `KeepAlive` switch
    // started by a factory (or by the insertion) supersedes the interrupted
    // one instead of both showing — without displacing a newer case for the
    // same key, even one started while adopting the case's root — and an
    // `each()` row render that disposes the list releases the rows its pass
    // built. Measured: raw ~112,480 B, gzip ~39,400 B (+~230 B raw, +~90 B
    // gzip).
    //
    // Raw 112,600 B, gzip baseline 38,700 B for scalar reactive children: a
    // string or number after a string or number keeps its Text node and writes
    // only a changed value, instead of replacing the node on every run.
    // Measured: raw ~112,580 B, gzip ~39,460 B (+~100 B raw, +~60 B gzip).
    //
    // Raw 113,800 B, gzip baseline 39,200 B for form-control state: on the
    // server the attribute writer mirrors `checked` / `selected` / `value` into
    // the markup (~690 B raw, ~220 B gzip), the tag factory applies a select's
    // `multiple` / `size` before its options (~210 B raw, ~70 B gzip), and an
    // `html` template applies a select's or textarea's runtime `value` after
    // its children (~230 B raw, ~180 B gzip). Measured: raw ~113,710 B, gzip
    // ~39,940 B (+~1,130 B raw, +~480 B gzip).
    //
    // Raw 115,200 B, gzip baseline 39,630 B for lifecycle observation: a
    // removed subtree that is connected again is skipped, watched descendants
    // are found by walking the subtree while it is smaller than the watched
    // set, then put back in registration order, each subtree is searched once
    // per observer batch until a mount callback runs, a probe observer records
    // what mount callbacks insert, a subtree's remaining mounts follow a scan
    // of the set only after a callback inserted into it or once it has left
    // the body, a subtree detached by its own mount callback mounts nothing,
    // and each element queues one unmount check at a time. Measured: raw
    // ~115,070 B, gzip ~40,410 B (+~1,290 B raw, +~440 B gzip).
    //
    // Raw 116,100 B, gzip baseline 39,970 B for lifecycle hooks in shadow
    // roots: the observer also observes the shadow roots a watched element sits
    // in or is moved into and the open ones in inserted subtrees, scans the
    // document's open shadow roots for a mount waiting in a detached tree, and
    // its subtree walks and containment checks enter shadow roots; `mount()`
    // recognizes nodes and fragments by `nodeType`. Measured: raw ~115,950 B,
    // gzip ~40,760 B (+~880 B raw, +~350 B gzip).
    //
    // Raw 116,200 B, gzip baseline 40,010 B for the rest of 4.15.5's core
    // fixes: closed shadow roots found from inside are remembered by host so
    // walks of a removed or inserted host reach them, a Suspense whose
    // `nodes()` throws ends its stream boundary, and `reactiveArray().sort()`
    // sorts a copy. Measured: raw ~116,010 B, gzip ~40,800 B (+~60 B raw,
    // +~40 B gzip).
    //
    // Gzip baseline 40,050 B for the deep-review fixes in core: child nodes
    // from another realm are recognized by `nodeType`/`nodeName` in every
    // child position (one shared `isNode()`), and the browser router compiles
    // route patterns with the tokenizer it now shares with SSR (`:name*` rest
    // params). Measured: raw ~115,955 B, gzip ~40,840 B (-~50 B raw,
    // +~40 B gzip).
    //
    // Raw 118,100 B, gzip baseline 40,800 B for depth-unlimited derived
    // evaluation: before a computed recomputes, its dirty inputs are settled
    // with an explicit stack (`settleComputedInputs` in the reactive core), and
    // reads of inputs a getter reaches for the first time are bounded by a
    // trampoline in `derived()`. Measured: raw ~117,965 B, gzip ~41,590 B
    // (+~2,010 B raw, +~750 B gzip).
    //
    // REDUCTION, raw cap 118,100 B to 114,400 B and gzip cap 41,616 B to
    // 41,200 B: the size pass of `TODO.md`. `strict()` / `strictEffect()` and
    // two `enhance()` guards test the `__SIBU_DEV__` define instead of calling
    // `isDev()`, the `ctx.each` shape check moved out of the binding path so
    // its template strings fold away, the action registry is created on first
    // use instead of at load, and `ErrorBoundary` stopped injecting the
    // `.sibu-error-fallback` stylesheet, which no element has matched since
    // `ErrorDisplay` became the default fallback (-~470 B gzip on its own).
    // Measured: raw ~114,000 B, gzip ~40,900 B (-~3,960 B raw, -~690 B gzip).
    //
    // The gzip budget is now a plain cap instead of a baseline plus 2%. The
    // tolerance was meant to absorb differences between zlib builds, but Node
    // bundles its own zlib, so level 9 output is the same wherever the suite
    // runs; in practice the 2% was ~800 B of slack that every raise spent
    // first. Caps are set to the measured size plus the 300 B headroom floor,
    // rounded up to the next 100 B (`TODO.md`, working rules 3 and 4).
    //
    // REDUCTION for 5.0, raw cap 114,400 B to 99,500 B and gzip cap 41,200 B
    // to 36,500 B. `ErrorDisplay` and `Loading` left the framework (visual
    // components belong to sibujs-ui) and `ErrorBoundary`'s default fallback
    // became a small unstyled `role="alert"` box; `store`, `deepSignal` /
    // `deepEqual`, `KeepAlive` and `strict` / `strictEffect` moved from the
    // root to subpaths (`cdn.full` still carries them); the hydration and
    // stream-boundary slots are created on first use; and `signal()`'s
    // devtools hooks fold away in production. Measured: raw ~99,150 B, gzip
    // ~36,100 B (-~14,850 B raw, -~4,790 B gzip). Against 4.15.7 the default
    // CDN file is ~5,490 B gzip (13%) smaller.
    //
    // Raw cap 99,500 B to 101,928 B and gzip cap 36,500 B to 37,331 B for the
    // 5.0.1 review fixes: a write inside `batch()` invalidates computeds at once
    // and sets its effects aside until the batch ends, `each()` moves and
    // removes everything a row shows instead of its one node, `when` / `match`,
    // reactive children and `ErrorBoundary` release what a failed render had
    // built, `trapFocus` follows the browser's tab order, effects carry an
    // identity for devtools, and value writes are wrapped so a function is
    // stored as a value. Measured against the 5.0.1 build: raw 99,296 B to
    // 101,724 B, gzip 36,162 B to 36,993 B (+2,428 B raw, +831 B gzip). The
    // bundled apps grow with it, and each limit by what was measured: "signal
    // only" 5,114 B to 5,240 B (+126 B), "signal, div, mount" 13,683 B to
    // 13,810 B (+127 B), "signal, each, li, ul, mount" 15,259 B to 15,584 B
    // (+325 B).
    //
    // Raw cap 101,928 B to 102,090 B and gzip cap 37,331 B to 37,398 B:
    // `trapFocus` tells an editor from the editable parts and links inside it,
    // which Tab skips. Measured: raw 101,724 B to 101,886 B, gzip 36,993 B to
    // 37,060 B (+162 B raw, +67 B gzip). The bundled apps did not change.
    //
    // Raw cap 102,090 B to 102,239 B and gzip cap 37,398 B to 37,445 B for the
    // 5.0.2 performance fixes: writes in `batch()` fill a held queue directly
    // instead of moving entries out of the pending one (two to three times as
    // fast), and a derived's state comes from a constructor (creating one is 1.6
    // times as fast). Measured: raw 101,886 B to 102,035 B, gzip 37,060 B to
    // 37,107 B (+149 B raw, +47 B gzip). The bundled apps: "signal, div, mount"
    // 13,810 B to 13,847 B (+37 B), "signal, each, li, ul, mount" 15,584 B to
    // 15,632 B (+48 B). "signal only" grew within its limit (+25 B).
    //
    // Raw cap 102,239 B to 102,414 B and gzip cap 37,445 B to 37,506 B:
    // `ErrorBoundary` releases what async children bound before their first
    // `await` when they reject, as it already did for children that throw.
    // `withDisposerRollback()` keeps a successful build's registrations for an
    // owner that learns later that it failed, and `rollBackDisposers()` runs
    // them through the same rollback. Measured: raw 102,101 B to 102,276 B,
    // gzip 37,126 B to 37,187 B (+175 B raw, +61 B gzip). The bundled apps grew
    // within their limits: "signal, div, mount" +8 B, "signal, each, li, ul,
    // mount" +9 B.
    //
    // Raw cap 102,414 B to 103,618 B and gzip cap 37,506 B to 37,935 B for
    // `owned()`: work created in a row, branch or route render ends with it, and
    // `each()` renders each row so that `owned()` and `lifecycleScope()` follow
    // the row's own end (a row is not a structural owner), also for what a
    // row's scope registers after an `await`. Measured: raw 102,286 B to
    // 103,490 B, gzip 37,206 B to 37,635 B (+1,204 B raw, +429 B gzip). The bundled apps, each limit raised by what was measured: "signal,
    // each, li, ul, mount" 15,641 B to 15,825 B (+184 B), "signal, div, mount"
    // 13,855 B to 13,874 B (+19 B: the structural owner's identity, published
    // to other copies of the runtime). "signal only" grew within its limit
    // (+24 B). The duplicate-runtime warning's test-runner check is `DEV` only
    // and folds away.
    //
    // Raw cap 103,618 B to 104,387 B and gzip cap 37,935 B to 38,249 B: a root
    // is a lifecycle (`renderRoot()` runs `mount()`'s component under an owner
    // that ends with it), and `when()` / `match()` tell a node their factory
    // created from one built outside it, which they no longer dispose
    // (`createdDuring()`). Measured: raw 103,549 B to 104,318 B, gzip 37,662 B
    // to 37,949 B (+769 B raw, +287 B gzip; the gzip cap also restores the
    // 300 B floor, 27 B short before). The bundled apps, each limit raised by
    // what was measured: "signal, div, mount" 13,881 B to 14,009 B (+128 B),
    // "signal, each, li, ul, mount" 15,832 B to 15,932 B (+100 B). "signal
    // only" is unchanged.
    // Then "signal, div, mount" 14,311 B to 14,330 B and "signal, each, li,
    // ul, mount" 16,257 B to 16,275 B: a root that returns an empty fragment
    // gets a comment to carry its end. Measured: 14,009 B to 14,028 B (+19 B)
    // and 15,932 B to 15,950 B (+18 B). The CDN core went down (37,949 B to
    // 37,924 B gzip, `createdDuring()` is simpler), so its caps stay.
    //
    // Raw cap 104,387 B to 104,646 B and gzip cap 38,249 B to 38,382 B:
    // `style` text is written through CSSOM, which a strict `style-src` allows
    // (`writeStyleText()`, which remembers its last write so that a text the
    // browser serializes differently is not written again), every style write reads the declaration through the
    // prototype's getter, which a form field named "style" cannot shadow
    // (`nativeStyle()`), and `createdDuring()` records which nodes held no
    // teardown before the call instead of searching its registrations.
    // Measured: raw 104,276 B to 104,535 B, gzip 37,924 B to 38,057 B (+259 B
    // raw, +133 B gzip). The bundled apps, each limit raised by what was
    // measured: "signal, div, mount" 14,028 B to 14,160 B (+132 B), "signal,
    // each, li, ul, mount" 15,950 B to 16,084 B (+134 B). "signal only" is
    // unchanged.
    //
    // The numbers live in `scripts/size-budgets.json`, shared with the
    // bundled-app budgets and `npm run size`. Change them there, and add the
    // note here.
    //
    // GZIP IS THE ONE THAT MATTERS, and it is not implied by the raw number:
    // bytes that compress badly can push the transfer size up while the file
    // on disk stays flat or shrinks. Level 9 keeps this deterministic.
    const raw = statSync(PROD_CDN).size;
    const gzip = gzipSync(readFileSync(PROD_CDN), { level: 9 }).length;
    expect(raw, `raw ${raw} B`).toBeLessThanOrEqual(budgets.cdn.rawMax);
    expect(gzip, `gzip ${gzip} B`).toBeLessThanOrEqual(budgets.cdn.gzipMax);
  });
});

describe.skipIf(!fullBuilt && !onCI)("the core + patterns CDN global", () => {
  it("both full bundles exist (run `npm run build` first)", () => {
    expect(existsSync(FULL_CDN), `missing ${FULL_CDN}`).toBe(true);
    expect(existsSync(FULL_DEV_CDN), `missing ${FULL_DEV_CDN}`).toBe(true);
  });

  it("carries the patterns surface a no-build page cannot otherwise reach", () => {
    const Sibu = loadCdnGlobal(FULL_CDN);
    expect(typeof Sibu.machine).toBe("function");
    expect(typeof (Sibu.patterns as Record<string, unknown>).machine).toBe("function");
    expect(typeof Sibu.signal).toBe("function");
  });

  it("lets core win every name collision", async () => {
    // Identified by arity rather than by calling them: a tag factory needs a
    // DOM, and identity comparison is meaningless across a separate bundle.
    // Minification preserves parameter count.
    const Sibu = loadCdnGlobal(FULL_CDN);
    const core = (await import("../dist/index.js")) as unknown as Record<string, () => void>;
    const patterns = (await import("../dist/patterns.js")) as unknown as Record<string, unknown>;
    for (const name of Object.keys(patterns).filter((n) => n in core)) {
      expect((Sibu[name] as () => void).length, name).toBe(core[name].length);
    }
    expect((Sibu.dialog as () => void).length).toBe(core.dialog.length);
    expect((Sibu.form as () => void).length).toBe(core.form.length);
  });

  it("carries the root exports 5.0 moved to subpaths, which the default file does not", () => {
    const full = loadCdnGlobal(FULL_CDN);
    const lean = loadCdnGlobal(PROD_CDN);
    for (const name of ["KeepAlive", "strict", "strictEffect", "deepSignal", "deepEqual", "store"]) {
      expect(typeof full[name], name).toBe("function");
      expect(lean[name], name).toBeUndefined();
    }
    // Removed outright in 5.0, so in neither file.
    for (const name of ["ErrorDisplay", "Loading"]) {
      expect(full[name], name).toBeUndefined();
      expect(lean[name], name).toBeUndefined();
    }
  });

  it("compiles the patterns diagnostics out of production", () => {
    const prod = readFileSync(FULL_CDN, "utf8");
    const dev = readFileSync(FULL_DEV_CDN, "utf8");
    for (const [name, marker] of Object.entries(PATTERNS_DIAGNOSTIC_MARKERS)) {
      expect(prod, `${name} survived into the production bundle`).not.toContain(marker);
      expect(dev, `${name} is missing from the development bundle`).toContain(marker);
    }
  });

  // The tests that actually matter: the marker list above is hand-maintained
  // and missed this for a whole release. These run the published bytes.
  it("validateProps neither validates nor warns in production", () => {
    const warnings: string[] = [];
    const context = createContext({
      console: { warn: (...a: unknown[]) => warnings.push(a.join(" ")), error() {}, log() {} },
    }) as Record<string, unknown>;
    context.window = context;
    runInContext(readFileSync(FULL_CDN, "utf8"), context);
    const Sibu = context.Sibu as Record<string, never>;
    const validators = Sibu.validators as unknown as Record<string, unknown>;

    const out = (Sibu.validateProps as unknown as (p: object, s: object) => Record<string, unknown>)(
      { n: "not a number" },
      { n: { type: validators.number, required: true } },
    );

    expect(warnings).toEqual([]);
    // Defaults still applied, value untouched: only the checking disappears.
    expect(out.n).toBe("not a number");
  });

  it("validateProps does warn in the development bundle", () => {
    // The negative above is only meaningful if the positive holds.
    const warnings: string[] = [];
    const context = createContext({
      console: { warn: (...a: unknown[]) => warnings.push(a.join(" ")), error() {}, log() {} },
    }) as Record<string, unknown>;
    context.window = context;
    runInContext(readFileSync(FULL_DEV_CDN, "utf8"), context);
    const Sibu = context.Sibu as Record<string, never>;
    const validators = Sibu.validators as unknown as Record<string, unknown>;

    (Sibu.validateProps as unknown as (p: object, s: object) => unknown)(
      { n: "not a number" },
      { n: { type: validators.number, required: true } },
    );

    expect(warnings.join(" ")).toContain("Prop validation errors");
  });

  it("validateProps does not invoke validators at all in production", () => {
    // Stronger than "it did not warn": a spy proves the validation branch never
    // ran, rather than running silently. Silence would still mean the work and
    // the code were shipped.
    const calls = { prod: 0, dev: 0 };
    const spy = (where: "prod" | "dev") => () => {
      calls[where] += 1;
      return "always invalid" as const;
    };

    const run = (file: string, where: "prod" | "dev") => {
      const Sibu = loadCdnGlobal(file);
      (Sibu.validateProps as unknown as (p: object, s: object) => unknown)(
        { n: 1 },
        { n: { type: spy(where), required: true } },
      );
    };

    run(FULL_CDN, "prod");
    run(FULL_DEV_CDN, "dev");

    expect(calls.prod, "a validator ran in the production bundle").toBe(0);
    // The positive control: without it, a `validateProps` that silently did
    // nothing anywhere would pass the assertion above.
    expect(calls.dev, "no validator ran in the development bundle").toBeGreaterThan(0);
  });

  it("validateProps makes no validation-only allocations in production", () => {
    // The dev-only `errors` array used to be declared above the loop that fills
    // it, which is outside the foldable branch — so the branch stripped cleanly
    // and left `let r = []` allocated on every production call, forever unread.
    //
    // Asserted against the SHIPPED function rather than the source, because
    // this is a property of what the minifier emitted, not of what was written.
    //
    // Reading `toString()` only sees this function's own body, so it is only a
    // sufficient guard while both paths are inlined here. A shared helper hid a
    // `{ type: def }` normalization from exactly this assertion once — hence
    // the second check, and the comment in `contracts.ts` saying why the
    // duplication there is deliberate.
    const Sibu = loadCdnGlobal(FULL_CDN);
    const source = (Sibu.validateProps as unknown as () => void).toString();
    // The props copy and the `Object.entries` iteration remain — they are the
    // work itself. What must be absent is anything that exists only to feed
    // validation.
    expect(source, `production validateProps allocates an errors array: ${source}`).not.toMatch(/\[\s*\]/);
    expect(source, `production validateProps normalizes for validation: ${source}`).not.toContain("type:");
  });

  it("assertType is a no-op in production and throws in development", () => {
    const call = (file: string) => {
      const Sibu = loadCdnGlobal(file);
      const validators = Sibu.validators as Record<string, unknown>;
      (Sibu.assertType as (v: unknown, val: unknown, l?: string) => void)("nope", validators.number, "n");
    };
    // It guarded on `process.env.NODE_ENV`, which does not exist in a browser,
    // so the early return never fired and this threw on every CDN page.
    expect(() => call(FULL_CDN)).not.toThrow();
    expect(() => call(FULL_DEV_CDN)).toThrow(/Contract/);
  });
});
