#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Size report: where the core's bytes go, and how much budget is left.
//
//   npm run size                       # full report
//   npm run size -- --top 25           # longer module lists
//   npm run size -- --drop html,enhance,island
//                                      # CDN core without those root exports
//   npm run size -- --json             # machine-readable
//   npm run size -- --check            # headroom table only; exit 2 when a
//                                      # measure is under the headroom floor,
//                                      # 1 when one is over budget (publish.mjs)
//
// Three measures, matching the budget tests:
//
// 1. The CDN core (`cdn.ts`), bundled from source with the production defines
//    and an esbuild metafile, broken down per area and per module. When
//    `dist/cdn.global.js` exists its size is reported too: that file is what
//    the budget test checks, and the source build should match it within a few
//    bytes (tsup drives the same esbuild).
// 2. The bundled-app consumers from `tests/dist-tree-shaking.test.ts`, built
//    against `dist/index.js` for the budget numbers (run `npm run build`
//    first), plus a source build of each for the per-module breakdown: the
//    published chunks are not a useful unit to break down.
// 3. `--drop`: the CDN core rebuilt without some root exports, to measure a
//    candidate move before making it. Names that do not exist are an error.
//
// Budgets come from `scripts/size-budgets.json`, the same file the tests read.
// Gzip is level 9 everywhere, as in the tests. Gzip cannot be split per
// module, so module figures are minified bytes.
// ---------------------------------------------------------------------------

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const budgets = JSON.parse(readFileSync(resolve(ROOT, "scripts/size-budgets.json"), "utf8"));
const { version } = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));

const DEFINE = { __SIBU_DEV__: "false", __SIBU_VERSION__: JSON.stringify(version) };

// First match wins, so the specific rules come before the folder rules.
const AREAS = [
  ["Error and loading UI", /src\/components\/(ErrorBoundary|ErrorDisplay|Loading)\.ts$/],
  ["Security policy", /src\/utils\/(sanitize|setSafeAttribute|elementPolicy|embedPolicy|metaRefresh)\.ts$/],
  ["Directives", /src\/core\/rendering\/directives\.ts$/],
  ["Islands and enhance", /src\/platform\/(enhance|islands|componentIsland)\.ts$/],
  ["html template parser", /src\/core\/rendering\/htm\.ts$/],
  ["Lifecycle observer", /src\/core\/rendering\/lifecycle\.ts$/],
  ["Reactivity", /src\/(core\/signals|reactivity)\//],
  ["Rendering", /src\/core\/rendering\//],
  ["Root export map", /^(index|cdn)\.ts$|^<stdin>$/],
  ["Other", /./],
];

function parseArgs(argv) {
  const args = { json: false, check: false, top: 12, drop: [], apps: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") args.json = true;
    else if (a === "--check") args.check = true;
    else if (a === "--no-apps") args.apps = false;
    else if (a === "--top") args.top = Number(argv[++i]);
    else if (a === "--drop")
      args.drop = argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    else throw new Error(`unknown argument ${a}`);
  }
  return args;
}

const gzip = (text) => gzipSync(text, { level: 9 }).length;
const fmt = (n) => n.toLocaleString("en-US");
const signed = (n) => (n > 0 ? `+${fmt(n)}` : fmt(n));
const pct = (part, whole) => `${Math.round((part / whole) * 100)}%`;
const areaOf = (file) => AREAS.find(([, re]) => re.test(file))[0];

async function bundle(options) {
  const result = await build({
    bundle: true,
    minify: true,
    write: false,
    metafile: true,
    logLevel: "silent",
    absWorkingDir: ROOT,
    define: DEFINE,
    ...options,
  });
  const text = result.outputFiles[0].text;
  const [output] = Object.values(result.metafile.outputs);
  const modules = Object.entries(output.inputs)
    .map(([file, { bytesInOutput }]) => ({ file: file.replace(/\\/g, "/"), bytes: bytesInOutput }))
    .filter((m) => m.bytes > 0)
    .sort((a, b) => b.bytes - a.bytes);
  return { raw: Buffer.byteLength(text), gzip: gzip(text), modules, exports: output.exports };
}

function byArea(modules) {
  const totals = new Map();
  for (const m of modules) totals.set(areaOf(m.file), (totals.get(areaOf(m.file)) ?? 0) + m.bytes);
  return [...totals].map(([area, bytes]) => ({ area, bytes })).sort((a, b) => b.bytes - a.bytes);
}

// The root export names, from the metafile of an ESM build of the root entry.
async function rootExports() {
  const { exports } = await bundle({ entryPoints: ["index.ts"], format: "esm" });
  return exports;
}

// A CDN entry equivalent to `cdn.ts`, minus some names. `cdn.ts` spreads the
// whole namespace, which keeps everything; listing the names keeps only those.
function cdnEntryWithout(names, drop) {
  const kept = names.filter((n) => !drop.includes(n));
  return [
    `import { ${kept.join(", ")} } from "./index";`,
    `globalThis.Sibu = { ${kept.join(", ")} };`,
  ].join("\n");
}

async function measureCdn(drop) {
  const full = await bundle({ entryPoints: ["cdn.ts"], format: "iife" });
  const result = { source: full, dist: null, dropped: null };

  const distFile = resolve(ROOT, "dist/cdn.global.js");
  if (existsSync(distFile)) {
    const text = readFileSync(distFile);
    result.dist = { raw: text.length, gzip: gzip(text) };
  }

  if (drop.length) {
    const names = await rootExports();
    const unknown = drop.filter((n) => !names.includes(n));
    if (unknown.length) throw new Error(`not root exports: ${unknown.join(", ")}`);
    // Baseline and candidate built the same way, so the difference is the
    // dropped names alone and not the spread-versus-list encoding.
    const base = await bundle({ stdin: { contents: cdnEntryWithout(names, []), resolveDir: ROOT, loader: "js" }, format: "iife" });
    const cut = await bundle({ stdin: { contents: cdnEntryWithout(names, drop), resolveDir: ROOT, loader: "js" }, format: "iife" });
    result.dropped = { names: drop, raw: cut.raw - base.raw, gzip: cut.gzip - base.gzip, modules: diffModules(base.modules, cut.modules) };
  }
  return result;
}

function diffModules(before, after) {
  const was = new Map(before.map((m) => [m.file, m.bytes]));
  const now = new Map(after.map((m) => [m.file, m.bytes]));
  return [...new Set([...was.keys(), ...now.keys()])]
    .map((file) => ({ file, bytes: (now.get(file) ?? 0) - (was.get(file) ?? 0) }))
    .filter((m) => m.bytes !== 0)
    .sort((a, b) => a.bytes - b.bytes);
}

async function measureApps() {
  const distIndex = resolve(ROOT, "dist/index.js");
  const hasDist = existsSync(distIndex);
  const apps = [];
  for (const app of budgets.apps) {
    const body = (from) =>
      `import { ${app.imports.join(", ")} } from ${JSON.stringify(from)}; globalThis.__used = [${app.imports.join(", ")}];`;
    const source = await bundle({ stdin: { contents: body("./index.ts"), resolveDir: ROOT, loader: "ts" }, format: "esm" });
    // The budget number, built exactly as the tree-shaking test builds it.
    const dist = hasDist
      ? await bundle({ stdin: { contents: body(distIndex), resolveDir: ROOT, loader: "js" }, format: "esm", define: { __SIBU_DEV__: "false" } })
      : null;
    apps.push({ ...app, source, dist });
  }
  return apps;
}

// Gzip headroom per budgeted measure. The raw CDN cap is a backstop, not a
// budget with a floor, so it is reported but not checked here.
function headrooms(cdn, apps) {
  const cdnLimit = budgets.cdn.gzipMax;
  const rows = [{ name: "CDN core", now: (cdn.dist ?? cdn.source).gzip, limit: cdnLimit }];
  for (const app of apps) if (app.dist) rows.push({ name: `App: ${app.name}`, now: app.dist.gzip, limit: app.gzipMax });
  return rows.map((r) => ({ ...r, headroom: r.limit - r.now }));
}

function report(args, cdn, apps) {
  const out = [];
  const line = (s = "") => out.push(s);
  const cdnLimit = budgets.cdn.gzipMax;
  const cdnNow = cdn.dist ?? cdn.source;
  const floor = budgets.headroomFloor;
  const flag = (headroom) => (headroom < 0 ? "  OVER BUDGET" : headroom < floor ? `  below the ${floor} B floor` : "");

  line(`# Size report: sibujs ${version}`);
  line();
  line("| Measure | Now | Limit | Headroom |");
  line("| --- | --- | --- | --- |");
  const cdnSrc = cdn.dist ? "dist" : "source build";
  line(`| CDN core, gzip (${cdnSrc}) | ${fmt(cdnNow.gzip)} B | ${fmt(cdnLimit)} B | ${fmt(cdnLimit - cdnNow.gzip)} B${flag(cdnLimit - cdnNow.gzip)} |`);
  line(`| CDN core, raw (${cdnSrc}) | ${fmt(cdnNow.raw)} B | ${fmt(budgets.cdn.rawMax)} B | ${fmt(budgets.cdn.rawMax - cdnNow.raw)} B |`);
  for (const app of apps) {
    if (!app.dist) {
      line(`| App: ${app.name}, gzip | (run npm run build) | ${fmt(app.gzipMax)} B | |`);
      continue;
    }
    const headroom = app.gzipMax - app.dist.gzip;
    line(`| App: ${app.name}, gzip | ${fmt(app.dist.gzip)} B | ${fmt(app.gzipMax)} B | ${fmt(headroom)} B${flag(headroom)} |`);
  }
  if (cdn.dist) {
    line();
    line(
      `Source build of \`cdn.ts\`: ${fmt(cdn.source.raw)} B raw, ${fmt(cdn.source.gzip)} B gzip ` +
        `(${signed(cdn.source.gzip - cdn.dist.gzip)} B gzip against dist).`,
    );
  }
  if (args.check) return out.join("\n");

  const total = cdn.source.modules.reduce((n, m) => n + m.bytes, 0);
  line();
  line(`## CDN core by area (minified bytes, ${fmt(total)} B across modules)`);
  line();
  line("| Area | Minified | Share |");
  line("| --- | --- | --- |");
  for (const { area, bytes } of byArea(cdn.source.modules)) line(`| ${area} | ${fmt(bytes)} B | ${pct(bytes, total)} |`);

  line();
  line(`## CDN core: largest ${args.top} modules`);
  line();
  for (const m of cdn.source.modules.slice(0, args.top)) line(`- ${fmt(m.bytes)} B  ${m.file}`);

  for (const app of apps) {
    const appTotal = app.source.modules.reduce((n, m) => n + m.bytes, 0);
    line();
    line(`## App "${app.name}": largest ${args.top} modules (source build, ${fmt(appTotal)} B, ${fmt(app.source.gzip)} B gzip)`);
    line();
    for (const m of app.source.modules.slice(0, args.top)) line(`- ${fmt(m.bytes)} B  ${m.file}`);
  }

  if (cdn.dropped) {
    line();
    line(`## Without ${cdn.dropped.names.join(", ")}`);
    line();
    line(`CDN core: ${signed(cdn.dropped.gzip)} B gzip, ${signed(cdn.dropped.raw)} B raw.`);
    line();
    for (const m of cdn.dropped.modules.slice(0, args.top)) line(`- ${signed(m.bytes)} B  ${m.file}`);
  }
  return out.join("\n");
}

const args = parseArgs(process.argv.slice(2));
const cdn = await measureCdn(args.drop);
const apps = args.apps ? await measureApps() : [];

if (args.check) {
  console.log(report(args, cdn, apps));
  const rows = headrooms(cdn, apps);
  if (!cdn.dist || apps.some((a) => !a.dist)) {
    console.error("\nSize check needs the published build: run `npm run build` first.");
    process.exitCode = 1;
  } else if (rows.some((r) => r.headroom < 0)) process.exitCode = 1;
  else if (rows.some((r) => r.headroom < budgets.headroomFloor)) process.exitCode = 2;
} else if (args.json) {
  const strip = ({ raw, gzip, modules }) => ({ raw, gzip, modules });
  console.log(
    JSON.stringify(
      {
        version,
        budgets,
        cdn: { source: strip(cdn.source), areas: byArea(cdn.source.modules), dist: cdn.dist, dropped: cdn.dropped },
        apps: apps.map((a) => ({ name: a.name, imports: a.imports, gzipMax: a.gzipMax, dist: a.dist && { raw: a.dist.raw, gzip: a.dist.gzip }, source: strip(a.source) })),
      },
      null,
      2,
    ),
  );
} else {
  console.log(report(args, cdn, apps));
}
