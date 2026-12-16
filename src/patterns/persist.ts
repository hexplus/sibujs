import { effect } from "../core/signals/effect";
import { signal } from "../core/signals/signal";
import { untracked } from "../reactivity/track";
import { isUnsafeKey } from "../utils/guards";

/**
 * Creates a reactive state that automatically persists to localStorage
 * or sessionStorage. Restores persisted value on initialization.
 *
 * @param key Storage key
 * @param initial Default value when no persisted value exists
 * @param options Storage options
 * @returns The same `[getter, setter]` tuple as `signal()`. The setter also
 *   carries a non-enumerable `dispose()` method — call `setter.dispose()` on
 *   unmount to stop persisting and remove the cross-tab `storage` listener;
 *   otherwise both live for the page's lifetime.
 *
 * @example
 * ```ts
 * const [theme, setTheme] = persisted("theme", "light");
 * setTheme("dark"); // Automatically saved to localStorage
 * // On page reload, theme() returns "dark"
 * ```
 */
export interface PersistOptions<T = unknown> {
  /** Use sessionStorage instead of localStorage */
  session?: boolean;
  /** Custom serializer (defaults to JSON.stringify) */
  serialize?: (value: unknown) => string;
  /** Custom deserializer (defaults to JSON.parse) */
  deserialize?: (raw: string) => unknown;
  /** Optional type guard to validate deserialized data. Falls back to initial on failure. */
  validate?: (value: unknown) => value is T;
  /**
   * Sync the signal across browser tabs via the `storage` event.
   * Only applies when using localStorage (not sessionStorage — session storage
   * is already isolated per tab). Default: `true` for localStorage.
   */
  syncTabs?: boolean;
  /**
   * Encrypt the serialized value before writing to storage.
   * Paired with `decrypt` for reading. Use for sensitive data.
   *
   * **Security requirement:** use an authenticated encryption algorithm
   * such as AES-GCM via the Web Crypto API. Do NOT:
   *
   *  - use `btoa()` / `atob()` — Base64 is encoding, not encryption
   *  - use XOR with a static key — trivially reversible
   *  - roll your own cipher — nearly always broken
   *
   * **Sync only:** because `persisted()` exposes synchronous getters and
   * setters, both `encrypt` and `decrypt` must be SYNCHRONOUS. Async
   * crypto (e.g. `crypto.subtle.encrypt`) is NOT supported here — derive
   * keys ahead of time and use a sync wrapper, or pre/post-process the
   * value yourself before/after `setValue`.
   *
   * @example
   * ```ts
   * // Pre-derived key + sync wrapper
   * persisted("token", "", {
   *   encrypt: (v) => syncAesGcmEncrypt(v, derivedKey),
   *   decrypt: (v) => syncAesGcmDecrypt(v, derivedKey),
   * });
   * ```
   */
  encrypt?: (value: string) => string;
  /** Decrypt the stored value before deserialization. Required if `encrypt` is set.
   *  Must be synchronous — see `encrypt` docs. */
  decrypt?: (value: string) => string;
  /**
   * Write `initial` to storage when nothing is stored yet. Default: `true`
   * (the value is written as soon as `persisted()` is created).
   *
   * `false` writes nothing until the first call of the setter, even one that
   * sets the value it already has: until then the key stays absent, so
   * "follow the OS theme until the user chooses" can be told apart from "the
   * user chose". A value already in storage is restored and kept in sync as
   * usual; one that cannot be read or fails `validate` counts as nothing
   * stored (it is left as it is until the first set).
   *
   * ```ts
   * const [theme, setTheme] = persisted<"light" | "dark" | "system">("theme", "system", {
   *   persistInitial: false,
   * });
   * // storage has no "theme" key until setTheme(...) runs
   * ```
   */
  persistInitial?: boolean;
}

/** Setter returned by {@link persisted}: writes like a `signal()` setter, released with `dispose()`. */
export type PersistedSetter<T> = ((next: T | ((prev: T) => T)) => void) & {
  /** Stop persisting changes and remove the cross-tab `storage` listener. */
  dispose(): void;
};

/**
 * A signal mirrored into persistent storage, rehydrated on creation.
 *
 * @param key Storage key.
 * @param initial Value used when storage holds nothing (or holds junk).
 * @param options Storage backend, serializer and version/migration settings.
 * @returns A `[accessor, setter]` pair with the same shape as `signal`; the
 *   setter carries `dispose()`.
 */
export function persisted<T>(key: string, initial: T, options: PersistOptions<T> = {}): [() => T, PersistedSetter<T>] {
  // Resolve storage defensively: under SSR the globals don't exist
  // (ReferenceError), and even in the browser access can throw in sandboxed /
  // privacy contexts. When unavailable, persisted() degrades to a plain signal.
  const storage: Storage | null = (() => {
    try {
      if (options.session) return typeof sessionStorage !== "undefined" ? sessionStorage : null;
      return typeof localStorage !== "undefined" ? localStorage : null;
    } catch {
      return null;
    }
  })();
  const serialize = options.serialize || JSON.stringify;
  // Reject __proto__ / constructor / prototype keys at parse time to block
  // prototype pollution from a tampered storage entry (CWE-1321).
  const safeReviver = (k: string, v: unknown): unknown => (isUnsafeKey(k) ? undefined : v);
  const deserialize = options.deserialize || ((raw: string) => JSON.parse(raw, safeReviver));
  const encrypt = options.encrypt;
  const decrypt = options.decrypt;
  // Cross-tab sync defaults to on for localStorage, always off for sessionStorage
  const syncTabs = options.session ? false : (options.syncTabs ?? true);

  // Try to restore persisted value
  let restored = initial;
  // Whether changes are written: from the start, unless `persistInitial: false`
  // and nothing is stored yet; then from the first call of the setter.
  let writing = options.persistInitial !== false;
  try {
    let raw = storage ? storage.getItem(key) : null;
    if (raw !== null) {
      if (decrypt) raw = decrypt(raw);
      const parsed = deserialize(raw);
      // If a validate guard is provided, only accept data that passes it.
      // Only an accepted value counts as stored: a corrupt or rejected one
      // falls back to `initial`, which `persistInitial: false` must not write.
      if (!options.validate || options.validate(parsed)) {
        restored = parsed as T;
        writing = true;
      }
    }
  } catch {
    // If parsing or decryption fails, use initial
  }

  const [value, setValue] = signal<T>(restored);

  // The value a storage event is applying, so it does not bounce back through
  // the persisting effect below. Only in its first run after that: what a reader
  // writes in response is persisted like any other write.
  let fromStorage: { value: T } | null = null;

  function write(current: T): void {
    try {
      let serialized = serialize(current);
      if (encrypt) serialized = encrypt(serialized);
      storage?.setItem(key, serialized);
    } catch {
      // Storage full or unavailable
    }
  }

  // Persist on every change
  const stopPersistEffect = effect(() => {
    const current = value();
    const applied = fromStorage;
    fromStorage = null;
    if (!writing || (applied !== null && Object.is(applied.value, current))) return;
    write(current);
  });

  function applyFromStorage(next: T): void {
    fromStorage = { value: next };
    try {
      setValue(() => next);
    } finally {
      fromStorage = null;
    }
  }

  // Cross-tab synchronization via the `storage` event.
  // Only localStorage fires this event in other tabs. The listener is
  // cleaned up by the returned `dispose` function on the handle — callers
  // that never dispose should be aware that the listener lives for the
  // lifetime of the page.
  let storageListener: ((e: StorageEvent) => void) | null = null;
  if (syncTabs && storage && typeof window !== "undefined") {
    storageListener = (e: StorageEvent) => {
      if (e.storageArea !== storage || e.key !== key) return;
      if (e.newValue === null) {
        applyFromStorage(initial);
        return;
      }
      try {
        let raw = e.newValue;
        if (decrypt) raw = decrypt(raw);
        const parsed = deserialize(raw);
        if (options.validate && !options.validate(parsed)) return;
        applyFromStorage(parsed as T);
      } catch {
        // Ignore malformed updates from other tabs
      }
    };
    window.addEventListener("storage", storageListener);
  }

  // `persistInitial: false` with nothing stored: the first set writes, even
  // one that leaves the value unchanged (the signal then notifies nobody).
  let disposed = false;
  const setter: typeof setValue = writing
    ? setValue
    : (next) => {
        setValue(next);
        if (writing || disposed) return;
        writing = true;
        write(untracked(value));
      };

  // Attach a dispose hook to the returned tuple so callers that want to
  // clean up the storage listener (e.g. during component unmount) can do
  // so. Exposed as a non-enumerable property on the setter to keep the
  // tuple's public shape identical to `signal()`'s return type.
  const dispose = () => {
    disposed = true;
    stopPersistEffect();
    if (storageListener && typeof window !== "undefined") {
      window.removeEventListener("storage", storageListener);
      storageListener = null;
    }
  };
  Object.defineProperty(setter, "dispose", {
    value: dispose,
    enumerable: false,
    writable: false,
    configurable: false,
  });

  return [value, setter as PersistedSetter<T>];
}
