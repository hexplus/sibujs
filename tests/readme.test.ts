// The README, executed: its examples run, the names in its tables are exported where it
// says, and its links to this repository lead to a file. It named two dozen exports that
// did not exist, or not there, before this was checked.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as browser from "../browser";
import * as build from "../build";
import * as data from "../data";
import * as devtools from "../devtools";
import * as ecosystem from "../ecosystem";
import * as core from "../index";
import * as motion from "../motion";
import * as patterns from "../patterns";
import * as performance from "../performance";
import * as plugins from "../plugins";
import * as ssr from "../ssr";
import * as ssrDom from "../ssr-dom";
import * as testing from "../testing";
import * as widgets from "../widgets";

const ROOT = resolve(__dirname, "..");
const readme = readFileSync(resolve(ROOT, "README.md"), "utf8").replace(/\r\n/g, "\n");
const modules: Record<string, Record<string, unknown>> = {
  sibujs: core,
  "sibujs/browser": browser,
  "sibujs/build": build,
  "sibujs/data": data,
  "sibujs/devtools": devtools,
  "sibujs/ecosystem": ecosystem,
  "sibujs/motion": motion,
  "sibujs/patterns": patterns,
  "sibujs/performance": performance,
  "sibujs/plugins": plugins,
  "sibujs/ssr": ssr,
  "sibujs/ssr/dom": ssrDom,
  "sibujs/testing": testing,
  "sibujs/widgets": widgets,
};

/** The text under a heading, up to the next one. */
function section(heading: string): string {
  const [, text] = readme.split(`\n${heading}\n`);
  if (text === undefined) throw new Error(`README has no "${heading}"`);
  return text.split(/\n#+ /)[0];
}

/** Runs the first `js` example of a section, and returns what `names` are in it. */
function run(heading: string, names: string[] = [], files: Record<string, Record<string, unknown>> = {}) {
  const code = /```js\n([\s\S]*?)```/.exec(section(heading))?.[1] ?? "";
  const scope: Record<string, unknown> = {};
  const body = code
    .replace(/^import \{ (.*) \} from "(.*)";$/gm, (_all, list: string, from: string) => {
      for (const name of list.split(", ")) {
        const source = modules[from] ?? files[from];
        expect(source, from).toBeDefined();
        expect(source, `${name} of ${from}`).toHaveProperty(name);
        scope[name] = source[name];
      }
      return "";
    })
    .replace(/^export /gm, "");
  expect(body).not.toMatch(/^import /m);
  return new Function(...Object.keys(scope), `${body}\nreturn { ${names.join(", ")} };`)(...Object.values(scope));
}

const wait = (ms = 20) => new Promise((done) => setTimeout(done, ms));
const app = () => document.getElementById("app") as HTMLElement;
const press = (at: ParentNode, name: string) =>
  [...at.querySelectorAll<HTMLElement>("button, a")].find((el) => el.textContent === name)?.click();

afterEach(() => {
  core.dispose(document.body);
  document.body.replaceChildren();
  plugins.destroyRouter();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

describe("the examples run", () => {
  it("Quick start", async () => {
    document.body.innerHTML = '<div id="app"></div>';
    run("## Quick start");
    press(app(), "Increment");
    await wait();
    expect(app().textContent).toBe("Count: 1Twice that: 2Increment");
  });

  it("Writing elements", async () => {
    const { form, plain } = run("## Writing elements", ["form", "plain"]) as Record<string, HTMLElement>;
    expect(form.className).toBe("page");
    expect(plain.outerHTML).toBe("<div><h1>Only children</h1><p>No class, no props</p></div>");
    const field = form.querySelector("input") as HTMLInputElement;
    const next = form.querySelector("button") as HTMLButtonElement;
    expect(next.disabled).toBe(true);
    field.value = "a@example.com";
    field.dispatchEvent(new Event("input"));
    await wait();
    expect(next.disabled).toBe(false);
  });

  it("Lists and conditions", async () => {
    document.body.innerHTML = '<div id="app"></div>';
    run("## Lists and conditions");
    await wait();
    const rows = () => [...app().querySelectorAll("li")];
    const [first] = rows();
    expect(first.textContent).toBe("Read the README");
    (app().querySelector("input") as HTMLInputElement).value = "Write";
    press(app(), "Add");
    await wait();
    expect(rows().map((row) => row.textContent)).toEqual(["Read the README", "Write"]);
    expect(rows()[0]).toBe(first);
  });

  it("Data", async () => {
    const answer = vi.fn(async () => new Response('[{"name":"Ada"}]'));
    vi.stubGlobal("fetch", answer);
    const { Users } = run("## Data", ["Users"]);
    document.body.append(Users());
    expect(document.body.textContent).toContain("Loading");
    await wait();
    expect(document.querySelector("li")?.textContent).toBe("Ada");
    expect(document.body.textContent).not.toContain("Loading");
    press(document, "Reload");
    await wait();
    expect(answer).toHaveBeenCalledTimes(2);
  });

  it("Router", async () => {
    document.body.innerHTML = '<div id="app"></div>';
    run("## Router");
    await wait();
    expect(app().querySelector("h1")?.textContent).toBe("Home");
    press(app(), "User 7");
    await wait();
    expect(app().querySelector("h1")?.textContent).toBe("User 7");
    expect(window.location.pathname).toBe("/users/7");
  });

  it("Existing HTML", async () => {
    document.body.innerHTML = /```html\n([\s\S]*?)```/.exec(section("## Existing HTML"))?.[1] ?? "";
    run("## Existing HTML");
    press(document, "+1");
    await wait();
    expect(document.querySelector("output")?.textContent).toBe("1");
  });

  it("Server rendering", async () => {
    const routes = [
      { path: "/", component: () => core.h1("Home") },
      { path: "/old", redirect: "/" },
    ];
    const { handle } = run("## Server rendering", ["handle"], { "./routes.js": { routes } });
    const res = { redirect: vi.fn(), send: vi.fn(), status: vi.fn(() => res) } as Record<
      string,
      ReturnType<typeof vi.fn>
    >;
    await handle({ url: "/" }, res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.send.mock.calls[0][0]).toMatch(/<h1[^>]*>Home<\/h1>[\s\S]*src="\/assets\/main\.js"/);
    await handle({ url: "/old" }, res);
    expect(res.redirect.mock.calls[0][1]).toBe("/");
  });

  it("Entry points", () => {
    const remove = vi.fn();
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: remove }));
    const { Layout } = run("### Entry points", ["Layout"]);
    const root = Layout() as HTMLElement;
    document.body.append(root);
    expect(root.textContent).toBe("Small screen");
    core.dispose(root);
    expect(remove).toHaveBeenCalledOnce();
  });
});

describe("the tables name what is exported", () => {
  const names = (cell: string) => [...cell.matchAll(/`([\w$]+)`/g)].map(([, name]) => name);
  const rows = (heading: string) =>
    section(heading)
      .split("\n")
      .filter((line) => /^\| (?!Area|Import from)/.test(line))
      .map((line) => line.split("|").map((cell) => cell.trim()));

  it("the core", () => {
    const listed = rows("### `sibujs`, the core").flatMap(([, , exports]) => names(exports));
    expect(listed.length).toBeGreaterThan(40);
    expect(listed.filter((name) => !(name in core))).toEqual([]);
  });

  it("the entry points", () => {
    let from = "";
    const missing: string[] = [];
    const seen = new Set<string>();
    for (const [, entry, , exports] of rows("### Entry points")) {
      from = entry.replaceAll("`", "") || from;
      seen.add(from);
      for (const name of names(exports)) if (!(name in (modules[from] ?? {}))) missing.push(`${name} of ${from}`);
    }
    expect(missing).toEqual([]);
    expect([...seen, "sibujs"].sort()).toEqual(Object.keys(modules).sort());
  });
});

it("links to files of this repository and to its own headings", () => {
  const files = [...readme.matchAll(/github\.com\/hexplus\/sibujs\/(?:blob|tree)\/main\/([^)#]+)/g)].map(
    ([, file]) => file,
  );
  expect(files.length).toBeGreaterThan(8);
  expect(files.filter((file) => !existsSync(resolve(ROOT, file)))).toEqual([]);
  const anchors = [...readme.matchAll(/^#+ (.*)$/gm)].map(([, title]) => title.toLowerCase().replaceAll(" ", "-"));
  const inner = [...readme.matchAll(/\]\(#([^)]+)\)/g)].map(([, anchor]) => anchor);
  expect(inner.filter((anchor) => !anchors.includes(anchor))).toEqual([]);
});
