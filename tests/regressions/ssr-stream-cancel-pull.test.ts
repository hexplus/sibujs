import { afterEach, describe, expect, it } from "vitest";
import { div, p, section } from "../../src/core/rendering/html";
import { lazy, Suspense } from "../../src/core/rendering/lazy";
import { renderToReadableStream } from "../../src/platform/ssr";

// Cancelling a streamed render woke the renderer but not a `pull()` waiting for
// the next chunk: the channel's `take()` waited on a resolver `cancel()` never
// called, and did not check for cancellation. A reader that cancelled while a
// Suspense boundary was pending left that pull pending for good, holding the
// channel for as long as the stream was kept alive.

const Native = globalThis.ReadableStream;

afterEach(() => {
  globalThis.ReadableStream = Native;
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Records whether each `pull()` of the streams constructed from now on has
 * settled, by wrapping the underlying source handed to `ReadableStream`.
 */
function trackPulls(): { settled: boolean }[] {
  const pulls: { settled: boolean }[] = [];
  globalThis.ReadableStream = class extends Native<unknown> {
    constructor(source?: UnderlyingDefaultSource<unknown>, strategy?: QueuingStrategy<unknown>) {
      const pull = source?.pull;
      super(
        pull
          ? {
              ...source,
              pull(controller) {
                const entry = { settled: false };
                pulls.push(entry);
                const done = () => {
                  entry.settled = true;
                };
                const result = Promise.resolve(pull.call(source, controller));
                result.then(done, done);
                return result;
              },
            }
          : source,
        strategy,
      );
    }
  } as typeof ReadableStream;
  return pulls;
}

describe("cancelling a streamed render", () => {
  it("settles the pull waiting on a pending Suspense boundary", async () => {
    const slow = deferred<{ default: () => Element }>();
    const Lazy = lazy(() => slow.promise);
    const App = () =>
      section([p("shell"), Suspense({ nodes: () => div({ class: "lazy" }, [Lazy()]), fallback: () => p("loading") })]);
    const pulls = trackPulls();
    const reader = renderToReadableStream(App, { document: false, timeout: 60_000 }).getReader();

    const first = await reader.read();
    expect(first.done).toBe(false);
    // The stream refills its queue: a second pull now waits for the boundary.
    for (let i = 0; i < 50 && pulls.length < 2; i++) await delay(5);
    expect(pulls.length).toBeGreaterThanOrEqual(2);
    expect(pulls.at(-1)!.settled).toBe(false);

    await reader.cancel();
    for (let i = 0; i < 50 && !pulls.every((pull) => pull.settled); i++) await delay(5);
    expect(pulls.every((pull) => pull.settled)).toBe(true);

    slow.resolve({ default: () => p("late") });
  });

  it("ends a read pending on a boundary when the stream is cancelled", async () => {
    const slow = deferred<{ default: () => Element }>();
    const Lazy = lazy(() => slow.promise);
    const App = () => section([p("shell"), Suspense({ nodes: () => div([Lazy()]), fallback: () => p("loading") })]);
    const reader = renderToReadableStream(App, { document: false, timeout: 60_000 }).getReader();
    await reader.read();

    const pending = reader.read();
    await reader.cancel();
    await expect(pending).resolves.toEqual({ done: true, value: undefined });

    slow.resolve({ default: () => p("late") });
  });
});
