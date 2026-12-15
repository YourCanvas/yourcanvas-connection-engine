import assert from "node:assert/strict";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { startWebmail, WEBMAIL_USERS, type Webmail } from "../../fixtures/webmail/server.ts";
import type { Account } from "../../src/accounts.ts";
import type { ActionResult, ActionRun } from "../../src/actions.ts";
import { createKey, EngineClient } from "../../src/client/client.ts";
import { loadPackage, type LoadedOperation } from "@yourcanvas/protocol/format";
import { withBrowser } from "../../src/packages.ts";
import { actionRunner } from "../../src/runner/action.ts";
import { Profiles } from "../../src/runner/profiles.ts";
import { runRead } from "../../src/runner/read.ts";
import { openStore, type Store } from "../../src/store.ts";
import { signedInAccount } from "../support/accounts.ts";
import { WEBMAIL_PACKAGE } from "../support/actions.ts";
import { testEngine, type TestEngine } from "../support/engine.ts";
import { testHome, type TestHome } from "../support/home.ts";
import { siteHost } from "../support/lab.ts";

const [anna] = WEBMAIL_USERS;
const pkg = withBrowser(loadPackage(WEBMAIL_PACKAGE));
const send = pkg.operations.find((o) => o.id === "mail.send")! as LoadedOperation;
const MAIL = { to: "joris@fietsclub.test", subject: "Zondag", body: "Ik neem de koffie mee." };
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

async function idsOn(page: string): Promise<string[]> {
  const html = await (await fetch(`${webmail.origin}${page}`, { headers: { cookie: `sid=${await sessionOf(anna)}` } })).text();
  return [...html.matchAll(/<li class="(?:sent-message|draft)" data-id="([^"]+)"/g)].map((m) => m[1]!);
}

interface Setup {
  db: Store;
  profiles: Profiles;
  account: Account;
  run(input: Record<string, unknown>, options?: { budgetMs?: number; onClick?: () => void; operation?: LoadedOperation }): Promise<ActionResult & { clicked: boolean; endedAt: number }>;
}

async function setup(t: TestContext): Promise<Setup> {
  const { home } = testHome(t);
  const db = openStore(home);
  const profiles = new Profiles({ home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  t.after(async () => (await profiles.close(), db.close()));
  const account: Account = { id: "a-1", source: "webmail", name: anna.email, settings: { server: webmail.origin }, addedAt: "" };
  const sid = await sessionOf(anna);
  await profiles.task(account, pkg, async (held) => (await held.automated()).context.addCookies([{ name: "sid", value: sid, url: webmail.origin }]));
  return {
    db,
    profiles,
    account,
    async run(input, options = {}) {
      let clicked = 0;
      let endedAt = 0;
      const run: ActionRun = { action: "x-1", account, pkg, operation: options.operation ?? send, input, aboutToClick: () => (clicked++, options.onClick?.()) };
      const result = await profiles.task(account, pkg, async (held) => {
        const result = await actionRunner({ budgetMs: options.budgetMs })(held, run);
        endedAt = Date.now();
        return result;
      }, { paced: true });
      assert.ok(clicked <= 1, "one acting click at most");
      return { ...result, clicked: clicked === 1, endedAt };
    },
  };
}

test("sending a mail clicks once and returns the receipt, confirmed in Sent", async (t) => {
  const s = await setup(t);
  const before = await idsOn("/sent");
  const result = await s.run(MAIL);
  assert.equal(result.outcome, "done", JSON.stringify(result));
  assert.equal(result.clicked, true);
  const sent = await idsOn("/sent");
  assert.equal(sent.length, before.length + 1, "sent once");
  const { receipt, receiptRef } = result as Extract<ActionResult, { outcome: "done" }>;
  assert.deepEqual({ ...receipt, sentAt: undefined }, { id: sent[0], to: MAIL.to, subject: MAIL.subject, sentAt: undefined });
  assert.ok(Math.abs(Date.parse(receipt.sentAt as string) - Date.now()) < 60_000);
  assert.equal(receiptRef, sent[0]);
});

const refusedPosts = (db: Store, path: string) =>
  (db.prepare("select detail from log where event = 'refused'").all() as Array<{ detail: string }>)
    .map((l) => JSON.parse(l.detail)).filter((d) => d.method === "POST" && d.address === `${webmail.origin}${path}`);

test("a failure before the click is failed and sends nothing; from the click on it is uncertain, with what the page showed", async (t) => {
  const s = await setup(t);
  const before = await idsOn("/sent");
  webmail.control.expireSessions();
  const signedOut = await s.run(MAIL);
  assert.deepEqual([signedOut.outcome, (signedOut as { reason: string }).reason, signedOut.clicked], ["failed", "signed-out", false]);

  const again = await setup(t);
  webmail.control.setSendDrops(true);
  const dropped = await again.run(MAIL);
  assert.equal(dropped.outcome, "uncertain", JSON.stringify(dropped));
  assert.equal((dropped as { reason: string }).reason, "not-confirmed");
  assert.match((dropped as { after: string }).after, /was sent at/);
  assert.equal(dropped.clicked, true);
  assert.deepEqual(await idsOn("/sent"), before, "nothing is repeated");
});

test("the identity that adds a Cc fails the run before the click, with a plain reason", async (t) => {
  const s = await setup(t);
  const before = await idsOn("/sent");
  webmail.control.setIdentityCc(anna.email, "archief@webmail.test");
  const result = await s.run(MAIL);
  assert.equal(result.outcome, "failed", JSON.stringify(result));
  assert.equal((result as { reason: string }).reason, "read-back");
  assert.match((result as { detail: string }).detail, /#cc, which the approved input leaves out/);
  assert.equal((result as { input?: string }).input, "cc", "the approved input the read back is about, for the person's words");
  assert.ok(!(result as { detail: string }).detail.includes("archief"), "the reason does not repeat the page");
  assert.equal(result.clicked, false);
  assert.deepEqual(await idsOn("/sent"), before);
  const withCc = await s.run({ ...MAIL, cc: "archief@webmail.test" });
  assert.equal(withCc.outcome, "done", JSON.stringify(withCc));
});

test("the form that sends a draft while it is filled in has that request refused, nothing reaches the site before the click, and the mail is sent once", async (t) => {
  const s = await setup(t);
  const before = await idsOn("/sent");
  webmail.control.setDraftAutosave(anna.email, true);
  const result = await s.run(MAIL);
  assert.equal(result.outcome, "done", JSON.stringify(result));
  assert.equal(result.clicked, true);
  assert.ok(refusedPosts(s.db, "/api/draft").length > 0, "the draft's POST was refused");
  assert.deepEqual(await idsOn("/drafts"), [], "no draft reached the site");
  assert.equal((await idsOn("/sent")).length, before.length + 1, "sent once");
});

test("a receipt read on the same page leaves the gate closed again", async (t) => {
  const s = await setup(t);
  webmail.control.setSendInPage(true);
  const result = await s.run(MAIL);
  assert.equal(result.outcome, "done", JSON.stringify(result));
  assert.ok(refusedPosts(s.db, "/api/sync").length > 0, "the page's posts after the receipt were refused");
});

test("a page that finishes sending only after the acting window closed has that write refused: without confirmation in Sent, the action is uncertain, not done", async (t) => {
  const s = await setup(t);
  const before = await idsOn("/sent");
  webmail.control.setSendDrops(true);
  webmail.control.setSendInPage(true);
  webmail.control.setSendOnLeave(true);
  const result = await s.run(MAIL);
  assert.equal(result.outcome, "uncertain", JSON.stringify(result));
  assert.equal(result.outcome === "uncertain" && result.reason, "refused-request");
  assert.match(result.outcome === "uncertain" ? result.detail : "", /POST [^ ]+\/api\/commit/);
  assert.ok(refusedPosts(s.db, "/api/commit").length > 0);
  assert.deepEqual(await idsOn("/sent"), before, "nothing is repeated");
});

test("an own-host write refused after the acting window is done when the confirm read passes, and uncertain without one (11 December 2026)", async (t) => {
  const s = await setup(t);
  const before = await idsOn("/sent");
  webmail.control.setSendInPage(true);
  webmail.control.setSendOnLeave(true);
  const confirmed = await s.run(MAIL);
  assert.equal(confirmed.outcome, "done", JSON.stringify(confirmed));
  assert.equal(confirmed.clicked, true);
  assert.ok(refusedPosts(s.db, "/api/commit").length > 0, "the late own-host write was still refused");
  assert.equal((await idsOn("/sent")).length, before.length + 1, "sent once");

  const without = await setup(t);
  const { confirm: _, ...manifest } = send.manifest;
  const unconfirmed = await without.run(MAIL, { operation: { ...send, manifest } as LoadedOperation });
  assert.equal(unconfirmed.outcome, "uncertain", JSON.stringify(unconfirmed));
  assert.equal(unconfirmed.outcome === "uncertain" && unconfirmed.reason, "refused-request");
  assert.match(unconfirmed.outcome === "uncertain" ? unconfirmed.detail : "", /POST [^ ]+\/api\/commit/);
  assert.ok(refusedPosts(without.db, "/api/commit").length > 0);
  assert.equal((await idsOn("/sent")).length, before.length + 2, "sent once, never retried");
});

test("a write refused after the acting window to an origin the source does not list cannot carry the action: it is done, not uncertain (11 December 2026)", async (t) => {
  const s = await setup(t);
  webmail.control.setSendInPage(true);
  webmail.control.setSendOnLeave("https://reports.example.test/api/errors");
  const result = await s.run(MAIL);
  assert.equal(result.outcome, "done", JSON.stringify(result));
  const refused = (s.db.prepare("select detail from log where event = 'refused'").all() as Array<{ detail: string }>).map((l) => JSON.parse(l.detail));
  assert.ok(refused.some((d) => d.method === "POST" && d.address === "https://reports.example.test/api/errors"), "the report was refused all the same");
});

test("without a confirm read every write refused after the acting window counts, also one to an address the page used before: the action is uncertain (Neon, 10 December 2026)", async (t) => {
  const s = await setup(t);
  webmail.control.setSendInPage(true);
  const { confirm: _, ...manifest } = send.manifest;
  const result = await s.run(MAIL, { operation: { ...send, manifest } as LoadedOperation });
  assert.equal(result.outcome, "uncertain", JSON.stringify(result));
  assert.equal(result.outcome === "uncertain" && result.reason, "refused-request");
  assert.match(result.outcome === "uncertain" ? result.detail : "", /POST [^ ]+\/api\/sync/, "the sync it also sent in the window");
});

test("a run that times out after the click is uncertain and leaves the gate closed again", async (t) => {
  const s = await setup(t);
  const before = await idsOn("/sent");
  const result = await s.run(MAIL, { budgetMs: 8000, onClick: () => webmail.control.setDelayMs(10_000) });
  webmail.control.setDelayMs(0);
  assert.equal(result.outcome, "uncertain", JSON.stringify(result));
  assert.equal((result as { reason: string }).reason, "incomplete");
  await s.profiles.task(s.account, pkg, async (held) => {
    const page = await (await held.automated()).context.newPage();
    await page.goto(`${webmail.origin}/inbox`);
    await page.evaluate(() => fetch("/api/sync", { method: "POST", body: JSON.stringify({ op: "counts" }) }).catch(() => {}));
  });
  assert.equal(refusedPosts(s.db, "/api/sync").length, 1, "a page's POST after the run is refused");
  for (let i = 0; (await idsOn("/sent")).length === before.length; i++) {
    assert.ok(i < 100, "the slow send arrives");
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal((await idsOn("/sent")).length, before.length + 1);
});

test("a read or another task asked for on the profile during an action waits until its confirm is done", async (t) => {
  const s = await setup(t);
  let taskAt = 0;
  let read: Promise<unknown> | undefined;
  let readAt = 0;
  const inbox = pkg.operations.find((o) => o.id === "inbox.list")! as LoadedOperation;
  const result = await s.run(MAIL, {
    onClick: () => {
      void s.profiles.task(s.account, pkg, async () => void (taskAt = Date.now()));
      read = runRead({ db: s.db, profiles: s.profiles }, { who: "device-1", account: s.account, pkg, operation: inbox, input: {} })
        .then((r) => ((readAt = Date.now()), r));
    },
  });
  assert.equal(result.outcome, "done", JSON.stringify(result));
  assert.equal(((await read) as { outcome: string }).outcome, "verified");
  assert.ok(taskAt >= result.endedAt && readAt >= result.endedAt, "both started after the action, its confirm included");
});

async function engineSetup(t: TestContext, options: { dirs?: TestHome; runAction?: ReturnType<typeof actionRunner> } = {}) {
  const engine = await testEngine(t, { packages: [WEBMAIL_PACKAGE], language: "nl-NL", timeZone: "Europe/Amsterdam", ...options });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const account = signedInAccount(engine.dirs.home, { source: "webmail", name: anna.email, settings: { server: webmail.origin } });
  const sid = await sessionOf(anna);
  const { home } = engine.dirs;
  const db = openStore(home);
  const profiles = new Profiles({ home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  await profiles.task({ ...account, settings: { server: webmail.origin } }, pkg, async (held) => {
    await (await held.automated()).context.addCookies([{ name: "sid", value: sid, url: webmail.origin, expires: Date.now() / 1000 + 3600 }]);
  });
  await profiles.close();
  db.close();
  return { engine, device, account };
}

const status = async (device: EngineClient, id: string, wanted: string[]) => {
  for (let i = 0; ; i++) {
    const action = await device.json("GET", `/actions/${id}`);
    if (wanted.includes(action.status) || i > 600) return action;
    await new Promise((r) => setTimeout(r, 100));
  }
};

test("sending a mail needs an approval, runs once of two approvals, and returns a receipt; the log keeps no content", async (t) => {
  const { engine, device, account } = await engineSetup(t);
  const before = await idsOn("/sent");
  const action = await device.json("POST", "/actions", { account: account.id, operation: "mail.send", input: MAIL });
  assert.equal(action.status, "pending");
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(await idsOn("/sent"), before, "nothing is sent before the approval");

  const phone = new EngineClient(engine.url, createKey());
  await engine.add(phone);
  const approvals = await Promise.allSettled([device.approveAction(action.id), phone.approveAction(action.id)]);
  assert.deepEqual(approvals.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  const done = await status(device, action.id, ["done", "failed", "uncertain"]);
  assert.equal(done.status, "done", JSON.stringify(done));
  const sent = await idsOn("/sent");
  assert.equal(sent.length, before.length + 1, "sent once");
  assert.equal(done.receipt.id, sent[0]);
  assert.equal(done.receipt.subject, MAIL.subject);

  const finished = (await device.json("GET", "/log")).find((l: { event: string }) => l.event === "action finished");
  assert.equal(finished.detail.receipt, sent[0]);
  const log = JSON.stringify(await device.json("GET", "/log"));
  for (const text of [MAIL.to, MAIL.subject, MAIL.body]) assert.ok(!log.includes(text), `the log holds no ${text}`);
});

test("a request refused during an approved run is logged with who asked, the operation and its digest", async (t) => {
  const { device, account } = await engineSetup(t);
  webmail.control.setDraftAutosave(anna.email, true);
  const action = await device.json("POST", "/actions", { account: account.id, operation: "mail.send", input: MAIL });
  await device.approveAction(action.id);
  assert.equal((await status(device, action.id, ["done", "failed", "uncertain"])).status, "done");
  const log = await device.json("GET", "/log") as Array<{ who: string; event: string; detail: Record<string, string> }>;
  const asked = log.find((l) => l.event === "action asked")!;
  const refused = log.filter((l) => l.event === "refused" && l.detail.address === `${webmail.origin}/api/draft`);
  assert.ok(refused.length > 0, "the draft's POST was refused");
  for (const l of refused) {
    assert.deepEqual([l.who, l.detail.operation, l.detail.digest], [asked.who, "mail.send", asked.detail.digest]);
  }
});

test("a crash after the click leaves the run uncertain after the restart, and nothing runs again", async (t) => {
  let clicked!: () => void;
  const click = new Promise<void>((resolve) => (clicked = resolve));
  const real = actionRunner();
  const runAction: ReturnType<typeof actionRunner> = async (held, run) => {
    const { context } = await held.automated();
    context.on("request", (r) => void (r.method() === "POST" && new URL(r.url()).pathname === "/send" && clicked()));
    return real(held, { ...run, aboutToClick: () => (run.aboutToClick(), webmail.control.setDelayMs(8000)) });
  };
  const first = await engineSetup(t, { runAction });
  const before = await idsOn("/sent");
  const action = await first.device.json("POST", "/actions", { account: first.account.id, operation: "mail.send", input: MAIL });
  await first.device.approveAction(action.id);
  await click;

  const second: TestEngine = await testEngine(t, { dirs: first.engine.dirs, packages: [WEBMAIL_PACKAGE] });
  const device = new EngineClient(second.url, first.device.key);
  const after = await device.json("GET", `/actions/${action.id}`);
  assert.deepEqual([after.status, after.reason], ["uncertain", "engine-restarted"]);
  await assert.rejects(device.approveAction(action.id), /not waiting/);
  await new Promise((r) => setTimeout(r, 1000));
  webmail.control.setDelayMs(0);
  for (let i = 0; (await idsOn("/sent")).length === before.length; i++) {
    assert.ok(i < 150, "the stalled send arrives");
    await new Promise((r) => setTimeout(r, 100));
  }
  await first.engine.close();
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal((await idsOn("/sent")).length, before.length + 1);
  assert.equal((await device.json("GET", `/actions/${action.id}`)).status, "uncertain", "the first engine's end changes nothing");
});

test("a sign-in asked for during an action starts once the action's confirm is done", async (t) => {
  let signingIn: Promise<{ id: string; startedAt: string }> | undefined;
  let ask!: () => Promise<{ id: string; startedAt: string }>;
  const real = actionRunner();
  const runAction: ReturnType<typeof actionRunner> = (held, run) => real(held, { ...run, aboutToClick: () => (run.aboutToClick(), (signingIn = ask())) });
  const { device, account } = await engineSetup(t, { runAction });
  ask = () => device.json("POST", `/accounts/${account.id}/sign-in`);
  const action = await device.json("POST", "/actions", { account: account.id, operation: "mail.send", input: MAIL });
  await device.approveAction(action.id);
  assert.equal((await status(device, action.id, ["done", "failed", "uncertain"])).status, "done");
  assert.ok(signingIn, "the sign-in was asked for at the click");
  const signIn = await signingIn;
  t.after(() => device.json("DELETE", `/sign-ins/${signIn.id}`).catch(() => {}));
  const log = await device.json("GET", "/log");
  const confirmed = log.find((l: { event: string }) => l.event === "action finished");
  assert.ok(Date.parse(signIn.startedAt) >= Date.parse(confirmed.at), "the sign-in started after the action, its confirm included");
});
