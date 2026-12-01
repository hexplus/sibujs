/**
 * offlineStore resolves its keyPath with IndexedDB semantics everywhere it
 * reads a record's key: a dotted path reads a nested property and an array
 * path forms a compound key. Reading `item[keyPath]` literally made coalescing
 * and the conflict check miss pending local edits for such stores.
 */

import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { offlineStore, type SyncAdapter } from "../src/data/offlineStore";

interface Doc {
  user: { id: string };
  org: string;
  text: string;
}

let dbn = 0;
const freshName = () => `keypath-docs-${dbn++}`;

describe("offlineStore — keyPath semantics", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  it("coalesces repeated edits to a record keyed by a dotted path", async () => {
    const store = await offlineStore<Doc>({ name: freshName(), keyPath: "user.id", autoSync: false });

    await store.put({ user: { id: "u1" }, org: "a", text: "one" });
    await store.put({ user: { id: "u1" }, org: "a", text: "two" });
    await store.put({ user: { id: "u2" }, org: "a", text: "other" });

    expect(store.pendingCount()).toBe(2);
    store.close();
  });

  it("client-wins keeps a pending local edit keyed by a dotted path", async () => {
    const adapter: SyncAdapter<Doc> = {
      push: async () => ({ ok: false }),
      pull: async () => [{ user: { id: "u1" }, org: "a", text: "server" }],
    };
    const store = await offlineStore<Doc>({ name: freshName(), keyPath: "user.id", adapter, autoSync: false });

    await store.put({ user: { id: "u1" }, org: "a", text: "local" });
    await store.sync();

    expect(store.data()).toEqual([{ user: { id: "u1" }, org: "a", text: "local" }]);
    store.close();
  });

  it("compares compound keys by value", async () => {
    const seen: unknown[] = [];
    const adapter: SyncAdapter<Doc> = {
      push: async () => ({ ok: false }),
      pull: async () => [
        { user: { id: "u1" }, org: "a", text: "server-a" },
        { user: { id: "u1" }, org: "b", text: "server-b" },
      ],
      conflictStrategy: "manual",
      resolveConflict: ({ key, local }) => {
        seen.push(key);
        return local;
      },
    };
    const store = await offlineStore<Doc>({
      name: freshName(),
      keyPath: ["org", "user.id"],
      adapter,
      autoSync: false,
    });

    await store.put({ user: { id: "u1" }, org: "a", text: "one" });
    await store.put({ user: { id: "u1" }, org: "a", text: "two" });
    expect(store.pendingCount()).toBe(1);

    await store.sync();
    // Only ["a", "u1"] has a pending change; ["b", "u1"] passes through.
    expect(seen).toEqual([["a", "u1"]]);
    expect(await store.get(["a", "u1"])).toEqual({ user: { id: "u1" }, org: "a", text: "two" });
    expect(await store.get(["b", "u1"])).toEqual({ user: { id: "u1" }, org: "b", text: "server-b" });

    await store.remove(["a", "u1"]);
    expect(store.data()).toEqual([{ user: { id: "u1" }, org: "b", text: "server-b" }]);
    expect(store.pendingCount()).toBe(1);
    store.close();
  });

  it("rejects a key path IndexedDB would reject", async () => {
    await expect(offlineStore<Doc>({ name: freshName(), keyPath: "user..id" })).rejects.toThrow(SyntaxError);
    await expect(offlineStore<Doc>({ name: freshName(), keyPath: [] })).rejects.toThrow(SyntaxError);
    await expect(offlineStore<Doc>({ name: freshName(), keyPath: ["org", "user-id"] })).rejects.toThrow(SyntaxError);
    // `""` is a valid member of a compound key path (the specification and
    // Chromium, Firefox and WebKit all accept it).
  });
});
