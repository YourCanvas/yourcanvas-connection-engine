import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { after, before, test, type TestContext } from "node:test";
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
    method: "POST", body: new URLSearchParams({ username: anna!.email, password: anna!.password }), redirect: "manual",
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

async function openBrowser(t: TestContext) {
  const engine = await testEngine(t, { packages: [WEBMAIL_PACKAGE], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const account = signedInAccount(engine.dirs.home, { source: "webmail", name: anna!.email, settings: { server: webmail.origin } });
  await signIn(engine.dirs.home, account);
  const tried = await device.json("POST", "/tryouts", { account: account.id, operation: "inbox.list", input: {} });
  assert.equal(tried.result.outcome, "verified", JSON.stringify(tried.result));
  return { engine, device, account, profile: path.join(engine.dirs.home, "profiles", account.id) };
}

test("an account removed during a read: the read ends with a refusal that says so, its browser and profile go, and added again it starts afresh", async (t) => {
  const { engine, device, account, profile } = await openBrowser(t);
  assert.ok(existsSync(profile));
  webmail.control.setDelayMs(4000);
  t.after(() => webmail.control.setDelayMs(0));
  const running = device.json("POST", "/tryouts", { account: account.id, operation: "inbox.list", input: {} }).then(() => undefined, (error: Error) => error);
  await new Promise((r) => setTimeout(r, 1000));
  const started = Date.now();
  await device.json("DELETE", `/accounts/${account.id}`);
  assert.match(String(await running), /"code":"account removed"/);
  assert.ok(Date.now() - started < 4000, "the removal did not wait for the page");
  assert.equal(existsSync(profile), false);
  webmail.control.setDelayMs(0);

  const again = signedInAccount(engine.dirs.home, { source: "webmail", name: anna!.email, settings: { server: webmail.origin } });
  const tried = await device.json("POST", "/tryouts", { account: again.id, operation: "inbox.list", input: {} });
  assert.equal(tried.result.outcome, "failed", "a new profile: not signed in");
  assert.equal(tried.result.reason, "signed-out");
});

test("a source removed while its account's browser is open: the browser closes, the profile goes, and nothing of it runs", async (t) => {
  const { device, account, profile } = await openBrowser(t);
  assert.deepEqual(await device.json("DELETE", "/packages/webmail"), { source: "webmail", accounts: [account.id] });
  assert.equal(existsSync(profile), false);
  await assert.rejects(device.json("POST", "/tryouts", { account: account.id, operation: "inbox.list", input: {} }), /"code":"no such account"/);
});
