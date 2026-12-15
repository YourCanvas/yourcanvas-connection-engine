import assert from "node:assert/strict";
import { test } from "node:test";
import { splitSelector } from "../src/reader/reader.ts";

test("a selector splits at its combinators and commas, not inside brackets, parentheses or quotes", () => {
  assert.deepEqual(splitSelector("#addressbook li.contact").groups, [[["", "#addressbook"], [" ", "li.contact"]]]);
  assert.deepEqual(splitSelector(" ul>li + li ~ p ").groups, [[["", "ul"], [">", "li"], ["+", "li"], ["~", "p"]]]);
  assert.deepEqual(splitSelector("a , b").groups, [[["", "a"]], [["", "b"]]]);
  assert.deepEqual(splitSelector(`li:not(.ad .x, .y) [title="a > b, c"] \\31 2`).groups,
    [[["", "li:not(.ad .x, .y)"], [" ", `[title="a > b, c"]`], [" ", "\\31 2"]]]);
  for (const bad of ["", "a >", "> a", "a,,b", "a,", "li[", "a ( b"]) assert.throws(() => splitSelector(bad), /is not valid/, bad);
});
