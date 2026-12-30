// @vitest-environment node
//
// Text that people write reaches these on the server, where a long run of one character
// must not block the thread. As regexes they scanned the run again from each character
// of it: seconds for 100,000.

import { expect, it } from "vitest";
import { sanitizeSrcset, sanitizeUrl, stripHtml } from "../src/utils/sanitize";

const RUN = 100_000;

function quickly<T>(run: () => T): T {
  const start = performance.now();
  const result = run();
  expect(performance.now() - start).toBeLessThan(1500);
  return result;
}

it.each([" ", "\t", "\x01", "\x80"])("keeps a long run of %j inside a URL, and drops one around it", (char) => {
  const run = char.repeat(RUN);
  expect(quickly(() => sanitizeUrl(`/a${run}b`)) === `/a${run}b`).toBe(true);
  expect(quickly(() => sanitizeUrl(`${run}/a${run}`))).toBe("/a");
});

it("takes a long run of commas in a srcset", () => {
  const url = `/a${",".repeat(RUN)}b`;
  expect(quickly(() => sanitizeSrcset(`${url},,, /c 2x`)) === `${url}, /c 2x`).toBe(true);
});

it("takes a long run of `<` without a DOM", () => {
  expect(quickly(() => stripHtml(`a${"<".repeat(RUN)}`))).toBe("a");
});

it("strips tags without a DOM, and leaves no `<`", () => {
  for (const [html, text] of [
    ["", ""],
    ["a > b", "a > b"],
    ["<p>Hi <b>you</b></p>!", "Hi you!"],
    ["<scr<script>ipt>alert(1)</scr</script>ipt>", "ipt>alert(1)ipt>"],
    ["x<img src=x onerror=alert(1)", "x"],
    ["<<b>>x<", ">x"],
    ["a<!-- > -->b", "a -->b"],
  ])
    expect(stripHtml(html)).toBe(text);
});
