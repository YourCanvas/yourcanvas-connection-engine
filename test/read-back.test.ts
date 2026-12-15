import assert from "node:assert/strict";
import { test } from "node:test";
import { fillText, sameAsApproved } from "../src/runner/read.ts";

test("a box's text with a comma in it is one text, equal to the approved text with the same comma", () => {
  const body = "Hoi Joris, Sanne,\nIk neem de koffie mee.";
  assert.equal(sameAsApproved({ text: "Hoi Joris, Sanne,\nIk neem de koffie mee." }, body), true);
  assert.equal(sameAsApproved({ text: "Hoi Joris, Sanne,\nIk neem de thee mee." }, body), false);
  assert.equal(sameAsApproved({ text: "Hoi Joris Sanne\nIk neem de koffie mee." }, body), false, "a comma less is another text");
});

test("an element's text evens out spaces within a line and blank lines, never a line break; a form field's value is exact", () => {
  assert.equal(sameAsApproved({ text: " Tot\u00a0zondag!\n\n" }, "Tot zondag!"), true);
  // As Chromium reads a box filled with "a, b\nc\n\nd" and with "x  y".
  assert.equal(sameAsApproved({ text: "a, b\nc\n\n\nd" }, "a, b\nc\n\nd"), true);
  assert.equal(sameAsApproved({ text: "x y" }, "x  y"), true);
  assert.equal(sameAsApproved({ text: "Tot zondag! \r\nAnna" }, "Tot zondag!\nAnna"), true);
  assert.equal(sameAsApproved({ text: "Totzondag!" }, "Tot zondag!"), false);
  assert.equal(sameAsApproved({ text: "Tot zondag!\nAnna" }, "Tot zondag! Anna"), false, "a line break is not a space");
  assert.equal(sameAsApproved({ text: "Tot zondag!\nAnna" }, "Tot zondag!\n\nAnna"), false, "a blank line less is another text");
  assert.equal(sameAsApproved({ text: "" }, ""), true, "an empty box for a value the input leaves out");
  assert.equal(sameAsApproved("Zondag ", "Zondag"), false);
  assert.equal(sameAsApproved("Zondag, de rit", "Zondag, de rit"), true);
});

test("entries are the input split at its commas, in order; none found is an empty list", () => {
  assert.equal(sameAsApproved(["joris@fietsclub.test", "sanne@bakkerij.test"], "joris@fietsclub.test, sanne@bakkerij.test"), true);
  assert.equal(sameAsApproved(["sanne@bakkerij.test", "joris@fietsclub.test"], "joris@fietsclub.test, sanne@bakkerij.test"), false);
  assert.equal(sameAsApproved(["joris@fietsclub.test", "archief@webmail.test"], "joris@fietsclub.test"), false);
  assert.equal(sameAsApproved([], ""), true);
  assert.equal(sameAsApproved([], "joris@fietsclub.test"), false);
});

test("a fill types the approved input, nothing for a value the input leaves out, and fails on a value that is not text", () => {
  const scope = { input: { to: "joris@fietsclub.test", subject: "Zondag", none: "", list: ["a", "b"], one: { a: 1 } } };
  assert.equal(fillText("{input.to}", scope, "mail.send"), "joris@fietsclub.test");
  assert.equal(fillText("Re: {input.subject}", scope, "mail.send"), "Re: Zondag");
  assert.equal(fillText("{input.cc}", scope, "mail.send"), undefined, "left out: nothing typed");
  assert.equal(fillText("{input.none}", scope, "mail.send"), undefined);
  assert.equal(fillText("{input.subject} {input.cc}", scope, "mail.send"), undefined, "a placeholder left out leaves the whole value out");
  for (const template of ["{input.one}", "{input.list}", "Re: {input.one}", "{input.subject} {input.list}"]) {
    assert.throws(() => fillText(template, scope, "mail.send"), /not text/, `${template} is not typed and not left out either`);
  }
});
