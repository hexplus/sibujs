/**
 * The style a page ends up with when `index.html` and a route's `head.link`
 * name the same stylesheet. jsdom orders the elements but applies none of them:
 * only a real engine shows whether taking the page over changes what is seen.
 */
import { expect, type Page, test } from "@playwright/test";

const APP = '<link rel="stylesheet" href="/cascade/app.css">';
const OTHER = '<link rel="stylesheet" href="/cascade/other.css">';
const OWN = '<link rel="stylesheet" href="/cascade/own.css" data-sibu-head="">';
const APP_COPY = '<link rel="stylesheet" href="/cascade/app.css" data-sibu-head="">';
const COLORS: Record<string, string> = { app: "rgb(1, 1, 1)", other: "rgb(2, 2, 2)", own: "rgb(3, 3, 3)" };

/** Serve a page whose route declares `sheets`; the router starts on `__start()`. */
async function open(page: Page, head: string, sheets: string[]): Promise<string[]> {
  const requests: string[] = [];
  await page.route("**/cascade/**", async (route) => {
    const name = new URL(route.request().url()).pathname.split("/").pop() as string;
    if (name.endsWith(".css")) {
      requests.push(name);
      const color = COLORS[name.replace(".css", "")];
      await route.fulfill({ contentType: "text/css", body: `#probe { color: ${color}; }` });
      return;
    }
    await route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html><head><meta charset="utf-8"><title>t</title>${head}</head>
<body><p id="probe">x</p><script type="module">
import { createRouter, navigate, routerReady } from "/dist/plugins.js";
const component = () => document.createElement("div");
const link = ${JSON.stringify(sheets)}.map((n) => ({ rel: "stylesheet", href: "/cascade/" + n + ".css" }));
window.__go = navigate;
window.__start = async () => {
  createRouter([{ path: "/cascade/home", component, head: { link } }, { path: "/cascade/plain", component }], { mode: "history" });
  await routerReady();
};
</script></body></html>`,
    });
  });
  await page.goto("/cascade/home");
  await page.waitForFunction(() => "__start" in window);
  return requests;
}

const color = (page: Page) =>
  page.evaluate(() => getComputedStyle(document.querySelector("#probe") as Element).color);

for (const [name, template, plain, sheets] of [
  ["the only template sheet", APP, COLORS.app, ["own", "app"]],
  ["a sheet the template overrides", APP + OTHER, COLORS.other, ["own", "app"]],
  ["a sheet the template has turned off", OTHER + APP.replace(">", " disabled>"), COLORS.other, ["app"]],
] as [string, string, string, string[]][]) {
  test(`taking over a page that shares ${name} never changes its style`, async ({ page }) => {
    const requests = await open(page, template + (sheets.includes("own") ? OWN : "") + APP_COPY, sheets);
    await expect.poll(() => color(page)).toBe(COLORS.app);
    const loaded = requests.length;

    // Every style seen from the start-up to well after it.
    const seen = await page.evaluate(async () => {
      const probe = document.querySelector("#probe") as Element;
      const colors = new Set([getComputedStyle(probe).color]);
      await (window as never as { __start: () => Promise<void> }).__start();
      for (let i = 0; i < 20; i++) {
        colors.add(getComputedStyle(probe).color);
        await new Promise(requestAnimationFrame);
      }
      return [...colors];
    });
    expect(seen).toEqual([COLORS.app]);
    expect(requests).toHaveLength(loaded);

    const go = (to: string) => page.evaluate((url) => (window as never as { __go: (u: string) => unknown }).__go(url), to);
    await go("/cascade/plain");
    await expect.poll(() => color(page)).toBe(plain);
    await go("/cascade/home");
    await expect.poll(() => color(page)).toBe(COLORS.app);
  });
}
