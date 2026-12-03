// Review 5.0.1, F11: a render that throws releases what it bound before throwing.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorBoundary } from "../../src/components/ErrorBoundary";
import { match, when } from "../../src/core/rendering/directives";
import { dispose } from "../../src/core/rendering/dispose";
import { div, span } from "../../src/core/rendering/html";
import { signal } from "../../src/core/signals/signal";
import { getSubscriberCount } from "../../src/reactivity/track";

const subscribers = (getter: unknown) => getSubscriberCount((getter as { __signal: never }).__signal);
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe("failed renders", () => {
  const hosts: HTMLElement[] = [];
  const show = (host: HTMLElement) => {
    document.body.append(host);
    hosts.push(host);
    return host;
  };
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    for (const host of hosts.splice(0)) {
      dispose(host);
      host.remove();
    }
    vi.restoreAllMocks();
  });

  it("when: releases the failed branch, again and again, and can recover", async () => {
    const [on, setOn] = signal(false);
    const [broken, setBroken] = signal(true);
    const [source] = signal("x");
    const host = show(
      div([
        when(on, () => {
          const el = div(source);
          if (broken()) throw new Error("failed render");
          return el;
        }),
      ]),
    );
    await settle();
    for (let i = 0; i < 3; i++) {
      setOn(true);
      expect(subscribers(source)).toBe(0);
      setOn(false);
    }
    setBroken(false);
    setOn(true);
    expect(host.textContent).toBe("x");
    expect(subscribers(source)).toBe(1);
    dispose(host);
    expect(subscribers(source)).toBe(0);
  });

  it("match and a nested when are rolled back together", async () => {
    const [view, setView] = signal("a");
    const [source] = signal("x");
    show(
      div([
        match(view, {
          a: () => span("a"),
          b: () => {
            div([span(source), div(() => source())]);
            throw new Error("failed render");
          },
        }),
      ]),
    );
    await settle();
    setView("b");
    await settle();
    expect(subscribers(source)).toBe(0);
  });

  it("a reactive child: keeps what is on screen and its bindings", () => {
    const [fail, setFail] = signal(false);
    const [kept] = signal("kept");
    const [lost] = signal("lost");
    const host = show(
      div(() => {
        if (fail()) {
          span(lost);
          throw new Error("failed render");
        }
        return span(kept);
      }),
    );
    expect(host.textContent).toBe("kept");
    setFail(true);
    expect(host.textContent).toBe("kept");
    expect(subscribers(lost)).toBe(0);
    expect(subscribers(kept)).toBe(1);
    setFail(false);
    expect(subscribers(kept)).toBe(1);
  });

  it("ErrorBoundary: children and fallback, and each error is handled once", () => {
    const [source] = signal("x");
    const onError = vi.fn();
    let retry!: () => void;
    show(
      ErrorBoundary(
        {
          onError,
          fallback: (_error, again) => {
            retry = again;
            return span("fallback");
          },
        },
        () => {
          div(source);
          throw new Error("failed render");
        },
      ) as HTMLElement,
    );
    expect(subscribers(source)).toBe(0);
    expect(onError).toHaveBeenCalledTimes(1);
    retry();
    expect(subscribers(source)).toBe(0);
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it("ErrorBoundary: a fallback that throws is released too", async () => {
    const [source] = signal("x");
    show(
      ErrorBoundary(
        {
          fallback: () => {
            div(source);
            throw new Error("failed fallback");
          },
        },
        () => {
          throw new Error("failed render");
        },
      ) as HTMLElement,
    );
    await settle();
    expect(subscribers(source)).toBe(0);
  });

  it("a cleanup that updates state while rolling back is harmless", async () => {
    const [on, setOn] = signal(false);
    const [count, setCount] = signal(0);
    const [source] = signal("x");
    const { registerDisposer } = await import("../../src/core/rendering/dispose");
    const host = show(
      div([
        span(() => String(count())),
        when(on, () => {
          const el = div(source);
          registerDisposer(el, () => setCount((n) => n + 1));
          throw new Error("failed render");
        }),
      ]),
    );
    await settle();
    setOn(true);
    expect(count()).toBe(1);
    expect(host.textContent).toBe("1");
    expect(subscribers(source)).toBe(0);
  });
});
