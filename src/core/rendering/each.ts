import { batch } from "../../reactivity/batch";
import {
  bindOwnerScope,
  captureFrozen,
  isTrackingSuspended,
  resumeTracking,
  structuralBinding,
  suspendTracking,
  untracked,
} from "../../reactivity/track";
import { isNode } from "../../utils/isNode";
import { DEV, devAssert, devWarn, devWarnLazy } from "../dev";
import { reportError } from "../errors";
import { renderAsRow } from "../signals/owned";
import { type Accessor, signal } from "../signals/signal";
import { captureScope, inScope, keyedScope } from "./adoptScope";
import { dispose, registerDisposer, withDisposerRollback } from "./dispose";
import { isHydrating } from "./hydrationHooks";
import { liveRange, queueFirstRender, rangeStarts, registerRange, resumePending } from "./range";
import { requireDocument } from "./requireDocument";
import type { NodeChild } from "./types";

/**
 * Resolves a NodeChild to a real Node.
 * - If it's a function, calls recursively.
 * - If it's already a Node, returns it.
 * - Otherwise (string/number), wraps in Text node.
 */
function resolveNodeChild(child: NodeChild): Node {
  if (typeof child === "function") {
    return resolveNodeChild((child as () => NodeChild)());
  }
  if (isNode(child)) {
    return child;
  }
  return document.createTextNode(String(child));
}

/**
 * Computes the Longest Increasing Subsequence of an array of numbers,
 * returning the indices of elements that form the LIS.
 *
 * Uses the patience-sorting algorithm with binary search for O(n log n)
 * time complexity. This is used during reconciliation to identify the
 * largest set of nodes that are already in the correct relative order,
 * so only the remaining nodes need to be moved.
 *
 * @param arr An array of numbers (typically old-index positions).
 * @param len Number of elements to consider (allows reusing oversized arrays).
 * @returns An array of indices into `arr` that form the LIS.
 */
function longestIncreasingSubsequence(arr: number[], len: number): number[] {
  if (len === 0) return [];

  const tails: number[] = [];
  const predecessor: number[] = new Array(len);

  for (let i = 0; i < len; i++) {
    const val = arr[i];

    // Binary search for the leftmost tail value >= val
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[tails[mid]] < val) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }

    tails[lo] = i;
    predecessor[i] = lo > 0 ? tails[lo - 1] : -1;
  }

  // Reconstruct the LIS by walking back through predecessors
  const lisLength = tails.length;
  const result: number[] = new Array(lisLength);
  let k = tails[lisLength - 1];
  for (let i = lisLength - 1; i >= 0; i--) {
    result[i] = k;
    k = predecessor[k];
  }

  return result;
}

/**
 * The item getter `each()` passes to `render`: a reactive accessor for the
 * row's CURRENT item, plus `peek()`.
 *
 * Calling it inside a binding (`() => item().name`) or an effect subscribes to
 * the row, so the binding re-runs when reconciliation assigns the row's key a
 * replacement item. Calling it directly in the body of `render` is a one-time
 * read: `render` runs once per key, untracked, so what it read goes stale when
 * the item behind the key is replaced (and dev builds warn when that happens).
 */
export type EachItem<T> = Accessor<T> & {
  /**
   * Read the current item WITHOUT subscribing and without the dev staleness
   * warning: the explicit form of an intentional one-time read in `render`
   * (an initial value, an id that is part of the key). `untracked(() => item())`
   * does not serve here: `render` is already untracked, so that read is still
   * reported as one that may go stale.
   */
  peek(): T;
};

/** The index getter `each()` passes to `render`; see {@link EachItem}. */
export type EachIndex = Accessor<number> & {
  /** Read the current index without subscribing and without the dev staleness warning. */
  peek(): number;
};

/**
 * Dev-only record of what a row's `render` read DIRECTLY (untracked, during
 * the synchronous render call). Each slot holds the Error captured at the first
 * such read (its stack names the call site), or null when there was none.
 */
interface RowReads {
  item: Error | null;
  index: Error | null;
}

/**
 * One reconciled keyed row.
 *
 * The renderer runs once, when the key first appears. Reconciliation keeps the
 * row's DOM range and writes its cells instead, so descendants that read
 * `item()` / `index()` update through the normal reactive path.
 */
interface Row<T> {
  /** What `render` returned. A fragment is empty once inserted, but keeps its own cleanups. */
  node: Node;
  /**
   * The nodes the row starts from, when it may be more than one node: a
   * fragment's children, or the anchor of a nested `when` / `match` / `each`.
   * Each start may show further siblings that come and go, so what the row
   * occupies is read from them when it moves or goes away (see `liveRange`).
   * `null` for the common row: one element or text node.
   */
  starts: Node[] | null;
  item: EachItem<T>;
  setItem: (next: () => T) => void;
  index: EachIndex;
  setIndex: (next: number) => void;
  /** Dev only: direct reads made by `render`; always null in production. */
  reads: RowReads | null;
}

// Dev-only: the row whose `render` call is on the stack right now, so a getter
// can tell a direct read in the render body from a read anywhere else. Only
// written under `DEV`.
let renderingRow: RowReads | null = null;

// Render call sites already warned about, so a list whose every row makes the
// same direct read reports it once. Written only inside a `devWarnLazy`
// callback, so in production this is an unreferenced empty Set.
const warnedReadSites = new Set<string>();

/** Record where a row starts; `null` for a plain element or text node. */
function rowStarts(node: Node): Node[] | null {
  if (node.nodeType === 1 || node.nodeType === 3) return null;
  const starts = rangeStarts(node);
  // An empty fragment still needs a place in the list.
  return starts.length > 0 ? starts : [document.createComment("")];
}

/** Dispose and remove everything a row occupies now. */
function releaseRow(row: { node: Node; starts: Node[] | null }): void {
  for (const node of row.starts === null ? [row.node] : liveRange(row.starts)) {
    dispose(node);
    node.parentNode?.removeChild(node);
  }
  // Empty by now, so this reaches only the fragment's own cleanups.
  if (row.node.nodeType === 11) dispose(row.node);
}

/** Attach `peek()` to a row cell's getter: a plain read of the signal's value. */
function withPeek<V>(get: Accessor<V>): Accessor<V> & { peek(): V } {
  const state = (get as unknown as { __signal: { value: V } }).__signal;
  const cell = get as Accessor<V> & { peek(): V };
  cell.peek = () => state.value;
  return cell;
}

/**
 * Renders a list of nodes efficiently with key-based diffing and
 * LIS-based move minimization.
 *
 * The reconciliation algorithm works as follows:
 * 1. Build or reuse nodes by key (create new, keep existing).
 * 2. Remove nodes whose keys no longer exist.
 * 3. For nodes that existed in both old and new lists, compute their
 *    old indices and find the Longest Increasing Subsequence (LIS).
 *    Nodes in the LIS are already in the correct relative order and
 *    do NOT need to be moved. Only nodes outside the LIS are moved.
 * 4. Walk the new key list in reverse and insert/position each node,
 *    skipping DOM operations for nodes that are part of the LIS.
 *
 * The render callback receives reactive getters `() => T` and `() => number`
 * instead of plain values. Each keyed row owns its own item and index cells,
 * written by reconciliation when the row is reused. `render` therefore runs
 * exactly ONCE per key — identity is preserved across updates — while anything
 * inside the row that reads `item()` or `index()` re-runs when reconciliation
 * assigns that row a new item or position.
 *
 * Identity is not value freshness: a row keeps its DOM node when its key is
 * unchanged, and its bindings still update when the item behind that key is
 * replaced — provided they read the getter rather than a value captured when
 * `render` ran.
 *
 * `render` runs untracked, whether the row appears in the first pass or in a
 * later update: a signal read directly in its body — `item()` and `index()`
 * included — is a one-time read that never subscribes anything and goes stale
 * when the key later receives a replacement item or moves. Pass the getters
 * down (`Row({ item, index })`) or read them inside bindings
 * (`() => item().name`) and effects created by the row.
 *
 * ```ts
 * each(products, (p) => img({ src: p().url }), { key: (p) => p.name });        // ✗ src frozen per key
 * each(products, (p) => img({ src: () => p().url }), { key: (p) => p.name });  // ✓ follows the item
 * each(products, (p) => Row({ id: p.peek().id }), { key: (p) => p.id });       // ✓ deliberate one-time read
 * ```
 *
 * In development, a row whose `render` read `item()` (or `index()`) directly
 * warns once per call site when that read actually goes stale: when its key is
 * handed a different item (`!Object.is`), or the row moves. A list whose items
 * are never replaced never warns. `item.peek()` / `index.peek()` read the
 * current value without subscribing and are never reported; use them to mark a
 * one-time read as intentional. (`untracked(() => item())` is not an
 * alternative here: `render` is already untracked.) The check and its message
 * are compiled out of production builds.
 *
 * A binding that reads `item()` subscribes to the ROW's cell, not to the
 * whole-array signal. `render` never re-runs for an existing key; only the
 * bindings and effects that read that row's `item()` / `index()` re-run, and
 * only when its own item or position actually changes — mutating an unrelated
 * row does not disturb it.
 *
 * @param getArray A reactive getter returning an array.
 * @param render Receives the row's reactive item and index getters ({@link EachItem}, {@link EachIndex}) and returns a NodeChild. Runs once per key.
 * @param options A key function for unique identity of items.
 * @returns A Comment node serving as the anchor for the list.
 */
export function each<T>(
  getArray: () => readonly T[],
  render: (item: EachItem<T>, index: EachIndex) => NodeChild,
  options: { key: (item: T) => string | number },
): Comment {
  devAssert(typeof getArray === "function", "each: first argument must be a function that returns an array.");
  devAssert(typeof render === "function", "each: second argument must be a render function.");
  devAssert(
    options && typeof options.key === "function",
    "each: options.key must be a function that returns a unique key per item.",
  );

  requireDocument();
  const anchor = document.createComment("each:anchor");
  const scope = captureScope();
  // Sentinel end marker — stable boundary reference, eliminates
  // the O(n) managed-nodes Set + sibling walk on every update.
  const end = document.createComment("each:end");

  // Double-buffered key arrays — swap instead of allocate
  const oldKeysBufA: (string | number)[] = [];
  const oldKeysBufB: (string | number)[] = [];
  let oldKeys = oldKeysBufA;
  let oldLen = 0;
  // Double-buffer maps: swap instead of allocate.
  //
  // A row is the unit of reuse: its DOM range plus the reactive cells that make
  // `item()` / `index()` fresh without re-running `render`.
  let nodeMap = new Map<string | number, Row<T>>();
  let workMap = new Map<string | number, Row<T>>();
  // Rows reused this pass, with the item/index they must now report. Applied in
  // ONE batch after reconciliation so row content updates observe the final DOM
  // order and cost a single drain rather than one per row.
  const pendingRows: Row<T>[] = [];
  const pendingItems: T[] = [];
  const pendingIndices: number[] = [];
  let pendingCount = 0;
  // Set while a pass may hold rows in the scratch storage below, so a pass that
  // threw partway is noticed by the next one.
  let passInFlight = false;
  // Reusable arrays: they grow as needed and never shrink. `newRows` holds rows only
  // during a pass: placement empties each slot, because a stale slot would keep
  // a removed row (and whatever it references) reachable up to the longest
  // length the list has ever had.
  let newRows: (Row<T> | undefined)[] = [];
  // Starts of the rows built this pass that may hold a nested renderer.
  let freshStarts: Node[] = [];
  let newKeysBuf: (string | number)[] = [];
  let isStableBuf: Uint8Array = new Uint8Array(0);
  const oldKeyIndex = new Map<string | number, number>();
  let reusedNewBuf: number[] = [];
  let reusedOldBuf: number[] = [];
  // Per-key index tracking — maps key to its current index in the array,
  // so item/index getters always return fresh data without re-running render.
  const keyIndexMap = new Map<string | number, number>();

  let initialized = false;
  let sentinelInserted = false;
  let rangeDisposed = false;

  const keyFn = options.key;

  const update = () => {
    // A queued notification must never revive a disposed range.
    if (rangeDisposed) return;
    // Always call getArray() first to register reactive dependencies,
    // even if anchor is not yet connected to the DOM.
    const arr = getArray();
    const newLen = arr.length;

    const parent = anchor.parentNode;
    if (!parent) return;

    // Insert sentinel once, right after anchor
    if (!sentinelInserted) {
      // Adopting server markup: the server's own end marker closes the rows
      // it rendered; take its place, so the adopted rows stay where they are.
      const serverEnd = isHydrating() ? findServerEnd(anchor) : null;
      if (serverEnd) parent.replaceChild(end, serverEnd);
      else parent.insertBefore(end, anchor.nextSibling);
      sentinelInserted = true;
    }

    // Reuse key buffer — grow if needed
    if (newKeysBuf.length < newLen) {
      newKeysBuf = new Array(newLen);
    }
    for (let i = 0; i < newLen; i++) {
      newKeysBuf[i] = keyFn(arr[i]);
    }
    const newKeys = newKeysBuf;

    if (passInFlight) releaseScratch();
    passInFlight = true;

    // Ensure row array is large enough
    if (newRows.length < newLen) {
      newRows = new Array(newLen);
    }

    workMap.clear();

    // --- Phase 1: Build or reuse nodes by key ---
    // Update key→index mapping so existing item/index getters read fresh data.
    keyIndexMap.clear();
    for (let i = 0; i < newLen; i++) {
      // Duplicate keys collapse to a single node reference, so two array
      // positions would share one DOM node — one row silently vanishes and
      // order can drift. Warn loudly in dev (mirrors bindChildNode).
      if (DEV && keyIndexMap.has(newKeys[i])) {
        devWarn(
          `each: duplicate key "${String(newKeys[i])}" at index ${i} (first seen at ${keyIndexMap.get(newKeys[i])}). ` +
            "Keys must be unique — duplicates cause rows to be dropped or mis-ordered.",
        );
      }
      keyIndexMap.set(newKeys[i], i);
    }

    pendingCount = 0;
    for (let i = 0; i < newLen; i++) {
      const key = newKeys[i];
      const existing = nodeMap.get(key);
      let row: Row<T>;
      if (existing !== undefined) {
        // Same key → keep the DOM range and the renderer's output; refresh the
        // row's reactive cells instead. Queued rather than written now so every
        // row updates in one batch once the DOM is in its final order.
        row = existing;
        pendingRows[pendingCount] = row;
        pendingItems[pendingCount] = arr[i];
        pendingIndices[pendingCount] = i;
        pendingCount++;
      } else {
        // New key → row-local cells seeded with the current item/index, then
        // ONE render pass. Reading these subscribes to the row, not to the
        // whole-array signal, so unrelated row mutations never disturb it.
        const [itemGetter, setItem] = signal<T>(arr[i]);
        const [indexGetter, setIndex] = signal<number>(i);
        const item = withPeek(itemGetter);
        const index = withPeek(indexGetter);
        // Dev: `render` gets getters that record a direct read, so a row that
        // goes stale when its key receives a new item can be reported.
        let reads: RowReads | null = null;
        let renderItem = item;
        let renderIndex = index;
        let outerRow: RowReads | null = null;
        // Handed to `render` in place of the row getters: each records the
        // first read made directly in the render body (untracked, while this
        // row's render is running). Reads from bindings and effects the row
        // creates run in their own tracking scope and are not recorded.
        //
        // Set up inside a `devWarnLazy` builder that returns "" (no warning):
        // a production build drops the builder, and this bookkeeping with it.
        devWarnLazy(() => {
          const rowReads: RowReads = { item: null, index: null };
          const recording = <V>(get: Accessor<V> & { peek(): V }, slot: keyof RowReads) => {
            const read = (() => {
              if (renderingRow === rowReads && rowReads[slot] === null && isTrackingSuspended()) {
                rowReads[slot] = new Error();
              }
              return get();
            }) as Accessor<V> & { peek(): V };
            read.peek = get.peek;
            (read as unknown as Record<string, unknown>).__signal = (
              get as unknown as Record<string, unknown>
            ).__signal;
            return read;
          };
          reads = rowReads;
          renderItem = recording(item, "item");
          renderIndex = recording(index, "index");
          return "";
        });
        let node: Node;
        try {
          // The renderer runs UNTRACKED. A row created by a later update runs
          // inside this list's reactive update, so a signal read directly in the
          // render body would otherwise subscribe the WHOLE list and re-run
          // reconciliation on every write to it. Rows created by the deferred
          // first pass ran outside any subscriber, so this also makes both
          // paths behave the same. Reactivity inside a row belongs to the
          // bindings and effects it creates, which track in their own scopes.
          suspendTracking();
          // `reads` is null in production, where nothing reads this.
          outerRow = renderingRow;
          renderingRow = reads;
          try {
            // A transaction: a render that throws after allocating (a reactive
            // element, a cleanup) releases what it registered; only the inert
            // placeholder below takes its place. Resolving the result is part of
            // it: a function-valued `NodeChild` is called right here, in the
            // row's keyed scope, and may allocate and throw too.
            //
            // Rendered as the row (see `renderAsRow`): what its render ties to
            // its lifecycle (`owned()`, `lifecycleScope()`) is released with
            // the row's node, whichever path disposes it.
            node = renderAsRow(
              () =>
                inScope(keyedScope(scope, key), () =>
                  withDisposerRollback(() => resolveNodeChild(render(renderItem, renderIndex))),
                ),
              registerDisposer,
            );
          } finally {
            resumeTracking();
            renderingRow = outerRow;
          }
        } catch (err) {
          // The row is replaced by an inert placeholder so reconciliation can
          // continue; the failure itself goes through the CENTRAL pipeline.
          //
          // It previously dispatched the boundary event directly, which meant a
          // render failure in production with no ErrorBoundary mounted was
          // silent — exactly the second, parallel error system ../errors.ts
          // exists to remove.
          const key = newKeys[i];
          node = document.createComment(`each:error:${i}`);
          // Deferred by one microtask because the placeholder is not linked to
          // its parent yet, and boundary lookup walks the parentNode chain.
          // `reportError` retargets a Comment to its nearest Element ancestor,
          // so the anchor's parent no longer has to be resolved here.
          queueMicrotask(() => {
            reportError(err, {
              phase: "render",
              name: `each row (key="${String(key)}")`,
              node: anchor.parentNode ? anchor : undefined,
            });
          });
        }
        // The render disposed this list (an enclosing directive or KeepAlive
        // released it): its teardown has run, so nothing of this pass is
        // committed, and the row it returned — which no map holds yet — is
        // released here.
        if (rangeDisposed) return dispose(node);
        row = { node, starts: rowStarts(node), item, setItem, index, setIndex, reads };
        if (row.starts !== null) for (const start of row.starts) freshStarts.push(start);
      }
      workMap.set(key, row);
      newRows[i] = row;
    }

    // --- Phase 2: Remove old rows not present in new keys ---
    for (const [key, row] of nodeMap) {
      if (!workMap.has(key)) releaseRow(row);
    }

    // --- Phase 3: LIS-based reordering ---
    if (newLen === 0) {
      oldLen = 0;
      const tmp = nodeMap;
      nodeMap = workMap;
      workMap = tmp;
      // Outside a pass the scratch map holds nothing: what it held were the
      // previous pass's rows, some already released — a teardown must never
      // reach them (it disposes `workMap` as the rows a pass in progress built).
      workMap.clear();
      initialized = true;
      // No rows remain, so there is nothing queued — but keep the buffer clean
      // rather than leaving a stale count for the next pass.
      pendingCount = 0;
      passInFlight = false;
      return;
    }

    // Build old key → index map (reuse closure-scoped map)
    oldKeyIndex.clear();
    for (let i = 0; i < oldLen; i++) {
      oldKeyIndex.set(oldKeys[i], i);
    }

    // Collect old positions of reused nodes for LIS computation.
    // Reuse closure-scoped buffers — grow if needed, track count.
    if (reusedNewBuf.length < newLen) {
      reusedNewBuf = new Array(newLen);
      reusedOldBuf = new Array(newLen);
    }
    let reusedCount = 0;
    for (let i = 0; i < newLen; i++) {
      const oldIdx = oldKeyIndex.get(newKeys[i]);
      if (oldIdx !== undefined) {
        reusedNewBuf[reusedCount] = i;
        reusedOldBuf[reusedCount] = oldIdx;
        reusedCount++;
      }
    }

    // Compute LIS over old positions (pass count to avoid sub-array)
    const lisIndices = longestIncreasingSubsequence(reusedOldBuf, reusedCount);

    // Reuse stable-index buffer — grow if needed, zero only the portion we use
    if (isStableBuf.length < newLen) {
      isStableBuf = new Uint8Array(newLen);
    } else {
      isStableBuf.fill(0, 0, newLen);
    }
    for (let i = 0; i < lisIndices.length; i++) {
      isStableBuf[reusedNewBuf[lisIndices[i]]] = 1;
    }

    // --- Phase 4: Position nodes in the DOM ---
    // Walk in reverse. Use sentinel `end` as boundary reference.
    // Skip no-op insertBefore when node is already in position.
    let nextRef: Node | null = end;

    for (let i = newLen - 1; i >= 0; i--) {
      const row = newRows[i] as Row<T>;
      // The committed row map owns live rows from here on.
      newRows[i] = undefined;

      if (row.starts !== null) {
        // The whole row moves, so read what it occupies before moving any of it.
        if (!isStableBuf[i]) {
          const nodes = liveRange(row.starts);
          const inPlace = nodes[nodes.length - 1].nextSibling === nextRef && nodes[0].parentNode === parent;
          // (`nodes[0] === nextRef`: a duplicate key, already placed.)
          if (!inPlace && nodes[0] !== nextRef) for (const n of nodes) parent.insertBefore(n, nextRef);
        }
        nextRef = row.starts[0];
        continue;
      }

      const node = row.node;
      if (isStableBuf[i]) {
        nextRef = node;
      } else {
        // Skip DOM operation if node is already in the correct position
        if (node.nextSibling !== nextRef) {
          parent.insertBefore(node, nextRef);
        }
        nextRef = node;
      }
    }

    // --- Phase 5: Update bookkeeping (double-buffer swap, no allocation) ---
    const nextOld = oldKeys === oldKeysBufA ? oldKeysBufB : oldKeysBufA;
    if (nextOld.length < newLen) nextOld.length = newLen;
    for (let i = 0; i < newLen; i++) nextOld[i] = newKeys[i];
    oldKeys = nextOld;
    oldLen = newLen;
    const tmp = nodeMap;
    nodeMap = workMap;
    workMap = tmp;
    workMap.clear();
    initialized = true;

    flushRowCells();
    passInFlight = false;

    // A nested renderer that was waiting to be attached renders now. Untracked:
    // what it reads is its own dependency, not this list's.
    if (freshStarts.length > 0) {
      const starts = freshStarts;
      freshStarts = [];
      untracked(() => resumePending(starts));
    }
  };

  /** Drop every row reference the scratch storage holds. */
  function releaseScratch(): void {
    newRows = [];
    freshStarts = [];
    pendingRows.length = 0;
    pendingItems.length = 0;
    pendingIndices.length = 0;
    pendingCount = 0;
  }

  /**
   * Publish the item/index each reused row must now report.
   *
   * Deferred to the end of reconciliation so row bindings re-run against the
   * final DOM order, and batched so N reused rows cost ONE drain instead of N.
   * Cells use signal equality, so a row whose item and position are both
   * unchanged writes nothing and re-runs nothing — the common case for a list
   * update that only touched a few rows.
   */
  function flushRowCells(): void {
    if (pendingCount === 0) return;
    const count = pendingCount;
    pendingCount = 0;
    batch(() => {
      for (let i = 0; i < count; i++) {
        const row = pendingRows[i];
        if (row.reads !== null) warnStaleRead(row, pendingItems[i], pendingIndices[i]);
        // Wrapped: a function item is a value, not an updater.
        const item = pendingItems[i];
        row.setItem(() => item);
        row.setIndex(pendingIndices[i]);
        // Drop the strong reference so a removed item is not retained by the
        // scratch buffer until the next reconciliation overwrites the slot.
        pendingRows[i] = undefined as unknown as Row<T>;
        pendingItems[i] = undefined as unknown as T;
      }
    });
  }

  /**
   * Dev only: warn when a row whose `render` read `item()` / `index()` directly
   * is about to receive a different item / position under the same key, the
   * moment that direct read goes stale. Once per render call site.
   */
  function warnStaleRead(row: Row<T>, nextItem: T, nextIndex: number): void {
    devWarnLazy(() => {
      const reads = row.reads as RowReads;
      let site: Error | null = null;
      let which = "";
      if (reads.item !== null && !Object.is(row.item.peek(), nextItem)) {
        site = reads.item;
        which = "item";
        reads.item = null;
      } else if (reads.index !== null && row.index.peek() !== nextIndex) {
        site = reads.index;
        which = "index";
        reads.index = null;
      }
      if (site === null) return "";
      // The first frame is the recording getter; the next one is whoever
      // called `item()`: the render function, or a helper it called.
      const frames = (site.stack ?? "").split("\n").filter((line) => /^\s*at\s|@/.test(line));
      const at = (frames[1] ?? frames[0] ?? "").trim().replace(/^at\s+/, "") || "unknown location";
      if (warnedReadSites.has(at)) return "";
      if (warnedReadSites.size < 100) warnedReadSites.add(at);
      return (
        `each(): the row for key "${String(keyFn(nextItem))}" read ${which}() directly while rendering, so it will ` +
        `not show the new value. Read it inside a binding (\`() => ${which}().x\`) or an effect, or include the ` +
        `changing field in the key. For an intentional one-time read, use ${which}.peek(). (render at ${at})`
      );
    });
  }

  // Track synchronously — dependencies are registered even if anchor
  // has no parent yet (getArray() runs before the parent check).
  // Capture teardown so disposing the anchor unsubscribes the effect.
  //
  // Structural: rows are owned by this binding, so a flush that removes a row
  // reconciles first and the removed row's bindings never re-run against the
  // list that no longer contains their item.
  // Owner-stamped with the anchor, like the directives: a failure on a later
  // run is located there (and reaches an enclosing ErrorBoundary), and a held
  // detached subtree containing the anchor (`holdSubtree`, a Suspense result
  // kept while its branch is paused) holds this binding with the rest of it,
  // keeping its pending work for the resume.
  const binding = structuralBinding(update, anchor);
  const untrack = binding.stop;

  /**
   * Tear down the whole logical range, not just the anchor.
   *
   * Rows and the `each:end` sentinel are *siblings* of the anchor, not its
   * children, so an ancestor `dispose()` walk never reaches them: unsubscribing
   * the effect alone would leave every row visible in the DOM and every row
   * binding alive. The anchor owns the range `(anchor, end]`, so its disposer
   * must dispose and remove each owned row plus the sentinel.
   *
   * Idempotent, and tolerant of rows a hostile parent already detached.
   */
  const disposeRange = () => {
    if (rangeDisposed) return;
    rangeDisposed = true;
    untrack();

    // The committed rows, and those a pass in progress already built (a
    // render that disposed this list): the new ones are only in `workMap`,
    // which is empty outside a pass.
    for (const map of [nodeMap, workMap]) {
      for (const row of map.values()) releaseRow(row);
    }

    if (end.parentNode) end.parentNode.removeChild(end);
    sentinelInserted = false;

    nodeMap.clear();
    workMap.clear();
    keyIndexMap.clear();
    oldKeyIndex.clear();
    oldLen = 0;
    // A teardown mid-reconciliation must not retain the rows of that pass.
    releaseScratch();
  };
  registerDisposer(anchor, disposeRange);
  // The rows are siblings ending at the `each:end` sentinel, so a directive
  // whose branch holds this anchor can treat the whole list as one unit.
  registerRange(anchor, () => (sentinelInserted ? end : null));

  // Fallback: if the anchor wasn't in the DOM during the initial track
  // (common when each() is called inside tagFactory nodes), schedule
  // a one-time retry so the initial items render before first paint.
  if (!initialized) {
    // Rows built by the deferred first render carry the owner scope `each()`
    // was created in (see `bindOwnerScope`). Not in a subtree that froze in
    // the meantime (a branch now playing its leave): the getter would read
    // state that branch no longer owns. A later write retries through the
    // scheduler, which holds frozen subscribers the same way.
    const frozen = captureFrozen();
    queueFirstRender(
      anchor,
      bindOwnerScope(() => {
        if (!initialized && !rangeDisposed && anchor.parentNode) binding.run(update);
      }),
      frozen,
    );
  }

  return anchor;
}

/**
 * The `each:end` comment closing the server-rendered range opened at `anchor`
 * (nested lists skipped), or null.
 */
function findServerEnd(anchor: Node): Comment | null {
  let depth = 0;
  for (let n = anchor.nextSibling; n; n = n.nextSibling) {
    if (n.nodeType !== 8) continue;
    const data = (n as Comment).data;
    if (data === "each:anchor") depth++;
    else if (data === "each:end") {
      if (depth === 0) return n as Comment;
      depth--;
    }
  }
  return null;
}
