/**
 * IndexedDB key identity, checked without `instanceof`.
 *
 * A valid key can come from another JavaScript realm (an iframe, a worker
 * message, a `vm` context): its `Date` or `ArrayBuffer` fails `instanceof`
 * against this realm's constructor, so a key IndexedDB accepts had no identity
 * and two edits to the same record never coalesced. The checks below test the
 * internal slots instead, which every realm's built-ins share.
 *
 * @internal Not re-exported from any public entry.
 */

const dateGetTime = Date.prototype.getTime;
const arrayBufferByteLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")?.get;

/** The time value of a `Date` from any realm, or `undefined` for anything else. */
function dateTime(value: object): number | undefined {
  try {
    // Throws a TypeError unless `value` has a Date's [[DateValue]] slot.
    return dateGetTime.call(value);
  } catch {
    return undefined;
  }
}

/** Whether `value` is an `ArrayBuffer` from any realm (a SharedArrayBuffer is not). */
function isArrayBuffer(value: object): value is ArrayBuffer {
  if (!arrayBufferByteLength) return false;
  try {
    // Throws a TypeError unless `value` is a non-shared ArrayBuffer.
    arrayBufferByteLength.call(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * A string that two keys share exactly when IndexedDB treats them as the same
 * key, so compound (array), date and binary keys compare by value rather than
 * by identity. Returns `undefined` for a value that is not a valid key.
 * @internal
 */
export function keyIdentity(key: unknown): string | undefined {
  if (typeof key === "number") return Number.isNaN(key) ? undefined : `n:${key}`;
  if (typeof key === "string") return `s:${key}`;
  if (key === null || typeof key !== "object") return undefined;
  // `Array.isArray` and `ArrayBuffer.isView` already answer across realms.
  if (Array.isArray(key)) {
    const parts: string[] = [];
    for (const item of key) {
      const id = keyIdentity(item);
      if (id === undefined) return undefined;
      parts.push(JSON.stringify(id));
    }
    return `a:[${parts.join(",")}]`;
  }
  const time = dateTime(key);
  if (time !== undefined) return Number.isNaN(time) ? undefined : `d:${time}`;
  if (isArrayBuffer(key)) return `b:${new Uint8Array(key).join(",")}`;
  if (ArrayBuffer.isView(key)) return `b:${new Uint8Array(key.buffer, key.byteOffset, key.byteLength).join(",")}`;
  return undefined;
}
