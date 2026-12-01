import { signal } from "../core/signals/signal";
import { sanitizeUrl } from "../utils/sanitize";

/**
 * Validate an EventSource URL. Only `http://`, `https://`, and relative
 * paths are allowed — `javascript:`, `data:`, `blob:`, etc. are refused.
 * Returns `null` on failure.
 */
function validateSseUrl(raw: string): string | null {
  const safe = sanitizeUrl(raw);
  if (!safe) return null;
  return safe;
}

/**
 * stream provides reactive Server-Sent Events (SSE) integration.
 * Wraps the EventSource API with reactive state for data, event name, and connection status.
 *
 * Reconnection is the stream's own: any connection error closes the
 * EventSource, so the browser's built-in retry never runs. Without
 * `autoReconnect` (the default) the stream then stays `"closed"`. With it,
 * `status()` reads `"connecting"` while the stream waits and reconnects, with
 * exponential backoff from `reconnectBaseMs` up to `reconnectMaxMs`, for at
 * most `maxReconnects` attempts in a row (a successful connection resets the
 * count), after which it is `"closed"`.
 *
 * Named events: the server's `event: <name>` field dispatches an event of that
 * name, which never reaches `onmessage`. List the names to receive in
 * `events`; each one then updates `data()` and sets `event()` to its name,
 * exactly like an unnamed message (which sets `event()` to `"message"`).
 * Without `events` only unnamed messages are received. `"message"` is always
 * received and need not be listed; `"open"` and `"error"` are the
 * connection's own events and are ignored here.
 *
 * Security: the URL is passed through `sanitizeUrl()` — `javascript:`,
 * `data:`, `vbscript:`, and `blob:` URIs are refused and the stream
 * stays in `"closed"` state.
 */
export function stream(
  url: string,
  options?: {
    withCredentials?: boolean;
    autoReconnect?: boolean;
    maxReconnects?: number;
    reconnectBaseMs?: number;
    reconnectMaxMs?: number;
    /** Named SSE events (`event: <name>`) to receive besides unnamed messages. */
    events?: readonly string[];
  },
): {
  data: () => string | null;
  event: () => string | null;
  status: () => "connecting" | "open" | "closed";
  close: () => void;
  dispose: () => void;
} {
  const autoReconnect = options?.autoReconnect ?? false;
  const maxReconnects = options?.maxReconnects ?? 10;
  const baseMs = options?.reconnectBaseMs ?? 1000;
  const maxMs = options?.reconnectMaxMs ?? 30_000;
  // "message" is already wired through onmessage, and "open"/"error" carry the
  // connection's own events rather than server data.
  const namedEvents = (options?.events ?? []).filter(
    (name, i, all) => name !== "message" && name !== "open" && name !== "error" && all.indexOf(name) === i,
  );

  const [data, setData] = signal<string | null>(null);
  const [event, setEvent] = signal<string | null>(null);
  const [status, setStatus] = signal<"connecting" | "open" | "closed">("connecting");

  let source: EventSource | null = null;
  let disposed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let attempts = 0;
  // Bumped by close(): lets code that published a status notice that a
  // subscriber closed or disposed the stream during that publication.
  let closeGeneration = 0;
  // The listener registered for `namedEvents` on the live source, so detach()
  // can remove it. Only ever set for the current `source`.
  let namedListener: ((evt: Event) => void) | null = null;

  function connect(): void {
    if (disposed) return;
    // EventSource is absent under SSR and some edge runtimes — degrade to a
    // closed stream instead of throwing at construction.
    if (typeof EventSource === "undefined") {
      setStatus("closed");
      return;
    }

    const safeUrl = validateSseUrl(url);
    if (safeUrl === null) {
      setStatus("closed");
      return;
    }

    const generation = closeGeneration;
    setStatus("connecting");
    // A subscriber may have closed or disposed the stream while "connecting" was
    // published; acquiring a connection now would leak it.
    if (disposed || generation !== closeGeneration) return;
    const instance = new EventSource(safeUrl, {
      withCredentials: options?.withCredentials ?? false,
    });
    if (disposed || generation !== closeGeneration) {
      instance.close();
      return;
    }
    source = instance;
    // Every handler checks it still belongs to the live source: callbacks from a
    // closed, disposed or replaced EventSource used to reopen the status, publish
    // late data, or (onerror) act on the NEW source's state.
    const live = () => !disposed && source === instance;

    instance.onopen = () => {
      if (!live()) return;
      setStatus("open");
      attempts = 0; // successful connection resets backoff
    };

    instance.onmessage = (evt: MessageEvent) => {
      if (!live()) return;
      setData(evt.data);
      setEvent(evt.type);
    };

    if (namedEvents.length > 0) {
      const onNamed = (evt: Event) => {
        if (!live()) return;
        setData((evt as MessageEvent).data);
        setEvent(evt.type);
      };
      for (const name of namedEvents) instance.addEventListener(name, onNamed);
      namedListener = onNamed;
    }

    instance.onerror = () => {
      if (!live()) return;
      // Every error ends this EventSource, the recoverable kind included. On a
      // network error the browser keeps it CONNECTING and retries on its own;
      // that state used to be ignored, so `status()` stayed "open" through the
      // outage and the native retries ran regardless of `autoReconnect` and
      // `maxReconnects`. Reconnecting is this stream's decision alone.
      detach(instance);
      source = null;
      instance.close();
      const retry = autoReconnect && attempts < maxReconnects;
      const generation = closeGeneration;
      setStatus(retry ? "connecting" : "closed");
      // A subscriber that closed or disposed the stream during that publication
      // must not get a reconnect timer installed behind its back.
      if (!retry || disposed || generation !== closeGeneration) return;
      // Exponential backoff with jitter, capped at reconnectMaxMs.
      const delay = Math.min(maxMs, baseMs * 2 ** attempts);
      const jittered = delay * (0.5 + Math.random() * 0.5);
      attempts++;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, jittered);
    };
  }

  function detach(instance: EventSource): void {
    instance.onopen = null;
    instance.onmessage = null;
    instance.onerror = null;
    if (namedListener) {
      for (const name of namedEvents) instance.removeEventListener(name, namedListener);
      namedListener = null;
    }
  }

  function close(): void {
    closeGeneration++;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const instance = source;
    if (instance) {
      // Invalidate and detach before the native close, so nothing it (or a
      // queued event) delivers can reach this stream's state.
      source = null;
      detach(instance);
      instance.close();
    }
    // Always published: a close while connecting (or between reconnects) has no
    // source, yet the stream is closed.
    setStatus("closed");
  }

  function dispose(): void {
    disposed = true;
    close();
  }

  // Auto-connect on creation
  connect();

  return { data, event, status, close, dispose };
}
