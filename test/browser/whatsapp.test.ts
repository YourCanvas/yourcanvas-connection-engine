import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { loadPackage } from "@yourcanvas/protocol/format";
import { startWhatsApp, type WaSite } from "../../fixtures/whatsapp/server.ts";
import type { Account } from "../../src/accounts.ts";
import { createKey, EngineClient } from "../../src/client/client.ts";
import { withBrowser } from "../../src/packages.ts";
import { Profiles } from "../../src/runner/profiles.ts";
import { checkAccount } from "../../src/sign-in.ts";
import { openStore } from "../../src/store.ts";
import { signedInAccount } from "../support/accounts.ts";
import { testEngine } from "../support/engine.ts";
import { testHome } from "../support/home.ts";
import { siteHost } from "../support/lab.ts";
import { outputOf, socialSetup, sourceOn } from "../support/social.ts";

let wa: WaSite;

before(async () => (wa = await startWhatsApp({ host: await siteHost() })));
after(() => wa.close());
beforeEach(() => wa.reset());

const PHONE = "+31 6 12345678";
const NUMBER = "31612345678";
const setup = async (t: Parameters<typeof socialSetup>[0], edit?: (dir: string) => void) => {
  const s = await socialSetup(t, "whatsapp", wa.origin, encodeURIComponent(PHONE), "wasid", edit);
  s.db.prepare("update accounts set name = ? where id = ?").run(NUMBER, s.account.id);
  s.account.name = NUMBER;
  return s;
};
const NO_SOCKET_LEFT = async () => {
  for (let i = 0; i < 50 && wa.state.open; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(wa.state.open, 0, "the run's socket is closed when it ends");
};

test("the reads: the chats as listed, a chat's messages, and WhatsApp's search; the page shows nothing without its own socket", async (t) => {
  const s = await setup(t);
  const chats = outputOf(await s.read("chats.list", { limit: 10 })).items;
  assert.deepEqual(chats.map((c: any) => [c.name, c.unread, c.muted, c.pinned]), [
    ["Bakkerij De Vries", 0, false, true], ["Mila", 1, false, false], ["Fietsclub Utrecht 🚲", 3, true, false], ["Gemeente Utrecht", 0, false, false],
  ], "pinned first, then the latest; two chats named Mila show once; an emoji in a name read from its picture");
  assert.deepEqual([chats[2].lastSender, chats[2].lastMessage], ["Joost", "Sticker"]);
  assert.deepEqual([chats[0].lastSender, chats[0].lastMessage], ["", "Dank je, ik kom om vier uur."], "your own last message has no sender");
  assert.match(chats[3].lastAt, /^\d{4}-\d{2}-\d{2}$/, "a weekday reads as a date");
  await NO_SOCKET_LEFT();

  const fiets = outputOf(await s.read("chat.messages", { chat: "Fietsclub Utrecht 🚲" })).messages;
  assert.deepEqual(fiets.map((m: any) => [m.sender, m.text, m.fromMe, m.media]), [
    ["Joost", "Zondag om 9 uur bij de molen 🙂", false, null],
    ["", "", false, "image"],
    ["Sanne", "Ik neem koffie mee", false, null],
    ["Joost", "", false, "sticker"],
  ], "an emoji kept; a quoted message is not the reply's text; media named, not downloaded");
  assert.ok(Math.abs(Date.parse(fiets[0].at) - (Date.now() - 120 * 60_000)) < 2 * 60_000, `120 min ago is ${fiets[0].at}`);
  const bakker = outputOf(await s.read("chat.messages", { chat: "Bakkerij De Vries" })).messages;
  assert.deepEqual(bakker.map((m: any) => [m.sender, m.fromMe]), [["Bakkerij De Vries", false], ["Anna de Wit", true]]);

  const found = outputOf(await s.read("search.list", { query: "mila", limit: 5 })).items;
  assert.deepEqual(found.map((r: any) => [r.message, r.chat]), [[false, "Mila"], [true, "Mila"]], "a chat's name, then a message that holds the words; the second Mila shares the first's name");
  const words = outputOf(await s.read("search.list", { query: "koffie", limit: 5 })).items;
  assert.deepEqual(words.map((r: any) => [r.message, r.chat, r.sender, r.text, r.id]), [[true, "Fietsclub Utrecht 🚲", "Sanne", "Ik neem koffie mee", "3A22BB0000000000B003"]]);
  assert.deepEqual(outputOf(await s.read("search.list", { query: "geen zulk bericht", limit: 5 })).items, [], "a search that finds nothing is an empty list");
  assert.deepEqual(wa.state.writes, [], "reading sent nothing");
  assert.ok(wa.state.opened.every((p) => p === "/ws/chat"), "only the source's own socket was opened");
  await NO_SOCKET_LEFT();
});

test("a message goes out once, to the chat approved, with the text approved, and is confirmed in the chat", async (t) => {
  const s = await setup(t);
  const sent = await s.run("message.send", { chat: "Gemeente Utrecht", text: "Dank voor het bericht 🙂 Tot maandag." });
  assert.equal(sent.outcome, "done", JSON.stringify(sent));
  assert.equal(sent.clicked, true);
  assert.deepEqual(wa.state.writes, [{ chat: "Gemeente Utrecht", text: "Dank voor het bericht 🙂 Tot maandag." }]);
  const receipt = (sent as { receipt?: any }).receipt;
  assert.deepEqual([receipt.messageId, receipt.text], ["3EB00000000000000001", "Dank voor het bericht 🙂 Tot maandag."], "the new bubble, not an older one");
  await NO_SOCKET_LEFT();

  wa.state.slow = 1500;
  const slow = await s.run("message.send", { chat: "Gemeente Utrecht", text: "Nog een vraag over de sluis." });
  assert.equal(slow.outcome, "done", JSON.stringify(slow));
  assert.equal((slow as { receipt?: any }).receipt.messageId, "3EB00000000000000002", "a bubble drawn late is waited for, never the one before it");

  wa.state.slow = 0;
  wa.state.lost = true;
  const lost = await s.run("message.send", { chat: "Gemeente Utrecht", text: "Komt het vandaag nog?" }, 8000);
  assert.equal(lost.outcome, "uncertain", JSON.stringify(lost));
  assert.equal(lost.clicked, true);
  assert.deepEqual(wa.state.writes.map((w) => w.text), ["Dank voor het bericht 🙂 Tot maandag.", "Nog een vraag over de sluis.", "Komt het vandaag nog?"],
    "a send whose bubble never comes stays uncertain, though your own bubble of this same minute is the last one");
  assert.equal(wa.state.planned, 0, "the plan button beside Send, with the same data-tab, was never clicked");
});

test("refused: a name two chats share, before anything is sent; a page that opens another socket stops the run", async (t) => {
  const s = await setup(t);
  const twice = await s.run("message.send", { chat: "Mila", text: "Welke Mila ben jij?" });
  assert.equal(twice.outcome, "failed", JSON.stringify(twice));
  assert.equal((twice as { reason?: string }).reason, "read-back");
  assert.equal(twice.clicked, false);
  assert.deepEqual(wa.state.writes, []);

  wa.state.socketPath = "/ws/other";
  const other = await s.read("chats.list", { limit: 5 });
  assert.equal(other.outcome, "failed", JSON.stringify(other));
  assert.equal((other as { reason?: string }).reason, "outside-origins");
  assert.match((other as { detail?: string }).detail ?? "", /opened a WebSocket the source does not name, ws:\/\/.*\/ws\/other/);
});

test("a read types only into a one-line search or text box: into a message box it stops before typing", async (t) => {
  const s = await setup(t, (dir) => {
    const file = path.join(dir, "operations/search.list.json");
    const op = JSON.parse(readFileSync(file, "utf8"));
    op.steps.splice(2, 0, { click: "#pane-side [data-testid='cell-frame-container']" }, { wait: "#main footer [contenteditable]" });
    op.steps[4].fill = "#main footer [contenteditable]";
    writeFileSync(file, JSON.stringify(op));
  });
  const typed = await s.read("search.list", { query: "hallo", limit: 5 });
  assert.equal(typed.outcome, "failed", JSON.stringify(typed));
  assert.match((typed as { detail?: string }).detail ?? "", /is not a one-line search or text box/);
  assert.deepEqual(wa.state.writes, []);
});

test("signing in: the account is named by the number WhatsApp keeps, personal and Business alike, with no click; without it signed in all the same, quickly", async (t) => {
  const pkg = withBrowser(loadPackage(sourceOn(t, "whatsapp", wa.origin)));
  const { home } = testHome(t);
  const db = openStore(home);
  const profiles = new Profiles({ home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  t.after(async () => (await profiles.close(), db.close()));
  const account: Account = { id: "a-2", source: "whatsapp", name: "", settings: {}, addedAt: "" };
  const where = { locale: "nl-NL", timeZone: "Europe/Amsterdam" };
  const check = (me?: Partial<typeof wa.state.me>, name?: string) => profiles.task(account, pkg, async (held) => {
    Object.assign(wa.state.me, me);
    const browser = await held.automated();
    const page = await browser.context.newPage();
    (await held.profile()).allowRunSockets(true);
    await page.evaluate(() => localStorage.clear()).catch(() => {});
    await page.goto(`${wa.origin}/`);
    await page.evaluate(() => localStorage.clear()).catch(() => {});
    await page.reload();
    const since = Date.now();
    const found = await checkAccount(page, held.source, name, where, 20_000);
    (await held.profile()).allowRunSockets(false);
    await page.close();
    return { ...found, ms: Date.now() - since };
  });
  const signedOut = await check();
  assert.equal(signedOut.state, "signedOut");
  await profiles.task(account, pkg, async (held) => (await held.automated()).context.addCookies([{ name: "wasid", value: encodeURIComponent(PHONE), url: wa.origin }]));
  const personal = await check();
  assert.deepEqual([personal.state, personal.name], ["account", "31612345678"]);
  const business = await check({ business: true });
  assert.deepEqual([business.state, business.name], ["account", "31612345678"], "WhatsApp Business: no Me tab, the same number");
  const unstored = await check({ business: true, unstored: true });
  assert.deepEqual([unstored.state, unstored.name], ["account", undefined], "no number anywhere: signed in, unnamed");
  assert.ok(unstored.ms < 12_000, `unnamed after ${unstored.ms} ms, not a minute`);
  const again = await check({ business: false, unstored: false }, "31612345678");
  assert.deepEqual([again.state, again.name], ["account", "31612345678"], "a sign-in again of the same number");
  const other = await check({}, "31687654321");
  assert.equal(other.state, "otherAccount");
});

test("click paths: a step that is not there ends its path in seconds, the next path opens the panel and names the account (format 18)", async (t) => {
  const pkg = withBrowser(loadPackage(sourceOn(t, "whatsapp", wa.origin, (dir) => {
    const file = path.join(dir, "source.json");
    const source = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({
      ...source,
      account: { page: "[data-testid='profile-drawer'] [data-testid='container'] span:not([aria-hidden])" },
      accountOpen: [["[data-testid='no-such-tab']"], ["[data-testid='navbar-footer-section'] span:last-child button", "[data-testid='li-profile']"]],
    }));
  })));
  const { home } = testHome(t);
  const db = openStore(home);
  const profiles = new Profiles({ home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  t.after(async () => (await profiles.close(), db.close()));
  const account: Account = { id: "a-3", source: "whatsapp", name: "", settings: {}, addedAt: "" };
  const found = await profiles.task(account, pkg, async (held) => {
    const browser = await held.automated();
    await browser.context.addCookies([{ name: "wasid", value: encodeURIComponent(PHONE), url: wa.origin }]);
    const page = await browser.context.newPage();
    (await held.profile()).allowRunSockets(true);
    await page.goto(`${wa.origin}/`);
    const since = Date.now();
    const named = await checkAccount(page, held.source, undefined, { locale: "nl-NL", timeZone: "Europe/Amsterdam" }, 20_000);
    (await held.profile()).allowRunSockets(false);
    return { ...named, ms: Date.now() - since };
  });
  assert.deepEqual([found.state, found.name], ["account", PHONE]);
  assert.ok(found.ms < 10_000, `named after ${found.ms} ms`);
});

test("a test read on WhatsApp opens its own WebSocket, closes it when done, and refuses unlisted sockets, actions, and clicking or typing drafts", async (t) => {
  const dir = sourceOn(t, "whatsapp", wa.origin);
  const engine = await testEngine(t, { packages: [dir], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const assistant = await engine.assistant();
  const account = signedInAccount(engine.dirs.home, { source: "whatsapp", name: NUMBER, settings: {} });
  const db = openStore(engine.dirs.home);
  const profiles = new Profiles({ home: engine.dirs.home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  await profiles.task(account, loadPackage(dir), async (held) => {
    await (await held.automated()).context.addCookies([{ name: "wasid", value: encodeURIComponent(PHONE), url: wa.origin }]);
  });
  await profiles.close();
  db.close();

  const read = await assistant.json("POST", "/test-reads", { account: account.id, operation: "chats.list", input: { limit: 10 } });
  assert.equal(read.outcome, "verified", JSON.stringify(read));
  assert.equal(read.output.items.list, 4);
  assert.match(read.page, /cell-frame-container/);
  assert.doesNotMatch(JSON.stringify(read), /Bakkerij|Fietsclub|Joost|Sanne|Mila|Gemeente|31612345678/i);
  assert.ok(wa.state.opened.length > 0 && wa.state.opened.every((p) => p === "/ws/chat"), "only WhatsApp's own socket opened");
  assert.deepEqual(wa.state.writes, []);
  await NO_SOCKET_LEFT();

  const chat = await assistant.json("POST", "/test-reads", { account: account.id, operation: "chat.messages", input: { chat: "Fietsclub Utrecht 🚲" } });
  assert.equal(chat.outcome, "verified", "the source's own reviewed read with fill and click still runs");
  assert.equal(chat.output.messages.list, 4);
  await NO_SOCKET_LEFT();

  const chatsOp = JSON.parse(readFileSync(path.join(dir, "operations/chats.list.json"), "utf8"));
  const readDraft = await assistant.json("POST", "/test-reads", { account: account.id, draft: { ...chatsOp, id: "chats.draft" }, input: { limit: 10 } });
  assert.equal(readDraft.outcome, "verified", "a read-only draft without click or fill runs over WhatsApp's own socket");
  assert.equal(readDraft.output.items.list, 4);
  await NO_SOCKET_LEFT();

  await assert.rejects(
    assistant.json("POST", "/test-reads", {
      account: account.id,
      draft: { ...chatsOp, id: "chats.click-draft", steps: [chatsOp.steps[0], { click: "#main footer button[data-tab='11']" }, ...chatsOp.steps.slice(1)] },
      input: { limit: 10 },
    }),
    /may not click, hover or type/,
    "a draft on a socket-backed source may not click",
  );
  await assert.rejects(
    assistant.json("POST", "/test-reads", {
      account: account.id,
      draft: { ...chatsOp, id: "chats.fill-draft", steps: [chatsOp.steps[0], { fill: "#side input[role='textbox']", value: "test" }, ...chatsOp.steps.slice(1)] },
      input: { limit: 10 },
    }),
    /may not click, hover or type/,
    "a draft on a socket-backed source may not fill",
  );
  await assert.rejects(
    assistant.json("POST", "/test-reads", {
      account: account.id,
      draft: { ...chatsOp, id: "chats.next-draft", more: { next: "#main footer button[data-tab='11']", key: "name" } },
      input: { limit: 10 },
    }),
    /may not click, hover or type/,
    "a draft on a socket-backed source may not use more.next",
  );

  wa.state.socketPath = "/ws/other";
  const other = await assistant.json("POST", "/test-reads", { account: account.id, operation: "chats.list", input: { limit: 5 } });
  assert.deepEqual([other.outcome, other.reason], ["failed", "outside-origins"], "an unlisted WebSocket is refused in a test read");
  await assert.rejects(assistant.json("POST", "/test-reads", { account: account.id, operation: "message.send", input: { chat: "Gemeente Utrecht", text: "Test" } }), /Only a read is tried/);
  assert.deepEqual(wa.state.writes, []);
});
