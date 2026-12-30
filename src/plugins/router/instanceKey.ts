/** When an outlet keeps a page, and when it builds a new one. */

import { untracked } from "../../reactivity/track";
import { encodePath } from "../routePattern";
import type { SibuRouter } from "./sibuRouter";
import type { RouteContext, RouteDef } from "./types";

// Per-record param names, derived once from the record's own path pattern.
const ownParamNamesCache = new WeakMap<RouteDef, readonly string[]>();

/**
 * The param names a route record declares in its *own* path segment (and its
 * aliases) — not those inherited from ancestors. The matcher only exposes the
 * merged params of the whole chain, so attribution per record is recovered
 * from each record's pattern, using the same `:name` / `:name?` / `:name*` /
 * `*` grammar as `compileRoutePattern`. A named rest param (`:path*`) is a
 * declared param like any other and stays in the key.
 */
function ownParamNames(record: RouteDef): readonly string[] {
  const cached = ownParamNamesCache.get(record);
  if (cached) return cached;
  const aliases = record.alias == null ? [] : Array.isArray(record.alias) ? record.alias : [record.alias];
  const names = new Set<string>();
  for (const pattern of [record.path, ...aliases]) {
    // Read with a leading slash: a nested record may be written without one
    // (`":id"` under `/users`), and it declares the param all the same.
    for (const m of `/${pattern}`.matchAll(/\/:([^/]+)/g)) {
      names.add(m[1].endsWith("?") || m[1].endsWith("*") ? m[1].slice(0, -1) : m[1]);
    }
    // A `*` tail (`pathMatch`) is deliberately NOT part of the default key. A
    // catch-all is a viewer over an open-ended path space (a docs tree, a 404
    // page), and keying on it disposed that viewer on every navigation, losing
    // its scroll and expanded state. Such routes read `pathMatch` reactively;
    // `key: (r) => r.params.pathMatch` opts into a remount per path.
  }
  const result = [...names];
  ownParamNamesCache.set(record, result);
  return result;
}

/**
 * Instance identity for the component an outlet mounts for `owner`.
 *
 * `records` are the matched records whose params belong to this outlet level
 * (the top-level record for `Route()`, every record below it for `Outlet()`).
 * A custom `owner.key` wins; otherwise the key is those records' own params,
 * so a query- or hash-only navigation never changes it. Evaluated untracked:
 * the outlet already re-runs on every committed navigation, and a key reading
 * some unrelated signal must not turn that signal into a remount trigger.
 */
export function instanceKey(owner: RouteDef, records: readonly RouteDef[], route: RouteContext): InstanceKey {
  // A record that was changed and added again may render something else.
  const component = componentId(owner);
  const key = paramsKey(owner, records, route);
  const instance = { component, records, key, encoded: key };
  if (!owner.key) return instance;
  // A path is as the application wrote it, or as the browser does.
  const path = encodePath(route.path);
  const hash = encodePath(route.hash);
  if (path === route.path && hash === route.hash) return instance;
  const { params } = route;
  const written = "pathMatch" in params ? { ...params, pathMatch: encodePath(params.pathMatch) } : params;
  return { ...instance, encoded: paramsKey(owner, records, { ...route, path, hash, params: written }) };
}

/** See `instanceKey()`. */
export interface InstanceKey {
  component: number;
  records: readonly RouteDef[];
  key: string;
  /** The same for the address as a browser writes it, where the key is the application's. */
  encoded: string;
}

export function isSameInstance(router: SibuRouter, a: InstanceKey, b: InstanceKey | null): boolean {
  if (b === null || a.component !== b.component || a.records.length !== b.records.length) return false;
  // `updateRoutes()` may have the same records written again. One that is still in the
  // table is another one: two layouts may have one path, and one component.
  const isSame = (record: RouteDef, before: RouteDef) =>
    record === before || (record.path === before.path && !router.hasRecord?.(before));
  return a.records.every((record, i) => isSame(record, b.records[i])) && (a.key === b.key || a.encoded === b.encoded);
}

/** What `record` renders: `undefined` for a redirect. */
export const componentOf = (record: RouteDef): unknown => ("component" in record ? record.component : undefined);

const componentIds = new WeakMap<object, number>();

let lastComponentId = 0;

function componentId(record: RouteDef): number {
  const component = componentOf(record);
  if (typeof component !== "function") return 0;
  let id = componentIds.get(component);
  if (id === undefined) componentIds.set(component, (id = ++lastComponentId));
  return id;
}

function paramsKey(owner: RouteDef, records: readonly RouteDef[], route: RouteContext): string {
  const custom = owner.key;
  if (custom) return untracked(() => String(custom(route)));
  const parts: (string | null)[] = [];
  for (const record of records) {
    for (const name of ownParamNames(record)) parts.push(name, route.params[name] ?? null);
  }
  return JSON.stringify(parts);
}
