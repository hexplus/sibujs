// @vitest-environment node
//
// Pre-render write safety:
//  - every destination (routes and generated files) is distinct, checked
//    before anything is written, so a route cannot be silently replaced by
//    sitemap.xml, robots.txt, the shell, 404.html or redirects.json;
//  - a write never leaves the output dir through a symbolic link, whether the
//    link is a directory on the way or the target file itself.

import * as fs from "node:fs/promises";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertDistinctOutputs, writeInsideOutDir } from "../src/build/prerender";

let base: string;
let outDir: string;
let outside: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "sibu-prerender-safety-"));
  outDir = path.join(base, "dist");
  outside = path.join(base, "outside");
  await mkdir(outDir, { recursive: true });
  await mkdir(outside, { recursive: true });
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

/** Create a link, or report that this platform/user cannot. */
async function tryLink(target: string, at: string, kind: "dir" | "file"): Promise<boolean> {
  try {
    await symlink(target, at, kind === "dir" && process.platform === "win32" ? "junction" : kind);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EPERM") return false;
    throw err;
  }
}

describe("assertDistinctOutputs", () => {
  it("refuses a route aimed at a generated file", () => {
    expect(() =>
      assertDistinctOutputs(path, outDir, [
        { file: "sitemap.xml", owner: '"/feed"' },
        { file: "sitemap.xml", owner: "the sitemap (`sitemap`)" },
      ]),
    ).toThrow(/"\/feed" and the sitemap .* both be written to sitemap\.xml/);
  });

  it("compares resolved destinations", () => {
    expect(() =>
      assertDistinctOutputs(path, outDir, [
        { file: "a/../robots.txt", owner: '"/r"' },
        { file: "robots.txt", owner: "robots.txt (`robots`)" },
      ]),
    ).toThrow(/both be written/);
  });

  it("accepts distinct destinations", () => {
    expect(() =>
      assertDistinctOutputs(path, outDir, [
        { file: "index.html", owner: '"/"' },
        { file: "about/index.html", owner: '"/about"' },
        { file: "200.html", owner: "the SPA shell" },
      ]),
    ).not.toThrow();
  });

  it("still refuses a destination outside the output dir", () => {
    expect(() => assertDistinctOutputs(path, outDir, [{ file: "../x.html", owner: '"/x"' }])).toThrow(
      /resolves outside/,
    );
  });
});

describe("writeInsideOutDir", () => {
  it("writes a nested file inside the output dir", async () => {
    await writeInsideOutDir(fs, path, outDir, "deep/page/index.html", "<p>ok</p>");
    expect(await readFile(path.join(outDir, "deep/page/index.html"), "utf8")).toBe("<p>ok</p>");
  });

  it("refuses to write through a symlinked directory that leads outside", async () => {
    if (!(await tryLink(outside, path.join(outDir, "linked"), "dir"))) return;
    await expect(writeInsideOutDir(fs, path, outDir, "linked/index.html", "x")).rejects.toThrow(/symbolic link/);
    await expect(writeInsideOutDir(fs, path, outDir, "linked/new/dir/index.html", "x")).rejects.toThrow(
      /symbolic link/,
    );
    await expect(readFile(path.join(outside, "index.html"), "utf8")).rejects.toThrow();
    await expect(fs.stat(path.join(outside, "new"))).rejects.toThrow();
  });

  it("refuses to write through a symlinked target file", async () => {
    const victim = path.join(outside, "victim.txt");
    await writeFile(victim, "original", "utf8");
    if (!(await tryLink(victim, path.join(outDir, "robots.txt"), "file"))) return;
    await expect(writeInsideOutDir(fs, path, outDir, "robots.txt", "overwritten")).rejects.toThrow(/symbolic link/);
    expect(await readFile(victim, "utf8")).toBe("original");
  });

  it("allows a symlinked directory that stays inside the output dir", async () => {
    await mkdir(path.join(outDir, "real"), { recursive: true });
    if (!(await tryLink(path.join(outDir, "real"), path.join(outDir, "alias"), "dir"))) return;
    await writeInsideOutDir(fs, path, outDir, "alias/index.html", "inside");
    expect(await readFile(path.join(outDir, "real/index.html"), "utf8")).toBe("inside");
  });
});
