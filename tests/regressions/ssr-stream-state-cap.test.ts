import { afterEach, describe, expect, it, vi } from "vitest";
import { p } from "../../src/core/rendering/html";
import { __resetQueryCache, query } from "../../src/data/query";
import { renderToReadableStream } from "../../src/platform/ssr";
import { __resetTransfer } from "../../src/utils/transfer";

// `renderToReadableStream` serialized the whole transfer state in one go and,
// when it exceeded `maxStateBytes`, left ALL of it out. The other async
// renderers drop the largest entries first and keep the rest; the streaming
// renderer now applies the same policy.

const delay = <T>(ms: number, value: T): Promise<T> => new Promise((r) => setTimeout(() => r(value), ms));

afterEach(() => {
  vi.restoreAllMocks();
  __resetQueryCache();
  __resetTransfer();
});

async function readAll(stream: ReadableStream<string>): Promise<string> {
  const reader = stream.getReader();
  let html = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return html;
    html += value;
  }
}

function transferred(html: string): Record<string, Record<string, unknown>> | null {
  const body = /<script[^>]*>window\.__SIBU_TRANSFER__=([\s\S]*?)<\/script>/.exec(html)?.[1];
  return body ? (new Function(`return ${body}`)() as Record<string, Record<string, unknown>>) : null;
}

describe("renderToReadableStream: transfer state over maxStateBytes", () => {
  it("drops the largest entries first and keeps the rest, naming them in development", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const html = await readAll(
      renderToReadableStream(
        () => {
          query("big", () => delay(1, "x".repeat(5000)));
          query("small", () => delay(1, "y"));
          return p("x");
        },
        { maxStateBytes: 1000 },
      ),
    );
    const state = transferred(html);
    expect(state?.q).toHaveProperty("small");
    expect(state?.q).not.toHaveProperty("big");
    expect(warn.mock.calls.some((c) => /left out: q:big.*Largest entries: q:big/.test(String(c[0])))).toBe(true);
  });

  it("keeps the whole state when it fits", async () => {
    const html = await readAll(
      renderToReadableStream(() => {
        query("a", () => delay(1, 1));
        query("b", () => delay(1, 2));
        return p("x");
      }),
    );
    const state = transferred(html);
    expect(state?.q).toHaveProperty("a");
    expect(state?.q).toHaveProperty("b");
  });
});
