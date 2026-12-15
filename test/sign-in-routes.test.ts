import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createKey, EngineClient } from "../src/client/client.ts";
import { signedInAccount } from "./support/accounts.ts";
import { testEngine } from "./support/engine.ts";
import { testHome } from "./support/home.ts";

const WEBMAIL = path.join(import.meta.dirname, "../fixtures/catalogue/webmail");

async function paired(t: TestContext, options: Parameters<typeof testEngine>[1] = {}) {
  const engine = await testEngine(t, { packages: [WEBMAIL], ...options });
  const client = new EngineClient(engine.url, createKey());
  await engine.add(client);
  const account = signedInAccount(engine.dirs.home, { source: "webmail", name: "anna@webmail.test", settings: { server: "http://192.0.2.1:8080" } });
  return { engine, client, account };
}

const status = async (res: Response) => { const body = await res.json(); return [res.status, body.error ?? body.code]; };

test("a sign-in, a fill and a view are refused in plain words when there is nothing to act on", async (t) => {
  const { client, account } = await paired(t);
  assert.deepEqual(await status(await client.call("POST", "/accounts/nobody/sign-in")), [404, "no such account"]);
  assert.deepEqual(await status(await client.call("GET", "/sign-ins/nothing")), [404, "There is no sign-in with this id."]);
  assert.equal((await client.call("POST", "/sign-ins/nothing/fill", { field: "password", account: account.id })).status, 404);
  assert.deepEqual(await status(await client.call("POST", "/sign-ins/nothing/fill", { field: "password" })), [400, "Say for which account to fill in: its id."]);
  assert.equal((await client.call("POST", "/sign-ins/nothing/paste", { text: "x" })).status, 404);
  assert.equal((await client.call("POST", "/sign-ins/nothing/done")).status, 404);
  assert.equal((await client.call("DELETE", "/sign-ins/nothing")).status, 404);
  assert.equal((await client.call("POST", "/sign-ins/nothing/view")).status, 404);
  assert.equal((await client.call("POST", `/accounts/${account.id}/view`)).status, 404, "a view is a sign-in's");
});

test("the sign-in's resources need a device's signature", async (t) => {
  const { engine, account } = await paired(t);
  for (const [method, p] of [["POST", `/accounts/${account.id}/sign-in`], ["POST", "/sign-ins"], ["POST", "/sign-ins/x/view"], ["POST", "/sign-ins/x/fill"], ["POST", "/sign-ins/x/paste"], ["POST", "/sign-ins/x/done"]]) {
    assert.equal((await fetch(`${engine.url}${p}`, { method })).status, 401, `${method} ${p}`);
  }
});

test("the view's page module and noVNC's files are served unsigned, and nothing else from those folders", async (t) => {
  const { engine } = await paired(t, { novncDir: await fakeNovnc(t) });
  const view = await fetch(`${engine.url}/view/view.js`);
  assert.equal(view.status, 200);
  assert.match(view.headers.get("content-type")!, /^text\/javascript/);
  assert.match(await view.text(), /export function openView/);
  const rfb = await fetch(`${engine.url}/view/novnc/core/rfb.js`);
  assert.equal(await rfb.text(), "export default class RFB {}");
  for (const p of ["/view/novnc/vnc.html", "/view/novnc/core/../../secret.js", "/view/novnc/core/%2e%2e/%2e%2e/secret.js", "/view/../src/vault.ts", "/view/novnc/app/ui.js"]) {
    assert.equal((await fetch(`${engine.url}${p}`)).status, 404, p);
  }
});

async function fakeNovnc(t: TestContext): Promise<string> {
  const dir = path.join(path.dirname(testHome(t).home), "novnc");
  mkdirSync(path.join(dir, "core"), { recursive: true });
  mkdirSync(path.join(dir, "app"), { recursive: true });
  writeFileSync(path.join(dir, "core", "rfb.js"), "export default class RFB {}");
  writeFileSync(path.join(dir, "app", "ui.js"), "nope");
  writeFileSync(path.join(dir, "vnc.html"), "nope");
  writeFileSync(path.join(dir, "secret.js"), "nope");
  return dir;
}
