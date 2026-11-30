/**
 * Route-pattern compilation shared by the browser router and the SSR router,
 * so a path matches the same route with the same params on the server and
 * after hydration.
 *
 * Per `/`-separated segment:
 *  - `:name`  — one segment, required.
 *  - `:name?` — one segment, optional (its leading slash is optional too).
 *  - `:name*` — the rest of the path, zero or more segments: `/files/:path*`
 *    matches `/files` (`path` is `""`) and `/files/a/b` (`path` is `"a/b"`).
 *  - `*`      — a catch-all segment, captured as `pathMatch`.
 *  - anything else is literal text.
 *
 * Values are percent-decoded; a malformed escape leaves the raw text.
 *
 * The client's trailing `*` routes (`*`, `/base/*`) are matched before this
 * compiler is reached and keep their own `pathMatch` shape.
 *
 * @internal
 */

export interface CompiledRoutePattern {
  regex: RegExp;
  keys: string[];
  /** Per key: a `:name*` rest capture, which reads as `""` when empty. */
  rest: boolean[];
}

const escapeRegex = (s: string): string => s.replace(/[.+*?^${}()|[\]\\]/g, "\\$&");

/** @internal */
export function compileRoutePattern(routePath: string): CompiledRoutePattern {
  const keys: string[] = [];
  const rest: boolean[] = [];
  const segments = routePath.split("/");
  // Text before the first slash (normally empty) is literal.
  let pattern = escapeRegex(segments[0]);
  for (let i = 1; i < segments.length; i++) {
    const segment = segments[i];
    if (segment === "*") {
      keys.push("pathMatch");
      rest.push(false);
      pattern += "/(.*)";
      continue;
    }
    const restParam = /^:([^*]+)\*$/.exec(segment);
    if (restParam) {
      keys.push(restParam[1]);
      rest.push(true);
      pattern += "(?:/(.*))?";
      continue;
    }
    const optional = /^:([^?]+)\?$/.exec(segment);
    if (optional) {
      keys.push(optional[1]);
      rest.push(false);
      pattern += "(?:/([^/]+))?";
      continue;
    }
    if (segment.length > 1 && segment.charCodeAt(0) === 58 /* ":" */) {
      keys.push(segment.slice(1));
      rest.push(false);
      pattern += "/([^/]+)";
      continue;
    }
    pattern += `/${escapeRegex(segment)}`;
  }
  return { regex: new RegExp(`^${pattern}$`), keys, rest };
}

/** `decodeURIComponent` that never throws: a malformed escape keeps the raw text. @internal */
export function decodeRouteParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * The decoded value of key `i` from a successful match, or `undefined` for an
 * absent optional param. An empty rest capture is `""`.
 * @internal
 */
export function routeParamValue(
  match: RegExpMatchArray,
  compiled: CompiledRoutePattern,
  i: number,
): string | undefined {
  const raw = match[i + 1];
  if (raw === undefined) return compiled.rest[i] ? "" : undefined;
  return decodeRouteParam(raw);
}
