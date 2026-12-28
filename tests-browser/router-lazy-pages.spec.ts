/**
 * Pages that are still loading, in real browsers: what the reader sees move.
 *
 * jsdom has no layout, no paint and no scroll position, so it can show neither
 * that the loading view leaves the outgoing page where it is, nor that the new
 * page is never painted at the old position.
 */
import { expect, type Page, test } from "@playwright/test";

const FIXTURE = "/examples/router-lazy-pages.html";
const CHUNK = "**/router-lazy-pages/late.js";

type Painted = { page?: string; y: number };
type Fixture = {
  __lazy: {
    navigate(to: string): Promise<{ success: boolean }>;
    preloadRoute(to: string): Promise<void>;
    replace(to: string): Promise<{ success: boolean }>;
    /** Adds the route `&late=unknown` left out. */
    addLate(): void;
    path(): string;
    painted: Painted[];
    /** Holds the pages of `/again`, `/outer/again` and `/outer/jumps` until `release()`. */
    hold(): void;
    release(): void;
    /** Refuses every navigation to `path` from now on. */
    refuse(path: string): void;
    /** How often the scroll hook was called. */
    hooks: number;
    /** Forgets the pages loaded so far. */
    reset(): void;
  };
};

async function open(page: Page, loading: string, preload = "none", more = "") {
  await page.goto(`${FIXTURE}?loading=${loading}&preload=${preload}${more}`);
  await page.waitForFunction(() => (window as never as { __ready?: boolean }).__ready === true);
  await expect(page.locator('[data-page="home"]')).toBeVisible();
}

/** Hold the lazy page's request until the returned function is called. */
async function holdChunk(page: Page): Promise<() => void> {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(CHUNK, async (route) => {
    await held;
    await route.continue();
  });
  return release;
}

const go = (page: Page, to: string) => page.evaluate((path) => (window as never as Fixture).__lazy.navigate(path), to);
const scrollY = (page: Page) => page.evaluate(() => Math.round(window.scrollY));
/** The scroll of the page just shown is applied in the next frame. */
const settled = (page: Page) =>
  page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
/** Scrolls as a reader does, and waits until the page has come to rest. */
async function wheel(page: Page, dy: number): Promise<number> {
  const before = await scrollY(page);
  await page.mouse.move(200, 200);
  await page.mouse.wheel(0, dy);
  await expect.poll(() => scrollY(page)).not.toBe(before);
  let last = Number.NaN;
  await expect
    .poll(async () => {
      const y = await scrollY(page);
      const rests = y === last;
      last = y;
      return rests;
    })
    .toBe(true);
  return last;
}
const sectionTop = (page: Page) =>
  page.evaluate(() =>
    Math.round((document.getElementById("section") as HTMLElement).getBoundingClientRect().top + window.scrollY),
  );
const homeTop = (page: Page) =>
  page.evaluate(() => document.querySelector('[data-page="home"]')?.getBoundingClientRect().top);
const painted = (page: Page) => page.evaluate(() => (window as never as Fixture).__lazy.painted);

test.describe("the loading view", () => {
  test("a wait shorter than the delay leaves the page alone", async ({ page }) => {
    await open(page, "patient");
    const release = await holdChunk(page);
    await go(page, "/late");
    await page.waitForTimeout(80);
    await expect(page.locator(".route-loading")).toHaveCount(0);
    expect(await homeTop(page)).toBe(0);
    release();
    await expect(page.locator('[data-page="late"]')).toBeVisible();
  });

  test("the default view shows after the delay and is announced", async ({ page }) => {
    await open(page, "default");
    const release = await holdChunk(page);
    await go(page, "/late");
    await expect(page.getByRole("status", { name: "Loading route" })).toBeVisible();
    release();
    await expect(page.locator('[data-page="late"]')).toBeVisible();
    await expect(page.locator(".route-loading")).toHaveCount(0);
  });

  test("a positioned custom view does not move the outgoing page", async ({ page }) => {
    await open(page, "custom");
    const release = await holdChunk(page);
    await go(page, "/late");
    await expect(page.locator(".custom-loading")).toBeVisible();
    expect(await homeTop(page)).toBe(0);
    release();
    await expect(page.locator('[data-page="late"]')).toBeVisible();
    await expect(page.locator(".custom-loading")).toHaveCount(0);
  });

  test("the default view does not come and go while the target of a wait changes", async ({ page }) => {
    await open(page, "default");
    const release = await holdChunk(page);
    await go(page, "/late");
    const view = page.locator(".route-loading");
    await expect(view).toBeVisible();
    const top = await homeTop(page);
    await view.evaluate((el) => {
      (window as never as { __view: Element }).__view = el;
    });
    await page.evaluate(() => (window as never as Fixture).__lazy.replace("/late?tab=2"));
    expect(await homeTop(page)).toBe(top);
    expect(await view.evaluate((el) => el === (window as never as { __view: Element }).__view)).toBe(true);
    // Back to the page still on screen: nothing to wait for.
    await go(page, FIXTURE);
    await expect(view).toHaveCount(0);
    expect(await homeTop(page)).toBe(0);
    release();
  });
});

test.describe("scrolling to a page that is still loading", () => {
  test("a push leaves the outgoing page in place, and never paints the new one at its position", async ({ page }) => {
    await open(page, "off");
    await page.evaluate(() => window.scrollTo(0, 1200));
    const release = await holdChunk(page);
    await go(page, "/late");
    await page.waitForTimeout(100);
    await expect(page.locator('[data-page="home"]')).toBeVisible();
    expect(await scrollY(page)).toBe(1200);

    release();
    await expect(page.locator('[data-page="late"]')).toBeVisible();
    await expect.poll(() => scrollY(page)).toBe(0);
    const late = (await painted(page)).filter((frame) => frame.page === "late");
    expect(late.length).toBeGreaterThan(0);
    expect(late.every((frame) => frame.y === 0)).toBe(true);
  });

  test("a page that adjusts its URL while it loads still starts at the top", async ({ page }) => {
    await open(page, "off", "none", "&samepath=1");
    await page.evaluate(() => window.scrollTo(0, 1200));
    const release = await holdChunk(page);
    await go(page, "/late");
    await page.evaluate(() => (window as never as Fixture).__lazy.replace("/late?tab=2"));
    expect(await scrollY(page)).toBe(1200);
    release();
    await expect(page.locator('[data-page="late"]')).toBeVisible();
    await expect.poll(() => scrollY(page)).toBe(0);
  });

  test("a new layout is never painted at the old position, and its inner page does not move it", async ({ page }) => {
    await open(page, "off");
    await page.evaluate(() => window.scrollTo(0, 1200));
    const release = await holdChunk(page);
    await go(page, "/outer/late");
    await expect(page.locator('[data-page="layout"]')).toBeVisible();
    await settled(page);
    expect(await scrollY(page)).toBe(0);
    const layout = (await painted(page)).filter((frame) => frame.page === "layout");
    expect(layout.length).toBeGreaterThan(0);
    expect(layout.every((frame) => frame.y === 0)).toBe(true);

    await page.evaluate(() => {
      window.scrollTo(0, 300);
      const calls: number[] = [];
      (window as never as { __calls: number[] }).__calls = calls;
      window.scrollTo = ((_x: number, y: number) => calls.push(y)) as never;
    });
    release();
    await expect(page.locator('[data-page="late"]')).toBeAttached();
    await settled(page);
    expect(await page.evaluate(() => (window as never as { __calls: number[] }).__calls)).toEqual([]);
    expect(await scrollY(page)).toBe(300);
  });

  test("a hash that names nothing leaves a new layout at the top, not at the old position", async ({ page }) => {
    await open(page, "off");
    await page.evaluate(() => window.scrollTo(0, 1200));
    await holdChunk(page);
    await go(page, "/outer/late#tab=settings");
    await expect(page.locator('[data-page="layout"]')).toBeVisible();
    await settled(page);
    expect(await scrollY(page)).toBe(0);
    const layout = (await painted(page)).filter((frame) => frame.page === "layout");
    expect(layout.every((frame) => frame.y === 0)).toBe(true);
  });

  test("a reader who scrolls the layout is not taken to the hash afterwards", async ({ page }) => {
    await open(page, "off");
    const release = await holdChunk(page);
    await go(page, "/outer/late#section");
    await expect(page.locator('[data-page="layout"]')).toBeVisible();
    await settled(page);
    const y = await wheel(page, 200);
    release();
    await expect(page.locator('[data-page="late"]')).toBeAttached();
    await settled(page);
    expect(await scrollY(page)).toBe(y);
  });

  for (const tail of ["", "&tail=1"]) {
    test(`an inner page that scrolls by itself is left there${tail && ", with content below it"}`, async ({ page }) => {
      await open(page, "off", "none", tail);
      await page.evaluate(() => (window as never as Fixture).__lazy.hold());
      await go(page, "/outer/jumps#section");
      await expect(page.locator('[data-page="layout"]')).toBeVisible();
      await settled(page);
      await page.evaluate(() => (window as never as Fixture).__lazy.release());
      await expect(page.locator("jumping-page")).toBeAttached();
      await settled(page);
      expect(await scrollY(page)).toBe(700);
    });
  }

  for (const position of ["fixed", "sticky"]) {
    test(`a reader is noticed behind a ${position} element over the whole window`, async ({ page }) => {
      await open(page, "off", "none", "&tail=1");
      // It stays where it is in the window, whoever scrolls.
      await page.evaluate((pinned) => {
        const cover = document.createElement("div");
        cover.style.cssText = `position:${pinned};top:0;left:0;width:100%;height:100vh;margin-bottom:-100vh;z-index:1`;
        document.body.prepend(cover);
      }, position);
      const release = await holdChunk(page);
      await go(page, "/outer/late#section");
      await expect(page.locator('[data-page="layout"]')).toBeVisible();
      await settled(page);
      const y = await wheel(page, 200);
      // At rest: what is compared next is the position, not the event.
      await settled(page);
      release();
      await expect(page.locator('[data-page="late"]')).toBeAttached();
      await settled(page);
      expect((await scrollY(page)) - (await sectionTop(page))).not.toBe(0);
      expect(await scrollY(page)).toBeGreaterThanOrEqual(y);
    });
  }

  for (const cover of ["", ", behind a fixed dialog", ", behind a fixed overlay"]) {
    test(`the browser keeping the content in view in place is not taken for the reader${cover}`, async ({ page }) => {
      await open(page, "off", "none", "&tail=1&decline=1");
      if (cover) {
        await page.evaluate((inset) => {
          const dialog = document.createElement("div");
          dialog.style.cssText = `position:fixed;inset:${inset};z-index:1`;
          document.body.append(dialog);
        }, cover.endsWith("overlay") ? "0" : "35%");
      }
      await page.evaluate(() => window.scrollTo(0, 1200));
      const release = await holdChunk(page);
      await go(page, "/outer/late#section");
      await expect(page.locator('[data-page="layout"]')).toBeVisible();
      await settled(page);
      // The hook declined: the reader is among the lines below the inner page,
      // which goes in above them.
      expect(await scrollY(page)).toBe(1200);
      release();
      await expect(page.locator('[data-page="late"]')).toBeAttached();
      await expect.poll(async () => (await scrollY(page)) - (await sectionTop(page))).toBe(0);
    });
  }

  test("a smooth scroll to the layout is not taken for the reader's", async ({ page }) => {
    await open(page, "off", "none", "&smooth=1");
    await page.evaluate(() => window.scrollTo({ top: 1200, behavior: "instant" }));
    const release = await holdChunk(page);
    await go(page, "/outer/late#section");
    await expect(page.locator('[data-page="layout"]')).toBeVisible();
    // Halfway through it as much as after it.
    await settled(page);
    release();
    await expect(page.locator('[data-page="late"]')).toBeAttached();
    await expect.poll(async () => (await scrollY(page)) - (await sectionTop(page))).toBe(0);
  });

  test.describe("Back to an inner page that has to load again", () => {
    async function back(page: Page) {
      await open(page, "off");
      await go(page, "/outer/again");
      await expect(page.locator('[data-page="late"]')).toBeAttached();
      await settled(page);
      await page.evaluate(() => window.scrollTo(0, 2500));
      await go(page, "/short");
      await expect(page.locator('[data-page="short"]')).toBeVisible();
      await settled(page);
      await page.evaluate(() => {
        const { __lazy } = window as never as Fixture;
        __lazy.reset();
        __lazy.hold();
      });
      await page.goBack();
      await expect(page.locator('[data-page="layout"]')).toBeVisible();
      await settled(page);
      await settled(page);
      return async () => {
        await page.evaluate(() => (window as never as Fixture).__lazy.release());
        await expect(page.locator('[data-page="late"]')).toBeAttached();
      };
    }

    test("ends at the saved position, whatever the browser restores by itself", async ({ page }) => {
      const release = await back(page);
      expect(await scrollY(page)).toBeLessThan(2500);
      await release();
      await expect.poll(() => scrollY(page)).toBe(2500);
    });

    test("leaves a reader who scrolled meanwhile where they are", async ({ page }) => {
      const release = await back(page);
      const y = await wheel(page, -300);
      await release();
      await settled(page);
      expect(await scrollY(page)).toBe(y);
    });

    test("records where the reader went when they leave before it arrives", async ({ page }) => {
      await back(page);
      const y = await wheel(page, -300);
      await go(page, "/short");
      await expect(page.locator('[data-page="short"]')).toBeVisible();
      await settled(page);
      await page.goBack();
      await expect(page.locator('[data-page="layout"]')).toBeVisible();
      await expect.poll(() => scrollY(page)).toBe(y);
    });
  });

  test.describe("Back to a page that has to load again", () => {
    /** `/again` was left at 500 for the home page, which is at 1800. */
    async function goBack(page: Page, loading: string) {
      await open(page, loading);
      await go(page, "/again");
      await expect(page.locator('[data-page="late"]')).toBeVisible();
      await settled(page);
      await page.evaluate(() => window.scrollTo(0, 500));
      await go(page, FIXTURE);
      await expect(page.locator('[data-page="home"]')).toBeVisible();
      await settled(page);
      await page.evaluate(() => {
        window.scrollTo(0, 1800);
        (window as never as Fixture).__lazy.hold();
        (window as never as Fixture).__lazy.reset();
        history.back();
      });
      await expect.poll(() => page.evaluate(() => (window as never as Fixture).__lazy.path())).toBe("/again");
      await settled(page);
    }

    test("leaves the page on screen where it is until then", async ({ page }) => {
      await goBack(page, "off");
      await page.waitForTimeout(150);
      await expect(page.locator('[data-page="home"]')).toBeVisible();
      expect(await scrollY(page)).toBe(1800);
      await page.evaluate(() => (window as never as Fixture).__lazy.release());
      await expect(page.locator('[data-page="late"]')).toBeVisible();
      await expect.poll(() => scrollY(page)).toBe(500);
    });

    test("and Forward before it arrives finds that page as it was, loading view or not", async ({ page }) => {
      await goBack(page, "default");
      await expect(page.locator(".route-loading")).toBeVisible();
      // What is under the reader's eyes, wherever the browser says that is.
      const top = await homeTop(page);
      await page.evaluate(() => history.forward());
      await expect(page.locator(".route-loading")).toHaveCount(0);
      await settled(page);
      await settled(page);
      expect(await scrollY(page)).toBe(1800);
      expect(top === -1800 || (await homeTop(page)) === -1800).toBe(true);
      await page.evaluate(() => (window as never as Fixture).__lazy.release());
    });

    test("and Forward keeps what the reader scrolled meanwhile", async ({ page }) => {
      await goBack(page, "default");
      await expect(page.locator(".route-loading")).toBeVisible();
      await wheel(page, 300);
      const top = (await homeTop(page)) as number;
      await page.evaluate(() => history.forward());
      await expect(page.locator(".route-loading")).toHaveCount(0);
      await settled(page);
      await settled(page);
      expect(Math.abs(((await homeTop(page)) as number) - top)).toBeLessThanOrEqual(1);
      await page.evaluate(() => (window as never as Fixture).__lazy.release());
    });
  });

  test("a hook that returns nothing leaves Back to the position the browser would restore", async ({ page }) => {
    await open(page, "off", "none", "&samepath=1");
    await go(page, "/late");
    await expect(page.locator('[data-page="late"]')).toBeVisible();
    await settled(page);
    await page.evaluate(() => window.scrollTo(0, 600));
    await go(page, "/late?tab=2");
    await settled(page);
    expect(await scrollY(page)).toBe(600);
    await page.evaluate(() => window.scrollTo(0, 900));
    await page.evaluate(() => history.back());
    await expect.poll(() => scrollY(page)).toBe(600);
  });

  test("a reload is still at the position the browser restores", async ({ page }) => {
    await open(page, "off", "none", "&first=keep");
    // An entry the router has pushed, and come back from.
    await go(page, "/short");
    await expect(page.locator('[data-page="short"]')).toBeVisible();
    await page.evaluate(() => history.back());
    await expect(page.locator('[data-page="home"]')).toBeVisible();
    await settled(page);
    await wheel(page, 1200);
    const y = await scrollY(page);
    await page.reload();
    await page.waitForFunction(() => (window as never as { __ready?: boolean }).__ready === true);
    await expect.poll(() => scrollY(page)).toBe(y);
  });

  test("a page opened again by leaving another site is restored by a reload", async ({ page }) => {
    await open(page, "off", "none", "&first=keep");
    await go(page, "/short");
    await expect(page.locator('[data-page="short"]')).toBeVisible();
    await page.goto("about:blank");
    // Past the entry the reader left from, whose mode was given back.
    await page.evaluate(() => history.go(-2));
    await page.waitForFunction(() => (window as never as { __ready?: boolean }).__ready === true);
    await expect(page.locator('[data-page="home"]')).toBeVisible();
    await settled(page);
    await wheel(page, 1200);
    const y = await scrollY(page);
    await page.reload();
    await page.waitForFunction(() => (window as never as { __ready?: boolean }).__ready === true);
    await expect.poll(() => scrollY(page)).toBe(y);
  });

  for (const mode of ["history", "hash"]) {
    test(`a Back that a guard refuses scrolls nothing (${mode} mode)`, async ({ page }) => {
      await page.goto(`${FIXTURE}?loading=off&mode=${mode}${mode === "hash" ? "#/short" : ""}`);
      await page.waitForFunction(() => (window as never as { __ready?: boolean }).__ready === true);
      await go(page, "/late");
      await expect(page.locator('[data-page="late"]')).toBeVisible();
      await settled(page);
      await page.evaluate(() => window.scrollTo(0, 900));
      await settled(page);
      const { url, hooks } = await page.evaluate((first) => {
        (window as never as Fixture).__lazy.refuse(first);
        const before = { url: location.href, hooks: (window as never as Fixture).__lazy.hooks };
        history.back();
        return before;
      }, mode === "hash" ? "/short" : FIXTURE);
      await page.waitForTimeout(300);
      expect(page.url()).toBe(url);
      expect(await page.evaluate(() => (window as never as Fixture).__lazy.hooks)).toBe(hooks);
      expect(await scrollY(page)).toBe(900);
    });

    test(`entries the application pushes itself keep their own positions (${mode} mode)`, async ({ page }) => {
      await page.goto(`${FIXTURE}?loading=off&samepath=1&mode=${mode}${mode === "hash" ? "#/short" : ""}`);
      await page.waitForFunction(() => (window as never as { __ready?: boolean }).__ready === true);
      await go(page, "/late");
      await expect(page.locator('[data-page="late"]')).toBeVisible();
      await settled(page);
      await wheel(page, 500);
      const before = await scrollY(page);
      await page.evaluate(() => history.pushState({ app: 1 }, "", `?filter=1${location.hash}`));
      await wheel(page, 400);
      const after = await scrollY(page);
      await page.evaluate(() => history.back());
      await expect.poll(() => scrollY(page)).toBe(before);
      await page.evaluate(() => history.forward());
      await expect.poll(() => scrollY(page)).toBe(after);
    });
  }

  test("a reload is where the reader was, also when the page comes after the document", async ({ page }) => {
    await page.goto(`${FIXTURE}?loading=off&mode=hash#/late`);
    await expect(page.locator('[data-page="late"]')).toBeVisible();
    await settled(page);
    await page.evaluate(() => window.scrollTo(0, 900));
    await settled(page);
    await page.route(CHUNK, async (route) => {
      await new Promise((done) => setTimeout(done, 700));
      await route.continue();
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator('[data-page="late"]')).toBeVisible();
    await expect.poll(() => scrollY(page)).toBe(900);
    await settled(page);
    expect(await scrollY(page)).toBe(900);
  });

  test("a reload keeps the reader's place in the server's markup while a guard decides", async ({ page, browserName }) => {
    test.skip(browserName === "webkit", "Playwright's WebKit does not restore a position by itself on a reload");
    await page.goto(`${FIXTURE}?loading=off&first=lazy&guard=slow`);
    await expect(page.locator('[data-page="late"]')).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, 600));
    await settled(page);
    await page.reload();
    await expect(page.locator('[data-page="late"]')).toBeVisible();
    await settled(page);
    expect(await scrollY(page)).toBe(600);
  });

  for (const way of ["a reload", "leaving the site and coming back"]) {
    test(`Back and Forward find their positions after ${way}`, async ({ page }) => {
      const ready = () => page.waitForFunction(() => (window as never as { __ready?: boolean }).__ready === true);
      await page.goto(`${FIXTURE}?loading=off&mode=hash#/late`);
      await ready();
      await expect(page.locator('[data-page="late"]')).toBeVisible();
      await settled(page);
      await page.evaluate(() => window.scrollTo(0, 900));
      await settled(page);
      await go(page, "/again");
      await expect.poll(() => scrollY(page)).toBe(0);
      await page.evaluate(() => window.scrollTo(0, 400));
      await settled(page);
      if (way === "a reload") await page.reload();
      else {
        await page.goto("/examples/islands-lazy.html");
        await page.goBack();
      }
      await ready();
      await page.evaluate(() => history.back());
      await expect.poll(() => scrollY(page)).toBe(900);
      await page.evaluate(() => history.forward());
      await expect.poll(() => scrollY(page)).not.toBe(900);
    });
  }

  test("a reload is where the reader was when the page fills itself later", async ({ page }) => {
    await page.route("**/held.png", async (route) => {
      await new Promise((done) => setTimeout(done, 700));
      await route.fulfill({ status: 404 });
    });
    await open(page, "off", "none", "&grow=1");
    await page.waitForLoadState("load");
    await page.evaluate(() => window.scrollTo(0, 1500));
    await settled(page);
    await page.reload();
    await expect.poll(() => scrollY(page)).toBe(1500);
  });

  // WebKit keeps `history.state` for `location.replace("#hash")`, the others do not.
  for (const api of ["with", "without"]) {
    for (const how of ["replace", "link"]) {
      test(`a fragment that a guard refuses leaves the reader in place (${how}, ${api} the Navigation API)`, async ({
        page,
      }) => {
        if (api === "without") {
          await page.addInitScript(() => {
            Object.defineProperty(window, "navigation", { value: undefined, configurable: true });
          });
        }
        await open(page, "off");
        await page.evaluate(() => window.scrollTo(0, 700));
        await settled(page);
        const url = page.url();
        await page.evaluate(
          ([path, by]) => {
            (window as never as Fixture).__lazy.refuse(path);
            if (by === "replace") location.replace("#home-end");
            else document.querySelector<HTMLElement>("#to-end")?.click();
          },
          [FIXTURE, how],
        );
        await page.waitForTimeout(300);
        expect(page.url()).toBe(url);
        expect(await scrollY(page)).toBe(700);
      });
    }
  }

  test.describe("a link to a fragment of the page, with a hook that returns nothing", () => {
    const jump = async (page: Page) => {
      await page.locator("#to-end").click();
      await expect.poll(() => scrollY(page)).toBeGreaterThan(1900);
      await settled(page);
    };

    test("goes there again when the reader has left", async ({ page }) => {
      await open(page, "off", "none", "&hook=none");
      await jump(page);
      await page.evaluate(() => window.scrollTo(0, 560));
      await settled(page);
      await jump(page);
      expect(await scrollY(page)).toBeGreaterThan(1900);
    });

    test("is left by Back to where the reader was", async ({ page }) => {
      await open(page, "off", "none", "&hook=none");
      await page.evaluate(() => window.scrollTo(0, 700));
      await settled(page);
      await jump(page);
      await page.goBack();
      await expect.poll(() => scrollY(page)).toBe(700);
      await settled(page);
      expect(await scrollY(page)).toBe(700);
    });
  });

  test("an entry without a state is restored by the browser", async ({ page }) => {
    await open(page, "off", "none", "&hook=none");
    await page.evaluate(() => window.scrollTo(0, 800));
    await settled(page);
    await page.evaluate(() => history.pushState(null, "", `${location.pathname}${location.search}&own=1`));
    await page.evaluate(() => window.scrollTo(0, 1600));
    await settled(page);
    await page.goBack();
    await expect.poll(() => scrollY(page)).toBe(800);
    await page.goForward();
    await expect.poll(() => scrollY(page)).toBe(1600);
    await settled(page);
    expect(await scrollY(page)).toBe(1600);
  });

  // Firefox restores the position of the other entry about every second time.
  test("coming back from another document finds the entry's own position", async ({ page }) => {
    for (let round = 0; round < 5; round++) {
      await open(page, "off");
      await page.evaluate(() => window.scrollTo(0, 1500));
      await settled(page);
      await go(page, `${FIXTURE}?loading=off&second=1`);
      await settled(page);
      await page.evaluate(() => window.scrollTo(0, 800));
      await settled(page);
      await page.goto("/examples/router-lazy-pages/late.js");
      await page.evaluate(() => void setTimeout(() => history.go(-2)));
      await page.waitForURL("**/router-lazy-pages.html?loading=off&preload=none");
      await expect(page.locator('[data-page="home"]')).toBeVisible();
      await expect.poll(() => scrollY(page)).toBe(1500);
      await settled(page);
      expect(await scrollY(page)).toBe(1500);
    }
  });

  test("an entry whose state the application replaces keeps its position", async ({ page }) => {
    await open(page, "off");
    await go(page, "/again");
    await expect(page.locator('[data-page="late"]')).toBeVisible();
    await wheel(page, 400);
    const left = await scrollY(page);
    expect(left).toBeGreaterThan(0);
    await page.evaluate(() => history.replaceState({ filter: 1 }, "", "/again?filter=1"));
    await page.goBack();
    await expect(page.locator('[data-page="home"]')).toBeVisible();
    await page.goForward();
    await expect(page.locator('[data-page="late"]')).toBeVisible();
    await expect.poll(() => scrollY(page)).toBe(left);
    expect(await page.evaluate(() => history.state.filter)).toBe(1);
  });

  test("a hash in the address the application is opened with is reached", async ({ page }) => {
    await page.goto(`${FIXTURE}?loading=off&mode=hash#${FIXTURE}#home-end`);
    await expect.poll(() => scrollY(page)).toBeGreaterThan(1000);
  });

  for (const hash of ["", "#home-end"]) {
    test(`a reload is where the reader was, whatever the hook returns for a new page ${hash}`, async ({ page }) => {
      await page.goto(`${FIXTURE}?loading=off${hash}`);
      await expect(page.locator('[data-page="home"]')).toBeVisible();
      await settled(page);
      await page.evaluate(() => window.scrollTo(0, 300));
      await settled(page);
      await page.reload();
      await page.waitForFunction(() => (window as never as { __ready?: boolean }).__ready === true);
      await page.waitForTimeout(300);
      expect(await scrollY(page)).toBe(300);
    });
  }

  test("the first page leaves a reader who scrolled the server's markup of it", async ({ page }) => {
    const release = await holdChunk(page);
    // Firefox and WebKit hold the load event back until the chunk is there.
    await page.goto(`${FIXTURE}?loading=off&first=lazy`, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => (window as never as { __ready?: boolean }).__ready === true);
    await settled(page);
    const y = await wheel(page, 600);
    release();
    await expect(page.locator('[data-page="late"]')).toBeAttached();
    await settled(page);
    expect(await scrollY(page)).toBe(y);
  });

  test("a hash inside an inner page that is still loading is reached once it arrives", async ({ page }) => {
    await open(page, "off");
    const release = await holdChunk(page);
    await go(page, "/outer/late#section");
    await expect(page.locator('[data-page="layout"]')).toBeVisible();
    release();
    await expect(page.locator('[data-page="late"]')).toBeAttached();
    const top = await sectionTop(page);
    expect(top).toBeGreaterThan(0);
    await expect.poll(() => scrollY(page)).toBe(top);
  });

  test("a hash can be measured on the new page", async ({ page }) => {
    await open(page, "off");
    const release = await holdChunk(page);
    await go(page, "/late#section");
    release();
    await expect(page.locator('[data-page="late"]')).toBeVisible();
    const top = await page.evaluate(() =>
      Math.round((document.getElementById("section") as HTMLElement).getBoundingClientRect().top + window.scrollY),
    );
    await expect.poll(() => scrollY(page)).toBe(top);
  });

  test("Back restores a position the page being left is too short for", async ({ page }) => {
    await open(page, "off");
    await go(page, "/late");
    await expect(page.locator('[data-page="late"]')).toBeVisible();
    await settled(page);
    await page.evaluate(() => window.scrollTo(0, 2500));
    await go(page, "/short");
    await expect(page.locator('[data-page="short"]')).toBeVisible();
    await settled(page);
    expect(await scrollY(page)).toBe(0);

    await page.goBack();
    await expect(page.locator('[data-page="late"]')).toBeVisible();
    await expect.poll(() => scrollY(page)).toBe(2500);
  });
});

test.describe("preloadStrategy", () => {
  /** How often the lazy page was requested. */
  function countRequests(page: Page): () => number {
    let count = 0;
    page.on("request", (request) => {
      if (request.url().endsWith("/router-lazy-pages/late.js")) count++;
    });
    return () => count;
  }

  test("none: coming into view and hovering load nothing", async ({ page }) => {
    const requests = countRequests(page);
    await open(page, "default");
    await page.hover("#link-late");
    await page.waitForTimeout(150);
    expect(requests()).toBe(0);
  });

  test("hover: loads when the pointer reaches the link, and the click uses it", async ({ page }) => {
    const requests = countRequests(page);
    await open(page, "default", "hover");
    await page.locator("#link-late").scrollIntoViewIfNeeded();
    await page.waitForTimeout(100);
    expect(requests()).toBe(0);
    await page.hover("#link-late");
    await expect.poll(requests).toBe(1);
    await page.click("#link-late");
    await expect(page.locator('[data-page="late"]')).toBeVisible();
    expect(requests()).toBe(1);
  });

  test("hover: loads when the link gets the keyboard focus", async ({ page }) => {
    const requests = countRequests(page);
    await open(page, "default", "hover");
    await page.focus("#link-late");
    await expect.poll(requests).toBe(1);
  });

  test("visible: loads when the reader scrolls to the link", async ({ page }) => {
    const requests = countRequests(page);
    await open(page, "default", "visible");
    await page.waitForTimeout(150);
    expect(requests()).toBe(0);
    await page.locator("#link-late").scrollIntoViewIfNeeded();
    await expect.poll(requests).toBe(1);
  });

  test("visible: loads for a link in view when its route is added later", async ({ page }) => {
    const requests = countRequests(page);
    await open(page, "off", "visible", "&links=top&late=unknown");
    await expect(page.locator("#link-late")).toBeInViewport();
    await page.waitForTimeout(100);
    expect(requests()).toBe(0);
    await page.evaluate(() => (window as never as Fixture).__lazy.addLate());
    await expect.poll(requests).toBe(1);
  });

  test.describe("on a touch screen", () => {
    test.use({ hasTouch: true });

    test("hover: a tap starts the load before its click, once", async ({ page }) => {
      const requests = countRequests(page);
      await open(page, "default", "hover");
      // The click never reaches the router: what loads the page is the touch.
      await page.evaluate(() =>
        document.getElementById("link-late")?.addEventListener("click", (e) => e.preventDefault(), true),
      );
      await page.tap("#link-late");
      await expect.poll(requests).toBe(1);
      await expect(page.locator('[data-page="home"]')).toBeVisible();
    });
  });
});

test("a preload that failed offline does not break the navigation after it", async ({ page, context }) => {
  await open(page, "default");
  await context.setOffline(true);
  await page.evaluate(() => (window as never as Fixture).__lazy.preloadRoute("/late"));
  await context.setOffline(false);
  await go(page, "/late");
  await expect(page.locator('[data-page="late"], .route-error')).toBeVisible();
  await expect(page.locator(".route-error")).toHaveCount(0);
});
