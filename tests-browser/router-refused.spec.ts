/**
 * Real-browser check that a Back / Forward a guard refuses returns the browser
 * to the entry of the route that stays. With the Navigation API it is that very
 * entry: nothing is pushed, and the entries on both sides are kept. Without it
 * (deleted before the page's scripts run) the current URL is pushed again.
 * Fixture: examples/router-redirect.html.
 */
import { expect, type Page, test } from "@playwright/test";

type Fixture = { __ready?: boolean; __refuse: boolean; __navigate(to: string): Promise<unknown>; __route(): string };

async function open(page: Page, query = ""): Promise<void> {
  await page.goto("/examples/router-browser.html");
  await page.evaluate(() => sessionStorage.setItem("signedIn", "1"));
  await page.goto(`/examples/router-redirect.html${query}`);
  await page.waitForFunction(() => (window as never as Fixture).__ready === true);
}
const go = (page: Page, to: string) => page.evaluate((t) => (window as never as Fixture).__navigate(t), to);
const refuse = (page: Page, on: boolean) =>
  page.evaluate((v) => {
    (window as never as Fixture).__refuse = v;
  }, on);
const where = (page: Page) =>
  page.evaluate(() => ({
    route: (window as never as Fixture).__route(),
    url: location.pathname + location.search,
    hash: location.hash,
    length: history.length,
  }));
/** Move through history as the user would, and let the guard and the return settle. */
const traverse = async (page: Page, delta: number) => {
  await page.evaluate((d) => history.go(d), delta);
  await page.waitForTimeout(250);
};

test("a refused Back and a refused Forward keep the route, the URL and the history list", async ({ page }) => {
  await open(page);
  const exact = await page.evaluate(() => "navigation" in window);
  for (const to of ["/tenants", "/other?n=1", "/sign-in"]) await go(page, to);
  await traverse(page, -1);
  const before = await where(page);
  expect(before.route).toBe("/other?n=1");

  await refuse(page, true);
  await traverse(page, -1);
  expect(await where(page)).toMatchObject({ route: "/other?n=1", url: "/other?n=1" });
  if (exact) {
    await traverse(page, 1);
    expect(await where(page)).toEqual(before);
    await traverse(page, -2);
    expect(await where(page)).toEqual(before);
  }

  await refuse(page, false);
  if (exact) {
    await traverse(page, 1);
    expect((await where(page)).route).toBe("/sign-in");
    await traverse(page, -1);
  }
  await traverse(page, -1);
  expect(await where(page)).toMatchObject({ route: "/tenants", url: "/tenants" });
});

test("an entry the app pushed itself is the one returned to", async ({ page }) => {
  await open(page);
  test.skip(!(await page.evaluate(() => "navigation" in window)), "needs the Navigation API");
  await go(page, "/tenants");
  await go(page, "/other");
  await page.evaluate(() => history.pushState({ mine: 1 }, "", "/other?panel=open"));
  await refuse(page, true);
  await traverse(page, -2);
  expect(await where(page)).toMatchObject({ route: "/other", url: "/other?panel=open" });
  expect(await page.evaluate(() => history.state.mine)).toBe(1);
});

test("hash mode", async ({ page }) => {
  await open(page, "?mode=hash#/tenants");
  await go(page, "/other");
  await refuse(page, true);
  await traverse(page, -1);
  expect(await where(page)).toMatchObject({ route: "/other", hash: "#/other" });
  // A fragment typed or linked by hand is refused the same way.
  await page.evaluate(() => {
    location.hash = "#/tenants";
  });
  await page.waitForTimeout(250);
  expect(await where(page)).toMatchObject({ route: "/other", hash: "#/other" });
});

test("without the Navigation API the current URL is pushed again", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "navigation", { value: undefined, configurable: true });
  });
  await open(page);
  await go(page, "/tenants");
  await go(page, "/other");
  const before = await where(page);
  await refuse(page, true);
  for (let i = 0; i < 2; i++) {
    await traverse(page, -1);
    expect(await where(page)).toEqual(before);
  }
  await refuse(page, false);
  await traverse(page, -1);
  expect((await where(page)).route).toBe("/tenants");
});
