import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { startWebmail, WEBMAIL_USERS, type Webmail } from "../../fixtures/webmail/server.ts";
import type { Account } from "../../src/accounts.ts";
import { createKey, EngineClient } from "../../src/client/client.ts";
import { loadPackage } from "@yourcanvas/protocol/format";
import { Profiles } from "../../src/runner/profiles.ts";
import { openStore } from "../../src/store.ts";
import { signedInAccount } from "../support/accounts.ts";
import { WEBMAIL_PACKAGE } from "../support/actions.ts";
import { testEngine } from "../support/engine.ts";
import { siteHost } from "../support/lab.ts";

const [anna] = WEBMAIL_USERS;
let webmail: Webmail;

before(async () => (webmail = await startWebmail({ host: await siteHost() })));
after(() => webmail.close());

async function signIn(home: string, account: Account): Promise<void> {
  const res = await fetch(`${webmail.origin}/login`, {
    method: "POST", body: new URLSearchParams({ username: anna.email, password: anna.password }), redirect: "manual",
  });
  const sid = /sid=([0-9a-f]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
  const db = openStore(home);
  const profiles = new Profiles({ home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  await profiles.task(account, loadPackage(WEBMAIL_PACKAGE), async (held) => {
    await (await held.automated()).context.addCookies([{ name: "sid", value: sid, url: webmail.origin, expires: Date.now() / 1000 + 3600 }]);
  });
  await profiles.close();
  db.close();
}

const inbox = JSON.parse(readFileSync(path.join(WEBMAIL_PACKAGE, "operations", "inbox.list.json"), "utf8"));
const send = JSON.parse(readFileSync(path.join(WEBMAIL_PACKAGE, "operations", "mail.send.json"), "utf8"));
const SAID = /Sanne|taart|Bestelling|utrecht|m-100\d|anna@/i;

test("a test read on an added signed-in source gives the shape of what it read and of the page, never its text; follows the source's request list and addresses, and refuses unlisted writes", async (t) => {
  const engine = await testEngine(t, { packages: [WEBMAIL_PACKAGE], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const assistant = await engine.assistant();
  const account = signedInAccount(engine.dirs.home, { source: "webmail", name: anna.email, settings: { server: webmail.origin } });
  await signIn(engine.dirs.home, account);

  const read = await assistant.json("POST", "/test-reads", { account: account.id, operation: "inbox.list", input: {} });
  assert.equal(read.outcome, "verified", JSON.stringify(read));
  assert.equal(read.output.items.list, 3);
  assert.match(read.output.items.item.subject, /^text\(\d+–\d+\), in 3 of 3$/);
  assert.match(read.output.items.item.unread, /^yes-no, in 3 of 3$/);
  assert.match(read.page, /li\.message/, "the page's elements, for a selector");
  assert.match(read.page, /text\(\d+\)/);
  assert.doesNotMatch(JSON.stringify(read), SAID, "nothing the page says, nor an address in it");

  const wrong = await assistant.json("POST", "/test-reads", { account: account.id, draft: { ...inbox, id: "inbox.fixed", steps: [inbox.steps[0], { ...inbox.steps[1], extract: { ...inbox.steps[1].extract, items: { ...inbox.steps[1].extract.items, css: "#messages li.mail" } } }] }, input: {} });
  assert.equal(wrong.outcome, "failed", JSON.stringify(wrong));
  assert.match(wrong.page, /li\.message/, "a failed draft shows the page it met, to fix its selector");
  assert.match(wrong.detail, /^Step \d+ \([a-z ]+\)$/, "where it stopped, never words that may hold what it read");
  assert.doesNotMatch(JSON.stringify(wrong), SAID);

  const away = await assistant.json("POST", "/test-reads", { account: account.id, draft: { ...inbox, id: "inbox.away", steps: [{ goto: "https://elsewhere.example/inbox" }, inbox.steps[1]] }, input: {} });
  assert.deepEqual([away.outcome, away.reason], ["failed", "outside-origins"], "never an address outside the source's");

  const reading = await assistant.json("POST", "/test-reads", { account: account.id, operation: "starred.list", input: {} });
  assert.equal(reading.outcome, "verified", "a test read follows the source's request list for listed POSTs");
  assert.equal(reading.output.items.list, 2);
  assert.doesNotMatch(reading.page, /#counts text\(/, "counts from unlisted /api/sync stayed empty");
  assert.doesNotMatch(JSON.stringify(reading), SAID);
  const refused = (await device.json("GET", "/log")).filter((l: { event: string }) => l.event === "refused");
  assert.ok(refused.some((l: { detail?: { by?: string; method?: string; address?: string } }) => l.detail?.by === "gate" && l.detail?.method === "POST" && l.detail?.address?.endsWith("/api/sync")), "unlisted POSTs stay refused");

  await assert.rejects(assistant.json("POST", "/test-reads", { account: account.id, operation: "mail.send", input: {} }), /Only a read is tried/);
  await assert.rejects(assistant.json("POST", "/test-reads", { account: account.id, draft: { ...send, id: "mail.send-draft" }, input: {} }), /Only a read is tried/);

  const again = await device.json("POST", "/tryouts", { account: account.id, operation: "starred.list", input: {} });
  assert.equal(again.result.outcome, "verified");
  const reads = (await device.json("GET", "/log")).filter((l: { event: string }) => l.event === "read");
  assert.equal(reads.at(-1).detail.launch, undefined, "a test read keeps the browser open so the next read reuses it");

  const operations = await device.json("GET", "/operations");
  assert.equal(operations.some((o: { id: string }) => o.id === "inbox.fixed"), false, "a draft is never kept");
  const tested = operations.find((o: { id: string }) => o.id === "inbox.list").test?.[account.id];
  assert.equal(tested, undefined, "a test read is no person's test");
});
