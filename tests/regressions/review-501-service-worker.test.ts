// Review 5.0.1, F20: an update from before the wrapper was listening is seen.
import { afterEach, describe, expect, it, vi } from "vitest";
import { serviceWorker } from "../../src/platform/serviceWorker";

const original = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
afterEach(() => {
  if (original) Object.defineProperty(navigator, "serviceWorker", original);
  else Reflect.deleteProperty(navigator, "serviceWorker");
});
const settle = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

class Worker extends EventTarget {
  constructor(public state: string) {
    super();
  }
  become(state: string) {
    this.state = state;
    this.dispatchEvent(new Event("statechange"));
  }
}

function setup(parts: {
  waiting?: Worker;
  installing?: Worker;
  controller?: unknown;
  unregister?: () => Promise<boolean>;
}) {
  const registration = Object.assign(new EventTarget(), {
    waiting: parts.waiting ?? null,
    installing: parts.installing ?? null,
    update: async () => {},
    unregister: parts.unregister ?? (async () => true),
  });
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { controller: parts.controller ?? null, register: async () => registration },
  });
  return registration;
}

describe("serviceWorker updates", () => {
  it("reports an update that was already waiting", async () => {
    setup({ waiting: new Worker("installed"), controller: {} });
    const state = serviceWorker("/sw.js");
    await settle();
    expect(state.isUpdateAvailable()).toBe(true);
    await state.unregister();
    expect(state.isUpdateAvailable()).toBe(false);
  });

  it("does not take a first installation for an update", async () => {
    const worker = new Worker("installing");
    setup({ waiting: new Worker("installed"), installing: worker });
    const state = serviceWorker("/sw.js");
    await settle();
    worker.become("installed");
    expect(state.isUpdateAvailable()).toBe(false);
  });

  it("follows a worker that was already installing, with one listener", async () => {
    const worker = new Worker("installing");
    const add = vi.spyOn(worker, "addEventListener");
    const registration = setup({ installing: worker, controller: {} });
    const state = serviceWorker("/sw.js");
    await settle();
    registration.dispatchEvent(new Event("updatefound"));
    registration.dispatchEvent(new Event("updatefound"));
    expect(add).toHaveBeenCalledTimes(1);
    expect(state.isUpdateAvailable()).toBe(false);
    worker.become("installed");
    expect(state.isUpdateAvailable()).toBe(true);
  });

  it("moves on to a newer worker and lets go of the older one", async () => {
    const older = new Worker("installing");
    const newer = new Worker("installing");
    const registration = setup({ installing: older, controller: {} });
    const state = serviceWorker("/sw.js");
    await settle();
    registration.installing = newer;
    registration.dispatchEvent(new Event("updatefound"));
    older.become("installed");
    expect(state.isUpdateAvailable()).toBe(false);
    newer.become("installed");
    expect(state.isUpdateAvailable()).toBe(true);
  });

  it("keeps reporting it when unregistering is refused or fails", async () => {
    for (const unregister of [async () => false, () => Promise.reject(new Error("no"))]) {
      setup({ waiting: new Worker("installed"), controller: {}, unregister });
      const state = serviceWorker("/sw.js");
      await settle();
      await state.unregister().catch(() => {});
      expect(state.isUpdateAvailable()).toBe(true);
    }
  });

  it("reports it when the registration arrives during a refused unregister", async () => {
    setup({ waiting: new Worker("installed"), controller: {}, unregister: async () => false });
    const state = serviceWorker("/sw.js");
    await state.unregister();
    expect(state.isUpdateAvailable()).toBe(true);
  });
});
