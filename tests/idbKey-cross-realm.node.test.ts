// @vitest-environment node
//
// Node environment: under jsdom, fake-indexeddb rejects binary keys of any
// realm, local ones included.

/**
 * offlineStore key identity recognizes valid IndexedDB keys created in another
 * JavaScript realm (an iframe, a `vm` context). `instanceof Date` and
 * `instanceof ArrayBuffer` fail for those, so two records with the same
 * foreign Date or binary key had no identity and their edits never coalesced.
 */

import "fake-indexeddb/auto";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keyIdentity } from "../src/data/idbKey";
import { offlineStore } from "../src/data/offlineStore";

/** Evaluate `code` in a fresh realm. */
const foreign = <T>(code: string): T => runInNewContext(code) as T;

describe("keyIdentity — keys from another realm", () => {
  it("the realm really is foreign", () => {
    expect(foreign<Date>("new Date(5)") instanceof Date).toBe(false);
    expect(foreign<ArrayBuffer>("new ArrayBuffer(2)") instanceof ArrayBuffer).toBe(false);
  });

  it("identifies a foreign Date by its time value", () => {
    expect(keyIdentity(foreign("new Date(1700000000000)"))).toBe(keyIdentity(new Date(1700000000000)));
    expect(keyIdentity(foreign("new Date(1)"))).not.toBe(keyIdentity(foreign("new Date(2)")));
    expect(keyIdentity(foreign("new Date(NaN)"))).toBeUndefined();
  });

  it("identifies a foreign ArrayBuffer and view by their bytes", () => {
    const local = keyIdentity(new Uint8Array([1, 2, 3]).buffer);
    expect(keyIdentity(foreign("new Uint8Array([1, 2, 3]).buffer"))).toBe(local);
    expect(keyIdentity(foreign("new Uint8Array([1, 2, 3])"))).toBe(local);
    expect(keyIdentity(foreign("new Uint8Array([0, 1, 2, 3, 4]).subarray(1, 4)"))).toBe(local);
    expect(keyIdentity(foreign("new Uint8Array([9]).buffer"))).not.toBe(local);
  });

  it("identifies compound keys holding foreign members", () => {
    expect(keyIdentity(foreign('["a", new Date(7)]'))).toBe(keyIdentity(["a", new Date(7)]));
  });

  it("does not take an object that only looks like a Date or a buffer for one", () => {
    expect(keyIdentity({ [Symbol.toStringTag]: "Date", getTime: () => 5 })).toBeUndefined();
    expect(keyIdentity({ [Symbol.toStringTag]: "ArrayBuffer", byteLength: 2 })).toBeUndefined();
    expect(keyIdentity(Object.create(Date.prototype))).toBeUndefined();
    if (typeof SharedArrayBuffer !== "undefined") expect(keyIdentity(new SharedArrayBuffer(2))).toBeUndefined();
  });
});

let dbn = 0;
const freshName = () => `cross-realm-keys-${dbn++}`;

describe("offlineStore — coalescing with foreign-realm keys", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  it("coalesces repeated edits to a record keyed by a foreign Date", async () => {
    const store = await offlineStore<{ id: Date; text: string }>({ name: freshName(), autoSync: false });
    await store.put({ id: foreign("new Date(1000)"), text: "one" });
    await store.put({ id: foreign("new Date(1000)"), text: "two" });
    await store.put({ id: foreign("new Date(2000)"), text: "other" });
    expect(store.pendingCount()).toBe(2);
    store.close();
  });

  // fake-indexeddb compares binary keys with `instanceof ArrayBuffer` itself,
  // so it rejects a foreign buffer that a browser accepts: this test uses
  // foreign-realm views over buffers it can store, and a bare foreign
  // ArrayBuffer is covered by the keyIdentity tests above.
  it("coalesces repeated edits to a record keyed by foreign-realm byte views", async () => {
    const view = (bytes: number[]): Uint8Array =>
      runInNewContext("new Uint8Array(buf)", { buf: new Uint8Array(bytes).buffer }) as Uint8Array;
    expect(view([1]) instanceof Uint8Array).toBe(false);
    const store = await offlineStore<{ id: Uint8Array; text: string }>({ name: freshName(), autoSync: false });
    await store.put({ id: view([1, 2]), text: "one" });
    await store.put({ id: view([1, 2]), text: "two" });
    await store.put({ id: view([3]), text: "other" });
    expect(store.pendingCount()).toBe(2);
    store.close();
  });
});
