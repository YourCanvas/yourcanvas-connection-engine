import assert from "node:assert/strict";
import net from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { loadPackage } from "@yourcanvas/protocol/format";
import { withSettings } from "@yourcanvas/protocol/format/templates";
import type { Source } from "@yourcanvas/protocol/format/types";
import type { Profiles } from "../src/runner/profiles.ts";
import { EventHub } from "../src/protocol/events.ts";
import type { PageAddress } from "../src/browser/page-address.ts";
import { SignIns, type SignIn } from "../src/sign-in.ts";
import { listAccounts } from "../src/accounts.ts";
import { openStore } from "../src/store.ts";
import { MAX_BUNDLE_BYTES } from "@yourcanvas/protocol/bundle";
import { hostBundle, hostLogins, type Field, type Logins } from "../src/logins.ts";
import { Refusal } from "../src/errors.ts";
import { accountIn } from "./support/accounts.ts";
import { testEngine } from "./support/engine.ts";
import { testHome } from "./support/home.ts";
import { standInHost } from "./support/logins.ts";

const pkg = loadPackage(path.join(import.meta.dirname, "../fixtures/catalogue/webmail"));

const WEBMAIL_PAGE: PageAddress = { host: "192.0.2.1:8080", https: false };

function standIn(t: TestContext, o: { saved?: { username: string; password: string } | null; logins?: Logins; shown?: boolean; source?: Source } = {}) {
  const { home } = testHome(t);
  const db = openStore(home);
  t.after(() => db.close());
  const account = accountIn(db, [pkg], { source: "webmail", name: "anna@webmail.test", settings: { server: "http://192.0.2.1:8080" } });
  let saved = o.saved === undefined ? { username: "anna@webmail.test", password: "anna-mail-2026" } : o.saved;
  let savedAt = "2026-11-25T10:00:00.000Z";
  const host = {
    gives: true,
    taken: [] as string[],
    save(login: { username: string; password: string }, at: string) {
      saved = login;
      savedAt = at;
    },
  };
  const logins: Logins = {
    forget: async () => {},
    saved: async () => (saved ? { username: !!saved.username, password: !!saved.password, savedAt } : undefined),
    take: async (_account: string, field: Field) => {
      if (!host.gives || !saved?.[field]) throw new Refusal(409, "Your home gave no saved login.");
      host.taken.push(field);
      return saved[field];
    },
  };
  const steps: string[] = [];
  const typing: Array<() => void> = [];
  let exit: () => void = () => {};
  let showPage: (page: PageAddress | null) => void = () => {};
  const clock = { at: Date.parse("2026-12-03T10:00:00.000Z") };
  const profile = {
    display: { type: (text: string) => (steps.push(`type ${text.length}`), new Promise<void>((r) => typing.push(() => (steps.push(`typed ${text.length}`), r())))) },
    launchPlain: async (_url: string, onPage: (page: PageAddress | null) => void) => (showPage = onPage, o.shown !== false && onPage(WEBMAIL_PAGE), (clock.at += 3_000), {
      exited: new Promise<void>((r) => (exit = r)),
      close: async () => (steps.push("plain closed"), exit()),
    }),
  };
  const held = {
    source: withSettings(o.source ?? (pkg.source as Source), account.settings),
    language: "en-US",
    timeZone: "UTC",
    profile: async () => profile,
    closeBrowser: async () => {},
    automated: async () => {
      steps.push("automated");
      throw new Error("not in this test");
    },
  };
  let queue = Promise.resolve();
  const removed: string[] = [];
  const profiles = {
    task: (_a: unknown, _p: unknown, fn: (h: typeof held) => Promise<unknown>) => {
      const run = queue.then(() => fn(held));
      queue = run.then(() => {}, () => {});
      return run;
    },
    remove: async (id: string) => void removed.push(id),
  } as unknown as Profiles;
  const events: SignIn[] = [];
  const ended: string[] = [];
  const hub = new EventHub();
  hub.emit = ((type: string, data: SignIn) => void (type === "sign-in state" && events.push(structuredClone(data)))) as EventHub["emit"];
  const signIns = new SignIns({ db, events: hub, profiles, packages: [pkg], logins: o.logins ?? logins, log: () => {}, now: () => clock.at, ended: (id) => void ended.push(id) });
  const fill = (id: string, field: Field) => signIns.fill("device", id, field, account.id);
  return { signIns, fill, host, account, steps, typing, profiles, removed, db, events, ended, clock, showPage: (page: PageAddress | null) => showPage(page) };
}

test("the sign-in browser closes only after a fill that is typing has finished", async (t) => {
  const { signIns, fill, account, steps, typing } = standIn(t);
  const signIn = await signIns.start("device", account.id);
  const filling = fill(signIn.id, "password");
  await new Promise((r) => setImmediate(r));
  const done = signIns.done("device", signIn.id);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(steps, ["type 14"], "nothing closes while the fill types");
  typing[0]!();
  await filling;
  await done;
  assert.deepEqual(steps.slice(0, 3), ["type 14", "typed 14", "plain closed"]);
});

test("a sign-in's views close once it has its outcome, whichever way it ends", async (t) => {
  const { signIns, account, ended, events } = standIn(t);
  const cancelled = await signIns.start("device", account.id);
  const closing = signIns.cancel("device", cancelled.id);
  assert.deepEqual(ended, [], "not while it ends");
  await closing;
  assert.deepEqual(ended, [cancelled.id]);
  assert.equal(events.at(-1)!.state, "cancelled", "its outcome was told first");
  const done = await signIns.start("device", account.id);
  const checking = signIns.done("device", done.id);
  assert.deepEqual(ended, [cancelled.id], "not while it is checked");
  await checking;
  assert.deepEqual(ended, [cancelled.id, done.id]);
});

test("two fills type one after the other, and the browser closes after both", async (t) => {
  const { signIns, fill, account, steps, typing } = standIn(t);
  const signIn = await signIns.start("device", account.id);
  const first = fill(signIn.id, "username");
  const second = fill(signIn.id, "password");
  const tick = () => new Promise((r) => setTimeout(r, 20));
  await tick();
  assert.deepEqual(steps, ["type 17"], "the second waits for the first");
  const done = signIns.done("device", signIn.id);
  typing[0]!();
  await tick();
  assert.deepEqual(steps, ["type 17", "typed 17", "type 14"]);
  typing[1]!();
  await Promise.all([first, second, done]);
  assert.deepEqual(steps.slice(0, 5), ["type 17", "typed 17", "type 14", "typed 14", "plain closed"]);
});

test("pasted text types into the sign-in browser in turn with a fill: one line, and never into the log", async (t) => {
  const { signIns, fill: fillIn, account, steps, typing, db } = standIn(t);
  const signIn = await signIns.start("device", account.id);
  const fill = fillIn(signIn.id, "username");
  await new Promise((r) => setTimeout(r, 20));
  const paste = signIns.paste("device", signIn.id, "pasted-secret-1\n");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(steps, ["type 17"], "the paste waits for the fill");
  typing[0]!();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(steps, ["type 17", "typed 17", "type 15"], "a line break copied at the end is not typed");
  typing[1]!();
  await Promise.all([fill, paste]);

  for (const text of ["two\nlines", "a\rreturn", "", "\n", 42, "x".repeat(1001)]) {
    await assert.rejects(signIns.paste("device", signIn.id, text), { status: 400 }, JSON.stringify(text));
  }
  assert.equal(steps.length, 4, "nothing refused was typed");
  const log = db.prepare("select * from log").all();
  assert.ok(log.some((row) => row.event === "text pasted"), "the paste is in the log");
  assert.ok(!JSON.stringify(log).includes("pasted-secret"), "what was pasted is not");
  await signIns.cancel("device", signIn.id);
  assert.deepEqual(signIns.get(signIn.id).reason, { code: "sign-in cancelled" }, "how it ended, as a code");
  await assert.rejects(signIns.paste("device", signIn.id, "late"), { status: 409, coded: { code: "sign-in ended", state: "cancelled" } }, "only into an open sign-in");
});

test("a sign-in says which page its browser shows, as it moves, on the route and as an event, and never in the log", async (t) => {
  const { signIns, account, events, showPage, db } = standIn(t, { shown: false });
  const signIn = await signIns.start("device", account.id);
  assert.equal(signIn.page, undefined, "not known before the browser says");
  showPage({ host: "login.webmail.test", https: true });
  assert.deepEqual(signIns.get(signIn.id).page, { host: "login.webmail.test", https: true });
  showPage({ host: "accounts.example.test:8443", https: false });
  assert.deepEqual(events.at(-1)?.page, { host: "accounts.example.test:8443", https: false }, "each move is an event");
  showPage(null);
  assert.equal(signIns.get(signIn.id).page, undefined, "no http(s) page: no host");
  showPage({ host: "webmail.test", https: true });
  await signIns.cancel("device", signIn.id);
  const count = events.length;
  showPage({ host: "after.test", https: true });
  assert.equal(events.length, count, "nothing is told after the sign-in ended");
  const log = JSON.stringify(db.prepare("select * from log").all());
  for (const host of ["login.webmail.test", "accounts.example.test", "webmail.test\""]) assert.ok(!log.includes(host), `${host} is not in the log`);
});

test("a sign-in says what the guided fill can type: a saved username and a password not filled in yet", async (t) => {
  const both = standIn(t);
  const signIn = await both.signIns.start("device", both.account.id);
  assert.deepEqual(signIn.fill, { username: true, password: true });
  const filling = both.fill(signIn.id, "password");
  await new Promise((r) => setTimeout(r, 20));
  both.typing[0]!();
  assert.deepEqual((await filling).fill, { username: true, password: false }, "the password goes in once per expired session");
  assert.deepEqual(both.events.at(-1)?.fill, { username: true, password: false }, "and the event says so");
  await both.signIns.cancel("device", signIn.id);
  assert.equal(both.signIns.get(signIn.id).fill, undefined, "an ended sign-in fills nothing");
  await new Promise((r) => setTimeout(r, 20));
  const again = await both.signIns.start("device", both.account.id);
  assert.deepEqual(again.fill, { username: true, password: false }, "still filled once: the account was not signed in since");
  await both.signIns.cancel("device", again.id);

  const none = standIn(t, { saved: null });
  const bare = await none.signIns.start("device", none.account.id);
  assert.deepEqual(bare.fill, { username: false, password: false }, "nothing saved, nothing to fill");
  await none.signIns.cancel("device", bare.id);
  const half = standIn(t, { saved: { username: "anna@webmail.test", password: "" } });
  assert.deepEqual((await half.signIns.start("device", half.account.id)).fill, { username: true, password: false });
});

test("a newly saved password may be filled in once more; one the host does not give is not counted as filled", async (t) => {
  const { signIns, fill, host, account, typing } = standIn(t);
  const signIn = await signIns.start("device", account.id);
  host.gives = false;
  await assert.rejects(fill(signIn.id, "password"), { status: 409, message: /gave no saved login/ });
  assert.deepEqual(signIns.get(signIn.id).fill, { username: true, password: true }, "the password may still be filled in");
  host.gives = true;
  const first = fill(signIn.id, "password");
  await new Promise((r) => setTimeout(r, 20));
  typing[0]!();
  assert.deepEqual((await first).fill, { username: true, password: false });
  await assert.rejects(fill(signIn.id, "password"), { status: 409, message: /filled in once already/ });
  host.save({ username: "anna@webmail.test", password: "a-new-one-2026" }, "2026-11-25T11:00:00.000Z");
  const second = fill(signIn.id, "password");
  await new Promise((r) => setTimeout(r, 20));
  typing[1]!();
  assert.deepEqual((await second).fill, { username: true, password: false }, "the new one went in, once");
  assert.deepEqual(host.taken, ["password", "password"]);
  await assert.rejects(signIns.fill("device", signIn.id, "username", "another-account"), { status: 409, message: /another account/ });
  await assert.rejects(signIns.fill("device", signIn.id, "username", undefined), { status: 400 });
  await signIns.cancel("device", signIn.id);
});

test("a fill that waited for the host while the sign-in ended types nothing, and leaves the password unfilled", async (t) => {
  let answer: (value: string) => void = () => {};
  let asked: () => void = () => {};
  const askedYet = new Promise<void>((r) => (asked = r));
  const late: Logins = {
    saved: async () => ({ username: true, password: true, savedAt: "2026-11-25T10:00:00.000Z" }),
    take: () => new Promise((r) => ((answer = r), asked())),
    forget: async () => {},
  };
  const { signIns, account, steps, db } = standIn(t, { logins: late });
  const signIn = await signIns.start("device", account.id);
  const filling = signIns.fill("device", signIn.id, "password", account.id);
  await askedYet;
  await signIns.cancel("device", signIn.id);
  answer("anna-mail-2026");
  await assert.rejects(filling, { status: 409, message: /not open/ });
  assert.deepEqual(steps, ["plain closed"], "nothing was typed");
  assert.equal(db.prepare("select 1 from password_fills").get(), undefined, "the password counts as not filled");
});

test("the host's saved logins are asked over its socket: what is saved, and a field only once per allowed fill", async (t) => {
  const { logins: socket } = testHome(t);
  const host = await standInHost(t, socket);
  host.save("a1", { username: "anna@webmail.test", password: "anna-mail-2026" });
  const logins = hostLogins(socket);
  assert.deepEqual(await logins.saved("a1"), { username: true, password: true, savedAt: "2026-11-25T10:00:00.000Z" });
  assert.equal(await logins.saved("a2"), undefined);
  await assert.rejects(logins.take("a1", "password"), { status: 409, message: /gave no login/ });
  host.allow("a1", "password");
  assert.equal(await logins.take("a1", "password"), "anna-mail-2026");
  await assert.rejects(logins.take("a1", "password"), { status: 409 }, "a second ask in the same window gets nothing");
  await assert.rejects(hostLogins(`${socket}.none`).saved("a1"), { status: 503, message: "Your home's saved logins cannot be reached right now." });
  await assert.rejects(hostBundle(`${socket}.none`), { status: 503, message: "Your home's catalogue cannot be reached right now." });
});

test("the host hands over a bundle as large as the largest one taken, with its signature", async (t) => {
  const { logins: socket } = testHome(t);
  const host = await standInHost(t, socket);
  host.gallery = { bundle: Buffer.alloc(MAX_BUNDLE_BYTES, 0x20), signature: Buffer.from("signature\n") };
  const got = await hostBundle(socket);
  assert.deepEqual([got.bundle.length, got.signature.toString("utf8")], [MAX_BUNDLE_BYTES, "signature\n"]);
});

test("a sign-in waiting behind another task when the engine stops opens no browser", async (t) => {
  const { signIns, account, steps, profiles } = standIn(t);
  let release: () => void = () => {};
  void profiles.task(account, undefined!, () => new Promise<void>((r) => (release = r)));
  const start = signIns.start("device", account.id);
  const closing = signIns.close();
  await new Promise((r) => setTimeout(r, 20));
  release();
  await assert.rejects(start, /stopping/);
  await closing;
  assert.deepEqual(steps, [], "no plain browser was opened");
  await assert.rejects(signIns.start("device", account.id), /stopping/);
});

test("when the engine stops, an open sign-in ends cancelled, with no check", async (t) => {
  const { signIns, account, steps } = standIn(t);
  const signIn = await signIns.start("device", account.id);
  await signIns.close();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(signIns.get(signIn.id).state, "cancelled");
  assert.deepEqual(steps, ["plain closed"]);
});

test("a malformed view handshake is refused and the engine goes on", async (t) => {
  const engine = await testEngine(t);
  await new Promise<void>((resolve) => {
    const socket = net.connect(engine.port, "127.0.0.1", () => {
      socket.write("GET //[/ HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n");
    });
    socket.on("error", () => {});
    socket.on("close", () => resolve());
  });
  assert.equal((await fetch(`${engine.url}/openapi.json`)).status, 200);
});

test("a saved login is typed only into a page at the origin of the source's login.url or on its sign-in origins, as the browser shows it when it types", async (t) => {
  const { signIns, fill, account, steps, typing, showPage, db } = standIn(t);
  const signIn = await signIns.start("device", account.id);
  const refusedOn = async (page: PageAddress | null, field: Field) => {
    showPage(page);
    await assert.rejects(fill(signIn.id, field), { status: 409, message: /goes only into the site's own sign-in page/ }, JSON.stringify(page));
  };
  for (const field of ["username", "password"] as const) {
    await refusedOn({ host: "evil.test", https: true }, field);
    await refusedOn({ host: "192.0.2.1:8081", https: false }, field);
    await refusedOn({ host: "192.0.2.1:8080", https: true }, field);
    await refusedOn(null, field);
  }
  assert.deepEqual(steps, [], "nothing was typed");
  assert.deepEqual(signIns.get(signIn.id).fill, { username: true, password: true }, "a refused password still counts as not filled");
  assert.equal(db.prepare("select 1 from password_fills").get(), undefined);

  showPage(WEBMAIL_PAGE);
  const first = fill(signIn.id, "username");
  const second = fill(signIn.id, "password");
  await new Promise((r) => setTimeout(r, 20));
  showPage({ host: "evil.test", https: true });
  typing[0]!();
  await first;
  await assert.rejects(second, { status: 409, message: /goes only into the site's own sign-in page/ });
  assert.deepEqual(steps, ["type 17", "typed 17"], "the password was not typed");
  assert.deepEqual(signIns.get(signIn.id).fill, { username: true, password: true });
  await signIns.cancel("device", signIn.id);

  const other = standIn(t, { source: { ...(pkg.source as Source), loginOrigins: ["https://login.provider.test"] } });
  const viaProvider = await other.signIns.start("device", other.account.id);
  other.showPage({ host: "accounts.provider.test", https: true });
  await assert.rejects(other.fill(viaProvider.id, "username"), { status: 409 });
  other.showPage({ host: "login.provider.test", https: true });
  const typed = other.fill(viaProvider.id, "username");
  await new Promise((r) => setTimeout(r, 20));
  other.typing[0]!();
  await typed;
  assert.deepEqual(other.steps, ["type 17", "typed 17"]);
  other.showPage({ host: "provider.test.evil.test", https: true });
  await assert.rejects(other.fill(viaProvider.id, "username"), { status: 409 });
  await other.signIns.cancel("device", viaProvider.id);
});

test("a saved password is typed only once the page has stayed on the sign-in site's host for 3 s; a username at once", async (t) => {
  const { signIns, fill, account, steps, typing, showPage, clock, host, db } = standIn(t);
  const signIn = await signIns.start("device", account.id);
  showPage({ host: "evil.test", https: true });
  clock.at += 2_000;
  showPage(WEBMAIL_PAGE);
  clock.at += 2_999;
  await assert.rejects(fill(signIn.id, "password"), { status: 409, coded: { code: "saved login wrong page" }, message: /changed a moment ago/ });
  assert.deepEqual(steps, [], "nothing was typed");
  assert.equal(db.prepare("select 1 from password_fills").get(), undefined, "the refused password still counts as not filled");
  showPage(WEBMAIL_PAGE);
  const username = fill(signIn.id, "username");
  await new Promise((r) => setTimeout(r, 20));
  typing[0]!();
  await username;
  clock.at += 1;
  const password = fill(signIn.id, "password");
  await new Promise((r) => setTimeout(r, 20));
  typing[1]!();
  await password;
  assert.deepEqual(steps, ["type 17", "typed 17", "type 14", "typed 14"]);
  assert.deepEqual(host.taken, ["password", "username", "password"]);
  await signIns.cancel("device", signIn.id);
});

test("a sign-in that adds an account lists none while it is open; one that ends without it leaves nothing, its profile removed", async (t) => {
  const { signIns, db, removed, events, steps } = standIn(t);
  const before = listAccounts(db);
  const signIn = await signIns.add("device", { source: "webmail", settings: { server: "http://192.0.2.1:8080" } });
  assert.equal(signIn.source, "webmail");
  assert.equal(signIn.account, undefined, "no account until its check passed");
  assert.deepEqual(signIn.fill, { username: false, password: false }, "nothing can be saved for it yet");
  assert.deepEqual(listAccounts(db), before);
  await assert.rejects(signIns.fill("device", signIn.id, "username", before[0]!.id), { status: 409, message: /another account/ });
  const ended = await signIns.cancel("device", signIn.id);
  assert.equal(ended.state, "cancelled");
  assert.equal(ended.account, undefined);
  assert.deepEqual(steps, ["plain closed"]);
  assert.equal(removed.length, 1, "its profile was removed by the time the cancel answered");
  assert.ok(!before.some((a) => a.id === removed[0]), "and only its own");
  assert.deepEqual(listAccounts(db), before);
  assert.ok(events.every((e) => e.account === undefined), "no event names an account");
  const lines = (db.prepare("select event, detail from log where event like 'sign-in%'").all() as Array<{ detail: string }>).map((l) => JSON.parse(l.detail));
  assert.ok(lines.length >= 3 && lines.every((d) => d.source === "webmail" && d.account === undefined), JSON.stringify(lines));
});

test("a sign-in that adds an account is refused before a browser opens for an unknown source or settings that do not fit", async (t) => {
  const { signIns, steps, removed } = standIn(t);
  await assert.rejects(signIns.add("device", { source: "gmail" }), { status: 400, message: /no source/ });
  await assert.rejects(signIns.add("device", { source: "webmail", settings: { server: "mail.test" } }), { status: 400, message: /whole origin/ });
  await assert.rejects(signIns.add("device", { source: "webmail", settings: [] }), { status: 400 });
  assert.deepEqual([steps, removed], [[], []]);
});

test("a sign-in that adds an account of a source being withdrawn ends cancelled with why; the engine's stop waits for its profile", async (t) => {
  const { signIns, removed } = standIn(t);
  const settings = { server: "http://192.0.2.1:8080" };
  const first = await signIns.add("device", { source: "webmail", settings });
  await signIns.endAdding("webmail", { code: "source withdrawn", reason: "test" });
  assert.deepEqual([signIns.get(first.id).state, signIns.get(first.id).reason], ["cancelled", { code: "source withdrawn", reason: "test" }]);
  assert.equal(removed.length, 1, "its profile is removed by the time that answers");
  const second = await signIns.add("device", { source: "webmail", settings });
  await signIns.close();
  assert.equal(signIns.get(second.id).state, "cancelled");
  assert.equal(removed.length, 2);
});
