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
   * failure can be caught and shown. A browser with only the older event-based
   * API is answered by its `pointerlockchange` (granted) or `pointerlockerror`
   * (refused, rejecting with a generic error). Resolves without doing anything when the
   * element has no Pointer Lock support (e.g. iOS Safari) or during SSR, so a
   * fire-and-forget `onclick: () => lock.request(el)` never raises an unhandled
   * rejection there; check `locked()` to see whether the lock took effect.
   *
   * `dispose()` settles a request still waiting for its event-based answer by
   * resolving it, like an unsupported element (`locked()` stays false), so a
   * fire-and-forget request never becomes an unhandled rejection at teardown;
   * the browser's late answer is ignored. A request made after `dispose()`
   * resolves without doing anything.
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
  let disposed = false;
  // Event-based requests still waiting for the browser's answer, each with the
  // function that removes its listeners and rejects it, for `dispose()`.
  const pending = new Set<() => void>();

  function request(element: Element): Promise<void> {
    if (disposed || typeof element.requestPointerLock !== "function") {
      return Promise.resolve();
    }
    const doc = element.ownerDocument ?? document;
    listen(doc);
    lastDocument = doc;
    // Modern browsers return a promise that rejects on refusal; discarding it
    // turned permission failures into unhandled rejections nobody could catch.
    // Older implementations return undefined and report the outcome later, as
    // `pointerlockchange` (granted) or `pointerlockerror` (refused) on the
    // element's document; some throw synchronously. All three settle this one
    // promise. Resolving an undefined return at once announced a lock the
    // browser could still refuse.
    let resolveOutcome: () => void = () => {};
    let rejectOutcome: (err: Error) => void = () => {};
    const outcome = new Promise<void>((resolve, reject) => {
      resolveOutcome = resolve;
      rejectOutcome = reject;
    });
    const stopListening = (): void => {
      doc.removeEventListener("pointerlockchange", onChange);
      doc.removeEventListener("pointerlockerror", onError);
      pending.delete(abort);
    };
    // Settles the request once on `dispose()`; a later browser event finds no
    // listener and the promise already settled. Resolved, not rejected: the
    // documented `onclick: () => lock.request(el)` never handles a rejection.
    const abort = (): void => {
      stopListening();
      resolveOutcome();
    };
    // Another element's lock changing is not this request's answer.
    const onChange = (): void => {
      if (doc.pointerLockElement !== element) return;
      stopListening();
      resolveOutcome();
    };
    const onError = (): void => {
      stopListening();
      rejectOutcome(new Error("[pointerLock] the browser refused the pointer lock request"));
    };
    // Listening before the call: an implementation may answer synchronously.
    doc.addEventListener("pointerlockchange", onChange);
    doc.addEventListener("pointerlockerror", onError);
    pending.add(abort);
    let result: unknown;
    try {
      result = (element.requestPointerLock as () => unknown)();
    } catch (err) {
      stopListening();
      return Promise.reject(err);
    }
    if (result !== null && typeof result === "object" && typeof (result as PromiseLike<unknown>).then === "function") {
      // The promise is the answer; the events are not needed.
      stopListening();
      return Promise.resolve(result as PromiseLike<unknown>).then(() => undefined);
    }
    if (doc.pointerLockElement === element) onChange();
    return outcome;
  }

  function exit() {
    const doc = lockHolder() ?? lastDocument;
    if (typeof doc.exitPointerLock === "function") {
      doc.exitPointerLock();
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const doc of documents) doc.removeEventListener("pointerlockchange", handler);
    documents.clear();
    for (const abort of [...pending]) abort();
  }

  return { locked, request, exit, dispose };
}
