#!/usr/bin/env node

/**
 * Sibu — Stress Test / Benchmark
 *
 * Measures performance of:
 *   1. Signal creation (signal)
 *   2. Signal read/write throughput
 *   3. Computed derivations (derived)
 *   4. Effect tracking (effect)
 *   5. Watcher propagation (watch)
 *   6. Batch updates
 *   7. DOM element creation (tagFactory)
 *   8. Reactive DOM updates (attribute binding)
 *   9. List rendering & diffing (each — LIS reconciliation)
 *  10. Deep dependency graph (diamond pattern)
 *
 * Run:  node bench.mjs
 */

import { JSDOM } from "jsdom";

// ── Bootstrap jsdom ──────────────────────────────────────────────────────────
//
// This script is standalone (run via `node bench.mjs`) so mutating globalThis
// here is safe. The installBenchGlobals/restoreBenchGlobals pair is exported
// shape for anyone importing this module from a test runner that cares about
// global cleanup. Note: queueMicrotask is already available natively in Node.

const dom = new JSDOM("<!DOCTYPE html><html><body></body></html>");

const BENCH_GLOBAL_KEYS = ["document", "HTMLElement", "Element", "Node", "Comment", "DocumentFragment"];
const _savedGlobals = {};

export function installBenchGlobals() {
  for (const key of BENCH_GLOBAL_KEYS) {
    _savedGlobals[key] = Object.prototype.hasOwnProperty.call(globalThis, key)
      ? globalThis[key]
      : undefined;
    globalThis[key] = dom.window[key];
  }
}

export function restoreBenchGlobals() {
  for (const key of BENCH_GLOBAL_KEYS) {
    if (_savedGlobals[key] === undefined) {
      delete globalThis[key];
    } else {
      globalThis[key] = _savedGlobals[key];
    }
  }
}

installBenchGlobals();

// ── Import Sibu (from source via tsup output) ────────────────────────────────

const {
  signal,
  effect,
  derived,
  watch,
  batch,
  div,
  span,
  button,
  ul,
  li,
  mount,
  each,
  html,
  dispose,
} = await import("./dist/index.js");


// ── Helpers ──────────────────────────────────────────────────────────────────

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const GREEN = "\x1b[32m";
const CYAN = "\x1b[36m";
const YELLOW = "\x1b[33m";
const DIM = "\x1b[2m";

function fmt(n) {
  return n.toLocaleString("en-US");
}

function fmtTime(ms) {
  if (ms < 1) return `${(ms * 1000).toFixed(0)} µs`;
  if (ms < 1000) return `${ms.toFixed(2)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

function fmtOps(ops) {
  if (ops >= 1_000_000) return `${(ops / 1_000_000).toFixed(2)}M ops/s`;
  if (ops >= 1_000) return `${(ops / 1_000).toFixed(2)}K ops/s`;
  return `${ops.toFixed(0)} ops/s`;
}

function runBench(name, fn, { iterations = 1, warmup = 0 } = {}) {
  // Warmup
  for (let i = 0; i < warmup; i++) fn();

  const start = performance.now();
  for (let i = 0; i < iterations; i++) fn();
  const elapsed = performance.now() - start;

  const perOp = elapsed / iterations;
  const opsPerSec = (iterations / elapsed) * 1000;

  return { name, elapsed, iterations, perOp, opsPerSec };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Times `run` once per sample. `setup` runs before every sample, warmups
 * included, OUTSIDE the timed interval, and must put the fixture back into the
 * same starting state; `verify` runs after every sample and throws when the
 * sample did not do the expected work. `runBench` repeats one closure against
 * whatever state the previous call left, which is only sound for workloads
 * that leave their input unchanged.
 *
 * The result keeps the per-sample timings and their median, alongside the
 * totals `runBench` reports.
 */
function runSampled(name, { setup, run, verify, iterations, warmup = 0 }) {
  const samples = [];
  for (let i = 0; i < warmup + iterations; i++) {
    setup?.();
    const start = performance.now();
    run();
    const dt = performance.now() - start;
    verify?.();
    if (i >= warmup) samples.push(dt);
  }
  const elapsed = samples.reduce((sum, dt) => sum + dt, 0);
  return {
    name,
    elapsed,
    iterations,
    perOp: elapsed / iterations,
    opsPerSec: (iterations / elapsed) * 1000,
    median: median(samples),
    samples,
  };
}

/** Throws when a benchmark sample did not leave the expected state. */
function expectEqual(what, actual, expected) {
  if (actual !== expected) {
    throw new Error(`bench: ${what} — expected ${fmt(expected)}, got ${fmt(actual)}`);
  }
}

function printResult(r) {
  const opsStr = r.iterations > 1 ? `  ${DIM}${fmtOps(r.opsPerSec)}${RESET}` : "";
  const medianStr = r.median === undefined ? "" : `, median ${fmtTime(r.median)}`;
  console.log(
    `  ${GREEN}✓${RESET} ${r.name.padEnd(44)} ${CYAN}${fmtTime(r.elapsed).padStart(10)}${RESET}` +
      `  ${DIM}(${fmt(r.iterations)} iters, ${fmtTime(r.perOp)}/op${medianStr})${RESET}${opsStr}`
  );
}

function section(title) {
  console.log(`\n${BOLD}${YELLOW}── ${title} ${"─".repeat(58 - title.length)}${RESET}`);
}

// ── Benchmarks ───────────────────────────────────────────────────────────────

console.log(`\n${BOLD}╔══════════════════════════════════════════════════════════════════╗${RESET}`);
console.log(`${BOLD}║              Sibu — Stress Test / Benchmark                     ║${RESET}`);
console.log(`${BOLD}╚══════════════════════════════════════════════════════════════════╝${RESET}`);

const results = [];

// ─── 1. Signal creation ──────────────────────────────────────────────────────

section("1. Signal Creation (signal)");

const N_SIGNALS = 100_000;
results.push(
  runBench(`Create ${fmt(N_SIGNALS)} signals`, () => {
    for (let i = 0; i < N_SIGNALS; i++) signal(i);
  }, { iterations: 10, warmup: 2 })
);
printResult(results.at(-1));

// ─── 2. Signal read/write throughput ─────────────────────────────────────────

section("2. Signal Read / Write Throughput");

const N_RW = 500_000;
{
  const [get, set] = signal(0);
  results.push(
    runBench(`${fmt(N_RW)} reads`, () => {
      for (let i = 0; i < N_RW; i++) get();
    }, { iterations: 10, warmup: 2 })
  );
  printResult(results.at(-1));

  results.push(
    runBench(`${fmt(N_RW)} writes (no subscribers)`, () => {
      for (let i = 0; i < N_RW; i++) set(i);
    }, { iterations: 10, warmup: 2 })
  );
  printResult(results.at(-1));
}

// ─── 3. Computed derivations ─────────────────────────────────────────────────

section("3. Computed Derivations (derived)");

{
  const N_COMPUTED = 10_000;
  const [get, set] = signal(1);

  results.push(
    runBench(`Create ${fmt(N_COMPUTED)} computed from 1 signal`, () => {
      for (let i = 0; i < N_COMPUTED; i++) derived(() => get() * 2);
    }, { iterations: 5, warmup: 1 })
  );
  printResult(results.at(-1));

  // Chain of computed values
  const CHAIN_LEN = 1_000;
  const [cGet, cSet] = signal(0);
  let prev = cGet;
  for (let i = 0; i < CHAIN_LEN; i++) {
    const p = prev;
    prev = derived(() => p() + 1);
  }
  const chainEnd = prev;

  results.push(
    runBench(`Propagate through ${fmt(CHAIN_LEN)}-deep computed chain`, () => {
      for (let i = 0; i < 1000; i++) {
        cSet(i);
        chainEnd(); // force evaluation
      }
    }, { iterations: 5, warmup: 1 })
  );
  printResult(results.at(-1));
}

// ─── 4. Effect tracking ─────────────────────────────────────────────────────

section("4. Effect Tracking (effect)");

{
  const N_EFFECTS = 10_000;
  const [get, set] = signal(0);
  let effectCount = 0;

  const cleanups = [];
  // Create-only cost, measured trustworthily: each round creates N_EFFECTS on a
  // FRESH throwaway signal and disposes them OUTSIDE the timed region, so we
  // measure creation alone, warmed (WARM rounds discarded) and averaged over
  // ROUNDS. The previous form ran a single un-warmed shot (`iterations: 1`),
  // which swung ~10→20 ms run to run and made `bench:check` untrustworthy here.
  {
    const ROUNDS = 12;
    const WARM = 3;
    let elapsed = 0;
    for (let r = 0; r < WARM + ROUNDS; r++) {
      const [cget] = signal(0);
      const tmp = new Array(N_EFFECTS);
      const t = performance.now();
      for (let i = 0; i < N_EFFECTS; i++) tmp[i] = effect(() => { cget(); });
      const dt = performance.now() - t;
      if (r >= WARM) elapsed += dt;
      for (let i = 0; i < N_EFFECTS; i++) tmp[i](); // dispose OUTSIDE timing
    }
    const result = {
      name: `Create ${fmt(N_EFFECTS)} effects on 1 signal`,
      elapsed,
      iterations: ROUNDS,
      perOp: elapsed / ROUNDS,
      opsPerSec: (ROUNDS / elapsed) * 1000,
    };
    results.push(result);
    printResult(result);
  }

  // Set up the live effects on `get` that the Trigger bench below measures
  // (untimed — this is fixture setup, not part of any benchmark).
  for (let i = 0; i < N_EFFECTS; i++) {
    cleanups.push(effect(() => { get(); effectCount++; }));
  }

  // Update signal → triggers all effects
  effectCount = 0;
  results.push(
    runBench(`Trigger ${fmt(N_EFFECTS)} effects (1 signal update)`, () => {
      set((v) => v + 1);
    }, { iterations: 100, warmup: 0 })
  );
  printResult(results.at(-1));
  console.log(`    ${DIM}(${fmt(effectCount)} total effect runs)${RESET}`);

  // Cleanup
  for (const c of cleanups) c();
}

// ─── 5. Watcher propagation ─────────────────────────────────────────────────

section("5. Watcher Propagation (watch)");

{
  const N_WATCHERS = 5_000;
  const [get, set] = signal(0);
  let watchCount = 0;
  const teardowns = [];

  for (let i = 0; i < N_WATCHERS; i++) {
    teardowns.push(watch(get, () => { watchCount++; }));
  }

  results.push(
    runBench(`Notify ${fmt(N_WATCHERS)} watchers per update`, () => {
      set((v) => v + 1);
    }, { iterations: 200, warmup: 5 })
  );
  printResult(results.at(-1));
  console.log(`    ${DIM}(${fmt(watchCount)} total watcher calls)${RESET}`);

  for (const t of teardowns) t();
}

// ─── 6. Batch updates ───────────────────────────────────────────────────────

section("6. Batch Updates");

{
  const N_BATCH = 1_000;
  const signals = [];
  for (let i = 0; i < N_BATCH; i++) signals.push(signal(0));

  let effectRuns = 0;
  const cleanup = effect(() => {
    for (const [get] of signals) get();
    effectRuns++;
  });

  // Without batch — each signal change triggers the effect separately
  effectRuns = 0;
  results.push(
    runBench(`${fmt(N_BATCH)} updates WITHOUT batch`, () => {
      for (let i = 0; i < N_BATCH; i++) signals[i][1]((v) => v + 1);
    }, { iterations: 10, warmup: 1 })
  );
  printResult(results.at(-1));
  console.log(`    ${DIM}(${fmt(effectRuns)} effect runs)${RESET}`);

  // With batch — all updates coalesced, effect fires once per batch
  effectRuns = 0;
  results.push(
    runBench(`${fmt(N_BATCH)} updates WITH batch`, () => {
      batch(() => {
        for (let i = 0; i < N_BATCH; i++) signals[i][1]((v) => v + 1);
      });
    }, { iterations: 10, warmup: 1 })
  );
  printResult(results.at(-1));
  console.log(`    ${DIM}(${fmt(effectRuns)} effect runs — expected 11: 1 warmup + 10 iters)${RESET}`);

  cleanup();
}

// Many writes that alternate between two sources with one walk each: however
// wide the graph behind them is, a write that reaches the same subscribers as
// the one before must not walk it again.
{
  const N_FAN = 1_000;
  const N_PAIRS = 100;
  for (const [label, shared] of [
    ["direct effects", false],
    ["one derived", true],
  ]) {
    const [getA, setA] = signal(0);
    const [getB, setB] = signal(0);
    const total = derived(() => getA() + getB());
    let runs = 0;
    const stops = [];
    for (let i = 0; i < N_FAN; i++) {
      stops.push(
        effect(() => {
          if (shared) total();
          else getA() + getB();
          runs++;
        }),
      );
    }
    let v = 0;
    runs = 0;
    const ITERATIONS = 50;
    const WARMUP = 10;
    results.push(
      runBench(`${fmt(N_PAIRS)} alternating batched pairs, ${label}`, () => {
        batch(() => {
          for (let i = 0; i < N_PAIRS; i++) {
            v++;
            setA(v);
            setB(v);
          }
        });
      }, { iterations: ITERATIONS, warmup: WARMUP })
    );
    printResult(results.at(-1));
    expectEqual(`effect runs, ${label}`, runs, N_FAN * (ITERATIONS + WARMUP));
    for (const stop of stops) stop();
    total.dispose();
  }
}

// ─── 7. DOM element creation ─────────────────────────────────────────────────

section("7. DOM Element Creation (tagFactory)");

{
  const N_ELEMENTS = 10_000;

  results.push(
    runBench(`Create ${fmt(N_ELEMENTS)} <div> elements (no props)`, () => {
      for (let i = 0; i < N_ELEMENTS; i++) div();
    }, { iterations: 10, warmup: 2 })
  );
  printResult(results.at(-1));

  results.push(
    runBench(`Create ${fmt(N_ELEMENTS)} <div> with props`, () => {
      for (let i = 0; i < N_ELEMENTS; i++) {
        div({
          id: `item-${i}`,
          class: "card active",
          style: { color: "red", fontSize: "14px" },
          "data-index": String(i),
        });
      }
    }, { iterations: 10, warmup: 2 })
  );
  printResult(results.at(-1));

  results.push(
    runBench(`Create ${fmt(N_ELEMENTS)} nested trees (div > span + span)`, () => {
      for (let i = 0; i < N_ELEMENTS; i++) {
        div({ nodes: [span({ nodes: ["Hello"] }), span({ nodes: ["World"] })] });
      }
    }, { iterations: 5, warmup: 1 })
  );
  printResult(results.at(-1));
}

// ─── 7b. Three Authoring Styles Compared ────────────────────────────────────

section("7b. Three Authoring Styles Compared");

{
  const N = 10_000;

  // ── Test 1: Simple element (no props) ──

  console.log(`\n  ${DIM}── Simple <div> (no props) ──${RESET}`);

  results.push(
    runBench(`  props obj:  ${fmt(N)} <div>`, () => {
      for (let i = 0; i < N; i++) div({});
    }, { iterations: 10, warmup: 2 })
  );
  printResult(results.at(-1));

  results.push(
    runBench(`  shorthand:  ${fmt(N)} <div>`, () => {
      for (let i = 0; i < N; i++) div();
    }, { iterations: 10, warmup: 2 })
  );
  printResult(results.at(-1));

  results.push(
    runBench(`  html tmpl:  ${fmt(N)} <div>`, () => {
      for (let i = 0; i < N; i++) html`<div></div>`;
    }, { iterations: 10, warmup: 2 })
  );
  printResult(results.at(-1));

  // ── Test 2: Element with class + text ──

  console.log(`\n  ${DIM}── <p> with class + text ──${RESET}`);

  results.push(
    runBench(`  props obj:  ${fmt(N)} <p class+text>`, () => {
      for (let i = 0; i < N; i++) {
        span({ class: "label", nodes: "Hello" });
      }
    }, { iterations: 10, warmup: 2 })
  );
  printResult(results.at(-1));

  results.push(
    runBench(`  shorthand:  ${fmt(N)} <p class+text>`, () => {
      for (let i = 0; i < N; i++) {
        span("label", "Hello");
      }
    }, { iterations: 10, warmup: 2 })
  );
  printResult(results.at(-1));

  results.push(
    runBench(`  html tmpl:  ${fmt(N)} <p class+text>`, () => {
      for (let i = 0; i < N; i++) {
        html`<span class="label">Hello</span>`;
      }
    }, { iterations: 10, warmup: 2 })
  );
  printResult(results.at(-1));

  // ── Test 3: Element with dynamic attributes ──

  console.log(`\n  ${DIM}── <div> with dynamic attrs ──${RESET}`);

  results.push(
    runBench(`  props obj:  ${fmt(N)} <div> dyn attrs`, () => {
      for (let i = 0; i < N; i++) {
        div({ id: `item-${i}`, class: "card active", "data-index": String(i) });
      }
    }, { iterations: 10, warmup: 2 })
  );
  printResult(results.at(-1));

  results.push(
    runBench(`  shorthand:  ${fmt(N)} <div> dyn attrs`, () => {
      for (let i = 0; i < N; i++) {
        div({ id: `item-${i}`, class: "card active", "data-index": String(i) });
      }
    }, { iterations: 10, warmup: 2 })
  );
  printResult(results.at(-1));

  results.push(
    runBench(`  html tmpl:  ${fmt(N)} <div> dyn attrs`, () => {
      for (let i = 0; i < N; i++) {
        html`<div id=${`item-${i}`} class="card active" data-index=${String(i)}></div>`;
      }
    }, { iterations: 10, warmup: 2 })
  );
  printResult(results.at(-1));

  // ── Test 4: Nested tree (div > span + span) ──

  console.log(`\n  ${DIM}── Nested tree (div > span + span) ──${RESET}`);

  results.push(
    runBench(`  props obj:  ${fmt(N)} nested`, () => {
      for (let i = 0; i < N; i++) {
        div({ nodes: [span({ nodes: "Hello" }), span({ nodes: "World" })] });
      }
    }, { iterations: 5, warmup: 1 })
  );
  printResult(results.at(-1));

  results.push(
    runBench(`  shorthand:  ${fmt(N)} nested`, () => {
      for (let i = 0; i < N; i++) {
        div([span("Hello"), span("World")]);
      }
    }, { iterations: 5, warmup: 1 })
  );
  printResult(results.at(-1));

  results.push(
    runBench(`  html tmpl:  ${fmt(N)} nested`, () => {
      for (let i = 0; i < N; i++) {
        html`<div><span>Hello</span><span>World</span></div>`;
      }
    }, { iterations: 5, warmup: 1 })
  );
  printResult(results.at(-1));

  // ── Test 5: Deep nesting (3 levels with event handler) ──

  console.log(`\n  ${DIM}── Deep nesting (div > div > button with event) ──${RESET}`);

  const handler = () => {};

  results.push(
    runBench(`  props obj:  ${fmt(N)} deep+event`, () => {
      for (let i = 0; i < N; i++) {
        div({ class: "card", nodes: [
          div({ class: "body", nodes: [
            span({ nodes: `Item ${i}` }),
            button({ nodes: "Click", class: "btn", on: { click: handler } }),
          ] }),
        ] });
      }
    }, { iterations: 5, warmup: 1 })
  );
  printResult(results.at(-1));

  results.push(
    runBench(`  shorthand:  ${fmt(N)} deep+event`, () => {
      for (let i = 0; i < N; i++) {
        div("card", [
          div("body", [
            span(`Item ${i}`),
            button({ nodes: "Click", class: "btn", on: { click: handler } }),
          ]),
        ]);
      }
    }, { iterations: 5, warmup: 1 })
  );
  printResult(results.at(-1));

  results.push(
    runBench(`  html tmpl:  ${fmt(N)} deep+event`, () => {
      for (let i = 0; i < N; i++) {
        html`<div class="card">
          <div class="body">
            <span>${`Item ${i}`}</span>
            <button class="btn" on:click=${handler}>Click</button>
          </div>
        </div>`;
      }
    }, { iterations: 5, warmup: 1 })
  );
  printResult(results.at(-1));
}

// ─── 8. Reactive DOM updates ─────────────────────────────────────────────────

section("8. Reactive DOM Updates");

{
  const container = document.createElement("div");
  document.body.appendChild(container);

  const [getText, setText] = signal("initial");
  const [getCls, setCls] = signal("off");

  const el = div({
    class: getCls,
    nodes: [() => getText()],
  });
  mount(el, container);

  // Flush microtasks for initial binding
  await new Promise((r) => setTimeout(r, 10));

  const N_UPDATES = 10_000;
  results.push(
    runBench(`${fmt(N_UPDATES)} reactive class updates`, () => {
      for (let i = 0; i < N_UPDATES; i++) setCls(i % 2 === 0 ? "on" : "off");
    }, { iterations: 5, warmup: 1 })
  );
  printResult(results.at(-1));

  container.innerHTML = "";
}

// ─── 9. List rendering & diffing (each) ──────────────────────────────────────

section("9. List Rendering & Diffing (each)");

{
  const container = document.createElement("div");
  document.body.appendChild(container);

  // Every sample starts from the same input, restored by its `setup` outside
  // the timed interval: repeating one closure against the previous sample's
  // output timed a clear of an empty list, removals from an ever-shorter list
  // and an append that also removed the previous sample's rows. `rows(n, from)`
  // builds n rows keyed from `from`; restoring the same array keeps those rows'
  // nodes, so a reset only undoes what the sample changed.
  const rows = (n, from) => Array.from({ length: n }, (_, i) => ({ id: from + i, label: `Item ${i}` }));

  const [getItems, setItems] = signal([]);
  let renders = 0;
  const list = ul({
    nodes: [
      each(
        getItems,
        // `item` is a reactive getter — read it (`item().label`) instead of
        // treating it as a plain object, so each <li> actually renders content
        // and the per-row item-getter path is exercised.
        (item) => {
          renders++;
          return li({ nodes: [() => item().label] });
        },
        { key: (item) => item.id }
      ),
    ],
  });

  mount(list, container);
  await new Promise((r) => setTimeout(r, 10));

  // Rows rendered since the last reset, so a sample can assert its own work.
  let rendersAtStart = 0;
  const reset = (items) => {
    setItems(items);
    rendersAtStart = renders;
  };
  const expectRows = (name, count, rendered) => {
    expectEqual(`${name}: rows in the list`, list.children.length, count);
    expectEqual(`${name}: rows rendered`, renders - rendersAtStart, rendered);
  };
  const expectFirst = (name, items) => {
    expectEqual(`${name}: first row`, list.firstElementChild?.textContent, items[0].label);
  };

  // Append to a fresh 1,000-row list: new keys every sample, never reused.
  {
    const name = "Append 1,000 rows to a fresh 1,000-row list";
    const base = rows(1000, 0);
    let nextKey = 1_000_000;
    let target;
    results.push(
      runSampled(name, {
        setup: () => {
          reset(base);
          target = [...base, ...rows(1000, nextKey)];
          nextKey += 1000;
        },
        run: () => setItems(target),
        verify: () => expectRows(name, 2000, 1000),
        iterations: 50,
        warmup: 2,
      })
    );
    printResult(results.at(-1));
  }

  // Reverse: each sample flips the list to the other order.
  {
    const name = "Reverse 1,000-item list";
    const forward = rows(1000, 10_000);
    const backward = [...forward].reverse();
    reset(forward);
    let target;
    results.push(
      runSampled(name, {
        setup: () => {
          target = getItems() === forward ? backward : forward;
          rendersAtStart = renders;
        },
        run: () => setItems(target),
        verify: () => {
          expectRows(name, 1000, 0);
          expectFirst(name, target);
        },
        iterations: 100,
        warmup: 5,
      })
    );
    printResult(results.at(-1));
  }

  // Remove every other row of a fresh 2,000-row list.
  {
    const name = "Remove every 2nd row of a fresh 2,000-row list";
    const base = rows(2000, 50_000);
    const kept = base.filter((_, i) => i % 2 === 0);
    results.push(
      runSampled(name, {
        setup: () => reset(base),
        run: () => setItems(kept),
        verify: () => expectRows(name, 1000, 0),
        iterations: 50,
        warmup: 2,
      })
    );
    printResult(results.at(-1));
  }

  // Shuffle: a new random order of the same 1,000 rows each sample, computed
  // in setup so the timing covers the reconciliation only.
  {
    const name = "Shuffle 1,000-item list (random reorder)";
    reset(rows(1000, 90_000));
    let target;
    results.push(
      runSampled(name, {
        setup: () => {
          target = [...getItems()];
          for (let i = target.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [target[i], target[j]] = [target[j], target[i]];
          }
          rendersAtStart = renders;
        },
        run: () => setItems(target),
        verify: () => {
          expectRows(name, 1000, 0);
          expectFirst(name, target);
        },
        iterations: 100,
        warmup: 5,
      })
    );
    printResult(results.at(-1));
  }

  // Clear a list repopulated with 5,000 rows before every sample.
  {
    const name = "Clear a populated 5,000-row list";
    const base = rows(5000, 200_000);
    const empty = [];
    results.push(
      runSampled(name, {
        setup: () => reset(base),
        run: () => setItems(empty),
        verify: () => expectRows(name, 0, 0),
        iterations: 20,
        warmup: 2,
      })
    );
    printResult(results.at(-1));
  }

  dispose(list);
  container.remove();
}

// ─── 10. Deep diamond dependency graph ───────────────────────────────────────

section("10. Deep Diamond Dependency Graph");

{
  //    [A]
  //   /   \
  // [B]   [C]
  //   \   /
  //    [D]  ← should update once per A change

  const [getA, setA] = signal(0);
  const getB = derived(() => getA() + 1);
  const getC = derived(() => getA() * 2);
  const getD = derived(() => getB() + getC());

  let dUpdates = 0;
  const cleanup = effect(() => {
    getD();
    dUpdates++;
  });

  dUpdates = 0;
  results.push(
    runBench("Diamond graph: 10,000 root updates", () => {
      for (let i = 0; i < 10_000; i++) setA(i);
    }, { iterations: 5, warmup: 1 })
  );
  printResult(results.at(-1));
  console.log(`    ${DIM}(${fmt(dUpdates)} D-effect runs for ${fmt(50_000)} A updates)${RESET}`);

  // Wide diamond: N leaves depending on 1 root, 1 aggregator depending on all
  const WIDTH = 500;
  const [rootGet, rootSet] = signal(0);
  const leaves = [];
  for (let i = 0; i < WIDTH; i++) {
    leaves.push(derived(() => rootGet() + i));
  }
  const aggregator = derived(() => {
    let sum = 0;
    for (const l of leaves) sum += l();
    return sum;
  });

  let aggUpdates = 0;
  const cleanup2 = effect(() => {
    aggregator();
    aggUpdates++;
  });

  aggUpdates = 0;
  results.push(
    runBench(`Wide diamond (${WIDTH} branches): 1,000 root updates`, () => {
      for (let i = 0; i < 1_000; i++) rootSet(i);
    }, { iterations: 5, warmup: 1 })
  );
  printResult(results.at(-1));
  console.log(`    ${DIM}(${fmt(aggUpdates)} aggregator runs)${RESET}`);

  cleanup();
  cleanup2();
}

// ─── 11. Computed stabilization ──────────────────────────────────────────────
//
// WHY THIS SECTION EXISTS: every other reactive benchmark above is an
// "everything changes" workload — each root write produces a genuinely new
// value at every level, so a scheduler that simply re-runs everything downstream
// scores well and a scheduler that checks whether values actually changed only
// looks like overhead.
//
// Real applications are not shaped like that. Selectors, projections and
// filters routinely map many distinct inputs onto the same output, and the
// scheduler's job there is to STOP. Without these cases, benchmark-driven
// tuning would keep optimizing for the one workload where stabilization has
// nothing to skip. Each benchmark below reports downstream effect runs
// alongside the timing, because the run count is the point — a faster number
// with a higher run count is a regression, not a win.

section("11. Computed Stabilization (invalidation != change)");

{
  // Stable parity: the source moves on every write, the derived never does.
  const [getN, setN] = signal(0);
  const parity = derived(() => getN() % 2);

  let parityRuns = 0;
  const stopParity = effect(() => {
    parity();
    parityRuns++;
  });

  parityRuns = 0;
  results.push(
    runBench("Stable parity: 10,000 source writes (+2 each)", () => {
      let v = getN();
      for (let i = 0; i < 10_000; i++) {
        v += 2; // parity never changes
        setN(v);
      }
    }, { iterations: 5, warmup: 1 })
  );
  printResult(results.at(-1));
  console.log(`    ${DIM}(${fmt(parityRuns)} downstream effect runs — lower is better, 0 is ideal)${RESET}`);
  stopParity();

  // Structural equality: a fresh object every recompute, equal by comparator.
  const [getUser, setUser] = signal({ id: 1, seen: 0 });
  const projected = derived(() => ({ id: getUser().id }), { equals: (a, b) => a.id === b.id });

  let projectedRuns = 0;
  const stopProjected = effect(() => {
    projected();
    projectedRuns++;
  });

  projectedRuns = 0;
  results.push(
    runBench("Structural equality: 10,000 irrelevant field writes", () => {
      for (let i = 0; i < 10_000; i++) setUser({ id: 1, seen: i });
    }, { iterations: 5, warmup: 1 })
  );
  printResult(results.at(-1));
  console.log(`    ${DIM}(${fmt(projectedRuns)} downstream effect runs — lower is better, 0 is ideal)${RESET}`);
  stopProjected();

  // Diamond whose sink is invariant: both branches move, the sink does not.
  const [getRoot, setRoot] = signal(0);
  const up = derived(() => getRoot() + 1);
  const down = derived(() => -getRoot());
  const invariant = derived(() => up() + down()); // always 1

  let invariantRuns = 0;
  const stopInvariant = effect(() => {
    invariant();
    invariantRuns++;
  });

  invariantRuns = 0;
  results.push(
    runBench("Diamond stabilization: 10,000 root writes, invariant sink", () => {
      for (let i = 0; i < 10_000; i++) setRoot(i);
    }, { iterations: 5, warmup: 1 })
  );
  printResult(results.at(-1));
  console.log(`    ${DIM}(${fmt(invariantRuns)} downstream effect runs — lower is better, 0 is ideal)${RESET}`);
  stopInvariant();

  // Conditional graph: the dependency SET changes as the branch flips, and
  // half the flips land on an equal value.
  const [getToggle, setToggle] = signal(true);
  const [getLeft] = signal(7);
  const [getRight] = signal(7);
  const picked = derived(() => (getToggle() ? getLeft() : getRight()));

  let pickedRuns = 0;
  const stopPicked = effect(() => {
    picked();
    pickedRuns++;
  });

  pickedRuns = 0;
  results.push(
    runBench("Conditional graph: 10,000 branch flips, equal values", () => {
      for (let i = 0; i < 10_000; i++) setToggle(i % 2 === 0);
    }, { iterations: 5, warmup: 1 })
  );
  printResult(results.at(-1));
  console.log(`    ${DIM}(${fmt(pickedRuns)} downstream effect runs — lower is better, 0 is ideal)${RESET}`);
  stopPicked();

  // Control: same graph shape, but the value genuinely changes every write.
  // Guards against "optimizing" stabilization by suppressing real updates.
  const [getReal, setReal] = signal(0);
  const doubled = derived(() => getReal() * 2);
  let realRuns = 0;
  const stopReal = effect(() => {
    doubled();
    realRuns++;
  });

  realRuns = 0;
  results.push(
    runBench("Control: 10,000 writes that DO change the derived", () => {
      for (let i = 0; i < 10_000; i++) setReal(i);
    }, { iterations: 5, warmup: 1 })
  );
  printResult(results.at(-1));
  console.log(`    ${DIM}(${fmt(realRuns)} downstream effect runs — must stay ~50,000; suppression here is a BUG)${RESET}`);
  stopReal();
}

// ─── Summary ─────────────────────────────────────────────────────────────────

console.log(`\n${BOLD}${YELLOW}── Summary ${"─".repeat(54)}${RESET}`);
const totalMs = results.reduce((s, r) => s + r.elapsed, 0);
console.log(`  Total: ${CYAN}${fmtTime(totalMs)}${RESET}  (${results.length} benchmarks)\n`);

// ─── JSON output & baseline comparison ───────────────────────────────────────

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";
import os from "node:os";

const BASELINE_FILE = "bench-baseline.json";
const jsonFlag = process.argv.includes("--json");
const saveFlag = process.argv.includes("--save");
const compareFlag = process.argv.includes("--compare");

const round = (n, digits) => Math.round(n * 10 ** digits) / 10 ** digits;

/** Where these numbers came from: timings mean nothing without the host. */
function environment() {
  let commit = null;
  try {
    commit = execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    // Not a git checkout.
  }
  let jsdomVersion = null;
  try {
    jsdomVersion = JSON.parse(readFileSync(new URL("./node_modules/jsdom/package.json", import.meta.url), "utf-8")).version;
  } catch {
    // jsdom resolved from elsewhere.
  }
  return {
    recordedAt: new Date().toISOString(),
    commit,
    node: process.version,
    os: `${os.platform()} ${os.release()} ${os.arch()}`,
    cpu: os.cpus()[0]?.model ?? null,
    cpuCount: os.cpus().length,
    totalMemGB: round(os.totalmem() / 1024 ** 3, 1),
    jsdom: jsdomVersion,
  };
}

const jsonResults = results.map((r) => ({
  name: r.name.trim(),
  elapsed: round(r.elapsed, 2),
  iterations: r.iterations,
  perOp: round(r.perOp, 3),
  opsPerSec: Math.round(r.opsPerSec),
  // Benchmarks timed per sample keep every sample, so a reader can judge the
  // spread instead of trusting one mean.
  ...(r.samples && { median: round(r.median, 3), samples: r.samples.map((dt) => round(dt, 3)) }),
}));
const report = { environment: environment(), results: jsonResults };

if (jsonFlag) {
  console.log(JSON.stringify(report, null, 2));
}

if (saveFlag) {
  writeFileSync(BASELINE_FILE, JSON.stringify(report, null, 2));
  console.log(`${GREEN}✓${RESET} Baseline saved to ${BASELINE_FILE}`);
}

if (compareFlag && existsSync(BASELINE_FILE)) {
  const saved = JSON.parse(readFileSync(BASELINE_FILE, "utf-8"));
  // Baselines saved before the environment was recorded are a bare array.
  const baseline = Array.isArray(saved) ? saved : saved.results;
  const RED = "\x1b[31m";

  console.log(`\n${BOLD}${YELLOW}── Regression Check ${"─".repeat(45)}${RESET}`);

  let regressions = 0;
  for (const current of jsonResults) {
    const base = baseline.find(b => b.name === current.name);
    if (!base) continue;

    // The median when both runs kept samples: one slow sample moves a mean.
    const useMedian = current.median !== undefined && base.median !== undefined;
    const ratio = useMedian ? current.median / base.median : current.perOp / base.perOp;
    const pctChange = ((ratio - 1) * 100).toFixed(1);

    if (ratio > 1.2) {
      // >20% slower = regression
      console.log(`  ${RED}✗${RESET} ${current.name.padEnd(44)} ${RED}+${pctChange}% slower${RESET}  (${fmtTime(useMedian ? base.median : base.perOp)} → ${fmtTime(useMedian ? current.median : current.perOp)})`);
      regressions++;
    } else if (ratio < 0.8) {
      // >20% faster = improvement
      console.log(`  ${GREEN}↑${RESET} ${current.name.padEnd(44)} ${GREEN}${pctChange}% faster${RESET}`);
    } else {
      console.log(`  ${DIM}≈ ${current.name.padEnd(44)} ${pctChange}%${RESET}`);
    }
  }

  if (regressions > 0) {
    console.log(`\n  ${RED}${BOLD}${regressions} regression(s) detected!${RESET} (>20% slower than baseline)\n`);
    process.exitCode = 1;
  } else {
    console.log(`\n  ${GREEN}${BOLD}No regressions detected.${RESET}\n`);
  }
} else if (compareFlag) {
  console.log(`\n${YELLOW}No baseline found.${RESET} Run with --save first to create one.\n`);
}
