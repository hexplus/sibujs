/**
 * IndexedDB key paths and key identity, as the IndexedDB specification defines
 * them, checked without `instanceof`.
 *
 * A valid key can come from another JavaScript realm (an iframe, a worker
 * message, a `vm` context): its `Date`, `ArrayBuffer`, `Blob` or `File` fails
 * `instanceof` against this realm's constructor, so a key IndexedDB accepts had
 * no identity and two edits to the same record never coalesced. The checks
 * below call a built-in accessor on the value instead, which throws unless the
 * value really is one, from whichever realm.
 *
 * @internal Not re-exported from any public entry.
 */

// ─── Key paths ───────────────────────────────────────────────────────────────

// ECMAScript IdentifierName (what IndexedDB requires of each dotted segment):
// an ID_Start code point, `$` or `_`, then ID_Continue code points, `$`, ZWNJ
// or ZWJ. Unicode identifiers such as `café` are valid.
//
// Intentional restriction: a segment holding a Unicode escape sequence (the
// six characters `\u0061`) is rejected, although the IdentifierName grammar
// derives it. IndexedDB evaluates a key path by using each segment verbatim as
// a property name, so such a segment would read a property literally named
// `\u0061`, never `a`: the grammar and the evaluation disagree. Chromium,
// Firefox and WebKit all throw a SyntaxError from `createObjectStore` for such
// a path, so accepting it here would only move that error later.
// tests-browser/idb-keypath.spec.ts checks, in all three engines, that this
// validator accepts exactly the key paths `createObjectStore` accepts.
const KEY_PATH_IDENTIFIER = /^[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*$/u;

function isValidKeyPathString(path: string): boolean {
  return path === "" || path.split(".").every((part) => KEY_PATH_IDENTIFIER.test(part));
}

/**
 * Reject a key path IndexedDB would reject, before any record is read with it:
 * `""`, an identifier, dotted identifiers, or a non-empty array of those (`""`
 * included, as the specification and engines allow).
 * An existing object store keeps the path it was created with, so a bad path
 * would otherwise never throw and every key lookup would silently miss.
 * @internal
 */
export function assertValidKeyPath(keyPath: string | string[]): void {
  const valid = Array.isArray(keyPath)
    ? keyPath.length > 0 && keyPath.every((p) => typeof p === "string" && isValidKeyPathString(p))
    : typeof keyPath === "string" && isValidKeyPathString(keyPath);
  if (!valid) {
    throw new SyntaxError(`[offlineStore] invalid keyPath ${JSON.stringify(keyPath)}`);
  }
}

// The type-specific properties IndexedDB reads on a Blob (`size`, `type`) and
// a File (`name`, `lastModified`). They are prototype accessors, never own
// properties, so the own-property rule alone missed them.
const TYPE_SPECIFIC: Readonly<Record<string, readonly [ctor: "Blob" | "File", prop: string]>> = {
  size: ["Blob", "size"],
  type: ["Blob", "type"],
  name: ["File", "name"],
  lastModified: ["File", "lastModified"],
};

const NOT_TYPE_SPECIFIC: unique symbol = Symbol("not type-specific");

/** The value of `identifier` when it is a Blob or File property of `value`. */
function typeSpecificProperty(value: object, identifier: string): unknown {
  if (!Object.hasOwn(TYPE_SPECIFIC, identifier)) return NOT_TYPE_SPECIFIC;
  const [ctor, prop] = TYPE_SPECIFIC[identifier];
  const builtin = (globalThis as Record<string, unknown>)[ctor];
  if (typeof builtin !== "function") return NOT_TYPE_SPECIFIC;
  const getter = Object.getOwnPropertyDescriptor(builtin.prototype, prop)?.get;
  if (!getter) return NOT_TYPE_SPECIFIC;
  try {
    // Throws a TypeError unless `value` is a Blob (or File) of any realm.
    return getter.call(value);
  } catch {
    return NOT_TYPE_SPECIFIC;
  }
}

/**
 * Evaluate a key path against a record the way IndexedDB does: `length` reads
 * a string's or array's length, `size` / `type` a Blob's and `name` /
 * `lastModified` a File's, and any other segment reads an own property. An
 * array key path yields an array of the resolved values. Returns `undefined`
 * when any segment is missing.
 * @internal
 */
export function resolveKeyPath(value: unknown, keyPath: string | string[]): unknown {
  if (Array.isArray(keyPath)) {
    const out: unknown[] = [];
    for (const path of keyPath) {
      const part = resolveKeyPath(value, path);
      if (part === undefined) return undefined;
      out.push(part);
    }
    return out;
  }
  if (keyPath === "") return value;
  let current = value;
  for (const identifier of keyPath.split(".")) {
    if ((typeof current === "string" || Array.isArray(current)) && identifier === "length") {
      current = current.length;
      continue;
    }
    if (current === null || typeof current !== "object") return undefined;
    const special = typeSpecificProperty(current, identifier);
    if (special !== NOT_TYPE_SPECIFIC) {
      current = special;
      continue;
    }
    if (!Object.hasOwn(current, identifier)) return undefined;
    current = (current as Record<string, unknown>)[identifier];
  }
  return current;
}

// ─── Key identity ────────────────────────────────────────────────────────────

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
