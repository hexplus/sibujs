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
