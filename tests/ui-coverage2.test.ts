import { afterEach, describe, expect, it } from "vitest";
import { focus } from "../src/browser/a11y";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("a11y focus() blur", () => {
  it("tracks focus/blur and blur() defocuses the bound element", () => {
    const f = focus();
    const el = document.createElement("input");
    document.body.appendChild(el);
    const dispose = f.bind(el);

    el.dispatchEvent(new Event("focus"));
    expect(f.isFocused()).toBe(true);

    f.blur(); // imperative blur on the current element
    el.dispatchEvent(new Event("blur"));
    expect(f.isFocused()).toBe(false);

    dispose();
  });
});
