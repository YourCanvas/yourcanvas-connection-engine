import assert from "node:assert/strict";
import { test } from "node:test";
import { madeSince, sameAsInput, sameAsReceipt } from "../src/runner/action.ts";

test("a confirm pair's times match only when equal at the precision both show", () => {
  assert.ok(sameAsReceipt("2026-11-21T10:05:12.000Z", "2026-11-21T10:05:12.000Z"));
  assert.ok(sameAsReceipt("2026-11-21T10:05:00.000Z", "2026-11-21T10:05:47.000Z"));
  assert.ok(!sameAsReceipt("2026-11-21T10:06:00.000Z", "2026-11-21T10:05:47.000Z"), "a minute later is another time");
  assert.ok(!sameAsReceipt("2026-11-21T10:04:00.000Z", "2026-11-21T10:05:00.000Z"), "within two minutes is not equal");
  assert.ok(!sameAsReceipt("2026-11-21T10:05:12.000Z", "2026-11-21T10:05:13.000Z"), "both show seconds");
});

test("a confirm pair's other values match only when equal", () => {
  assert.ok(sameAsReceipt("bram@webmail.test", "bram@webmail.test"));
  assert.ok(!sameAsReceipt("bram@webmail.test", "Bram@webmail.test"));
});

test("a receipt without an id is this run's only when its time is not before the click, at the precision it shows", () => {
  const click = Date.parse("2026-12-07T10:05:30.000Z");
  const draft = (receivedAt: string) => ({ subject: "Planning januari", snippet: "De planning volgt vrijdag.", receivedAt });
  assert.ok(!madeSince(draft("2026-12-07T10:00:00.000Z"), click), "an older draft with the same subject");
  assert.ok(!madeSince(draft("2026-12-07T10:04:00.000Z"), click), "the minute before the click");
  assert.ok(madeSince(draft("2026-12-07T10:05:00.000Z"), click), "the click's own minute");
  assert.ok(madeSince(draft("2026-12-07T10:06:00.000Z"), click));
  assert.ok(madeSince(draft("2026-12-07T10:05:27.000Z"), click), "seconds before the click: the site's clock may lag");
  assert.ok(!madeSince(draft("2026-12-07T10:05:12.000Z"), click), "shown to the second, well before the click");
  assert.ok(madeSince({ ...draft("2026-11-01T10:00:00.000Z"), id: "19b0c1d2e3f40001" }, click), "an id names what it is");
  assert.ok(madeSince({ notice: "Message sent" }, click), "no time to go by");
});

test("a row's text matches the approved input as a read back does: spaces at the ends and runs of them count once, a text that looks like a time is a text", () => {
  assert.ok(sameAsInput("Thanks", " Thanks "));
  assert.ok(sameAsInput("Tot  morgen", "Tot morgen"));
  assert.ok(!sameAsInput("2026-11-21T10:05:47.000Z", "2026-11-21T10:05:12.000Z"));
  assert.ok(!sameAsInput("Thanks", "Thanks!"));
  assert.ok(!sameAsInput(undefined, ""));
});

test("a row's snippet matches the input it starts, cut or running on into a signature or a quote, its lines run together", () => {
  const text = "Tot zondag,\ndan neem ik er twee mee.\n\nGroet, Anna";
  assert.ok(sameAsInput("Tot zondag, dan neem ik er twee mee. Groet, Anna", text), "lines run together");
  assert.ok(sameAsInput("Tot zondag, dan neem ik", text), "cut short");
  assert.ok(sameAsInput("Tot zondag, dan neem ik…", text), "cut short with a mark");
  assert.ok(sameAsInput("Tot zondag, dan neem ik ...", text));
  assert.ok(sameAsInput("Tot zondag. -- Groet, Anna On Tue, 8 Dec 2026 Joris wrote: > De rit gaat door", "Tot zondag."), "running on into the signature and the quote");
  assert.ok(!sameAsInput("Tot zondag,", text), "fewer than 12 characters of a longer input");
  assert.ok(!sameAsInput("Tot zondag, dan kom ik niet.", text), "an older draft that starts alike");
  assert.ok(!sameAsInput("Okay, but not Friday", "Ok"), "a row that runs on goes on after a space");
  assert.ok(!sameAsInput("", text), "an empty snippet");
  assert.ok(!sameAsInput("Thanks…", "Thanks"), "a cut row as long as the input may be of a longer text");
});
