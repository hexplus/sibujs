/**
 * Real-browser check that a navigation resolving the URL the browser is
 * already on (the page load, a Back) and redirected by a guard leaves the
 * redirect target in the address bar: the entry is replaced (no entry pushed)
 * and keeps its `history.state`. Fixture: examples/router-redirect.html.
 */
import { expect, type Page, test } from "@playwright/test";

const FIXTURE = "/examples/router-redirect.html";

async function open(page: Page, query: string, signedIn: boolean): Promise<void> {
  // sessionStorage is per origin: set it on a page of the origin first.
  await page.goto("/examples/router-browser.html");
  await page.evaluate((v) => sessionStorage.setItem("signedIn", v), signedIn ? "1" : "0");
  await page.goto(FIXTURE + query);
  await page.waitForFunction(() => (window as never as { __ready?: boolean }).__ready === true);
}

const snapshot = (page: Page) =>
  page.evaluate(() => {
    const w = window as never as { __route: () => string; __lengthAtStart: number; __stateAtStart: string };
    return {
      route: w.__route(),
      url: location.pathname + location.search + location.hash,
      length: history.length,
      lengthAtStart: w.__lengthAtStart,
      state: JSON.stringify(history.state),
      stateAtStart: w.__stateAtStart,
    };
  });

test.describe("a redirected page load", () => {
  test("history mode: the address bar shows the guard's target, nothing pushed", async ({ page }) => {
    await open(page, "", false);
    const s = await snapshot(page);
    expect(s.route).toBe("/sign-in?next=%2Fexamples%2Frouter-redirect.html");
    expect(s.url).toBe(s.route);
    expect(s.length).toBe(s.lengthAtStart);
    // The router's scroll key, written when it started, is kept.
    expect(s.state).toBe(s.stateAtStart);
    expect(s.state).toContain("__sibuRouterScrollKey");
  });

  test("history mode under a base", async ({ page }) => {
    await open(page, "?base=/examples", false);
    const s = await snapshot(page);
    expect(s.route).toBe("/sign-in?next=%2Frouter-redirect.html");
    expect(s.url).toBe(`/examples${s.route}`);
    expect(s.length).toBe(s.lengthAtStart);
  });

  test("hash mode: the fragment is rewritten", async ({ page }) => {
    await open(page, "?mode=hash#/tenants", false);
    const s = await snapshot(page);
    expect(s.route).toBe("/sign-in?next=%2Ftenants");
    expect(s.url).toBe(`${FIXTURE}?mode=hash#${s.route}`);
    expect(s.length).toBe(s.lengthAtStart);
  });

  test("the browser's own URL (what a reload or a copied link uses) is the target", async ({ page }) => {
    await open(page, "", false);
    const url = new URL(page.url());
    expect(url.pathname + url.search).toBe("/sign-in?next=%2Fexamples%2Frouter-redirect.html");
  });
});

test("Back onto a guarded page after signing out replaces that entry with the target", async ({ page }) => {
  await open(page, "", true);
  await page.evaluate(() => (window as never as { __navigate: (to: string) => Promise<unknown> }).__navigate("/other"));
  await expect(page.locator(".page")).toHaveAttribute("data-page", "other");
  const before = await snapshot(page);
  await page.evaluate(() => sessionStorage.setItem("signedIn", "0"));

  await page.goBack();
  await expect(page.locator(".page")).toHaveAttribute("data-page", "sign-in");
  const s = await snapshot(page);
  expect(s.url).toBe("/sign-in?next=%2Fexamples%2Frouter-redirect.html");
  expect(s.length).toBe(before.length);

  // The forward entry is still there.
  await page.goForward();
  await expect(page.locator(".page")).toHaveAttribute("data-page", "other");
});
