// @vitest-environment node
//
// `owned()` on the built-in server DOM: the markup is the same as without it,
// and what rows and branches owned is released when the render is disposed.

import { describe, expect, it } from "vitest";
import { when } from "../src/core/rendering/directives";
import { each } from "../src/core/rendering/each";
import { li, span, ul } from "../src/core/rendering/html";
import { type PendingContent, pendingContent } from "../src/core/rendering/pendingContent";
import { type LifecycleScope, lifecycleScope } from "../src/core/signals/lifecycleScope";
import { owned } from "../src/core/signals/owned";
import { renderToStringAsync } from "../src/platform/ssrAsync";

describe("owned() in a server render", () => {
  it("leaves the markup unchanged and releases each row's work with the render", async () => {
    const ends: string[] = [];
    const withOwned = await renderToStringAsync(() =>
      ul(
        each(
          () => ["a", "b"],
          (k) => {
            owned(() => ends.push(k.peek()));
            return li(
              when(
                () => true,
                () => {
                  owned(() => ends.push(`${k.peek()}:branch`));
                  return span(k.peek());
                },
              ),
            );
          },
          { key: (k) => k },
        ),
      ),
    );
    const plain = await renderToStringAsync(() =>
      ul(
        each(
          () => ["a", "b"],
          (k) =>
            li(
              when(
                () => true,
                () => span(k.peek()),
              ),
            ),
          { key: (k) => k },
        ),
      ),
    );
    expect(withOwned.html).toBe(plain.html);
    expect(ends.sort()).toEqual(["a", "a:branch", "b", "b:branch"]);
  });

  it("a row's captured lifecycle: inert pending content, same markup, ended with the render", async () => {
    const scopes: LifecycleScope[] = [];
    const pending: PendingContent[] = [];
    const withScope = await renderToStringAsync(() =>
      ul(
        each(
          () => ["a", "b"],
          (k) => {
            const scope = lifecycleScope();
            scopes.push(scope);
            pending.push(pendingContent(scope));
            scope.own(() => {
              owned(() => {});
              return () => {};
            });
            return li(k.peek());
          },
          { key: (k) => k },
        ),
      ),
    );
    const plain = await renderToStringAsync(() =>
      ul(
        each(
          () => ["a", "b"],
          (k) => li(k.peek()),
          { key: (k) => k },
        ),
      ),
    );
    expect(withScope.html).toBe(plain.html);
    expect(pending.every((p) => p.settled)).toBe(true);
    expect(scopes.map((s) => s.state())).toEqual(["ended", "ended"]);
  });
});
