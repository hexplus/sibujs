// Review 5.0.1, F14: the spring settles at any frame rate.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type SpringOptions, springSignal } from "../../src/motion/springSignal";

let queued: FrameRequestCallback | undefined;
let now = 0;

beforeEach(() => {
  queued = undefined;
  now = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    queued = cb;
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {
    queued = undefined;
  });
});
afterEach(() => vi.unstubAllGlobals());

function frame(ms: number): boolean {
  const cb = queued;
  queued = undefined;
  now += ms;
  cb?.(now);
  return queued !== undefined;
}

function run(options: SpringOptions | undefined, ms: (i: number) => number, frames = 3000) {
  const [value, set, stop] = springSignal(0, options);
  set(1);
  let peak = 0;
  let used = 0;
  while (used < frames) {
    const more = frame(ms(used++));
    peak = Math.max(peak, Math.abs(value()));
    if (!more) break;
  }
  const result = { value: value(), peak, used };
  stop();
  return result;
}

describe("springSignal at low frame rates", () => {
  it.each([
    ["60 FPS", () => 1000 / 60],
    ["30 FPS", () => 1000 / 30],
    ["15 FPS", () => 1000 / 15],
    ["4 FPS", () => 250],
    ["alternating", (i: number) => (i % 2 ? 100 : 8)],
    ["a long pause", (i: number) => (i === 3 ? 60_000 : 1000 / 60)],
  ])("settles on the target: %s", (_name, ms) => {
    const { value, peak, used } = run(undefined, ms);
    expect(value).toBe(1);
    expect(peak).toBeLessThan(1.5);
    expect(used).toBeLessThan(200);
  });

  const extremes: SpringOptions[] = [
    { stiffness: 1, damping: 1 },
    { stiffness: 0.01, damping: 1 },
    { stiffness: 1, damping: 0.05 },
    { stiffness: 0 },
    { stiffness: 1e9, damping: 1e9 },
    { stiffness: -1, damping: Number.NaN },
  ];
  it.each(extremes)("stays bounded and stops: %o", (options) => {
    for (const ms of [1000 / 144, 1000 / 60, 1000 / 15]) {
      const { value, peak } = run(options, () => ms);
      expect(value).toBe(1);
      expect(peak).toBeLessThan(2.1);
    }
  });

  it("keeps its 60 FPS motion", () => {
    const [value, set, stop] = springSignal(0);
    set(1);
    let position = 0;
    let velocity = 0;
    for (let i = 0; i < 5; i++) {
      frame(1000 / 60);
      velocity += -0.15 * (position - 1) - 0.8 * velocity;
      position += velocity;
      expect(value()).toBeCloseTo(position, 6);
    }
    stop();
  });

  it("follows targets that change on the way, and stops when disposed", () => {
    const [value, set, stop] = springSignal(0);
    for (let i = 0; i < 40; i++) {
      set(i % 2 ? 10 : -10);
      frame(1000 / 15);
      expect(Math.abs(value())).toBeLessThan(25);
    }
    set(3);
    for (let i = 0; i < 300 && queued; i++) frame(1000 / 15);
    expect(value()).toBe(3);
    set(9);
    stop();
    expect(queued).toBeUndefined();
  });

  it("jumps to a target that is not finite", () => {
    const [value, set, stop] = springSignal(0);
    set(Number.POSITIVE_INFINITY);
    expect(value()).toBe(Number.POSITIVE_INFINITY);
    expect(queued).toBeUndefined();
    set(2);
    expect(value()).toBe(2);
    stop();
  });
});
