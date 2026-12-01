/**
 * offlineStore key-path validation agrees with real IndexedDB engines.
 *
 * `assertValidKeyPath` (src/data/idbKey.ts) decides which key paths
 * `offlineStore()` accepts. Each path below is given both to it and to the
 * engine's `createObjectStore`; the two verdicts must match in Chromium,
 * Firefox and WebKit. That covers the cases the IndexedDB specification leaves
 * to its ECMAScript references: Unicode identifiers (accepted), and segments
 * spelled with a Unicode escape sequence such as the six characters `\u0061`,
 * which the IdentifierName grammar derives but every engine refuses.
 *
 * Characters outside ASCII are built with `String.fromCharCode` so no tool on
 * the way can rewrite an escape in this file.
 */
import { expect, test } from "@playwright/test";
import { assertValidKeyPath } from "../src/data/idbKey";

const BACKSLASH = String.fromCharCode(92);
const ZWNJ = String.fromCharCode(0x200c);
const ZWJ = String.fromCharCode(0x200d);

const KEY_PATHS: Array<string | string[]> = [
  "",
  "a",
  "x1.y2",
  "$meta._id",
  `caf${String.fromCharCode(0xe9)}.id`,
  String.fromCharCode(0x30e6, 0x30fc, 0x30b6, 0x30fc) + "." + String.fromCharCode(0x756a, 0x53f7),
  `a${ZWNJ}b`,
  `a${ZWJ}b`,
  ["org", "user.id"],
  ["a", ""],
  [],
  ["a", "b-c"],
  "1a",
  "a-b",
  "a..b",
  ".a",
  "a.",
  "a b",
  "a.1",
  `${ZWNJ}a`,
  `${BACKSLASH}u0061`,
  `doc.${BACKSLASH}u0061`,
  `${BACKSLASH}u{61}`,
  `a${BACKSLASH}u0062`,
];

const frameworkAccepts = (keyPath: string | string[]): boolean => {
  try {
    assertValidKeyPath(keyPath);
    return true;
  } catch {
    return false;
  }
};

test("offlineStore accepts exactly the key paths the engine accepts", async ({ page }) => {
  await page.goto("/examples/islands-lazy.html");
  const engine = await page.evaluate(async (paths) => {
    const verdicts: boolean[] = [];
    for (const [i, keyPath] of paths.entries()) {
      verdicts.push(
        await new Promise<boolean>((resolve, reject) => {
          const request = indexedDB.open(`keypath-conformance-${i}-${Math.random()}`, 1);
          request.onupgradeneeded = () => {
            try {
              request.result.createObjectStore("items", { keyPath });
              resolve(true);
            } catch (err) {
              if ((err as DOMException).name === "SyntaxError") resolve(false);
              else reject(err);
            }
          };
          request.onerror = () => reject(request.error);
        }),
      );
    }
    return verdicts;
  }, KEY_PATHS);

  const rows = KEY_PATHS.map((keyPath, i) => ({ keyPath, engine: engine[i], framework: frameworkAccepts(keyPath) }));
  expect(rows.filter((r) => r.engine !== r.framework)).toEqual([]);
  // The cases this spec exists for, asserted outright.
  const verdict = (keyPath: string | string[]) => rows.find((r) => JSON.stringify(r.keyPath) === JSON.stringify(keyPath));
  expect(verdict(`${BACKSLASH}u0061`)?.engine).toBe(false);
  expect(verdict(KEY_PATHS[4])?.engine).toBe(true);
});
