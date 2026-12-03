// Review 5.0.1, F22: hydrateInTest().cleanup() releases the hydrated bindings.
import { describe, expect, it } from "vitest";
import { div, span } from "../../src/core/rendering/html";
import { signal } from "../../src/core/signals/signal";
import { getSubscriberCount } from "../../src/reactivity/track";
import { hydrateInTest, renderOnServer } from "../../src/testing/ssr";

const subscribers = (getter: unknown) => getSubscriberCount((getter as { __signal: never }).__signal);

describe.each(["replace", "adopt"] as const)("hydrateInTest cleanup: %s", (strategy) => {
  it.each([true, false])("attach: %s", async (attach) => {
    const [source, setSource] = signal("x");
    const App = () => div([span(source), () => span(source())]);
    const server = await renderOnServer(App, strategy === "adopt" ? { hydration: "adopt" } : {});
    expect(subscribers(source)).toBe(0);
    for (let i = 0; i < 5; i++) {
      const page = await hydrateInTest(server.html, App, { strategy, attach });
      expect(subscribers(source)).toBeGreaterThan(0);
      page.cleanup();
      page.cleanup();
      expect(subscribers(source)).toBe(0);
      expect(page.container.isConnected).toBe(false);
      const text = page.container.textContent;
      setSource(`late ${i}`);
      expect(page.container.textContent).toBe(text);
      setSource("x");
    }
  });
});
