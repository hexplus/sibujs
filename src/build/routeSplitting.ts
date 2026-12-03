/**
 * Vite plugin for automatic route-based code splitting.
 * Scans a routes directory and generates lazy-loaded route definitions.
 */

export interface RouteSplittingOptions {
  /**
   * Directory containing route files (default: "src/routes"). A relative one
   * starts from Vite's `root`.
   */
  routesDir?: string;
  /** Glob patterns to exclude */
  exclude?: string[];
  /**
   * Prefix of each route's chunk name (default: "route-"); the rest is the
   * route file's path, e.g. `route-users--id` for `users/[id].ts`. Under Vite
   * (Rollup or Rolldown) the plugin puts the name in the chunk's `[name]`
   * placeholder of `build.rollupOptions.output.chunkFileNames`, keeping your
   * pattern (default `assets/[name]-[hash].js`); the generated imports also
   * carry a `webpackChunkName` comment for webpack.
   */
  chunkPrefix?: string;
}

/** The part of Rollup's / Rolldown's `PreRenderedChunk` this plugin reads. */
interface RouteChunkInfo {
  name: string;
  facadeModuleId: string | null;
}

/** `output.chunkFileNames` as Rollup and Rolldown accept it. */
type ChunkFileNames = string | ((chunkInfo: never) => string);

interface RouteEntry {
  /** URL path pattern (e.g., "/users/:id") */
  path: string;
  /** Path of the route file inside the routes directory */
  importPath: string;
  /** Generated chunk name */
  chunkName: string;
  /** Whether route has dynamic segments */
  isDynamic: boolean;
}

/**
 * Convert a file path within the routes directory to a URL pattern.
 *
 * Conventions:
 * - index.ts -> /
 * - about.ts -> /about
 * - users/[id].ts -> /users/:id
 * - blog/[...slug].ts -> /blog/*
 * - _layout.ts -> skipped (layout file)
 * - _middleware.ts -> skipped
 */
function fileToRoute(relativePath: string): string | null {
  // Skip layout and middleware files
  const basename = relativePath.split("/").pop() || "";
  if (basename.startsWith("_")) return null;

  // Remove extension
  let route = relativePath.replace(/\.(ts|tsx|js|jsx)$/, "");

  // Convert index to /
  route = route.replace(/\/index$/, "").replace(/^index$/, "");

  // Convert [param] to :param
  route = route.replace(/\[\.\.\.(\w+)\]/g, "*");
  route = route.replace(/\[(\w+)\]/g, ":$1");

  return `/${route}`;
}

/**
 * Scan a directory recursively for route files.
 * Returns relative paths from the routes directory.
 */
async function scanRoutes(
  routesDir: string,
  exclude: string[],
  fs: {
    readdir: (
      path: string,
      opts: { withFileTypes: boolean; recursive?: boolean },
    ) => Promise<Array<{ name: string; isFile: () => boolean; parentPath?: string; path?: string }>>;
  },
): Promise<string[]> {
  const entries = await fs.readdir(routesDir, { withFileTypes: true, recursive: true });
  const files: string[] = [];

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!/\.(ts|tsx|js|jsx)$/.test(entry.name)) continue;

    // Build relative path
    const dir = (entry.parentPath || entry.path || routesDir).replace(/\\/g, "/");
    const routesDirNorm = routesDir.replace(/\\/g, "/");
    const relative = `${dir}/${entry.name}`.replace(`${routesDirNorm}/`, "").replace(/\\/g, "/");

    // Check exclusions
    const excluded = exclude.some((pattern) => {
      const regex = pattern.replace(/\*/g, ".*");
      return new RegExp(regex).test(relative);
    });
    if (!excluded) {
      files.push(relative);
    }
  }

  return files.sort();
}

/**
 * Generate route entries from scanned files.
 */
function buildRouteEntries(files: string[], chunkPrefix: string): RouteEntry[] {
  const entries: RouteEntry[] = [];

  for (const file of files) {
    const path = fileToRoute(file);
    if (path === null) continue;

    const chunkName = `${chunkPrefix}${file
      .replace(/\.(ts|tsx|js|jsx)$/, "")
      .replace(/[/\\[\].]/g, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase()}`;

    entries.push({
      path,
      importPath: file,
      chunkName,
      isDynamic: path.includes(":") || path.includes("*"),
    });
  }

  // Sort: static routes first, then dynamic, then catch-all
  return entries.sort((a, b) => {
    if (a.path.includes("*") && !b.path.includes("*")) return 1;
    if (!a.path.includes("*") && b.path.includes("*")) return -1;
    if (a.isDynamic && !b.isDynamic) return 1;
    if (!a.isDynamic && b.isDynamic) return -1;
    return a.path.localeCompare(b.path);
  });
}

/**
 * Generate the virtual module code that exports lazy routes. `routesDir` is the
 * full path of the directory: a virtual module has no folder of its own for a
 * relative import to start from.
 */
function generateRouteModule(entries: RouteEntry[], routesDir: string): string {
  const imports = entries
    .map(
      (e, i) =>
        `const route${i} = () => import(/* webpackChunkName: "${e.chunkName}" */ ${JSON.stringify(`${routesDir}/${e.importPath}`)});`,
    )
    .join("\n");

  const routes = entries.map((e, i) => `  { path: "${e.path}", component: lazy(route${i}) }`).join(",\n");

  // `lazy` comes from the published package name; the old `"sibu"` specifier
  // did not resolve, so every build that imported the virtual module failed.
  return `import { lazy } from "sibujs";\n\n${imports}\n\nexport const routes = [\n${routes}\n];\n`;
}

const slashes = (path: string): string => path.replace(/\\/g, "/");

/**
 * The full path of `path`, starting from `root` when it is relative, with
 * forward slashes. Node modules are only loaded on demand in this package's
 * build entry, and the hot update hook has no time to wait for one.
 */
function fullPath(root: string, path: string): string {
  const start = /^(?:\/\/|(?:[a-zA-Z]:)?\/)/;
  let full = slashes(path);
  if (!start.test(full)) full = `${slashes(root)}/${full}`;
  const prefix = start.exec(full)?.[0] ?? "";
  const parts: string[] = [];
  for (const part of full.slice(prefix.length).split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "" && part !== ".") parts.push(part);
  }
  return prefix + parts.join("/");
}

const VIRTUAL_ID = "virtual:sibu-routes";
const RESOLVED_VIRTUAL_ID = `\0${VIRTUAL_ID}`;

/**
 * Vite plugin for automatic route-based code splitting.
 *
 * Scans the routes directory and generates a virtual module `virtual:sibu-routes`
 * that exports lazy-loaded route definitions compatible with Sibu's router.
 * Each route builds into its own chunk named `<chunkPrefix><route file path>`
 * (see {@link RouteSplittingOptions.chunkPrefix}).
 *
 * @example
 * ```ts
 * // vite.config.ts
 * import { sibuVitePlugin } from "sibujs/build";
 * import { sibuRouteSplitting } from "sibujs/build";
 *
 * export default {
 *   plugins: [sibuVitePlugin(), sibuRouteSplitting()],
 * };
 *
 * // In your app:
 * import { routes } from "virtual:sibu-routes";
 * import { setRoutes } from "sibujs/plugins";
 * setRoutes(routes);
 * ```
 */
export function sibuRouteSplitting(options: RouteSplittingOptions = {}): {
  name: string;
  enforce: "pre";
  configResolved: (config: { root: string }) => void;
  resolveId: (id: string) => string | undefined;
  load: (id: string) => Promise<string | undefined>;
  outputOptions: <O extends { chunkFileNames?: ChunkFileNames }>(output: O) => O;
  handleHotUpdate?: (ctx: {
    file: string;
    server: {
      moduleGraph: { invalidateModule: (mod: unknown) => void; getModuleById: (id: string) => unknown };
      ws: { send: (msg: unknown) => void };
    };
  }) => void;
} {
  const { routesDir = "src/routes", exclude = [], chunkPrefix = "route-" } = options;

  // Vite's resolved root; the current directory outside Vite.
  let projectRoot: string | undefined;
  const fullRoutesDir = (): string => fullPath(projectRoot ?? process.cwd(), routesDir);
  // Route module id (normalized) -> its chunk name, filled when the virtual
  // module is generated and read when Rollup names the output chunks.
  const routeChunks = new Map<string, string>();
  const isWindows = typeof process !== "undefined" && process.platform === "win32";
  const normalizeId = (id: string): string => {
    const path = slashes(id.replace(/[?#].*$/, ""));
    return isWindows ? path.toLowerCase() : path;
  };

  return {
    name: "sibu-route-splitting",
    enforce: "pre",

    configResolved(config) {
      projectRoot = config.root;
    },

    resolveId(id: string) {
      if (id === VIRTUAL_ID) {
        return RESOLVED_VIRTUAL_ID;
      }
      return undefined;
    },

    async load(id: string) {
      if (id !== RESOLVED_VIRTUAL_ID) return undefined;

      // Dynamically import fs (Node.js only, build time)
      const { readdir } = await import("node:fs/promises");
      const dir = fullRoutesDir();
      routeChunks.clear();

      let files: string[];
      try {
        files = await scanRoutes(dir, exclude, {
          readdir: readdir as Parameters<typeof scanRoutes>[2]["readdir"],
        });
      } catch (error) {
        // Only a missing directory means "no routes yet", and it is said which
        // one was missing. Any other failure would hide real routes.
        if ((error as { code?: string }).code !== "ENOENT") throw error;
        (this as { warn?: (message: string) => void }).warn?.(`no routes: ${dir} does not exist`);
        return "export const routes = [];\n";
      }
      const entries = buildRouteEntries(files, chunkPrefix);
      for (const e of entries) routeChunks.set(normalizeId(`${dir}/${e.importPath}`), e.chunkName);
      return generateRouteModule(entries, dir);
    },

    // Rollup and Rolldown ignore the `webpackChunkName` comment, so the chunk
    // name reaches them through `chunkFileNames`: a route's chunk gets its
    // name in the `[name]` slot of the configured pattern (a function pattern
    // is called first). Other chunks keep the pattern as it was.
    outputOptions(output) {
      const previous = output.chunkFileNames;
      const chunkFileNames = (chunkInfo: RouteChunkInfo): string => {
        const pattern =
          typeof previous === "function"
            ? (previous as (info: RouteChunkInfo) => string)(chunkInfo)
            : (previous ?? "[name]-[hash].js");
        const name = chunkInfo.facadeModuleId ? routeChunks.get(normalizeId(chunkInfo.facadeModuleId)) : undefined;
        return name ? pattern.replace(/\[name\]/g, name) : pattern;
      };
      return { ...output, chunkFileNames };
    },

    handleHotUpdate(ctx) {
      const file = fullPath(projectRoot ?? process.cwd(), ctx.file);
      if (normalizeId(file).startsWith(`${normalizeId(fullRoutesDir())}/`)) {
        // Invalidate the virtual module when route files change
        const mod = ctx.server.moduleGraph.getModuleById(RESOLVED_VIRTUAL_ID);
        if (mod) {
          ctx.server.moduleGraph.invalidateModule(mod);
          ctx.server.ws.send({ type: "full-reload" });
        }
      }
    },
  };
}

// Export helpers for testing
export { buildRouteEntries, fileToRoute };
