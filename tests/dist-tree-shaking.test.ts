// @vitest-environment node
//
// esbuild refuses to run inside jsdom, and nothing here needs a DOM: it bundles
// the built package and inspects the output.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";

// ---------------------------------------------------------------------------
// What a consumer actually gets from the PUBLISHED build.
//
// `treeshaking-islands.test.ts` bundles source, and source shook correctly while
// the package did not: the build splits `dist/` into shared chunks, and a
// namespace object placed in one is a top-level call no consumer's bundler can
// remove. That retained the whole root surface for a three-import app, so these
// tests read `dist/`. `scripts/certify/bundler-matrix.mjs` makes the same point
// through the packed tarball and four bundlers at release time.
//
// The caps live in `scripts/size-budgets.json` (shared with the CDN budget and
// `npm run size`). They were set about 8% above the measured sizes to catch the
// namespace coming back (which adds about 25 KB), then ratcheted down to about
// 300 B above the measured sizes when the two leaks below were fixed, so that
// saving cannot be spent quietly. A raise gets the same review as a CDN raise.
//
// Two leaks only the published build had, each worth about 500 B gzip on a
// three-import app, and both invisible to a source build:
//
// - esbuild emits every top-level `const` as a `var` when it bundles, so `DEV`
//   reached consumers as a runtime value and no `if (DEV)` block or
//   `DEV ? "explanation" : ""` ternary folded. `tsup.config.ts` re-declares it
//   as a `const`; the dev-only marker below guards that.
// - A published chunk merges modules, so one module's top-level side effect
//   keeps it alive for anyone importing a neighbour. The action registry
//   registered its five built-ins at load and rode along with `mount()`; it is
//   now created on first use. The action marker below guards that, and the
//   slot markers guard the hydration and stream-boundary slots, which had
//   the same problem on a smaller scale.
// ---------------------------------------------------------------------------

const ROOT = resolve(__dirname, "..");
const DIST = resolve(ROOT, "dist");
const INDEX = resolve(DIST, "index.js");
const BUILD = resolve(DIST, "build.js");
const ISLANDS_MARKER = "sibujs.islands.registry.v1";
const ACTIONS_MARKER = "sibujs.actions.v1";
// Global slots created on first use (TODO.md rule 8). A client app that never
// hydrates or streams must not carry them.
const LAZY_SLOT_MARKERS = ["sibujs.hydration.v2", "sibujs.streamBoundary.v1"];
// Explanatory text behind a `DEV ? … : ""` ternary in the attribute policy,
// which every DOM app pulls in. It survives only if `DEV` does not fold.
const DEV_ONLY_MARKER = "missing or non-numeric delay";

const budgets = JSON.parse(readFileSync(resolve(ROOT, "scripts/size-budgets.json"), "utf8")) as {
  apps: Array<{ name: string; imports: string[]; gzipMax: number }>;
};
const budget = (imports: string[]): number => {
  const app = budgets.apps.find((a) => a.imports.join() === imports.join());
  if (!app) throw new Error(`no budget for ${imports.join(", ")} in scripts/size-budgets.json`);
  return app.gzipMax;
};

const built = existsSync(INDEX) && existsSync(BUILD);
const onCI = !!process.env.CI;

async function consumer(names: string[]): Promise<{ text: string; gzip: number }> {
  const contents = `import { ${names.join(", ")} } from ${JSON.stringify(INDEX)}; globalThis.__used = [${names.join(", ")}];`;
  const result = await build({
    stdin: { contents, resolveDir: ROOT, loader: "js" },
    bundle: true,
    minify: true,
    format: "esm",
    write: false,
    define: { __SIBU_DEV__: "false" },
    logLevel: "silent",
  });
  const text = result.outputFiles[0].text;
  return { text, gzip: gzipSync(text, { level: 9 }).length };
}

describe.skipIf(!built && !onCI)("minimal imports from the built package", () => {
  it("keeps a signal-only import small", async () => {
    const imports = ["signal"];
    const { gzip } = await consumer(imports);
    expect(gzip, `gzip ${gzip} B`).toBeLessThanOrEqual(budget(imports));
  });

  it("does not retain the root surface for a small DOM app", async () => {
    const imports = ["signal", "div", "mount"];
    const { text, gzip } = await consumer(imports);
    expect(gzip, `gzip ${gzip} B`).toBeLessThanOrEqual(budget(imports));
    expect(text).not.toContain(ISLANDS_MARKER);
    expect(text).not.toContain(ACTIONS_MARKER);
    for (const marker of LAZY_SLOT_MARKERS) expect(text).not.toContain(marker);
    // A tag factory the app never imported.
    expect(text).not.toContain('"figcaption"');
  });

  it("adds only the list renderer for a keyed list", async () => {
    const imports = ["signal", "each", "li", "ul", "mount"];
    const { text, gzip } = await consumer(imports);
    expect(gzip, `gzip ${gzip} B`).toBeLessThanOrEqual(budget(imports));
    expect(text).not.toContain(ISLANDS_MARKER);
    expect(text).not.toContain(ACTIONS_MARKER);
  });

  it("folds DEV in a production consumer", async () => {
    const { text } = await consumer(["signal", "div", "mount"]);
    expect(text).not.toContain(DEV_ONLY_MARKER);
  });

  it("drops the signal devtools hooks from a production consumer", async () => {
    // Guarded by the inline define test: behind `if (DEV) { … }` they survived
    // as dead `if(!1){…}` blocks, because the import is inlined after dead
    // code is removed.
    const { text } = await consumer(["signal"]);
    expect(text).not.toContain("signal:create");
    expect(text).not.toContain("signal:update");
  });

  it("declares DEV as a const in the published chunks", () => {
    const declarations = readdirSync(DIST)
      .filter((name) => name.endsWith(".js"))
      .flatMap((name) => readFileSync(resolve(DIST, name), "utf8").match(/^(var|let|const) DEV = /gm) ?? []);
    expect(declarations).toEqual(["const DEV = "]);
  });

  it("emits no namespace object into a shared chunk", () => {
    const offenders = readdirSync(DIST)
      .filter((name) => /^chunk-.*\.js$/.test(name))
      .filter((name) => /^__export\(/m.test(readFileSync(resolve(DIST, name), "utf8")));
    expect(offenders).toEqual([]);
  });
});

describe.skipIf(!built && !onCI)("registerGlobal from the built package", () => {
  const g = globalThis as unknown as { window?: Record<string, unknown> };
  const hadWindow = "window" in g;
  const previous = g.window;

  afterEach(() => {
    if (hadWindow) g.window = previous;
    else delete g.window;
  });

  it("still publishes every root export", async () => {
    const root = (await import(/* @vite-ignore */ pathToFileURL(INDEX).href)) as Record<string, unknown>;
    const tools = (await import(/* @vite-ignore */ pathToFileURL(BUILD).href)) as { registerGlobal: () => void };
    g.window = {};

    tools.registerGlobal();

    const published = g.window.Sibu as Record<string, unknown>;
    expect(Object.keys(published).sort()).toEqual(Object.keys(root).sort());
    expect(published.mount).toBe(root.mount);
  });
});
