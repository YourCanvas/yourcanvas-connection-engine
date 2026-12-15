import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadPackage } from "@yourcanvas/protocol/format";
import type { Operation } from "@yourcanvas/protocol/format/types";
import { listLimit } from "../src/open/values.ts";
import { createKey, EngineClient } from "../src/client/client.ts";
import { signedInAccount } from "./support/accounts.ts";
import { stubAction } from "./support/actions.ts";
import { testEngine } from "./support/engine.ts";
import { gallerySource } from "./support/gallery.ts";
import { testHome } from "./support/home.ts";

test("Gmail sets no pace for its actions: no limit a day and no wait between them; an eleventh action is asked like the first", async (t) => {
  const engine = await testEngine(t, { packages: [gallerySource("gmail")], runAction: stubAction().run });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const account = signedInAccount(engine.dirs.home, { source: "gmail", name: "anna@gmail.test" });
  const archive = (n: number) => device.json("POST", "/actions", {
    account: account.id, operation: "mail.archive", input: { id: `19b0c1d2e3f4${String(n).padStart(4, "0")}`, subject: `Mail ${n}`, fromAddress: "sanne@example.test" },
  });
  for (let n = 1; n <= 11; n++) assert.ok((await archive(n)).id, `action ${n} is asked`);
  assert.equal(loadPackage(gallerySource("gmail")).source.pacing, undefined, "its reads wait the engine's one second");
});

const BEFORE = ["inbox.list", "mail.open"];

test("an installed Gmail of before is replaced by the one with actions: its accounts stay, each read keeps its switch, the new reads come on, the new actions on with Ask first", async (t) => {
  const old = mkdtempSync(path.join(os.tmpdir(), "yce-gmail-before-"));
  t.after(() => rmSync(old, { recursive: true, force: true }));
  cpSync(gallerySource("gmail"), old, { recursive: true });
  for (const file of readdirSync(path.join(old, "operations"))) if (!BEFORE.includes(file.replace(/\.json$/, ""))) rmSync(path.join(old, "operations", file));
  const source = path.join(old, "source.json");
  const srcJson = JSON.parse(readFileSync(source, "utf8"));
  delete srcJson.implements;
  if (srcJson.pacing) srcJson.pacing = { minIntervalMs: 1500 };
  writeFileSync(source, JSON.stringify(srcJson));
  const words = JSON.parse(readFileSync(path.join(old, "words.nl.json"), "utf8"));
  words.operations = Object.fromEntries(Object.entries(words.operations).filter(([id]) => BEFORE.includes(id)));
  writeFileSync(path.join(old, "words.nl.json"), JSON.stringify(words));

  const dirs = testHome(t);
  const first = await testEngine(t, { dirs, packages: [old], catalogue: [old] });
  const device = new EngineClient(first.url, createKey());
  await first.add(device);
  const anna = signedInAccount(dirs.home, { source: "gmail", name: "anna@gmail.test" });
  const bram = signedInAccount(dirs.home, { source: "gmail", name: "bram@gmail.test" });
  await device.json("PUT", `/accounts/${bram.id}/operations/mail.open`, { on: false });
  assert.deepEqual((await device.json("GET", "/operations")).map((o: { id: string }) => o.id).sort(), BEFORE);
  await first.close();

  rmSync(path.join(first.catalogue, "gmail"), { recursive: true, force: true });
  cpSync(gallerySource("gmail"), path.join(first.catalogue, "gmail"), { recursive: true });
  await first.publish();
  const engine = await testEngine(t, { dirs });
  const again = new EngineClient(engine.url, device.key);
  const listed = await again.json("GET", "/operations") as Array<{ id: string; effect: string; on?: string[] }>;
  const on = (id: string) => listed.find((o) => o.id === id)!.on;
  assert.deepEqual((await again.json("GET", "/accounts")).map((a: { id: string }) => a.id).sort(), [anna.id, bram.id].sort(), "both accounts stay");
  assert.deepEqual([on("inbox.list"), on("mail.open")], [[anna.id, bram.id], [anna.id]], "each read as the person left it");
  for (const id of ["sent.list", "search.list", "drafts.list"]) assert.deepEqual(on(id), [anna.id, bram.id], `${id}, new from the gallery, is on for the accounts there were`);
  for (const o of listed.filter((o) => o.effect === "action")) assert.deepEqual(o.on, [anna.id, bram.id], `${o.id}, new, is on`);
  assert.deepEqual(listed.filter((o) => o.effect === "action").map((o) => o.id).sort(), [
    "mail.archive", "mail.draft", "mail.forward", "mail.label", "mail.read", "mail.reply", "mail.reply.draft", "mail.send", "mail.star", "mail.trash", "mail.unread", "mail.unstar",
  ]);
});

test("Gmail's lists read their first page of 50 when asked for no number, and up to 500 page by page when asked (A1b)", () => {
  const pkg = loadPackage(gallerySource("gmail"));
  for (const id of ["inbox.list", "search.list", "sent.list", "drafts.list"]) {
    const op = pkg.operations.find((o) => o.id === id)!.manifest as Operation;
    assert.equal(listLimit(op, { input: {} }), 50, `${id}: its limit's default`);
    assert.equal(listLimit(op, { input: { limit: 120 } }), 120, id);
    assert.deepEqual(op.more && "next" in op.more ? op.more.key : undefined, "id", `${id}: rows told apart by their id`);
  }
  assert.equal(listLimit({ limit: "{input.limit}", input: { type: "object", properties: { limit: { type: "integer" } } } }, { input: {} }), 500);
});

test("GET /operations says how a list read pages: Gmail's lists by 50 up to 500, Reddit's and X's by 25 up to 500, and no other read (W-PAGE)", async (t) => {
  const engine = await testEngine(t, { packages: [gallerySource("gmail"), gallerySource("reddit"), gallerySource("x")] });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const listed = await device.json("GET", "/operations") as Array<{ source: string; id: string; pages?: unknown }>;
  const pages = (source: string, id: string) => listed.find((o) => o.source === source && o.id === id)!.pages;
  for (const id of ["inbox.list", "search.list", "sent.list", "drafts.list"]) assert.deepEqual(pages("gmail", id), { input: "limit", most: 500, step: 50, key: "id" }, id);
  assert.deepEqual(pages("reddit", "feed.list"), { input: "limit", most: 500, step: 25, key: "id" });
  assert.deepEqual(pages("x", "home.list"), { input: "limit", most: 500, step: 25, key: "id" });
  assert.equal(pages("gmail", "mail.open"), undefined, "a read of one mail");
  assert.equal(pages("gmail", "mail.archive"), undefined, "an action");
});
