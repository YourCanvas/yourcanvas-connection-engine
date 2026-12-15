import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { startWebmail, WEBMAIL_USERS, type Webmail } from "../../fixtures/webmail/server.ts";
import { gmailSetup, receiptOf, rowsOf } from "../support/gmail.ts";
import { siteHost } from "../support/lab.ts";

const [anna] = WEBMAIL_USERS;
let webmail: Webmail;

before(async () => (webmail = await startWebmail({ host: await siteHost() })));
after(() => webmail.close());
beforeEach(() => {
  webmail.control.reset();
  webmail.control.addOlderGmail(anna.email, 120);
});

const inboxIds = () => {
  const gmail = webmail.control.gmailOf(anna.email);
  return gmail.threads.filter((t) => t.labels.includes("INBOX")).sort((a, b) => b.messages.at(-1)!.at.localeCompare(a.messages.at(-1)!.at)).map((t) => t.id);
};
const endOf = (result: unknown) => (result as { end?: boolean }).end;

test("the inbox: the first page without a limit, a limit across pages, and all three pages with end on the last", async (t) => {
  const s = await gmailSetup(t, webmail, anna);
  const all = inboxIds();
  assert.equal(all.length, 124);
  const first = await s.read("inbox.list");
  assert.deepEqual(rowsOf(first).map((r) => r.id), all.slice(0, 50), "without a limit, Gmail's first page as before");
  const some = await s.read("inbox.list", { limit: 70 });
  assert.deepEqual(rowsOf(some).map((r) => r.id), all.slice(0, 70), "the first page and the start of the second");
  assert.equal(endOf(some), false, "stopped at the limit");
  const every = await s.read("inbox.list", { limit: 500 });
  assert.deepEqual(rowsOf(every).map((r) => r.id), all, "three pages, in order, each row once");
  assert.equal(endOf(every), true, "the last page has no Older");
  const exactly = await s.read("inbox.list", { limit: 124 });
  assert.equal(rowsOf(exactly).length, 124);
  assert.equal(endOf(exactly), true, "the limit reached on the last page, nothing cut: the end too");
  assert.equal(webmail.control.gmailOf(anna.email).writes.length, 0, "paging wrote nothing");
});

test("mail that arrives while the read pages: the row the next page repeats is taken once", async (t) => {
  const s = await gmailSetup(t, webmail, anna);
  const all = inboxIds();
  webmail.control.setGmail({ mailBeforePage: 1 });
  const rows = rowsOf(await s.read("inbox.list", { limit: 500 }));
  assert.deepEqual(rows.map((r) => r.id), all, "the 50th row, first on page two as well, once; the new mail came on a page already read");
});

test("mail that arrives while Older loads draws the page shown again: that is not the next page, and no page is skipped", async (t) => {
  const s = await gmailSetup(t, webmail, anna);
  const all = inboxIds();
  webmail.control.setGmail({ mailWhileLoadingPage: 1 });
  const result = await s.read("inbox.list", { limit: 500 });
  assert.deepEqual(rowsOf(result).map((r) => r.id), all, "every row of the three pages once; the new mail came on a page already read");
  assert.equal(endOf(result), true);
});

test("a page drawn well after its call has answered is waited for, not skipped", async (t) => {
  const s = await gmailSetup(t, webmail, anna);
  webmail.control.setGmail({ drawMs: 900 });
  const result = await s.read("inbox.list", { limit: 500 });
  assert.deepEqual(rowsOf(result).map((r) => r.id), inboxIds());
  assert.equal(endOf(result), true);
});

test("a search across pages, and a search of one page", async (t) => {
  const s = await gmailSetup(t, webmail, anna);
  const found = await s.read("search.list", { query: "nieuwsbrief", limit: 500 });
  const rows = rowsOf(found);
  assert.equal(rows.length, 120);
  assert.equal(new Set(rows.map((r) => r.id)).size, 120, "no row twice");
  assert.ok(rows.every((r) => String(r.subject).startsWith("Nieuwsbrief")));
  assert.equal(endOf(found), true);
  const some = await s.read("search.list", { query: "nieuwsbrief", limit: 60 });
  assert.deepEqual(rowsOf(some).map((r) => r.id), rows.slice(0, 60).map((r) => r.id));
  assert.equal(endOf(some), false);
  const one = await s.read("search.list", { query: "from:joris@fietsclub.test", limit: 500 });
  assert.deepEqual(rowsOf(one).map((r) => r.id), ["19b0c1d2e3f40003"]);
  assert.equal(endOf(one), true, "one page, its Older off");
});

test("an action on a mail far down a page of 100 is confirmed: its confirming search reads that far (Gmail set to 100 a page)", async (t) => {
  const s = await gmailSetup(t, webmail, anna);
  webmail.control.setGmail({ pageSize: 100 });
  const sixtieth = inboxIds().filter((id) => webmail.control.gmailOf(anna.email).threads.find((x) => x.id === id)!.messages[0]!.from.email === "nieuws@fietsclub.test")[59]!;
  const result = await s.run("mail.star", { id: sixtieth, subject: "Nieuwsbrief Fietsclub De Molen", fromAddress: "nieuws@fietsclub.test" });
  assert.equal(result.outcome, "done", JSON.stringify(result));
  assert.equal((receiptOf(result) as { id: string }).id, sixtieth);
  assert.equal(webmail.control.gmailOf(anna.email).threads.find((x) => x.id === sixtieth)!.starred, true);
});
