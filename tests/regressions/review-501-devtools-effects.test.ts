// Review 5.0.1, F19: DevTools drops an effect when it ends.
import { afterEach, describe, expect, it } from "vitest";
import { effect } from "../../src/core/signals/effect";
import { signal } from "../../src/core/signals/signal";
import { initDevTools } from "../../src/devtools/devtools";

let devtools: ReturnType<typeof initDevTools> | null = null;
afterEach(() => {
  devtools?.destroy();
  devtools = null;
});
const start = () => {
  devtools = initDevTools({ enabled: true, expose: false });
  return devtools;
};
const effects = () => devtools?.getSignals().filter((node) => node.type === "effect") ?? [];

describe("DevTools effect inventory", () => {
  it("keeps only live effects across many mounts", () => {
    start();
    const stay = effect(() => {});
    for (let i = 0; i < 20; i++) effect(() => {})();
    expect(effects()).toHaveLength(1);
    stay();
    expect(effects()).toHaveLength(0);
  });

  it("tells apart two effects that run the same function", () => {
    start();
    const [n, setN] = signal(0);
    const body = () => void n();
    const first = effect(body);
    const [before] = effects();
    const second = effect(body);
    const other = effects().find((node) => node.id !== before.id);
    first();
    expect(effects().map((node) => node.id)).toEqual([other?.id]);
    setN(1);
    expect(effects()).toHaveLength(1);
    second();
    expect(effects()).toHaveLength(0);
  });

  it("copes with effects from before it started, and with starting again", () => {
    const early = effect(() => {});
    start();
    early();
    const stop = effect(() => {});
    expect(effects()).toHaveLength(1);
    devtools?.destroy();
    stop();
    start();
    expect(effects()).toHaveLength(0);
    const again = effect(() => {});
    expect(effects()).toHaveLength(1);
    again();
    expect(effects()).toHaveLength(0);
  });
});
