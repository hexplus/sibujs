/**
 * `each()` accepts a getter returning a readonly array, such as the accessor
 * of `reactiveArray()`, without a cast or a copy. It only reads the array.
 * (Type-checked by `npm run typecheck:tests`; the runtime check keeps it live.)
 */
import { describe, expect, it } from "vitest";
import { each } from "../src/core/rendering/each";
import { div, span } from "../src/core/rendering/html";
import { reactiveArray } from "../src/core/signals/array";

describe("each with a readonly getter", () => {
  it("renders a reactiveArray accessor passed directly", async () => {
    const [items, ops] = reactiveArray<string>(["a", "b"]);
    const host = div();
    host.appendChild(each(items, (item) => span(() => item()), { key: (item) => item }));
    await Promise.resolve();
    expect(host.textContent).toBe("ab");

    ops.push("c");
    await Promise.resolve();
    expect(host.textContent).toBe("abc");

    const frozen: readonly number[] = Object.freeze([1, 2]);
    const other = div();
    other.appendChild(
      each(
        () => frozen,
        (n) => span(() => String(n())),
        { key: (n) => n },
      ),
    );
    await Promise.resolve();
    expect(other.textContent).toBe("12");
  });
});
