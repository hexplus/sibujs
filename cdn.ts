// ---------------------------------------------------------------------------
// Sibu — CDN / IIFE bundle
// Self-registering build for <script> tag usage without a bundler.
//
// Usage:
//   <script src="https://unpkg.com/sibujs@latest/dist/cdn.global.js"></script>
//   <script>
//     const { signal, effect, div, mount } = window.Sibu;
//   </script>
// ---------------------------------------------------------------------------

import * as core from "./index";

// Auto-register on window when loaded via <script> tag.
//
// CORE ONLY, and that is a budget decision rather than an oversight. This is
// the file every no-build page downloads, so anything merged in is paid for by
// consumers who never call it. `patterns` cost +13% gzip on its own, which is
// why it lives in `cdn.full.global.js` instead: pages that want `machine` ask
// for it, and pages that want `signal` are not charged for it.
//
// Islands and `enhance()` stay HERE, in the default file, by decision: adding
// reactivity to existing HTML without a bundler is a core no-build capability,
// and script-tag pages are its main audience.
//
// The other subpaths (`sibujs/browser`, `sibujs/performance`, `sibujs/motion`,
// and the rest) are in neither: most pages never touch them, so they stay
// bundler-only. Visual components are not part of the framework at all; they
// live in sibujs-ui.
//
// `globalThis` rather than `window`, so the bundle also self-registers in a
// worker. In a browser they are the same object. See `tsup.cdn.config.ts` for
// why this is written by hand instead of via esbuild's `globalName`.
if (typeof globalThis !== "undefined") {
  (globalThis as unknown as Record<string, unknown>).Sibu = { ...core };
}

// Also export everything for ESM consumers of this file.
//
// Only `./index`, deliberately. A second `export *` would make every name two
// entries share ambiguous, and the ES module spec resolves that by excluding
// the name from BOTH. The global above is spread explicitly and has no such
// rule; that is where the merged surface lives.
export * from "./index";
