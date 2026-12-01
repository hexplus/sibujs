import { readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "tsup";

// Config for the ESM/CJS entry points. The CDN/IIFE builds use
// `tsup.cdn.config.ts` instead.
//
// Read the package version so the reactive runtime can stamp it onto the
// duplicate-instance registry (see src/reactivity/track.ts). `__SIBU_VERSION__`
// is a bundler define — under raw ESM / the test runner it is undefined and the
// runtime falls back to "dev". Entry points / formats stay on the CLI; this
// only adds `define`.
//
// `__SIBU_DEV__` is deliberately NOT defined here. These outputs are handed to
// the consumer's bundler, which defines it per build so dev diagnostics are
// live in development and compiled out in production. Pinning it either way
// here would take that choice away — and pinning it to `false` would silence
// every warning in development, which is the opposite of what they are for.
const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as {
  version: string;
};

// The `DEV` declaration as esbuild emits it into a shared ESM chunk.
const DEV_VAR = /^var DEV = typeof __SIBU_DEV__ /m;

/**
 * Re-declare `DEV` as a `const` in the published ESM chunks, so a consumer's
 * production build can fold it.
 *
 * esbuild turns every top-level `const` into a `var` when it bundles, and a
 * downstream minifier inlines only a `const`. As a `var`, `DEV` reached
 * consumers as a runtime value: every `if (DEV) …` block and every
 * `DEV ? "explanation" : ""` ternary in the library shipped in their
 * production bundles, about 450 B gzip on a three-import app. (`devWarn` and
 * friends test the define inline and were never affected.) As a `const` whose
 * initializer folds to `false` under the consumer's `__SIBU_DEV__` define,
 * esbuild inlines it at every reference and drops the dead branches.
 *
 * `DEV` is never reassigned, so the only new failure mode is a read before its
 * declaration runs, which a `const` turns from a silent `undefined` into a
 * throw. That needs an import cycle through the chunk, so the chunk must import
 * nothing; the build fails if that ever stops being true, and also if the
 * declaration is not found, rather than silently shipping the `var` again.
 * `tests/dist-tree-shaking.test.ts` checks the outcome on the built package.
 */
function foldableDevFlag(): Plugin {
  let rewritten = 0;
  return {
    name: "foldable-dev-flag",
    buildStart() {
      rewritten = 0;
    },
    renderChunk(code, info) {
      if (this.format !== "esm" || !DEV_VAR.test(code)) return;
      if (/^import\b/m.test(code)) {
        throw new Error(`foldable-dev-flag: ${info.path} declares DEV but imports other chunks`);
      }
      rewritten++;
      return { code: code.replace(DEV_VAR, "const DEV = typeof __SIBU_DEV__ ") };
    },
    buildEnd() {
      if (this.format === "esm" && rewritten !== 1) {
        throw new Error(`foldable-dev-flag: expected one DEV declaration in the ESM output, found ${rewritten}`);
      }
    },
  };
}

export default defineConfig({
  define: {
    __SIBU_VERSION__: JSON.stringify(version),
  },
  plugins: [foldableDevFlag()],
});
