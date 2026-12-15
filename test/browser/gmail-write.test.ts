import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { startWebmail, WEBMAIL_USERS, type Webmail } from "../../fixtures/webmail/server.ts";
import type { LoadedOperation } from "@yourcanvas/protocol/format";
import { gmailSetup, reasonOf, receiptOf, rowsOf } from "../support/gmail.ts";
import { siteHost } from "../support/lab.ts";

const [anna, bram] = WEBMAIL_USERS;
const SHORT = 10_000;
let webmail: Webmail;

before(async () => (webmail = await startWebmail({ host: await siteHost() })));
after(() => webmail.close());
beforeEach(() => webmail.control.reset());

const gmail = (user: string = anna.email) => webmail.control.gmailOf(user);
const sends = (user: string = anna.email) => gmail(user).writes.flat().filter((w) => w.op === "send");
const TEXT = "Hoi Sanne, Joris,\nIk neem de koffie mee, en een reservebinnenband.\n\nTot zondag!";
const MAIL = { to: "sanne@bakkerij-devries.test, nieuw@voorbeeld.test", cc: "joris@fietsclub.test", subject: "Zondag, de rit", text: TEXT };
const JORIS = { id: "19b0c1d2e3f40003", subject: "Rit van zondag gaat door", fromAddress: "joris@fietsclub.test" };

test("a new mail: two chips by Enter (a contact's shows a name, and is read back by its address), a Cc, the text above the signature; sent once", async (t) => {
  const s = await gmailSetup(t, webmail, anna);
  const result = await s.run("mail.send", MAIL);
  assert.equal(result.outcome, "done", JSON.stringify(result));
  assert.deepEqual(receiptOf(result), { notice: "Message sent" });
  const [sent, ...more] = sends();
  assert.equal(more.length, 0, "sent once");
  assert.deepEqual([sent!.to, sent!.cc, sent!.bcc, sent!.subject], [["sanne@bakkerij-devries.test", "nieuw@voorbeeld.test"], ["joris@fietsclub.test"], [], "Zondag, de rit"]);
  assert.match(String(sent!.text), /^Hoi Sanne, Joris,\nIk neem de koffie mee, en een reservebinnenband\.\n+Tot zondag!\n+--\s*\nGroet,\nAnna$/, "the text, then the signature");
  assert.ok(!gmail().writes.flat().some((w) => w.op === "saveDraft"), "the drafts the page saved while it was typed into were refused: none reached the site");
  assert.equal(gmail().drafts.length, 1, "only the draft that was there");
});

test("a send Gmail holds back for its undo is not done when it never left: confirmed in Sent, it reads uncertain (Neon, 10 December 2026)", async (t) => {
  const s = await gmailSetup(t, webmail, anna);
  webmail.control.setGmail({ undoSendMs: 30_000 });
  const result = await s.run("mail.send", MAIL);
  assert.equal(result.outcome, "uncertain", JSON.stringify(result));
  assert.equal(reasonOf(result), "not-confirmed");
  assert.equal(sends().length, 0, "the page was closed before it sent");
});

test("addresses typed at once make one chip, as Gmail makes them: a read back of the chips' addresses then fails before the click", async (t) => {
  const s = await gmailSetup(t, webmail, anna);
  const op = s.pkg.operations.find((o) => o.id === "mail.send")!;
  const steps = op.manifest.steps!.map((step) => ("fill" in step && step.entries ? { fill: step.fill, value: step.value, press: step.press } : step));
  const result = await s.run({ ...op, manifest: { ...op.manifest, steps } } as LoadedOperation, MAIL, SHORT);
  assert.deepEqual([result.outcome, reasonOf(result), result.clicked], ["failed", "read-back", false], JSON.stringify(result));
  assert.equal(sends().length, 0);
});

test("a recipient the approved input leaves out, or a text the page changed, is not sent", async (t) => {
  const s = await gmailSetup(t, webmail, anna);
  const op = s.pkg.operations.find((o) => o.id === "mail.send")!;
  const steps = op.manifest.steps!.map((step) => ("fill" in step && step.value === "{input.text}" ? { ...step, value: "{input.text} PS" } : step));
  const changed = await s.run({ ...op, manifest: { ...op.manifest, steps } } as LoadedOperation, MAIL, SHORT);
  assert.deepEqual([changed.outcome, reasonOf(changed), changed.clicked], ["failed", "read-back", false], JSON.stringify(changed));
  const extra = op.manifest.steps!.map((step) => ("fill" in step && step.value === "{input.bcc}" ? { ...step, value: "stil@voorbeeld.test" } : step));
  const bcc = await s.run({ ...op, manifest: { ...op.manifest, steps: extra } } as LoadedOperation, MAIL, SHORT);
  assert.deepEqual([bcc.outcome, reasonOf(bcc), bcc.clicked], ["failed", "read-back", false], JSON.stringify(bcc));
  assert.equal(sends().length, 0);
});

test("a draft is saved by Save & close, sends nothing, and is confirmed in the drafts", async (t) => {
  const s = await gmailSetup(t, webmail, anna);
  const result = await s.run("mail.draft", { to: "lotte@werk.test", subject: "Planning januari", text: "De planning volgt vrijdag." });
  assert.equal(result.outcome, "done", JSON.stringify(result));
  assert.equal((receiptOf(result) as { subject: string }).subject, "Planning januari");
  const drafts = gmail().drafts;
  assert.deepEqual(drafts.map((d) => [d.subject, d.to]), [["Planning januari", ["lotte@werk.test"]], ["Sleutel terug", ["pieter@buren.test"]]]);
  assert.match(drafts[0]!.text, /^De planning volgt vrijdag\./);
  assert.equal(sends().length, 0, "nothing sent");
  assert.deepEqual(rowsOf(await s.read("drafts.list")).map((r) => r.subject), ["Planning januari", "Sleutel terug"]);
});

test("a draft Gmail fails to save is uncertain, also when an older draft with its subject and text heads the drafts", async (t) => {
  const s = await gmailSetup(t, webmail, anna);
  const DRAFT = { to: "lotte@werk.test", subject: "Planning januari", text: "De planning volgt vrijdag." };
  webmail.control.addGmailDraft(anna.email, { to: [DRAFT.to], cc: [], bcc: [], subject: DRAFT.subject, text: DRAFT.text, savedAt: new Date(Date.now() - 5 * 60_000).toISOString() });
  webmail.control.setGmail({ writesFail: true });
  const result = await s.run("mail.draft", DRAFT);
  assert.deepEqual([result.outcome, reasonOf(result), result.clicked], ["uncertain", "not-confirmed", true], JSON.stringify(result));
  assert.equal(gmail().drafts.length, 2, "nothing saved");
});

test("a reply goes into the conversation, to whom Gmail's Reply sends it; another addressee than the page's fails before the click", async (t) => {
  const s = await gmailSetup(t, webmail, anna);
  const wrong = await s.run("mail.reply", { ...JORIS, to: "sanne@bakkerij-devries.test", text: "Tot zondag." }, SHORT);
  assert.deepEqual([wrong.outcome, reasonOf(wrong), wrong.clicked], ["failed", "read-back", false], JSON.stringify(wrong));
  assert.equal(sends().length, 0);
  const result = await s.run("mail.reply", { ...JORIS, to: "joris@fietsclub.test", text: "Tot zondag,\ndan neem ik er twee mee." });
  assert.equal(result.outcome, "done", JSON.stringify(result));
  const [sent] = sends();
  assert.deepEqual([sent!.reply, sent!.to], [JORIS.id, ["joris@fietsclub.test"]]);
  const thread = gmail().threads.find((x) => x.id === JORIS.id)!;
  assert.equal(thread.messages.length, 4, "the reply is in the conversation");
  assert.match(thread.messages[3]!.text, /^Tot zondag,\ndan neem ik er twee mee\./);
});

test("a reply as a draft stays in the conversation, to whom Gmail's Reply sends it, and sends nothing; another addressee fails before the click", async (t) => {
  const s = await gmailSetup(t, webmail, anna);
  const wrong = await s.run("mail.reply.draft", { ...JORIS, to: "sanne@bakkerij-devries.test", text: "Tot zondag." }, SHORT);
  assert.deepEqual([wrong.outcome, reasonOf(wrong), wrong.clicked], ["failed", "read-back", false], JSON.stringify(wrong));
  const result = await s.run("mail.reply.draft", { ...JORIS, to: "joris@fietsclub.test", text: "Tot zondag,\ndan neem ik er twee mee." });
  assert.deepEqual([result.outcome, result.clicked], ["done", true], JSON.stringify(result));
  assert.deepEqual(receiptOf(result), { id: JORIS.id });
  const [draft, ...older] = gmail().drafts;
  assert.deepEqual([draft!.thread, draft!.to, older.length], [JORIS.id, ["joris@fietsclub.test"], 1], "one new draft, in the conversation");
  assert.match(draft!.text, /^Tot zondag,\ndan neem ik er twee mee\./);
  assert.equal(gmail().threads.find((x) => x.id === JORIS.id)!.messages.length, 3, "no mail added to the conversation");
  assert.ok(!gmail().writes.flat().some((w) => w.op === "send"), "nothing sent");
});

test("a reply's draft Gmail fails to save is uncertain, and nothing is sent", async (t) => {
  const s = await gmailSetup(t, webmail, anna);
  webmail.control.setGmail({ writesFail: true });
  const result = await s.run("mail.reply.draft", { ...JORIS, to: "joris@fietsclub.test", text: "Tot zondag." });
  assert.deepEqual([result.outcome, reasonOf(result), result.clicked], ["uncertain", "not-confirmed", true], JSON.stringify(result));
  assert.deepEqual([gmail().drafts.length, sends().length], [1, 0]);
});

test("a forward keeps the forwarded mail below the text, to two addresses; a conversation named with another first sender is not forwarded", async (t) => {
  const s = await gmailSetup(t, webmail, anna);
  const LAST = "19b0c1d2e3f40023";
  const wrong = await s.run("mail.forward", { ...JORIS, fromAddress: "anna@webmail.test", messageId: LAST, to: "lotte@werk.test", text: "Ter info." }, SHORT);
  assert.deepEqual([wrong.outcome, reasonOf(wrong), wrong.clicked], ["failed", "read-back", false], JSON.stringify(wrong));
  const older = await s.run("mail.forward", { ...JORIS, messageId: JORIS.id, to: "lotte@werk.test", text: "Ter info." }, SHORT);
  assert.deepEqual([older.outcome, reasonOf(older), older.clicked], ["failed", "read-back", false], JSON.stringify(older));
  const result = await s.run("mail.forward", { ...JORIS, messageId: LAST, to: "lotte@werk.test, pieter@buren.test", text: "Ter info, zie hieronder." });
  assert.equal(result.outcome, "done", JSON.stringify(result));
  const [sent, ...more] = sends();
  assert.equal(more.length, 0);
  assert.deepEqual([sent!.to, sent!.subject], [["lotte@werk.test", "pieter@buren.test"], "Fwd: Rit van zondag gaat door"]);
  assert.match(String(sent!.text), /^Ter info, zie hieronder\.[\s\S]*---------- Forwarded message ---------[\s\S]*Neem een reservebinnenband mee\./);
});

test("a person without a signature: the box has no lines, and is typed into whole", async (t) => {
  const s = await gmailSetup(t, webmail, bram);
  const result = await s.run("mail.send", { to: "lotte@werk.test", subject: "Notulen", text: "Dank je.\nTot dinsdag." });
  assert.equal(result.outcome, "done", JSON.stringify(result));
  const [sent] = sends(bram.email);
  assert.equal(String(sent!.text).replace(/\n+/g, "\n"), "Dank je.\nTot dinsdag.");
});
