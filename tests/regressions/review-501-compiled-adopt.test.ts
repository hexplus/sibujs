// Review 5.0.1, F05: a compiled template takes over the server's nodes during an
// adopting hydration, exactly as the same template does uncompiled.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compileHtmlTemplates } from "../../src/build/compileTemplates";
import { when } from "../../src/core/rendering/directives";
import { dispose } from "../../src/core/rendering/dispose";
import { signal } from "../../src/core/signals/signal";
import { hydrateAdopt } from "../../src/platform/hydrateAdopt";
import { renderToStringAsync } from "../../src/platform/ssrAsync";
import { runModule } from "../helpers/buildTransformHarness";

type Make = (env: Record<string, unknown>) => () => HTMLElement;

/** One template, as the runtime runs it and as the compiler writes it. */
function both(template: string): { runtime: Make; compiled: Make } {
  const source = `import { html } from "sibujs";\nexport default (env) => () => html\`${template}\`;`;
  const out = compileHtmlTemplates(source);
  expect(out.code).toBeTruthy();
  return { runtime: runModule<Make>(source), compiled: runModule<Make>(out.code as string) };
}

let host: HTMLElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(() => {
  dispose(host);
  host.remove();
  vi.restoreAllMocks();
});

async function takeover(server: () => HTMLElement, client: () => HTMLElement, edit?: () => void) {
  const page = await renderToStringAsync(server, { hydration: "adopt" });
  host.innerHTML = page.html;
  edit?.();
  const before = Array.from(host.querySelectorAll("*"));
  const mismatches: unknown[] = [];
  const result = await hydrateAdopt(client, host, { onMismatch: (m) => void mismatches.push(m) });
  const after = Array.from(host.querySelectorAll("*"));
  return { html: page.html, before, after, mismatches, result };
}

const TEMPLATES: Record<string, string> = {
  static: "<div><span>hello</span></div>",
  attributes: '<a class=${env.cls} href="/x" data-a="1-${env.word}"><b>${env.word}</b></a>',
  children: "<section><p>${env.text}</p><ul>${env.items()}</ul></section>",
  "reactive child": "<div><i>a</i>${env.node}<em>b</em></div>",
  svg: '<div><svg viewBox="0 0 1 1"><g><path d="M0 0"/></g></svg></div>',
  wrapper: "<p>one</p><p>two</p>",
  "a branch between elements": "<main><h1>t</h1>${env.branch()}<footer>f</footer></main>",
};

function env() {
  const [word, setWord] = signal("w");
  const [open] = signal(true);
  const inner = both("<strong>${env.word}</strong>");
  const li = both("<li>${env.n}</li>");
  return {
    inner,
    setWord,
    make: (kind: "runtime" | "compiled") => ({
      cls: () => `c-${word()}`,
      word: "v",
      text: word,
      items: () => [1, 2].map((n) => li[kind]({ n })()),
      node: () => inner[kind]({ word: word() })(),
      branch: () => when(open, () => inner[kind]({ word })()),
    }),
  };
}

describe("compiled templates and adopting hydration", () => {
  it.each(Object.entries(TEMPLATES))("keeps every server node: %s", async (_name, template) => {
    const t = both(template);
    const e = env();
    const kinds = { runtime: t.runtime(e.make("runtime")), compiled: t.compiled(e.make("compiled")) };
    const expected = await takeover(kinds.runtime, kinds.runtime);
    dispose(host);
    const actual = await takeover(kinds.compiled, kinds.compiled);
    expect(actual.html).toBe(expected.html);
    expect(actual.mismatches).toEqual([]);
    expect(actual.result.adopted).toBe(expected.result.adopted);
    expect(actual.result.adopted).toBe(actual.before.length);
    expect(actual.after).toEqual(actual.before);
    for (let i = 0; i < actual.after.length; i++) expect(actual.after[i]).toBe(actual.before[i]);
  });

  it("mixes: a runtime server page taken over by compiled code, and the other way", async () => {
    const t = both(TEMPLATES.children);
    const e = env();
    for (const [a, b] of [
      ["runtime", "compiled"],
      ["compiled", "runtime"],
    ] as const) {
      const out = await takeover(t[a](e.make(a)), t[b](e.make(b)));
      expect(out.mismatches).toEqual([]);
      for (let i = 0; i < out.after.length; i++) expect(out.after[i]).toBe(out.before[i]);
      dispose(host);
    }
  });

  it("stays live after the takeover", async () => {
    const t = both(TEMPLATES.children);
    const e = env();
    const app = t.compiled(e.make("compiled"));
    await takeover(app, app);
    e.setWord("later");
    expect(host.querySelector("p")?.textContent).toBe("later");
  });

  it("keeps what was typed before the takeover", async () => {
    const app = both('<form><input name="q" class=${env.cls}></form>').compiled({ cls: () => "c" });
    const out = await takeover(app, app, () => {
      (host.querySelector("input") as HTMLInputElement).value = "typed";
    });
    expect(out.mismatches).toEqual([]);
    expect((host.querySelector("input") as HTMLInputElement).value).toBe("typed");
  });

  it("still builds new nodes without a hydration", () => {
    const app = both(TEMPLATES.static).compiled({});
    expect(app()).not.toBe(app());
    expect(app().outerHTML).toBe("<div><span>hello</span></div>");
  });
});
