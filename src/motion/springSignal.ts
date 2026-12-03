import { signal } from "../core/signals/signal";
import { prefersReducedMotion } from "./reducedMotion";

/**
 * Options for springSignal.
 */
export interface SpringOptions {
  /** Spring stiffness (0 to 1). Higher = snappier. With 0 the value jumps to its target. Default: 0.15 */
  stiffness?: number;
  /** Damping ratio (0 to 1). Higher = less bouncy. With 0 the value never comes to rest. Default: 0.8 */
  damping?: number;
  /** Precision threshold to stop the animation. Default: 0.01 */
  precision?: number;
}

/** A usable coefficient: `fallback` for one that is negative or not a number. */
function coefficient(value: number | undefined, fallback: number, max: number): number {
  return value !== undefined && value >= 0 ? Math.min(value, max) : fallback;
}

/**
 * Creates a reactive spring-animated value. The getter returns the
 * current animated number (updated every frame via rAF). The setter
 * sets the target — the spring smoothly animates toward it using
 * physics simulation (stiffness + damping).
 *
 * Returns a `[getter, setter, dispose]` tuple.
 *
 * Respects `prefers-reduced-motion`: when enabled, snaps instantly
 * to the target with no animation.
 *
 * @param initial Starting value
 * @param options Spring physics parameters
 * @returns `[get, set, dispose]` — dispose cancels the animation loop
 *
 * @example
 * ```ts
 * const [x, setX, disposeSpring] = springSignal(0, { stiffness: 0.12, damping: 0.7 });
 *
 * // Animate to 200
 * setX(200);
 *
 * // Use in reactive binding
 * div({ style: { transform: () => `translateX(${x()}px)` } });
 *
 * // Cleanup when done
 * disposeSpring();
 * ```
 */
export function springSignal(
  initial: number,
  options?: SpringOptions,
): [get: () => number, set: (target: number) => void, dispose: () => void] {
  const stiffness = coefficient(options?.stiffness, 0.15, 4);
  const damping = coefficient(options?.damping, 0.8, 2);
  const precision = options?.precision ?? 0.01;

  const [value, setValue] = signal(initial);

  let current = initial;
  let velocity = 0;
  let target = initial;
  let rafId: number | null = null;
  let lastTime = 0;
  // Terminal: once disposed, nothing schedules a frame or writes the value.
  let disposed = false;
  // Without requestAnimationFrame (SSR, bare Node) the value snaps to its
  // target, exactly like reduced motion — the setter used to throw.
  const canAnimate = () => typeof requestAnimationFrame === "function";
  // Reference timestep (60 Hz) — coefficients are tuned at this rate so
  // the same `stiffness`/`damping` produce the same feel regardless of
  // monitor refresh rate. Clamped per-frame to avoid blow-ups after a
  // tab is throttled / backgrounded.
  const REF_DT_MS = 1000 / 60;
  const MAX_STEP_RATIO = 4; // never integrate more than 4 reference steps
  // The longest step that is stable for these coefficients: in a longer one the
  // spring overshoots by more each time. A late frame is integrated as several
  // of these instead of as one long step.
  const maxStep = 1 / Math.max(1, damping, Math.sqrt(stiffness));

  function tick(now: number): void {
    rafId = null;
    if (disposed) return;
    if (lastTime === 0) lastTime = now;
    const rawDt = now - lastTime;
    lastTime = now;
    // Guard against NaN/Infinity from broken rAF shims and clock skew.
    const dt = Number.isFinite(rawDt) && rawDt > 0 ? rawDt : REF_DT_MS;
    const ratio = Math.min(MAX_STEP_RATIO, Math.max(0.1, dt / REF_DT_MS));

    for (let left = ratio; left > 0; left -= maxStep) {
      const step = Math.min(left, maxStep);
      velocity += (-stiffness * (current - target) - damping * velocity) * step;
      current += velocity * step;
    }

    if (stiffness === 0 || (Math.abs(current - target) < precision && Math.abs(velocity) < precision)) {
      current = target;
      velocity = 0;
      lastTime = 0;
      setValue(current);
      return;
    }

    setValue(current);
    // A subscriber may have disposed the spring — or restarted it through
    // set() — during setValue(); only schedule when neither happened.
    if (disposed || rafId !== null) return;
    rafId = requestAnimationFrame(tick);
  }

  function cancelFrame(): void {
    if (rafId !== null) {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function set(newTarget: number): void {
    if (disposed) return;
    target = newTarget;

    // Snap immediately when reduced motion is preferred, frames are unavailable,
    // or there is no finite distance to animate over
    if (!canAnimate() || prefersReducedMotion() || !Number.isFinite(newTarget - current)) {
      current = newTarget;
      velocity = 0;
      cancelFrame();
      lastTime = 0;
      setValue(current);
      return;
    }

    // Start animation loop if not already running
    if (rafId === null) {
      lastTime = 0;
      rafId = requestAnimationFrame(tick);
    }
  }

  function dispose(): void {
    disposed = true;
    cancelFrame();
    lastTime = 0;
  }

  return [value, set, dispose];
}
