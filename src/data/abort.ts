/**
 * Cancellation classification for the data layer.
 *
 * INTERNAL — not exported from the `sibujs/data` barrel. One definition so that
 * the same rejected value means the same thing to every primitive.
 *
 * Before this existed there were three different classifiers in the data layer:
 * `resource` and `mutation` accepted only `DOMException`, while `query` and
 * `infiniteQuery` accepted any object carrying `name === "AbortError"`. The same
 * cancelled fetcher was therefore silently ignored by one primitive and stored
 * as application error state by another.
 */

/**
 * Is this rejection a cancellation?
 *
 * Deliberately permissive about the CARRIER and strict about the SIGNAL:
 *
 *  - `DOMException`, a real `Error`, and a plain `{ name: "AbortError" }` all
 *    count. `DOMException` is not available in every runtime a user's fetcher
 *    might execute in, and userland fetchers commonly reject with a plain
 *    object — behaviour `query()` and `infiniteQuery()` already documented, so
 *    narrowing to `Error` here would have regressed a published contract.
 *  - Classification is by `name`, never by message. `new Error("AbortError")`
 *    has `name === "Error"` and stays an ordinary application error.
 */
export function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError";
}

/**
 * The cancellation error the runtime itself raises.
 *
 * Prefers `DOMException` so it is indistinguishable from what `fetch` produces
 * on abort, and falls back to a correctly-named `Error` in runtimes without it
 * (older Node, some workers/edge environments).
 */
export function createAbortError(message = "Aborted"): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException(message, "AbortError");
  }
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

/**
 * `request`, ended early with an AbortError when `signal` aborts first.
 *
 * A fetcher that ignores its signal keeps running after a cancellation, and
 * `withRetry` would hand back what it resolves with: the caller would commit a
 * cancelled request's value, and hold its request slot until the fetcher got
 * round to settling. Awaiting this instead ends the request at the abort,
 * through the same path as a fetcher that rejects with an AbortError, and
 * leaves the late value with nobody to read it. `request` is always handled,
 * so its late rejection is not reported as unhandled; the listener goes when
 * either side settles.
 */
export function untilAborted<T>(request: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    request.catch(() => {});
    return Promise.reject(createAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    request.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Run `onAbort` once when `signal` aborts, until the returned function removes
 * the listener; at once (and nothing to remove) when it already has. Links a
 * caller's extra signal to one request without `AbortSignal.any()`, and
 * without leaving a listener on a long-lived signal after the request ends.
 */
export function linkSignal(signal: AbortSignal, onAbort: () => void): () => void {
  if (signal.aborted) {
    onAbort();
    return () => {};
  }
  signal.addEventListener("abort", onAbort, { once: true });
  return () => signal.removeEventListener("abort", onAbort);
}
