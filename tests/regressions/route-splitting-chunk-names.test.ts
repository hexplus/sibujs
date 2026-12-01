// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sibuRouteSplitting } from "../../src/build/routeSplitting";

// `chunkPrefix` only wrote a `webpackChunkName` magic comment, which Rollup and
// Rolldown ignore: under Vite the route chunks were named after the file
// (`about-[hash].js`, `_id_-[hash].js`). The plugin now names them through the
// `[name]` slot of `output.chunkFileNames`.

let root = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "sibu-route-chunks-"));
  mkdirSync(join(root, "routes", "users"), { recursive: true });
  writeFileSync(join(root, "routes", "about.ts"), "export default () => 'about';\n");
  writeFileSync(join(root, "routes", "users", "[id].ts"), "export default () => 'user';\n");
  writeFileSync(join(root, "main.ts"), 'import { routes } from "virtual:sibu-routes";\nconsole.log(routes);\n');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

async function chunkFiles(plugin: ReturnType<typeof sibuRouteSplitting>, chunkFileNames?: string): Promise<string[]> {
  const { build } = await import("vite");
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
  try {
    const result = await build({
      root,
      configFile: false,
      logLevel: "silent",
      // No cast: the plugin's declared shape must stay assignable to Vite's `Plugin`.
      plugins: [plugin],
      build: {
        write: false,
        minify: false,
        rollupOptions: {
          input: join(root, "main.ts"),
          external: ["sibujs"],
          output: chunkFileNames ? { chunkFileNames } : {},
        },
      },
    });
    const outputs = (Array.isArray(result) ? result : [result]) as Array<{
      output: Array<{ type: string; fileName: string; isEntry?: boolean }>;
    }>;
    return outputs
      .flatMap((r) => r.output)
      .filter((o) => o.type === "chunk" && !o.isEntry)
      .map((o) => o.fileName)
      .sort();
  } finally {
    cwd.mockRestore();
  }
}

describe("sibuRouteSplitting chunkPrefix under Vite", () => {
  it("names each route chunk with the prefix, inside Vite's default pattern", async () => {
    const files = await chunkFiles(sibuRouteSplitting({ routesDir: "routes" }));
    expect(files).toHaveLength(2);
    expect(files[0]).toMatch(/^assets\/route-about-[\w-]+\.js$/);
    expect(files[1]).toMatch(/^assets\/route-users--id-[\w-]+\.js$/);
  }, 30_000);

  it("honors a custom prefix and a custom chunkFileNames pattern", async () => {
    const files = await chunkFiles(sibuRouteSplitting({ routesDir: "routes", chunkPrefix: "page." }), "js/[name].js");
    expect(files).toEqual(["js/page.about.js", "js/page.users--id.js"]);
  }, 30_000);

  it("without the plugin's output hook the comment alone does not name the chunks", async () => {
    const plugin = sibuRouteSplitting({ routesDir: "routes" });
    const { outputOptions: _ignored, ...withoutHook } = plugin;
    const files = await chunkFiles(withoutHook as ReturnType<typeof sibuRouteSplitting>, "js/[name].js");
    expect(files.some((f) => f.includes("route-"))).toBe(false);
  }, 30_000);
});
