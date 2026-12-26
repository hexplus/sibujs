// @vitest-environment node
//
// A development build with `prerender.server` must not report the
// pre-renderer's own second copy of the reactive runtime.
//
// The app is laid out as a real one: `sibujs` is an installed package (bundled
// here from the source, so a stale `dist/` cannot decide the result), and
// `vite build --mode development` runs in its own process, without the test
// runner's environment variables, which silence the same warning.
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuild } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DUPLICATE = "Multiple instances of the reactive runtime";
let app: string;

/** Bundle the source as an installed package that reports `version`. */
async function installSibujs(name: string, version: string): Promise<void> {
  const dir = join(app, "node_modules", name);
  await esbuild({
    entryPoints: ["index.ts", "build.ts", "ssr.ts", "plugins.ts"].map((f) => join(ROOT, f)),
    outdir: dir,
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "node",
    packages: "external",
    define: { __SIBU_VERSION__: JSON.stringify(version) },
    logLevel: "silent",
  });
  const exports = { ".": "./index.js", "./build": "./build.js", "./ssr": "./ssr.js", "./plugins": "./plugins.js" };
  await writeFile(join(dir, "package.json"), JSON.stringify({ name, version, type: "module", exports }));
}

const viteConfig = (alias: string) => `
import { sibuVitePlugin } from "sibujs/build";
export default {
  resolve: { alias: ${alias} },
  ssr: { noExternal: ["sibujs-other"] },
  plugins: [sibuVitePlugin({ prerender: { server: "src/routes.js", sitemap: false } })],
};
`;

/** `vite build --mode development`, as a user runs it. */
function viteBuild(config: string, outDir: string): Promise<{ code: number | null; output: string }> {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^(VITEST|JEST|NODE_ENV$)/.test(name)) delete env[name];
  const cli = join(ROOT, "node_modules/vite/bin/vite.js");
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [cli, "build", "--mode", "development", "--config", config, "--outDir", outDir],
      {
        cwd: app,
        env,
      },
    );
    let output = "";
    child.stdout.on("data", (d) => {
      output += d;
    });
    child.stderr.on("data", (d) => {
      output += d;
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, output }));
  });
}

beforeAll(async () => {
  app = await mkdtemp(join(tmpdir(), "sibu-prerender-dup-"));
  await mkdir(join(app, "src"), { recursive: true });
  await Promise.all([installSibujs("sibujs", "1.0.0"), installSibujs("sibujs-other", "2.0.0")]);
  await symlink(join(ROOT, "node_modules/vite"), join(app, "node_modules/vite"), "junction");
  const files = {
    "package.json": '{ "type": "module" }',
    "index.html":
      '<!doctype html><html><head><title>T</title></head><body><div id="app"></div><script type="module" src="/src/main.js"></script></body></html>',
    "src/routes.js":
      'import { div } from "sibujs";\nexport const routes = [{ path: "/", component: () => div("prerendered"), head: { title: "Home" } }];\n',
    "src/main.js":
      'import { mount } from "sibujs";\nimport { createRouter, Route } from "sibujs/plugins";\nimport { routes } from "./routes.js";\ncreateRouter(routes);\nmount(() => Route(), document.getElementById("app"));\n',
    "vite.config.js": viteConfig("{}"),
    "vite.mismatch.config.js": viteConfig('[{ find: /^sibujs(?=\\/|$)/, replacement: "sibujs-other" }]'),
  };
  for (const [name, text] of Object.entries(files)) await writeFile(join(app, name), text);
}, 60_000);

afterAll(async () => {
  if (!app) return;
  // The link first, so that removing the app cannot reach what it points at.
  await unlink(join(app, "node_modules/vite")).catch(() => {});
  await rm(app, { recursive: true, force: true });
});

describe("development build with prerender.server", () => {
  it("does not report the pre-renderer's own copy of the runtime", async () => {
    const { code, output } = await viteBuild("vite.config.js", "dist");
    expect(code, output).toBe(0);
    expect(await readFile(join(app, "dist/index.html"), "utf8")).toContain("prerendered");
    expect(output).not.toContain(DUPLICATE);
    // The browser bundle keeps its check: a real duplicate there still warns.
    const assets = await readdir(join(app, "dist/assets"));
    const scripts = await Promise.all(
      assets.filter((f) => f.endsWith(".js")).map((f) => readFile(join(app, "dist/assets", f), "utf8")),
    );
    expect(scripts.join("\n")).toContain(DUPLICATE);
  }, 60_000);

  it("still reports an app that renders with a different version", async () => {
    const { code, output } = await viteBuild("vite.mismatch.config.js", "dist-mismatch");
    expect(code, output).toBe(0);
    expect(output).toContain(DUPLICATE);
    expect(output).toContain("active: 1.0.0, duplicate: 2.0.0");
  }, 60_000);
});
