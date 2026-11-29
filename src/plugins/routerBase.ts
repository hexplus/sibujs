/**
 * The router's `base`, normalized: exactly one leading slash and no trailing
 * one (`"app"`, `"/app/"` and `"//app"` are all `"/app"`), and `""` for no base
 * (`undefined`, `""`, `"/"`). Joined to a route path, which starts with `/`, it
 * gives a path with one leading slash.
 *
 * Used as is, a base of `"/"` turned the route `/next` into `//next`, which a
 * browser reads as a network-path reference: a `Location: //next` redirect
 * leaves for the host `next`, and a route `/example.com/path` for
 * `example.com`. A base with a trailing slash doubled the slash the same way.
 *
 * A loop rather than a regex: `/^\/+|\/+$/g` backtracks on a long run of
 * slashes.
 *
 * @internal
 */
export function normalizeRouterBase(base: string | undefined): string {
  if (!base) return "";
  let start = 0;
  let end = base.length;
  while (start < end && base.charCodeAt(start) === 47) start++;
  while (end > start && base.charCodeAt(end - 1) === 47) end--;
  return start === end ? "" : `/${base.slice(start, end)}`;
}
