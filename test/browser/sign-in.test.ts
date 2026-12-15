import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { WEBMAIL_USERS } from "../../fixtures/webmail/server.ts";
import type { Account } from "../../src/accounts.ts";
import { loadPackage, type LoadedOperation } from "@yourcanvas/protocol/format";
import { withBrowser } from "../../src/packages.ts";
import { Profiles } from "../../src/runner/profiles.ts";
import { runRead } from "../../src/runner/read.ts";
import { openStore } from "../../src/store.ts";
import { signedInAccount } from "../support/accounts.ts";
import type { TestEngine } from "../support/engine.ts";
import { standInHost } from "../support/logins.ts";
import { personsBrowser } from "../support/person.ts";
import { focusFirstField, onPage, signInThroughView, viewSetup, type View } from "../support/view.ts";

const [anna, bram] = WEBMAIL_USERS;
const WEBMAIL = path.join(import.meta.dirname, "../../fixtures/catalogue/webmail");
const pkg = withBrowser(loadPackage(WEBMAIL));
const BROWSER = { language: "en-US", timeZone: "Europe/Amsterdam" };

const shared = personsBrowser();

async function setup(t: TestContext) {
  const env = await viewSetup(t, shared.browser, { packages: [WEBMAIL], ...BROWSER });
  const add = (name: string) => signedInAccount(env.engine.dirs.home, { source: "webmail", name, settings: { server: shared.webmail.origin } });
  return { ...env, add };
}

async function readInbox(engine: TestEngine, account: Account) {
  const db = openStore(engine.dirs.home);
  const profiles = new Profiles({ home: engine.dirs.home, db, enginePorts: [], ...BROWSER });
  try {
    const operation = pkg.operations.find((o) => o.id === "inbox.list")! as LoadedOperation;
    return await runRead({ db, profiles }, { who: "test", account, pkg, operation, input: {} });
  } finally {
    await profiles.close();
    db.close();
  }
}

function filesUnder(dir: string, out: Record<string, Buffer> = {}): Record<string, Buffer> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      if (statSync(file).isDirectory()) filesUnder(file, out);
      else if (statSync(file).isFile()) out[file] = readFileSync(file);
    } catch {}
  }
  return out;
}

test("a guided fill signs in through the view, the read after it is verified, and the password goes nowhere else", async (t) => {
  shared.webmail.control.reset();
  const env = await setup(t);
  const { engine, client, events } = env;
  const account = await env.add(anna.email);
  const saved = await standInHost(t, engine.dirs.logins);
  saved.save(account.id, { username: anna.email, password: anna.password });

  const view = await signInThroughView(env, account);
  const host = new URL(shared.webmail.origin).host;
  assert.deepEqual(await onPage(client, view.signIn, host), { host, https: false }, "the page's host, and that it is not https");
  assert.deepEqual((await client.json("GET", `/sign-ins/${view.signIn}`)).fill, { username: true, password: true }, "a saved login to fill");
  assert.deepEqual(await view.page.evaluate(() => (window as unknown as { changes: string[] }).changes), ["connected"]);
  const size = await view.page.evaluate(() => { const c = document.querySelector("#view canvas") as HTMLCanvasElement; return [c.width, c.height]; });
  assert.deepEqual(size, [1280, 900], "connected at the display's size");
  await focusFirstField(view);
  const unasked = await client.call("POST", `/sign-ins/${view.signIn}/fill`, { field: "username", account: account.id });
  assert.equal(unasked.status, 409, "without a request the host saw, the host gives nothing");
  saved.allow(account.id, "username");
  await view.press("Fill username");
  await view.page.keyboard.press("Tab");
  await sleep(3000);
  saved.allow(account.id, "password");
  await view.press("Fill password");
  assert.deepEqual((await client.json("GET", `/sign-ins/${view.signIn}`)).fill, { username: true, password: false }, "the password once");
  const before = await view.drawn();
  await view.page.keyboard.press("Enter");
  await view.drawn(before);
  await sleep(3500);
  assert.deepEqual((await client.json("GET", `/sign-ins/${view.signIn}`)).page, { host, https: false });
  const stale = await client.json("POST", `/sign-ins/${view.signIn}/view`);
  await view.press("I am signed in");
  assert.equal((await client.json("GET", `/sign-ins/${view.signIn}`)).state, "signed in");
  await view.page.getByText("Signed in. You can close this page.").waitFor();
  await view.page.waitForFunction(() => (window as unknown as { changes: string[] }).changes.length > 1);
  const opens = await view.page.evaluate((socket) => new Promise<boolean>((resolve) => {
    const ws = new WebSocket(new URL(socket, location.href.replace(/^http/, "ws")));
    ws.onopen = () => (ws.close(), resolve(true));
    ws.onerror = ws.onclose = () => resolve(false);
  }), stale.socket as string);
  assert.equal(opens, false, "an old view link of the sign-in stops working at once");
  const sessionOf = async () => (await client.json("GET", "/accounts")).find((a: { id: string }) => a.id === account.id).session;
  const kept = await sessionOf();
  assert.equal(kept.state, "signed-in");
  assert.equal(kept.evidence.kind, "sign-in");
  assert.ok(events.some((e) => e.includes('"signed-in"')), "the event stream carried the session state");

  const again = await signInThroughView(env, account);
  await onPage(client, again.signIn, host);
  await focusFirstField(again);
  saved.allow(account.id, "password");
  const early = await client.call("POST", `/sign-ins/${again.signIn}/fill`, { field: "password", account: account.id });
  assert.equal(early.status, 409);
  assert.equal((await early.json()).code, "saved login wrong page");
  await sleep(3000);
  saved.allow(account.id, "password");
  await again.press("Fill password");
  const twice = await client.call("POST", `/sign-ins/${again.signIn}/fill`, { field: "password", account: account.id });
  assert.equal(twice.status, 409);
  await client.json("DELETE", `/sign-ins/${again.signIn}`);
  assert.deepEqual(await sessionOf(), kept, "a cancelled sign-in changes nothing");

  const secret = Buffer.from(anna.password);
  const where: Record<string, Buffer> = {
    "the client protocol": Buffer.from(client.traffic.join("\n")),
    "the event stream": Buffer.from(events.join("\n")),
    "the view's WebSocket": Buffer.concat([...view.frames, ...again.frames]),
    "the engine's log": Buffer.from(engine.lines.join("\n")),
  };
  for (const [file, bytes] of Object.entries(filesUnder(engine.dirs.home))) where[path.relative(engine.dirs.home, file)] = bytes;
  assert.ok(where["the view's WebSocket"]!.length > 10_000, "the WebSocket carried the screen");
  assert.ok(events.some((e) => e.includes('"signed in"')), "the event stream carried the sign-in's states");
  for (const [name, bytes] of Object.entries(where)) assert.ok(!bytes.includes(secret), `the password is not in ${name}`);
  const told = events.filter((e) => e.includes('"page"'));
  assert.ok(told.length > 0, "the page's host came as an event");
  assert.ok(!told.some((e) => /\/(login|inbox)/.test(e)), "no path of the page in the events");
  assert.equal(await view.page.evaluate(() => (window as unknown as { clipboardEvents: number }).clipboardEvents), 0, "nothing came to the view's clipboard");
  assert.ok(Object.keys(where).some((name) => name.includes("engine.db")), "the store was searched");
  assert.deepEqual(saved.asked.filter((a) => a.startsWith("login")), [
    `login ${account.id} username refused`, `login ${account.id} username given`, `login ${account.id} password given`,
    `login ${account.id} password given`, `login ${account.id} password given`,
  ], "the engine asked for a login only for the fills the person asked for: once more after a new sign-in, never twice");

  await engine.close();
  const inbox = await readInbox(engine, account);
  assert.equal(inbox.outcome, "verified", JSON.stringify(inbox));
  assert.equal(inbox.outcome === "verified" && (inbox.output.items as unknown[]).length, 3, "anna's inbox");
});

test("a paste in the view types the person's own clipboard into the sign-in browser, wherever the view's focus is", async (t) => {
  shared.webmail.control.reset();
  const env = await setup(t);
  const { client, context } = env;
  const account = await env.add(anna.email);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);

  const view = await signInThroughView(env, account);
  const paste = async (text: string) => {
    await view.page.evaluate((t) => navigator.clipboard.writeText(t), text);
    const before = await view.drawn();
    await view.page.keyboard.press("Control+V");
    await view.drawn(before);
  };
  await focusFirstField(view);
  await view.page.evaluate(() => navigator.clipboard.writeText(""));
  await view.page.keyboard.press("Control+V");
  await view.page.getByText("Nothing to paste: copy some text first.").waitFor();
  await view.page.getByRole("button", { name: "Fill username" }).focus();
  await paste(anna.email.slice(0, -5));
  await view.page.keyboard.type(anna.email.slice(-5), { delay: 50 });
  await view.page.keyboard.press("Tab");
  await sleep(300);
  await paste(`${anna.password}\n`);
  const before = await view.drawn();
  await view.page.keyboard.press("Enter");
  await view.drawn(before);
  await view.press("I am signed in");
  assert.equal((await client.json("GET", `/sign-ins/${view.signIn}`)).state, "signed in", "both pastes and the typed letters went into the form, the line break left out");
  assert.equal(await view.page.evaluate(() => (window as unknown as { clipboardEvents: number }).clipboardEvents), 0, "nothing came back from the display's clipboard");
});

test("two profiles at once: each view shows its own display, and input through one never reaches the other", async (t) => {
  shared.webmail.control.reset();
  const env = await setup(t);
  const [a, b] = [await env.add(anna.email), await env.add(bram.email)];
  const [va, vb] = [await signInThroughView(env, a), await signInThroughView(env, b)];
  const desktop = (v: View) => v.page.evaluate(() => document.getElementById("view")!.dataset.desktop);
  assert.equal(await desktop(va), a.id, "anna's view shows anna's display");
  assert.equal(await desktop(vb), b.id, "bram's view shows bram's display");

  await focusFirstField(va);
  await focusFirstField(vb);
  await va.page.keyboard.type(anna.email, { delay: 30 });
  await vb.page.keyboard.type(bram.email, { delay: 30 });
  await va.page.keyboard.press("Tab");
  await vb.page.keyboard.press("Tab");
  await va.page.keyboard.type(anna.password, { delay: 30 });
  await vb.page.keyboard.type(bram.password, { delay: 30 });
  const [ha, hb] = [await va.drawn(), await vb.drawn()];
  await va.page.keyboard.press("Enter");
  await vb.page.keyboard.press("Enter");
  await Promise.all([va.drawn(ha), vb.drawn(hb)]);
  await Promise.all([va.press("I am signed in"), vb.press("I am signed in")]);
  assert.equal((await env.client.json("GET", `/sign-ins/${va.signIn}`)).state, "signed in");
  assert.equal((await env.client.json("GET", `/sign-ins/${vb.signIn}`)).state, "signed in");
});

test("re-signing in as an account that already exists under another id is refused", async (t) => {
  shared.webmail.control.reset();
  const env = await setup(t);
  const account = await env.add(anna.email);
  await env.add(bram.email);
  const view = await signInThroughView(env, account);
  await focusFirstField(view);
  await view.page.keyboard.type(bram.email, { delay: 30 });
  await view.page.keyboard.press("Tab");
  await view.page.keyboard.type(bram.password, { delay: 30 });
  const before = await view.drawn();
  await view.page.keyboard.press("Enter");
  await view.drawn(before);
  await view.press("I am signed in");
  const ended = await env.client.json("GET", `/sign-ins/${view.signIn}`);
  assert.equal(ended.state, "refused");
  assert.deepEqual(ended.reason, { code: "account exists" });
  assert.equal((await env.client.json("GET", "/accounts")).find((a: { id: string }) => a.id === account.id).session.state, "never-signed-in", "only a sign-in that ended signed in is kept");
});

async function typeLogin(view: View, user: { email: string; password: string }) {
  await focusFirstField(view);
  await view.page.keyboard.type(user.email, { delay: 30 });
  await view.page.keyboard.press("Tab");
  await view.page.keyboard.type(user.password, { delay: 30 });
  const before = await view.drawn();
  await view.page.keyboard.press("Enter");
  await view.drawn(before);
}

test("a person adds an account by signing in: written once the check passes, named as the page shows it; the same again is refused and leaves nothing", async (t) => {
  shared.webmail.control.reset();
  const env = await setup(t);
  const to = { source: "webmail", settings: { server: shared.webmail.origin } };
  const view = await signInThroughView(env, to);
  assert.deepEqual(await env.client.json("GET", "/accounts"), [], "no account while the sign-in is open");
  await typeLogin(view, anna);
  await view.press("I am signed in");
  const ended = await env.client.json("GET", `/sign-ins/${view.signIn}`);
  assert.equal(ended.state, "signed in", JSON.stringify(ended));
  const [account, ...more] = await env.client.json("GET", "/accounts");
  assert.deepEqual(more, []);
  assert.deepEqual([account.id, account.source, account.name, account.settings], [ended.account, "webmail", anna.email, to.settings]);
  assert.equal(account.session.state, "signed-in");
  assert.ok((await env.client.json("GET", "/operations")).find((o: { id: string }) => o.id === "inbox.list").on.includes(account.id), "its own reads on");
  const profiles = path.join(env.engine.dirs.home, "profiles");
  assert.deepEqual(readdirSync(profiles), [account.id], "its profile is the account's");
  const db = openStore(env.engine.dirs.home);
  assert.deepEqual({ ...db.prepare("select language, time_zone from accounts where id = ?").get(account.id) }, { language: "en-US", time_zone: "Europe/Amsterdam" }, "it keeps the language and time zone its profile was made with");
  db.close();

  shared.webmail.control.expireSessions();
  const again = await signInThroughView(env, to);
  await typeLogin(again, anna);
  await again.press("I am signed in");
  const refused = await env.client.json("GET", `/sign-ins/${again.signIn}`);
  assert.deepEqual([refused.state, refused.reason, refused.account], ["refused", { code: "account exists", account: account.id }, undefined]);
  assert.deepEqual((await env.client.json("GET", "/accounts")).map((a: { id: string }) => a.id), [account.id]);
  assert.deepEqual(readdirSync(profiles), [account.id], "the refused sign-in's profile was removed");
  const log = await env.client.json("GET", "/log?limit=100");
  assert.deepEqual(log.filter((l: { event: string }) => l.event === "account added").map((l: { detail: { account: string } }) => l.detail.account), [account.id]);
  const named = new Set(log.map((l: { detail: { account?: string } | null }) => l.detail?.account).filter(Boolean));
  assert.deepEqual([...named], [account.id], "the log names no account that is not there");
});

test("re-signing in refreshes an auto-named account's name on every fresh sign-in, unless the person named it themselves", async (t) => {
  shared.webmail.control.reset();
  const env = await setup(t);
  const stale = await env.add("compose/articles");
  const custom = await env.add("My work mail");
  const db = openStore(env.engine.dirs.home);
  db.prepare("update accounts set person_named = 1 where id = ?").run(custom.id);
  db.close();

  const v1 = await signInThroughView(env, stale);
  await typeLogin(v1, anna);
  await v1.press("I am signed in");
  assert.equal((await env.client.json("GET", `/sign-ins/${v1.signIn}`)).state, "signed in");
  assert.equal((await env.client.json("GET", "/accounts")).find((a: { id: string }) => a.id === stale.id).name, anna.email, "auto-name refreshed on re-sign-in");

  const v2 = await signInThroughView(env, custom);
  await typeLogin(v2, bram);
  await v2.press("I am signed in");
  assert.equal((await env.client.json("GET", `/sign-ins/${v2.signIn}`)).state, "signed in");
  assert.equal((await env.client.json("GET", "/accounts")).find((a: { id: string }) => a.id === custom.id).name, "My work mail", "person-named account keeps its own name");
});
