// @vitest-environment node
//
// Review 5.0.1, F21 and F05, in real Vite builds: routes are found from Vite's
// root, and a production build creates template elements through the runtime.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { build } from "vite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sibuRouteSplitting } from "../../src/build/routeSplitting";
import { sibuVitePlugin } from "../../src/build/vite";

const ROOT = resolve(__dirname, "../..");
const dirs: string[] = [];

function app(files: Record<string, string>): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "sibu-review-")));
  dirs.push(root);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  return root;
}

async function bundle(root: string, plugins: unknown[]) {
  const warnings: string[] = [];
  await build({
    root,
    configFile: false,
    logLevel: "silent",
    plugins: plugins as never,
    resolve: {
      alias: [
        { find: "sibujs/performance", replacement: join(ROOT, "performance.ts") },
        { find: "sibujs", replacement: join(ROOT, "index.ts") },
      ],
    },
    build: {
      outDir: join(root, "dist"),
      minify: false,
      rollupOptions: {
        input: join(root, "entry.ts"),
        onwarn: (w: { message?: string }) => void warnings.push(String(w.message)),
      },
    },
  });
  const assets = join(root, "dist/assets");
  return {
    warnings,
    files: readdirSync(assets),
    code: readdirSync(assets)
      .map((f) => readFileSync(join(assets, f), "utf8"))
      .join("\n"),
  };
}

const ROUTES = {
  "src/routes/index.ts": 'import { div } from "sibujs"; export default () => div("home-page");',
  "src/routes/users/[id].ts": 'import { div } from "sibujs"; export default () => div("user-page");',
  "entry.ts": 'import { routes } from "virtual:sibu-routes"; console.log(routes);',
};

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("sibuRouteSplitting and Vite's root", () => {
  it.each(["an unrelated folder", "the parent folder", "the application folder"])(
    "finds routes from %s",
    async (from) => {
      const root = app(ROUTES);
      const cwd = from.startsWith("an") ? ROOT : from.startsWith("the parent") ? dirname(root) : root;
      vi.spyOn(process, "cwd").mockReturnValue(cwd);
      const out = await bundle(root, [sibuRouteSplitting()]);
      expect(out.files.some((f) => f.startsWith("route-index"))).toBe(true);
      expect(out.files.some((f) => f.startsWith("route-users--id"))).toBe(true);
      expect(out.code).toContain("home-page");
      expect(out.code).toContain("user-page");
    },
    60_000,
  );

  it("takes an absolute routes folder", async () => {
    const root = app(ROUTES);
    const elsewhere = app({ "pages/about.ts": 'export default () => document.createTextNode("about-page");' });
    const out = await bundle(root, [sibuRouteSplitting({ routesDir: join(elsewhere, "pages") })]);
    expect(out.files.some((f) => f.startsWith("route-about"))).toBe(true);
    expect(out.code).toContain("about-page");
    expect(out.code).not.toContain("home-page");
  }, 60_000);

  it("says which folder is missing, and fails on one it cannot read", async () => {
    const root = app({ "entry.ts": ROUTES["entry.ts"] });
    const plugin = sibuRouteSplitting();
    plugin.configResolved({ root });
    const warn = vi.fn();
    expect(await plugin.load.call({ warn } as never, "\0virtual:sibu-routes")).toBe("export const routes = [];\n");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${root.replace(/\\/g, "/")}/src/routes`));

    const file = app({ "src/routes": "not a folder" });
    plugin.configResolved({ root: file });
    await expect(plugin.load("\0virtual:sibu-routes")).rejects.toThrow();
  });

  it("resolves dots and extra slashes in the routes folder", async () => {
    const root = app(ROUTES);
    const plugin = sibuRouteSplitting({ routesDir: "./src/../src//routes/" });
    plugin.configResolved({ root: `${root}/` });
    expect(await plugin.load("\0virtual:sibu-routes")).toContain(`"${root.replace(/\\/g, "/")}/src/routes/index.ts"`);
  });

  it("reloads for route files under the root only", () => {
    const root = app(ROUTES);
    const plugin = sibuRouteSplitting();
    plugin.configResolved({ root });
    const reload = (file: string) => {
      const send = vi.fn();
      plugin.handleHotUpdate?.({
        file,
        server: { moduleGraph: { invalidateModule: () => {}, getModuleById: () => ({}) }, ws: { send } },
      });
      return send.mock.calls.length > 0;
    };
    expect(reload(join(root, "src/routes/users/[id].ts"))).toBe(true);
    expect(reload(join(root, "src/routes/index.ts").replace(/\\/g, "/"))).toBe(true);
    expect(reload(join(root, "src/routes-old/index.ts"))).toBe(false);
    expect(reload(join(root, "packages/other/src/routes/index.ts"))).toBe(false);
  });
});

describe("compiled templates in a production build", () => {
  it("create their elements through the runtime", async () => {
    const root = app({
      "entry.ts":
        'import { html, mount } from "sibujs"; mount(() => html`<div class="compiled"><span>hi</span></div>`, document.body);',
    });
    const out = await bundle(root, [sibuVitePlugin()]);
    const fn = /function __sibujs\$t0\([^)]*\) \{[\s\S]*?return e0;/.exec(out.code)?.[0] ?? "";
    expect(fn).toContain('setAttribute("class", "compiled")');
    expect(fn).not.toContain("document.createElement(");
    expect(fn).toMatch(/const e0 = \w+\("div"\)/);
  }, 60_000);
});
