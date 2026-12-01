// @vitest-environment node
//
// Node environment: native Blob and File, which fake-indexeddb can clone.

/**
 * offlineStore key paths follow the IndexedDB specification:
 *  - each dotted segment is an ECMAScript IdentifierName, Unicode included
 *    (`café.id`); an ASCII-only check rejected valid paths with a SyntaxError;
 *  - `size` / `type` read a Blob's and `name` / `lastModified` a File's
 *    properties, which are prototype accessors, not own properties, so the
 *    own-property rule alone resolved `attachment.name` to nothing;
 *  - the key path is a snapshot taken when the store opens, as IndexedDB's own
 *    is, so mutating the caller's array later cannot make local matching
 *    diverge from the database;
 *  - a segment holding an escape sequence (`\u0061`) is refused, as the
 *    database itself refuses it.
 */

import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertValidKeyPath, resolveKeyPath } from "../src/data/idbKey";
import { offlineStore, type SyncAdapter } from "../src/data/offlineStore";

describe("assertValidKeyPath — IdentifierName segments", () => {
  it.each(["id", "café.id", "ユーザー.番号", "données.clé", "$meta._id", "a\u200Cb", "a\u200Db", "x1.y2"])(
    "accepts %j",
    (path) => {
      expect(() => assertValidKeyPath(path)).not.toThrow();
      expect(() => assertValidKeyPath([path, "id"])).not.toThrow();
      expect(() => assertValidKeyPath([path, ""])).not.toThrow();
    },
  );

  it("rejects an empty array and a non-string member", () => {
    expect(() => assertValidKeyPath([])).toThrow(SyntaxError);
    expect(() => assertValidKeyPath(["a", 1 as never])).toThrow(SyntaxError);
  });

  it.each(["1a", "a-b", "a..b", ".a", "a.", "a b", "\u200Ca", String.raw`\u0061`, "a.1"])("rejects %j", (path) => {
    expect(() => assertValidKeyPath(path)).toThrow(SyntaxError);
  });
});

describe("resolveKeyPath — Blob and File properties", () => {
  const file = new File(["hello"], "notes.txt", { type: "text/plain", lastModified: 1700000000000 });

  it("reads a File's name and lastModified, and a Blob's size and type", () => {
    const record = { attachment: file };
    expect(resolveKeyPath(record, "attachment.name")).toBe("notes.txt");
    expect(resolveKeyPath(record, "attachment.lastModified")).toBe(1700000000000);
    expect(resolveKeyPath(record, "attachment.size")).toBe(5);
    expect(resolveKeyPath(record, "attachment.type")).toBe("text/plain");
    expect(resolveKeyPath({ blob: new Blob(["abc"], { type: "x/y" }) }, ["blob.type", "blob.size"])).toEqual([
      "x/y",
      3,
    ]);
  });

  it("does not read File-only properties on a Blob, nor other accessors", () => {
    const blob = new Blob(["abc"]);
    expect(resolveKeyPath({ blob }, "blob.name")).toBeUndefined();
    expect(resolveKeyPath({ blob }, "blob.lastModified")).toBeUndefined();
    expect(resolveKeyPath({ file }, "file.stream")).toBeUndefined();
  });

  it("keeps the own-property rule for look-alike objects", () => {
    expect(resolveKeyPath({ a: { name: "own" } }, "a.name")).toBe("own");
    expect(resolveKeyPath({ a: Object.create({ name: "inherited" }) }, "a.name")).toBeUndefined();
  });
});

let dbn = 0;
const freshName = () => `keypath-spec-${dbn++}`;

/** Whether this runtime's structured clone keeps a File a File. */
function fileSurvivesClone(): boolean {
  try {
    return structuredClone(new File([""], "probe.txt")) instanceof File;
  } catch {
    return false;
  }
}

describe("offlineStore — spec key paths", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  it("opens with a Unicode key path and coalesces edits through it", async () => {
    type Doc = { café: { id: string }; text: string };
    const store = await offlineStore<Doc>({ name: freshName(), keyPath: "café.id", autoSync: false });
    await store.put({ café: { id: "c1" }, text: "one" });
    await store.put({ café: { id: "c1" }, text: "two" });
    await store.put({ café: { id: "c2" }, text: "other" });
    expect(store.pendingCount()).toBe(2);
    store.close();
  });

  it("coalesces edits keyed by a Blob's type", async () => {
    type Doc = { attachment: Blob; text: string };
    const store = await offlineStore<Doc>({ name: freshName(), keyPath: "attachment.type", autoSync: false });
    await store.put({ attachment: new Blob(["v1"], { type: "text/plain" }), text: "one" });
    await store.put({ attachment: new Blob(["v2"], { type: "text/plain" }), text: "two" });
    await store.put({ attachment: new Blob(["x"], { type: "image/png" }), text: "other" });
    expect(store.pendingCount()).toBe(2);
    store.close();
  });

  // fake-indexeddb reads the key from a structured clone of the record, and
  // Node before 24 clones a File into a plain Blob, dropping `name`, so the
  // database itself cannot find the key there. Browsers keep the File; the
  // resolveKeyPath tests above cover `name` / `lastModified` on every Node.
  it.runIf(fileSurvivesClone())("coalesces edits keyed by a File's name", async () => {
    type Doc = { attachment: File; text: string };
    const store = await offlineStore<Doc>({ name: freshName(), keyPath: "attachment.name", autoSync: false });
    await store.put({ attachment: new File(["v1"], "a.txt"), text: "one" });
    await store.put({ attachment: new File(["v2"], "a.txt"), text: "two" });
    await store.put({ attachment: new File(["x"], "b.txt"), text: "other" });
    expect(store.pendingCount()).toBe(2);
    store.close();
  });
});

describe("key path snapshot", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  type Doc = { org: string; user: { id: string }; text: string };

  it("keeps coalescing by the opened key path after the caller mutates its array", async () => {
    const keyPath = ["org", "user.id"];
    const store = await offlineStore<Doc>({ name: freshName(), keyPath, autoSync: false });
    keyPath[1] = "text";
    keyPath.push("extra");
    await store.put({ org: "a", user: { id: "u1" }, text: "one" });
    await store.put({ org: "a", user: { id: "u1" }, text: "two" });
    expect(store.pendingCount()).toBe(1);
    store.close();
  });

  it("still sees a pending local edit during a pull after the caller mutates its array", async () => {
    const adapter: SyncAdapter<Doc> = {
      push: async () => ({ ok: false }),
      pull: async () => [{ org: "a", user: { id: "u1" }, text: "server" }],
    };
    const keyPath = ["org", "user.id"];
    const store = await offlineStore<Doc>({ name: freshName(), keyPath, adapter, autoSync: false });
    keyPath.splice(0, keyPath.length, "text");
    await store.put({ org: "a", user: { id: "u1" }, text: "local" });
    await store.sync();
    expect(store.data()).toEqual([{ org: "a", user: { id: "u1" }, text: "local" }]);
    store.close();
  });
});

describe("escaped identifier segments", () => {
  const escaped = String.raw`\u0061`;

  it("is refused by offlineStore", async () => {
    expect(() => assertValidKeyPath(escaped)).toThrow(SyntaxError);
    expect(() => assertValidKeyPath(`doc.${escaped}`)).toThrow(SyntaxError);
    await expect(offlineStore({ name: freshName(), keyPath: escaped })).rejects.toThrow(SyntaxError);
  });

  it("is refused by the database too", async () => {
    const created = await new Promise<string>((resolve) => {
      const request = indexedDB.open(freshName(), 1);
      request.onupgradeneeded = () => {
        try {
          request.result.createObjectStore("items", { keyPath: escaped });
          resolve("created");
        } catch (err) {
          resolve((err as DOMException).name);
        }
      };
    });
    expect(created).toBe("SyntaxError");
  });
});
