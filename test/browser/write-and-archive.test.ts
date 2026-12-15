import assert from "node:assert/strict";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { startWebmail, WEBMAIL_USERS, type Webmail } from "../../fixtures/webmail/server.ts";
import type { Account } from "../../src/accounts.ts";
import type { ActionResult, ActionRun } from "../../src/actions.ts";
import { loadPackage, type LoadedOperation } from "@yourcanvas/protocol/format";
import { withBrowser } from "../../src/packages.ts";
import { actionRunner } from "../../src/runner/action.ts";
import { Profiles } from "../../src/runner/profiles.ts";
import { openStore } from "../../src/store.ts";
import { WEBMAIL_PACKAGE } from "../support/actions.ts";
import { testHome } from "../support/home.ts";
import { siteHost } from "../support/lab.ts";

const [anna] = WEBMAIL_USERS;
const pkg = withBrowser(loadPackage(WEBMAIL_PACKAGE));
const operation = (id: string) => pkg.operations.find((o) => o.id === id)! as LoadedOperation;
let webmail: Webmail;

before(async () => (webmail = await startWebmail({ host: await siteHost() })));
after(() => webmail.close());
beforeEach(() => webmail.control.reset());

async function sessionOf(user: { email: string; password: string }): Promise<string> {
  const res = await fetch(`${webmail.origin}/login`, {
    method: "POST", body: new URLSearchParams({ username: user.email, password: user.password }), redirect: "manual",
  });
  return /sid=([0-9a-f]+)/.exec(res.headers.get("set-cookie") ?? "")![1]!;
}

async function setup(t: TestContext) {
  const { home } = testHome(t);
  const db = openStore(home);
  const profiles = new Profiles({ home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  t.after(async () => (await profiles.close(), db.close()));
  const account: Account = { id: "a-1", source: "webmail", name: anna.email, settings: { server: webmail.origin }, addedAt: "" };
  const sid = await sessionOf(anna);
  await profiles.task(account, pkg, async (held) => (await held.automated()).context.addCookies([{ name: "sid", value: sid, url: webmail.origin }]));
  return {
    async run(op: string | LoadedOperation, input: Record<string, unknown>, budgetMs?: number): Promise<ActionResult & { clicked: boolean }> {
      let clicked = 0;
      const run: ActionRun = { action: "x-1", account, pkg, operation: typeof op === "string" ? operation(op) : op, input, aboutToClick: () => void clicked++ };
      const result = await profiles.task(account, pkg, (held) => actionRunner({ budgetMs })(held, run), { paced: true });
      assert.ok(clicked <= 1, "one acting click at most");
      return { ...result, clicked: clicked === 1 };
    },
  };
}

const reasonOf = (result: ActionResult) => (result as { reason?: string }).reason;
const detailOf = (result: ActionResult) => (result as { detail?: string }).detail ?? "";

const WRITE = {
  to: "joris@fietsclub.test, sanne@bakkerij-devries.test",
  subject: "Zondag, de rit",
  body: "Hoi Joris, Sanne,\nIk neem de koffie mee, en een reservebinnenband.\n\nTot zondag!",
};

test("a mail with commas, typed into a contenteditable box with its recipients made chips by Enter, is read back and sent once", async (t) => {
  const s = await setup(t);
  const result = await s.run("mail.write", WRITE);
  assert.equal(result.outcome, "done", JSON.stringify(result));
  assert.equal(result.clicked, true);
  const sent = webmail.control.sentOf(anna.email);
  assert.equal(sent.length, 2, "sent once");
  assert.deepEqual({ to: sent[0]!.to, cc: sent[0]!.cc, subject: sent[0]!.subject }, { to: WRITE.to, cc: "", subject: WRITE.subject });
  // What the site sent is the box's text as the page has it (a form sends CRLF): the approved lines and commas.
  assert.equal(sent[0]!.body.replaceAll("\r\n", "\n"), WRITE.body.replace("\n\n", "\n\n\n"), "Chromium's text of the box, its blank line doubled");
});

test("a chip the site adds that the approved input leaves out fails the run before its click", async (t) => {
  const s = await setup(t);
  webmail.control.setIdentityCc(anna.email, "archief@webmail.test");
  const result = await s.run("mail.write", WRITE);
  assert.deepEqual([result.outcome, reasonOf(result), result.clicked], ["failed", "read-back", false], JSON.stringify(result));
  assert.match(detailOf(result), /#cc-chips, which the approved input leaves out/);
  assert.equal(webmail.control.sentOf(anna.email).length, 1, "nothing sent");
  const withCc = await s.run("mail.write", { ...WRITE, cc: "archief@webmail.test" });
  assert.equal(withCc.outcome, "done", JSON.stringify(withCc));
});

test("a recipient left in the entry, not made a chip, fails the read back: the chips are what the page sends", async (t) => {
  const s = await setup(t);
  const op = operation("mail.write");
  const steps = op.manifest.steps!.map((step) => ("fill" in step ? { fill: step.fill, value: step.value } : step));
  const withoutPress = { ...op, manifest: { ...op.manifest, steps } };
  const result = await s.run(withoutPress, WRITE);
  assert.deepEqual([result.outcome, reasonOf(result), result.clicked], ["failed", "read-back", false], JSON.stringify(result));
  assert.equal(webmail.control.sentOf(anna.email).length, 1, "nothing sent");
});

test("Enter in an empty recipient sends the form early: the gate refuses it, and the run fails before its click with nothing sent", async (t) => {
  const s = await setup(t);
  const result = await s.run("mail.write", { ...WRITE, to: "   " }, 8000);
  assert.equal(result.outcome, "failed", JSON.stringify(result));
  assert.equal(result.clicked, false);
  assert.equal(webmail.control.sentOf(anna.email).length, 1, "nothing sent");
});

const SANNE = { id: "m-1003", subject: "Bestelling taart voor zaterdag", from: "Sanne de Vries <sanne@bakkerij-devries.test>" };

test("archiving a mail checks its subject and sender on its page, then clicks once", async (t) => {
  const s = await setup(t);
  const result = await s.run("mail.archive", SANNE);
  assert.equal(result.outcome, "done", JSON.stringify(result));
  assert.deepEqual((result as { receipt: unknown }).receipt, { id: SANNE.id, subject: SANNE.subject });
  assert.deepEqual(webmail.control.inboxOf(anna.email).map((m) => m.id), ["m-1002", "m-1001"]);
});

test("an id that names another mail than the approved subject and sender archives nothing", async (t) => {
  const s = await setup(t);
  for (const input of [{ ...SANNE, id: "m-1002" }, { ...SANNE, from: "Joris Bakker <joris@fietsclub.test>" }, { ...SANNE, subject: "Bestelling taart" }]) {
    const result = await s.run("mail.archive", input);
    assert.deepEqual([result.outcome, reasonOf(result), result.clicked], ["failed", "read-back", false], JSON.stringify(result));
    assert.doesNotMatch(detailOf(result), /Gemeente|taart/, "the reason does not repeat the page or the input");
  }
  assert.equal(webmail.control.inboxOf(anna.email).length, 3, "nothing archived");
});

test("a read back whose selector finds more than one element fails before the click: which one the page means cannot be told", async (t) => {
  const s = await setup(t);
  const op = operation("mail.archive");
  const loose = { ...op, manifest: { ...op.manifest, readBack: [{ selector: "#message span, #message .subject", input: "subject" }] } };
  const result = await s.run(loose, SANNE);
  assert.deepEqual([result.outcome, reasonOf(result), result.clicked], ["failed", "read-back", false], JSON.stringify(result));
  assert.match(detailOf(result), /the page has 2 elements/);
  assert.equal(webmail.control.inboxOf(anna.email).length, 3, "nothing archived");
});
