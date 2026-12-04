import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateImportMap } from "../../src/build/cdn";
import { createWebpackConfig } from "../../src/build/webpack";
import { span } from "../../src/core/rendering/html";
import { effect } from "../../src/core/signals/effect";
import { signal } from "../../src/core/signals/signal";
import { getSubscriberCount } from "../../src/devtools/introspect";
import { clearWasmCache, wasm } from "../../src/platform/wasm";
import { worker, workerFn } from "../../src/platform/worker";
import { bundlerMetadata, createTestHarness } from "../../src/plugins/ecosystem";

const pkg = JSON.parse(readFileSync(path.resolve(__dirname, "../../package.json"), "utf8"));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("createWebpackConfig: output.path", () => {
  const outputPath = (dir?: string) =>
    (createWebpackConfig(dir === undefined ? {} : { outputPath: dir }).output as { path: string }).path;

  it("is absolute, from the working directory", () => {
    expect(outputPath()).toBe(path.resolve("dist"));
    expect(outputPath("build")).toBe(path.resolve("build"));
    expect(outputPath("./out/../web")).toBe(path.resolve("web"));
    for (const dir of [outputPath(), outputPath("build")]) expect(path.isAbsolute(dir)).toBe(true);
  });

  it("keeps an absolute path", () => {
    const absolute = path.resolve("somewhere", "else");
    expect(outputPath(absolute)).toBe(absolute);
  });

  it("does not need Node to build the object", () => {
    vi.stubGlobal("process", undefined);
    expect(outputPath("build")).toBe("build");
  });
});

describe("bundlerMetadata.generateImportMap", () => {
  it("maps every ESM entry of the package, and only those", () => {
    const expected: Record<string, string> = {};
    for (const [key, entry] of Object.entries<{ import?: string }>(pkg.exports)) {
      if (!entry.import) continue;
      expected[`sibujs${key.slice(1)}`] = `/node_modules/sibujs/${entry.import.slice(2)}`;
    }
    expect(bundlerMetadata.generateImportMap()).toEqual(expected);
  });

  it("agrees with the import map of sibujs/build, with or without a final slash", () => {
    const { imports } = generateImportMap("https://cdn.example/sibujs");
    expect(bundlerMetadata.generateImportMap("https://cdn.example/sibujs/")).toEqual(imports);
    expect(bundlerMetadata.generateImportMap("https://cdn.example/sibujs")).toEqual(imports);
  });

  it("works when taken off the object", () => {
    const { generateImportMap: generate } = bundlerMetadata;
    expect(generate("/x/").sibujs).toBe("/x/dist/index.js");
  });
});

describe("createTestHarness", () => {
  const [value, setValue] = signal("a");

  it("teardown() disposes what was rendered", () => {
    const h = createTestHarness();
    h.setup();
    const el = h.render(() => span(value));
    expect(getSubscriberCount(value)).toBe(1);
    h.teardown();
    expect(getSubscriberCount(value)).toBe(0);
    setValue("b");
    expect(el.textContent).toBe("a");
    expect(h.getContainer().isConnected).toBe(false);
    expect(() => h.teardown()).not.toThrow();
  });

  it("teardown() also disposes a container a test detached itself", () => {
    const h = createTestHarness();
    h.setup();
    h.render(() => span(value));
    h.getContainer().remove();
    h.teardown();
    expect(getSubscriberCount(value)).toBe(0);
  });

  it("setup() replaces the container of a test that was not torn down", () => {
    const h = createTestHarness();
    const first = h.setup();
    h.render(() => span(value));
    const second = h.setup();
    expect(second).not.toBe(first);
    expect(first.isConnected).toBe(false);
    expect(getSubscriberCount(value)).toBe(0);
    h.teardown();
  });

  it("teardown() before setup() does nothing", () => {
    expect(() => createTestHarness().teardown()).not.toThrow();
  });
});

describe("a worker that failed", () => {
  let fail!: () => void;
  const posted: unknown[] = [];
  beforeEach(() => {
    posted.length = 0;
    vi.stubGlobal(
      "Worker",
      class {
        addEventListener(type: string, cb: (e: unknown) => void) {
          if (type === "error") fail = () => cb({ message: "boom" });
        }
        postMessage(data: unknown) {
          posted.push(data);
        }
        terminate() {}
      },
    );
    URL.createObjectURL = vi.fn(() => "blob:x");
    URL.revokeObjectURL = vi.fn();
  });

  it("workerFn(): a run() that a reader of loading starts is refused, not lost", async () => {
    const w = workerFn((n: number) => n);
    let late: Promise<number> | undefined;
    const first = w.run(1);
    const stop = effect(() => {
      if (!w.loading()) late ??= w.run(2);
    });
    const firstFailed = expect(first).rejects.toThrow("boom");
    fail();
    await firstFailed;
    await expect(late).rejects.toThrow("not available");
    expect(posted).toEqual([[1]]);
    expect(w.loading()).toBe(false);
    stop();
  });

  it("worker(): publishes the error and loading together, and takes no more posts", () => {
    const w = worker(() => {});
    w.post(1);
    const seen: string[] = [];
    const stop = effect(() => {
      seen.push(`${w.error()?.message} ${w.loading()}`);
      if (w.error()) w.post(2);
    });
    fail();
    expect(seen).toEqual(["undefined true", "boom false"]);
    expect(posted).toEqual([1]);
    stop();
  });
});

describe("wasm(): a reader that reloads", () => {
  it("loads once, not once more for the run it replaced", async () => {
    clearWasmCache();
    const compile = vi.spyOn(WebAssembly, "compile").mockImplementation(async () => ({}) as never);
    vi.spyOn(WebAssembly, "instantiate").mockImplementation((async () => ({ exports: {} })) as never);
    const w = wasm(new Uint8Array([0]));
    await vi.waitFor(() => expect(w.loading()).toBe(false));
    expect(compile).toHaveBeenCalledTimes(1);
    let once = true;
    const stop = effect(() => {
      if (w.loading() && once) {
        once = false;
        void w.reload();
      }
    });
    await w.reload();
    await vi.waitFor(() => expect(w.ready()).toBe(true));
    expect(compile).toHaveBeenCalledTimes(2);
    stop();
  });
});
