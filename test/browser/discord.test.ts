import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { DC, startDiscord, type DiscordSite } from "../../fixtures/discord/server.ts";
import { checkAccount, listen } from "../../src/sign-in.ts";
import { siteHost } from "../support/lab.ts";
import { outputOf, socialSetup } from "../support/social.ts";

const SHORT = 8000;
let dc: DiscordSite;

before(async () => (dc = await startDiscord({ host: await siteHost() })));
after(() => dc.close());
beforeEach(() => dc.reset());

const setup = (t: Parameters<typeof socialSetup>[0]) => socialSetup(t, "discord", dc.origin, "mira.codes", "dcsid");
const texts = () => dc.state.writes.map((w) => w.text);
const near = (at: string | null, minutes: number) => at !== null && Math.abs(Date.parse(at) - (Date.now() - minutes * 60_000)) < 2 * 60_000;

test("the reads: the servers, a server's channels, the direct messages, and a channel's messages", async (t) => {
  const s = await setup(t);
  const servers = outputOf(await s.read("servers.list", { limit: 10 })).items;
  assert.deepEqual(servers.map((r: any) => [r.id, r.name, r.unread]), [[DC.owls, "Night Owl Gamers", true], [DC.books, "Riverside Book Club", false], [DC.pixel, "Pixel Workshop", false]],
    "a server in a folder too; not Direct Messages, the folder, or the add and discover buttons");

  const channels = outputOf(await s.read("channels.list", { server: DC.owls, limit: 10 })).items;
  assert.deepEqual(channels.map((r: any) => [r.id, r.name, r.text, r.unread]), [
    [DC.general, "general", true, true], [DC.screenshots, "screenshots", true, false], [DC.lounge, "Lounge", false, false],
  ], "no categories, no Browse Channels; a voice channel is no text channel");

  const dms = outputOf(await s.read("dms.list", { limit: 10 })).items;
  assert.deepEqual(dms.map((r: any) => [r.id, r.name]), [[DC.tomas, "Tomas Reyes"], [DC.hike, "Weekend Hike"]], "the latest first; not Friends");

  const general = outputOf(await s.read("channel.messages", { server: DC.owls, channel: DC.general })).items;
  assert.deepEqual(general.map((m: any) => [m.author, m.text, m.attachment]), [
    ["Kofi", "Raid tonight at nine?", false],
    ["Lena", "I'm in, bringing snacks", false],
    ["", "Starting from the north gate", false],
    ["Mira", "Count me in", false],
    ["Kofi", "", true],
  ], "(edited) is not the text; a follow-up has no name; a reply's quote is not its text; a picture alone");
  assert.deepEqual(general.map((m: any) => m.id), ["1301000000000000001", "1301000000000000002", "1301000000000000003", "1301000000000000004", "1301000000000000005"],
    "a reply's row has its own id, never that of the message its preview quotes");
  assert.ok(near(general[0].at, 50) && near(general[2].at, 39), JSON.stringify(general.map((m: any) => m.at)));

  const dm = outputOf(await s.read("channel.messages", { server: "@me", channel: DC.tomas })).items;
  assert.deepEqual(dm.map((m: any) => [m.id, m.author, m.text]), [["1304000000000000001", "Tomas Reyes", "Did you get the tickets?"], ["1304000000000000002", "Mira", "Yes, two for Friday"]]);
  assert.deepEqual(outputOf(await s.read("channel.messages", { server: DC.books, channel: DC.picks })).items, [], "an empty channel is an empty list");

  dc.state.dms = [];
  dc.state.guilds = [];
  assert.deepEqual(outputOf(await s.read("dms.list", { limit: 5 })).items, [], "no direct messages is an empty list");
  assert.deepEqual(outputOf(await s.read("servers.list", { limit: 5 })).items, [], "no servers is an empty list");
  assert.deepEqual(dc.state.writes, [], "reading sent nothing");
});

test("Enter sends once, the box clears, and the message is confirmed in the channel; the typing signal never leaves the page", async (t) => {
  const s = await setup(t);
  const sent = await s.run("message.send", { server: DC.owls, channel: DC.general, text: "See you at nine, I'll bring the map" });
  assert.equal(sent.outcome, "done", JSON.stringify(sent));
  assert.equal(sent.clicked, true, "the press is the acting step");
  assert.deepEqual(dc.state.writes, [{ channel: DC.general, text: "See you at nine, I'll bring the map" }]);
  const receipt = (sent as { receipt?: any }).receipt;
  assert.deepEqual([receipt.messageId, receipt.text], ["1399000000000000001", "See you at nine, I'll bring the map"], "the id the site gave, not the nonce it showed while sending");
  assert.ok(near(receipt.at, 0), receipt.at);
  assert.equal(dc.state.typing, 0, "the page's POST of typing, which the source does not list, was refused before the key");

  const dm = await s.run("message.send", { server: "@me", channel: DC.tomas, text: "Great, see you Friday" });
  assert.equal(dm.outcome, "done", JSON.stringify(dm));
  assert.equal((dm as { receipt?: any }).receipt.messageId, "1399000000000000002");
});

test("the press's post-condition: a box that keeps its text in slowmode is not confirmed, and a send the site refuses stays uncertain; each pressed once", async (t) => {
  const s = await setup(t);
  dc.state.slowmode = [DC.general];
  const kept = await s.run("message.send", { server: DC.owls, channel: DC.general, text: "Anyone online?" }, SHORT);
  assert.equal(kept.outcome, "uncertain", JSON.stringify(kept));
  assert.equal((kept as { reason?: string }).reason, "not-confirmed");
  assert.equal(kept.clicked, true);
  assert.deepEqual(dc.state.writes, [], "slowmode: Enter sent nothing");

  dc.state.slowmode = [];
  dc.state.refuses = true;
  const failed = await s.run("message.send", { server: DC.owls, channel: DC.general, text: "Anyone online now?" }, SHORT);
  assert.equal(failed.outcome, "uncertain", JSON.stringify(failed));
  assert.equal(failed.clicked, true);
  assert.deepEqual(texts(), ["Anyone online now?"], "pressed once, never again");
});

test("not sent: a channel of another server, a voice channel, and nothing is typed or pressed", async (t) => {
  const s = await setup(t);
  const elsewhere = await s.run("message.send", { server: DC.books, channel: DC.general, text: "Wrong room?" }, SHORT);
  assert.deepEqual([elsewhere.outcome, elsewhere.clicked], ["failed", false], JSON.stringify(elsewhere));
  const voice = await s.run("message.send", { server: DC.owls, channel: DC.lounge, text: "Hello lounge" }, SHORT);
  assert.deepEqual([voice.outcome, voice.clicked], ["failed", false], JSON.stringify(voice));
  assert.deepEqual(dc.state.writes, []);
  assert.equal(dc.state.typing, 0);
});

test("a message you sent is deleted once, by its menu and Discord's own Delete, and is gone from the channel", async (t) => {
  const s = await setup(t);
  const deleted = await s.run("message.delete", { server: "@me", channel: DC.tomas, id: "1304000000000000002", text: "Yes, two for Friday" });
  assert.equal(deleted.outcome, "done", JSON.stringify(deleted));
  assert.equal(deleted.clicked, true, "Delete in Discord's own question is the acting step");
  assert.deepEqual((deleted as { receipt?: unknown }).receipt, { deleted: true });
  assert.deepEqual(dc.state.deletes, ["1304000000000000002"]);
  assert.deepEqual(dc.state.writes, []);
});

test("not deleted: someone else's message, another text than the message's, and a message of another channel; nothing is clicked", async (t) => {
  const s = await setup(t);
  for (const input of [
    { server: "@me", channel: DC.tomas, id: "1304000000000000001", text: "Did you get the tickets?" },
    { server: DC.owls, channel: DC.general, id: "1301000000000000004", text: "Count me out" },
    { server: DC.owls, channel: DC.screenshots, id: "1301000000000000004", text: "Count me in" },
  ]) {
    const result = await s.run("message.delete", input, SHORT);
    assert.deepEqual([result.outcome, result.clicked], ["failed", false], JSON.stringify(result));
  }
  assert.deepEqual(dc.state.deletes, []);
});

test("signing in: the username from GET /api/v9/users/@me and from the user panel; another account's page is refused; the login form is signed out", async (t) => {
  const s = await setup(t);
  const where = { locale: "nl-NL", timeZone: "Europe/Amsterdam" };
  const found = await s.profiles.task(s.account, s.pkg, async (held) => {
    const context = (await held.automated()).context;
    const page = await context.newPage();
    (await held.profile()).allowRunSockets(true);
    const heard = listen(page, held.source);
    await page.goto(`${dc.origin}/channels/@me`);
    for (let i = 0; i < 50 && heard.name() === undefined; i++) await new Promise((r) => setTimeout(r, 100));
    const byResponse = await checkAccount(page, held.source, undefined, where, SHORT, { heard: heard.name });
    heard.stop();
    const byPage = await checkAccount(page, held.source, undefined, where, SHORT);
    const other = await checkAccount(page, held.source, "someone.else", where, SHORT);
    await context.clearCookies();
    await page.reload();
    const out = await checkAccount(page, held.source, undefined, where, SHORT);
    (await held.profile()).allowRunSockets(false);
    return { byResponse, byPage, other, out, heard: heard.name() };
  });
  assert.equal(found.heard, "mira.codes");
  assert.deepEqual(found.byResponse, { state: "account", name: "mira.codes" });
  assert.deepEqual(found.byPage, { state: "account", name: "mira.codes" });
  assert.equal(found.other.state, "otherAccount");
  assert.equal(found.out.state, "signedOut");
});
