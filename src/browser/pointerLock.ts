import { signal } from "../core/signals/signal";

/**
 * pointerLock wraps the Pointer Lock API as a reactive controller.
 * Exposes a `locked` signal plus `request(el)` / `exit()` actions.
 *
 * Pointer lock hides the cursor and delivers unbounded relative-motion
 * mouse events — essential for FPS games, 3D viewers, sketching apps.
 *
 * @example
 * ```ts
 * const pl = pointerLock();
 * canvas.addEventListener("click", () => pl.request(canvas));
 * window.addEventListener("mousemove", (e) => {
 *   if (pl.locked()) turnCamera(e.movementX, e.movementY);
 * });
 * ```
 */
export function pointerLock(): {
  locked: () => boolean;
  /**
   * Request pointer lock on `element`. Resolves once the browser grants it and
   * rejects with the browser's own error (e.g. missing user activation), so the
   * failure can be caught and shown. Resolves without doing anything when the
   * element has no Pointer Lock support (e.g. iOS Safari) or during SSR, so a
   * fire-and-forget `onclick: () => lock.request(el)` never raises an unhandled
   * rejection there; check `locked()` to see whether the lock took effect.
   */
  request: (element: Element) => Promise<void>;
  exit: () => void;
  dispose: () => void;
} {
  const [locked, setLocked] = signal(false);

  if (typeof document === "undefined") {
    return {
      locked,
      request: () => Promise.resolve(),
      exit: () => {},
      dispose: () => {},
    };
  }

  // The lock belongs to the requested element's own document: for an element in
  // an iframe, that document fires `pointerlockchange` and reports the locked
  // element, while the outer one reports none. Reading only the global document
  // kept `locked()` false after a granted request and sent `exit()` to the wrong
  // document. Every document a request was made in is listened to, until
  // `dispose()`.
  const documents = new Set<Document>();
  /** The document that holds the lock now, among those listened to. */
  const lockHolder = (): Document | null => {
    for (const doc of documents) if (doc.pointerLockElement) return doc;
    return null;
  };
  // Read across every document: a lock moving from one document to another
  // fires in both, in no set order.
  const handler = () => {
    setLocked(lockHolder() !== null);
  };
  const listen = (doc: Document): void => {
    if (documents.has(doc)) return;
    documents.add(doc);
    doc.addEventListener("pointerlockchange", handler);
  };
  listen(document);
  // The document of the latest request: where `exit()` goes while no listened
  // document reports a lock (a request still pending, say).
  let lastDocument: Document = document;

  function request(element: Element): Promise<void> {
    if (typeof element.requestPointerLock !== "function") {
      return Promise.resolve();
    }
    const doc = element.ownerDocument ?? document;
    listen(doc);
    lastDocument = doc;
    // Modern browsers return a promise that rejects on refusal; discarding it
    // turned permission failures into unhandled rejections nobody could catch.
    // Older implementations return undefined, and some throw synchronously —
    // both are normalized into this one promise.
    try {
      const result = (element.requestPointerLock as () => unknown)();
      return Promise.resolve(result).then(() => undefined);
    } catch (err) {
      return Promise.reject(err);
    }
  }

  function exit() {
    const doc = lockHolder() ?? lastDocument;
    if (typeof doc.exitPointerLock === "function") {
      doc.exitPointerLock();
    }
  }

  function dispose() {
    for (const doc of documents) doc.removeEventListener("pointerlockchange", handler);
    documents.clear();
  }

  return { locked, request, exit, dispose };
}
