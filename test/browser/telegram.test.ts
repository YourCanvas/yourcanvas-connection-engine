import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { startTelegram, TG, type TelegramSite } from "../../fixtures/telegram/server.ts";
import { checkAccount } from "../../src/sign-in.ts";
import { siteHost } from "../support/lab.ts";
import { outputOf, socialSetup } from "../support/social.ts";

const SHORT = 8000;
let tg: TelegramSite;

before(async () => (tg = await startTelegram({ host: await siteHost() })));
after(() => tg.close());
beforeEach(() => tg.reset());

const setup = (t: Parameters<typeof socialSetup>[0]) => socialSetup(t, "telegram", tg.origin, TG.me, "tgsid");
const near = (at: string | null, minutes: number) => at !== null && Math.abs(Date.parse(at) - (Date.now() - minutes * 60_000)) < 2 * 60_000;
const day = (days: number, now = Date.now()) => new Date(now - days * 864e5).toLocaleDateString("en-CA", { timeZone: "Europe/Amsterdam" });
/**
 * The chat list and a search show a time only for today, and a weekday before: a message of before midnight reads as
 * its date, on either side of a midnight the read between `since` and now crossed.
 */
const listed = (at: string | null, minutes: number, since: number) =>
  near(at, minutes) || at === day(minutes / (24 * 60), since) || at === day(minutes / (24 * 60));
const NO_SOCKET_LEFT = async () => {
  for (let i = 0; i < 50 && tg.state.open; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(tg.state.open, 0, "the run's socket is closed when it ends");
};

test("the reads: the chats newest first, a chat's messages, and Telegram's search; all over the page's own socket", async (t) => {
  const s = await setup(t);
  let since = Date.now();
  const chats = outputOf(await s.read("chats.list", { limit: 10 })).items;
  assert.deepEqual(chats.map((c: any) => [c.id, c.name, c.lastMessage, c.unread]), [
    [TG.allotment, "Allotment Neighbours", "Joanna: Lovely! Save me a slice of pie", 3],
    [TG.tomas, "Tomas Reyes", "Great, I'll bring the big bags", 0],
    [TG.me, "Saved Messages", "Seed potatoes and twine", 0],
    [TG.library, "Riverside Library News", "The reading room is closed on Monday for repairs.", 12],
  ], "the newest first; a muted channel's count too");
  assert.ok(listed(chats[3].lastAt, 2 * 24 * 60, since), `a weekday in the list reads as its date: ${chats[3].lastAt}`);
  assert.ok(chats.every((c: any) => c.lastAt !== null), JSON.stringify(chats.map((c: any) => c.lastAt)));
  assert.deepEqual(outputOf(await s.read("chats.list", { limit: 2 })).items.map((c: any) => c.id), [TG.allotment, TG.tomas], "the limit");
  await NO_SOCKET_LEFT();

  const group = outputOf(await s.read("chat.messages", { chat: TG.allotment })).items;
  assert.deepEqual(group.map((m: any) => [m.id, m.sender, m.text, m.fromMe, m.media]), [
    ["3098", "Joanna Pike", "The water tap by plot 12 is fixed.", false, false],
    ["3100", "Ravi Menon", "First pumpkins of the year", false, true],
    ["3101", "Joanna Pike", "Lovely! Save me a slice of pie", false, false],
  ], "no service message; a photo named, its caption kept; a reply's quote is not its text");
  assert.ok(near(group[2].at, 30), `30 min ago is ${group[2].at}`);
  const tomas = outputOf(await s.read("chat.messages", { chat: TG.tomas })).items;
  assert.deepEqual(tomas.map((m: any) => [m.sender, m.text, m.fromMe]), [
    ["", "Are we still on for the market on Saturday?", false],
    ["", "Yes, ten o'clock at the fountain.", true],
    ["", "Great, I'll bring the big bags", false],
  ], "a reaction is not the text; a one-to-one chat names nobody");
  tg.state.chats.find((c) => c.id === TG.tomas)!.messages = [];
  assert.deepEqual(outputOf(await s.read("chat.messages", { chat: TG.tomas })).items, [], "a chat without messages is an empty list");

  since = Date.now();
  const pumpkins = outputOf(await s.read("search.list", { query: "pumpkins", limit: 5 })).items;
  assert.deepEqual(pumpkins.map((r: any) => [r.chat, r.name, r.message, r.messageId, r.text]), [[TG.allotment, "Allotment Neighbours", true, "3100", "Ravi: First pumpkins of the year"]]);
  assert.ok(listed(pumpkins[0].at, 60, since), `60 min ago is ${pumpkins[0].at}`);
  const named = outputOf(await s.read("search.list", { query: "Tomas", limit: 5 })).items;
  assert.deepEqual(named.map((r: any) => [r.chat, r.name, r.message, r.messageId, r.text, r.at]), [[TG.tomas, "Tomas Reyes", false, "", "last seen recently", null]]);
  assert.deepEqual(outputOf(await s.read("search.list", { query: "no such words", limit: 5 })).items, [], "a search that finds nothing is an empty list");
  assert.deepEqual(tg.state.writes, [], "reading sent nothing");
  assert.ok(tg.state.opened.every((p) => p === "/apiws"), "only the source's own socket was opened");
  await NO_SOCKET_LEFT();
});

test("a message to Saved Messages goes out once, with the text approved, and is confirmed in the chat; a late answer is waited for", async (t) => {
  const s = await setup(t);
  const sent = await s.run("message.send", { chat: TG.me, text: "Bring the spare key to the shed" });
  assert.equal(sent.outcome, "done", JSON.stringify(sent));
  assert.equal(sent.clicked, true);
  assert.deepEqual(tg.state.writes, [{ chat: TG.me, text: "Bring the spare key to the shed" }]);
  const receipt = (sent as { receipt?: any }).receipt;
  assert.deepEqual([receipt.messageId, receipt.text], ["816", "Bring the spare key to the shed"], "the server's mid, not the temporary one");
  assert.ok(near(receipt.at, 0), receipt.at);
  await NO_SOCKET_LEFT();

  tg.state.slow = 1500;
  const slow = await s.run("message.send", { chat: TG.me, text: "And the watering can" });
  assert.equal(slow.outcome, "done", JSON.stringify(slow));
  assert.equal((slow as { receipt?: any }).receipt.messageId, "817", "a bubble still sending is waited for, never the one before it");

  tg.state.slow = 0;
  tg.state.lost = true;
  const lost = await s.run("message.send", { chat: TG.me, text: "Did this arrive?" }, SHORT);
  assert.equal(lost.outcome, "uncertain", JSON.stringify(lost));
  assert.equal(lost.clicked, true);
  assert.deepEqual(tg.state.writes.map((w) => w.text), ["Bring the spare key to the shed", "And the watering can", "Did this arrive?"], "sent once each, never again");
});

test("not sent: a channel you cannot write in, and a chat the account does not have; nothing is clicked", async (t) => {
  const s = await setup(t);
  const channel = await s.run("message.send", { chat: TG.library, text: "Is the reading room open on Tuesday?" }, SHORT);
  assert.deepEqual([channel.outcome, channel.clicked], ["failed", false], JSON.stringify(channel));
  const unknown = await s.run("message.send", { chat: "777000123", text: "Hello" }, SHORT);
  assert.deepEqual([unknown.outcome, unknown.clicked], ["failed", false], JSON.stringify(unknown));
  assert.deepEqual(tg.state.writes, []);
});

test("a message you sent is deleted from Saved Messages once, by its context menu and Telegram's own Delete, and is gone from the chat", async (t) => {
  const s = await setup(t);
  const done = await s.run("message.delete", { chat: TG.me, id: "815", text: "Seed potatoes and twine" });
  assert.equal(done.outcome, "done", JSON.stringify(done));
  assert.equal(done.clicked, true);
  assert.deepEqual(tg.state.deletes, [{ chat: TG.me, mid: 815 }]);
  assert.deepEqual((done as { receipt?: unknown }).receipt, { chat: TG.me, deleted: true });
  assert.deepEqual(outputOf(await s.read("chat.messages", { chat: TG.me })).items.map((m: any) => m.id), ["812", "814"]);
  assert.deepEqual(tg.state.writes, []);
  await NO_SOCKET_LEFT();
});

test("not deleted: another text than the message's, a message that is not there, someone else's, and an album; nothing is clicked", async (t) => {
  const s = await setup(t);
  const other = await s.run("message.delete", { chat: TG.me, id: "815", text: "Gate code for the allotment shed 4471" }, SHORT);
  assert.deepEqual([other.outcome, other.clicked, (other as { reason?: string }).reason], ["failed", false, "read-back"], JSON.stringify(other));
  const gone = await s.run("message.delete", { chat: TG.me, id: "999", text: "Seed potatoes and twine" }, SHORT);
  assert.deepEqual([gone.outcome, gone.clicked], ["failed", false], JSON.stringify(gone));
  const theirs = await s.run("message.delete", { chat: TG.tomas, id: "2041", text: "Are we still on for the market on Saturday?" }, SHORT);
  assert.deepEqual([theirs.outcome, theirs.clicked], ["failed", false], JSON.stringify(theirs));
  const album = await s.run("message.delete", { chat: TG.me, id: "814", text: "The plot in May" }, SHORT);
  assert.deepEqual([album.outcome, album.clicked], ["failed", false], "an album, where a right-click may pick another photo or all: " + JSON.stringify(album));
  assert.deepEqual(tg.state.deletes, []);
});

test("not deleted: a chat where Telegram asks whether to delete it for the other person too stops before Delete", async (t) => {
  const s = await setup(t);
  const asked = await s.run("message.delete", { chat: TG.tomas, id: "2042", text: "Yes, ten o'clock at the fountain." }, SHORT);
  assert.deepEqual([asked.outcome, asked.clicked], ["failed", false], JSON.stringify(asked));
  assert.deepEqual(tg.state.deletes, []);
});

test("signing in: the account is named by the menu behind the tools button; signed out on the QR page", async (t) => {
  const s = await setup(t);
  const where = { locale: "nl-NL", timeZone: "Europe/Amsterdam" };
  const found = await s.profiles.task(s.account, s.pkg, async (held) => {
    const context = (await held.automated()).context;
    const page = await context.newPage();
    (await held.profile()).allowRunSockets(true);
    await page.goto(`${tg.origin}/k/`);
    const named = await checkAccount(page, held.source, undefined, where, 20_000);
    await page.reload();
    const other = await checkAccount(page, held.source, "Someone Else", where, 20_000);
    await context.clearCookies();
    await page.reload();
    const out = await checkAccount(page, held.source, undefined, where, 20_000);
    (await held.profile()).allowRunSockets(false);
    await page.close();
    return { named, other, out };
  });
  assert.deepEqual(found.named, { state: "account", name: "Elin Brandt" });
  assert.equal(found.other.state, "otherAccount");
  assert.equal(found.out.state, "signedOut");
});
