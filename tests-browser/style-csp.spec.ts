/**
 * Styles under `style-src 'self'`: no violation, and every declaration
 * applies. Only a real browser enforces the policy.
 */
import { expect, test } from "@playwright/test";

const PAGE = "/__style-csp.html";
const markup = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="style-src 'self'">
<div id="server" style="display: none">server</div><div id="root"></div>`;

test("style props, bindings and template expressions apply without a violation", async ({ page }) => {
  await page.route(`**${PAGE}`, (route) => route.fulfill({ contentType: "text/html", body: markup }));
  await page.goto(PAGE);
  const result = await page.evaluate(async () => {
    const core = await import(/* @vite-ignore */ `${location.origin}/dist/index.js`);
    const perf = await import(/* @vite-ignore */ `${location.origin}/dist/performance.js`);
    const { div, svg, html, signal, mount, bindDynamic } = core;
    const violations: string[] = [];
    addEventListener("securitypolicyviolation", (e) => violations.push(`${e.violatedDirective} ${e.blockedURI}`));

    const root = document.getElementById("root") as HTMLElement;
    const [hidden, setHidden] = signal(true);
    const text = () => (hidden() ? "display: none" : "display: inline-block");
    const bound = document.createElement("div");
    const attrs = document.createElement("div");
    // Markup the policy already blocked: the attribute text is there or not,
    // depending on the engine, and none of it applies.
    const server = document.getElementById("server") as HTMLElement;
    const nodes: Record<string, Element> = {
      text: div({ style: "display: none" }),
      object: div({ style: { display: "none" } }),
      getter: div({ style: text }),
      svg: svg({ style: "display: none" }),
      expression: html`<div style=${"display: none"}></div>`,
      mixed: html`<div style="color: red; ${"display: none"}"></div>`,
      bound,
      attrs,
      server,
    };
    mount(() => div(Object.values(nodes).filter((n) => n !== server)), root);
    bindDynamic(bound, "style", text);
    perf.bindAttrs(attrs, { style: "display: none" });
    perf.bindAttrs(server, { style: "display: none" });

    const display = () =>
      Object.fromEntries(Object.entries(nodes).map(([name, node]) => [name, getComputedStyle(node).display]));
    const first = display();
    setHidden(false);
    const second = display();
    await new Promise((r) => setTimeout(r, 50));
    return { first, second, violations };
  });

  expect(Object.values(result.first)).toEqual(Array(9).fill("none"));
  expect(result.second.getter).toBe("inline-block");
  expect(result.second.bound).toBe("inline-block");
  expect(result.violations).toEqual([]);
});

test("a form with a field named style takes every style form without a violation", async ({ page }) => {
  await page.route(`**${PAGE}`, (route) => route.fulfill({ contentType: "text/html", body: markup }));
  await page.goto(PAGE);
  const result = await page.evaluate(async () => {
    const core = await import(/* @vite-ignore */ `${location.origin}/dist/index.js`);
    const { div, form, input, html, signal, mount, bindDynamic, show } = core;
    const violations: string[] = [];
    addEventListener("securitypolicyviolation", (e) => violations.push(`${e.violatedDirective} ${e.blockedURI}`));

    const [value, setValue] = signal("none");
    const css = () => `display: ${value()}`;
    const field = () => input({ name: "style" });
    const bound = form([field()]);
    const forms: Record<string, HTMLFormElement> = {
      // The field is already there when the style is written, and shadows
      // `form.style`.
      text: form({ style: "display: none" }, [field()]),
      getter: form({ style: () => css() }, [field()]),
      expression: html`<form style=${() => css()}><input name="style"></form>`,
      object: form({ style: { display: "none" } }, [field()]),
      objectValue: form({ style: { display: () => value() } }, [field()]),
      objectGetter: form({ style: () => ({ display: value() }) }, [field()]),
      // Alternates between the two forms a getter may return.
      eitherGetter: form({ style: () => (value() === "none" ? css() : { display: value() }) }, [field()]),
      shown: show(() => value() !== "none", form([field()])),
      bound,
    };
    mount(() => div(Object.values(forms)), document.getElementById("root") as HTMLElement);
    bindDynamic(bound, "style", () => css());

    const display = () =>
      Object.fromEntries(Object.entries(forms).map(([name, node]) => [name, getComputedStyle(node).display]));
    const shadowed = Object.values(forms).every((node) => (node.style as unknown) instanceof HTMLInputElement);
    const first = display();
    setValue("inline-block");
    const second = display();
    setValue("none");
    const third = display();
    await new Promise((r) => setTimeout(r, 50));
    return { shadowed, first, second, third, violations };
  });

  expect(result.shadowed).toBe(true);
  expect(result.violations).toEqual([]);
  expect(new Set(Object.values(result.first))).toEqual(new Set(["none"]));
  expect(result.second).toEqual({
    text: "none",
    getter: "inline-block",
    expression: "inline-block",
    object: "none",
    objectValue: "inline-block",
    objectGetter: "inline-block",
    eitherGetter: "inline-block",
    // `show()` leaves the display to the stylesheet.
    shown: "block",
    bound: "inline-block",
  });
  expect(result.third).toEqual(result.first);
});

test("the wrapper of a server-rendered island gets its style when the island activates", async ({ page }) => {
  // Built and rendered as on a server: no DOM library, no browser.
  const core = await import("../dist/index.js");
  const { island, renderToStringAsync } = await import("../dist/ssr.js");
  const Item = (props: { label: string }) => core.div({ class: "item", style: { flex: "1 1 0" } }, props.label);
  const { html: body } = await renderToStringAsync(() =>
    core.div({ id: "row" }, [island("item", Item, { label: "one" }, {})]),
  );
  expect(body).toContain('style="display: contents"');
  await page.route(`**${PAGE}`, (route) =>
    route.fulfill({ contentType: "text/html", body: markup.replace('<div id="root">', `<div id="root">${body}`) }),
  );
  await page.goto(PAGE);
  const result = await page.evaluate(async () => {
    const { div, registerIsland, mountIslands } = await import(
      /* @vite-ignore */ `${location.origin}/dist/index.js`
    );
    const { islandComponent } = await import(/* @vite-ignore */ `${location.origin}/dist/ssr.js`);
    const violations: string[] = [];
    addEventListener("securitypolicyviolation", (e) => violations.push(`${e.violatedDirective} ${e.blockedURI}`));

    const row = document.getElementById("row") as HTMLElement;
    row.style.cssText = "display: flex; width: 400px";
    const wrapper = document.querySelector("[data-sibu-island=item]") as HTMLElement;
    const item = wrapper.firstElementChild as HTMLElement;
    const read = () => ({
      wrapper: getComputedStyle(wrapper).display,
      fillsRow: item.offsetWidth === row.clientWidth,
    });
    const before = read();
    registerIsland(
      "item",
      islandComponent((props: { label: string }) => div({ class: "item", style: { flex: "1 1 0" } }, props.label)),
    );
    mountIslands();
    await new Promise((r) => setTimeout(r, 50));
    return { before, after: read(), adopted: wrapper.firstElementChild === item, violations };
  });

  // The policy blocks the attribute of the server markup.
  expect(result.before).toEqual({ wrapper: "block", fillsRow: false });
  // The item, not the wrapper, is the flex item of the row.
  expect(result.after).toEqual({ wrapper: "contents", fillsRow: true });
  expect(result.adopted).toBe(true);
  expect(result.violations).toEqual([]);
});

test("a wrapper written by hand keeps its own box when its style was blocked", async ({ page }) => {
  const body = `${markup}<div id="hand" data-sibu-island="hand" style="--accent: red">text</div>`;
  await page.route(`**${PAGE}`, (route) => route.fulfill({ contentType: "text/html", body }));
  await page.goto(PAGE);
  const result = await page.evaluate(async () => {
    const { div, registerIsland, mountIslands } = await import(
      /* @vite-ignore */ `${location.origin}/dist/index.js`
    );
    const { islandComponent } = await import(/* @vite-ignore */ `${location.origin}/dist/ssr.js`);
    const wrapper = document.getElementById("hand") as HTMLElement;
    const read = () => [getComputedStyle(wrapper).display, wrapper.getAttribute("style")];
    const before = read();
    registerIsland(
      "hand",
      islandComponent(() => div("text")),
    );
    mountIslands();
    await new Promise((r) => setTimeout(r, 50));
    return { before, after: read(), active: wrapper.hasAttribute("data-sibu-hydrated") };
  });
  expect(result.active).toBe(true);
  expect(result.before[0]).toBe("block");
  expect(result.after).toEqual(result.before);
});
