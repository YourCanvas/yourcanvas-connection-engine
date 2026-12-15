import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { chromium } from "playwright-core";
import { loadPackage, type LoadedOperation, type SignedInPackage } from "@yourcanvas/protocol/format";
import { startWebmail, WEBMAIL_USERS, type Webmail } from "../fixtures/webmail/server.ts";
import type { Account } from "../src/accounts.ts";
import { withBrowser } from "../src/packages.ts";
import { Profiles } from "../src/runner/profiles.ts";
import { runRead, type ReadResult } from "../src/runner/read.ts";
import { openStore } from "../src/store.ts";
import { testHome } from "./support/home.ts";

const CHROME = process.env.CHROME ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const skip = existsSync(CHROME) ? false : `no Chrome at ${CHROME}: set CHROME to run it`;
const pkg = withBrowser(loadPackage(path.join(import.meta.dirname, "../fixtures/catalogue/webmail"))) as SignedInPackage;
const [anna] = WEBMAIL_USERS;
let webmail: Webmail;

before(async () => {
  if (!skip) webmail = await startWebmail({ host: "127.0.0.1" });
});
after(() => webmail?.close());

async function setup(t: TestContext) {
  const { home } = testHome(t);
  const db = openStore(home);
  const loads: string[] = [];
  const openProfile = (async () => {
    const browser = await chromium.launch({ executablePath: CHROME, headless: true });
    return {
      display: { socket: "" },
      allowRunSockets() {},
      async launchAutomated() {
        const context = await browser.newContext();
        context.on("request", (r) => void (r.isNavigationRequest() && loads.push(new URL(r.url()).pathname)));
        return { context, openActingWindow: () => Promise.reject(new Error("no acting window in a read")), close: () => context.close() };
      },
      close: () => browser.close(),
    };
  }) as never;
  const profiles = new Profiles({ home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam", openProfile });
  t.after(async () => (await profiles.close(), db.close()));
  const account: Account = { id: "a-1", source: "webmail", name: anna!.email, settings: { server: webmail.origin }, addedAt: "" };
  db.prepare("insert into accounts (id, source, name, settings, added_at, added_by) values (?, ?, ?, ?, '', 'test')").run(account.id, account.source, account.name, JSON.stringify(account.settings));
  const login = await fetch(`${webmail.origin}/login`, { method: "POST", body: new URLSearchParams({ username: anna!.email, password: anna!.password }), redirect: "manual" });
  const sid = /sid=([0-9a-f]+)/.exec(login.headers.get("set-cookie") ?? "")![1]!;
  await profiles.task(account, pkg, async (held) => (await held.automated()).context.addCookies([{ name: "sid", value: sid, url: webmail.origin }]));
  const operation = pkg.operations.find((o) => o.id === "all.list")! as LoadedOperation;
  const read = (input: Record<string, unknown>, more: { person?: boolean; cursor?: string } = {}) => runRead({ db, profiles }, { who: "device-1", account, pkg, operation, input, ...more });
  return { read, loads };
}

const verified = (result: ReadResult) => {
  assert.equal(result.outcome, "verified", JSON.stringify(result));
  return result as Extract<ReadResult, { outcome: "verified" }>;
};
const ids = (result: ReadResult) => (verified(result).output.items as Array<{ id: string }>).map((i) => i.id);
const ALL = Array.from({ length: 35 }, (_, i) => `a-${String(35 - i).padStart(3, "0")}`);

test("a person's list read that stops before its end goes on from where it stopped: the rows shown first, the page not loaded again", { skip, timeout: 120_000 }, async (t) => {
  const { read, loads } = await setup(t);
  const first = verified(await read({ limit: 10 }, { person: true }));
  assert.deepEqual(ids(first), ALL.slice(0, 10));
  assert.equal(first.end, false);
  assert.match(first.cursor ?? "", /^[0-9a-f-]{36}$/, "a cursor to go on from");
  const pages = loads.length;

  const second = verified(await read({ limit: 20 }, { person: true, cursor: first.cursor! }));
  assert.deepEqual(ids(second), ALL.slice(0, 20), "the rows read before, then the next ones");
  assert.equal(loads.length, pages, "it went on in the page it had, without loading it again");
  assert.notEqual(second.cursor, first.cursor);

  const last = verified(await read({ limit: 100 }, { person: true, cursor: second.cursor! }));
  assert.deepEqual(ids(last), ALL, "past the rows the page dropped above");
  assert.deepEqual([last.end, last.cursor, loads.length], [true, undefined, pages], "at the end no cursor");

  const used = verified(await read({ limit: 15 }, { person: true, cursor: second.cursor! }));
  assert.deepEqual([ids(used), loads.length], [ALL.slice(0, 15), pages + 1], "a cursor used up reads from the top");
});

test("only a person's read leaves a page to go on from, and only the same read goes on from it", { skip, timeout: 120_000 }, async (t) => {
  const { read, loads } = await setup(t);
  assert.equal(verified(await read({ limit: 10 })).cursor, undefined, "a refresh in the background keeps no page");
  const mine = verified(await read({ limit: 10 }, { person: true }));
  const pages = loads.length;
  const other = verified(await read({ limit: 12 }, { person: false, cursor: mine.cursor! }));
  assert.deepEqual([ids(other), loads.length], [ALL.slice(0, 12), pages + 1], "not the person's own read: from the top");
});
