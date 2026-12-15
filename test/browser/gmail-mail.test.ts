import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { startWebmail, WEBMAIL_USERS, type Webmail } from "../../fixtures/webmail/server.ts";
import { gmailSetup, reasonOf, receiptOf, rowsOf } from "../support/gmail.ts";
import { siteHost } from "../support/lab.ts";

const [anna] = WEBMAIL_USERS;
const SHORT = 8000;
let webmail: Webmail;

before(async () => (webmail = await startWebmail({ host: await siteHost() })));
after(() => webmail.close());
beforeEach(() => webmail.control.reset());

const gmail = () => webmail.control.gmailOf(anna.email);
const thread = (id: string) => gmail().threads.find((t) => t.id === id)!;
const SANNE = { id: "19b0c1d2e3f40001", subject: "Bestelling taart voor zaterdag", fromAddress: "sanne@bakkerij-devries.test" };
const JORIS = { id: "19b0c1d2e3f40003", subject: "Rit van zondag gaat door", fromAddress: "joris@fietsclub.test" };

test("the reads: the inbox, sent mail, a search and the drafts, as Gmail lists them", async (t) => {
  const s = await gmailSetup(t, webmail, anna);
  const inbox = rowsOf(await s.read("inbox.list"));
  assert.deepEqual(inbox.map((r) => [r.id, r.fromAddress, r.subject, r.unread, r.messages]), [
    ["19b0c1d2e3f40001", "sanne@bakkerij-devries.test", "Bestelling taart voor zaterdag", true, 1],
    ["19b0c1d2e3f40006", "sanne@bakkerij-devries.test", "Bestelling taart voor zaterdag: de slagroom", false, 1],
    ["19b0c1d2e3f40002", "noreply@postnl.test", "Je pakket is onderweg", true, 1],
    ["19b0c1d2e3f40003", "joris@fietsclub.test", "Rit van zondag gaat door", false, 3],
  ]);
  assert.equal(inbox[0]!.receivedAt, "2026-11-19T15:42:00.000Z");
  const sent = rowsOf(await s.read("sent.list"));
  assert.deepEqual(sent.map((r) => [r.id, r.to, r.toAddress, r.subject, r.sentAt]), [
    ["19b0c1d2e3f40003", "Joris Bakker", "joris@fietsclub.test", "Rit van zondag gaat door", "2026-11-18T20:15:00.000Z"],
    ["19b0c1d2e3f40005", "Lotte Jansen", "lotte@werk.test", "Notulen overleg dinsdag", "2026-11-16T11:20:00.000Z"],
  ]);
  const found = rowsOf(await s.read("search.list", { query: "from:joris@fietsclub.test is:starred" }));
  assert.deepEqual(found.map((r) => [r.id, r.from, r.starred, r.unread, r.messages]), [["19b0c1d2e3f40003", "Joris Bakker", true, false, 3]]);
  assert.deepEqual(rowsOf(await s.read("search.list", { query: "subject:\"geen zulke mail\"" })), [], "a search that finds nothing is an empty list");
  const anywhere = rowsOf(await s.read("search.list", { query: "in:anywhere afspraak" }));
  assert.deepEqual(anywhere.map((r) => r.id), ["19b0c1d2e3f40004"], "an archived mail, in a search of everything");
  const parcels = rowsOf(await s.read("search.list", { query: "from:(postnl OR dhl OR dpd OR bol) newer_than:7d", limit: 20 }));
  assert.deepEqual(parcels.map((r) => [r.id, r.from, r.labels]), [["19b0c1d2e3f40002", "PostNL", [{ name: "Inbox" }]]]);
  const drafts = rowsOf(await s.read("drafts.list"));
  assert.deepEqual(drafts.map((r) => [r.id, r.subject, r.savedAt]), [["19b0c1d2e3f40f01", "Sleutel terug", "2026-11-15T10:00:00.000Z"]]);
  const opened = await s.read("mail.open", { id: JORIS.id });
  assert.equal(opened.outcome, "verified", JSON.stringify(opened));
  assert.equal(gmail().writes.length, 0, "reading wrote nothing: opening a mail marks it read, and the gate refused that");
});

test("archive, move to the bin, mark read and unread: each found by a search, checked, clicked once, and written to the site", async (t) => {
  const s = await gmailSetup(t, webmail, anna);
  const archived = await s.run("mail.archive", SANNE);
  assert.equal(archived.outcome, "done", JSON.stringify(archived));
  assert.deepEqual(receiptOf(archived), { id: SANNE.id, notice: "Conversation archived.", labels: [] }, "confirmed by the same search on a page of its own");
  assert.deepEqual(thread(SANNE.id).labels, []);
  const read = await s.run("mail.read", SANNE);
  assert.equal(read.outcome, "done", JSON.stringify(read));
  assert.deepEqual([receiptOf(read), thread(SANNE.id).unread], [{ id: SANNE.id, unread: false }, false]);
  const unread = await s.run("mail.unread", SANNE);
  assert.equal(unread.outcome, "done", JSON.stringify(unread));
  assert.equal(thread(SANNE.id).unread, true);
  const binned = await s.run("mail.trash", SANNE);
  assert.equal(binned.outcome, "done", JSON.stringify(binned));
  assert.deepEqual(thread(SANNE.id).labels, ["TRASH"]);
  assert.deepEqual(gmail().writes.flat().map((w) => w.op), ["archive", "read", "unread", "trash"], "each once, nothing else");
});

test("a star is written 2.3 s after its click, as Gmail batches it, and still reaches the site; one already set fails before a click", async (t) => {
  const s = await gmailSetup(t, webmail, anna);
  const starred = await s.run("mail.star", SANNE);
  assert.equal(starred.outcome, "done", JSON.stringify(starred));
  assert.deepEqual(receiptOf(starred), { id: SANNE.id, starred: true });
  assert.equal(thread(SANNE.id).starred, true, "the batched write went out while the acting window was open");
  const again = await s.run("mail.star", SANNE, SHORT);
  assert.deepEqual([again.outcome, again.clicked], ["failed", false], "a star never takes one off");
  const off = await s.run("mail.unstar", SANNE);
  assert.equal(off.outcome, "done", JSON.stringify(off));
  assert.equal(thread(SANNE.id).starred, false);
});

test("a label goes on and comes off, only one that exists, and the menu's state decides which", async (t) => {
  const s = await gmailSetup(t, webmail, anna);
  const on = await s.run("mail.label", { ...SANNE, label: "Familie", on: true });
  assert.equal(on.outcome, "done", JSON.stringify(on));
  assert.deepEqual(thread(SANNE.id).labels, ["INBOX", "Familie"]);
  const twice = await s.run("mail.label", { ...SANNE, label: "Familie", on: true }, SHORT);
  assert.deepEqual([twice.outcome, twice.clicked], ["failed", false], "a label already on is not taken off");
  const off = await s.run("mail.label", { ...SANNE, label: "Familie", on: false });
  assert.equal(off.outcome, "done", JSON.stringify(off));
  assert.deepEqual(thread(SANNE.id).labels, ["INBOX"]);
  const none = await s.run("mail.label", { ...SANNE, label: "Bestaat niet", on: true }, SHORT);
  assert.deepEqual([none.outcome, none.clicked], ["failed", false], "no new label is made");
  assert.deepEqual(gmail().writes.flat().map((w) => [w.op, w.label, w.on]), [["label", "Familie", true], ["label", "Familie", false]]);
});

test("a mail named by another subject or sender than its id's is not acted on: the read back fails before the click", async (t) => {
  const s = await gmailSetup(t, webmail, anna);
  for (const input of [{ ...SANNE, subject: JORIS.subject }, { ...SANNE, fromAddress: JORIS.fromAddress }, { ...JORIS, id: SANNE.id }]) {
    const result = await s.run("mail.archive", input, SHORT);
    assert.deepEqual([result.outcome, result.clicked], ["failed", false], JSON.stringify(result));
  }
  const wrong = await s.run("mail.archive", { id: SANNE.id, subject: "Bestelling taart voor zaterdag", fromAddress: "noreply@postnl.test" }, SHORT);
  assert.deepEqual([wrong.outcome, wrong.clicked], ["failed", false], JSON.stringify(wrong));
  const other = await s.run("mail.archive", { ...SANNE, id: "19b0c1d2e3f40006" }, SHORT);
  assert.deepEqual([other.outcome, reasonOf(other), other.clicked], ["failed", "read-back", false], JSON.stringify(other));
  assert.equal(gmail().writes.length, 0, "nothing reached the site");
  assert.ok(["read-back", "incomplete"].includes(reasonOf(wrong) ?? ""), String(reasonOf(wrong)));
});
