import assert from "node:assert/strict";
import { createHash, createPublicKey } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { after, before, test } from "node:test";
import { loadPackage, type LoadedOperation } from "@yourcanvas/protocol/format";
import { certificate } from "../../fixtures/open/standin.ts";
import type { Account } from "../../src/accounts.ts";
import { openProfile, type Refused } from "../../src/browser/profile.ts";
import { withBrowser } from "../../src/packages.ts";
import { Profiles } from "../../src/runner/profiles.ts";
import { runRead } from "../../src/runner/read.ts";
import { checkAccount } from "../../src/sign-in.ts";
import { openStore } from "../../src/store.ts";
import { testHome } from "../support/home.ts";
import { siteHost } from "../support/lab.ts";

const CDNSYNC = path.join(import.meta.dirname, "../../fixtures/catalogue/cdnsync");
const SYNC = "media-ams2-1.cdn.lab.test";
const DEEPER = "a.b.cdn.lab.test";
const BARE = "cdn.lab.test";
const WHERE = { locale: "nl-NL", timeZone: "Europe/Amsterdam" };

let host: string;
let site: http.Server;
let origin: string;
let cdn: https.Server;
let spki: string;
let onPort443 = false;
const cdnSeen: string[] = [];

const PAGE = (blob: string) => `<!doctype html><meta charset="utf-8"><title>Chats</title><p id="syncing">Syncing</p><script>
  fetch("https://${DEEPER}/v/deeper.enc").catch(() => {});
  fetch("https://${BARE}/v/bare.enc").catch(() => {});
  fetch(${JSON.stringify(blob)}).then((r) => r.json()).then((chats) => {
    document.getElementById("syncing").remove();
    document.body.insertAdjacentHTML("beforeend", '<div id="pane-side"><span id="account">anna</span><ul>' +
      chats.map((c) => '<li class="chat">' + c + "</li>").join("") + "</ul></div>");
  });
</script>`;

before(async () => {
  host = await siteHost();
  site = http.createServer((req, res) => {
    if (req.url !== "/") return void res.writeHead(404).end();
    const signedIn = /(?:^|;\s*)session=anna/.test(req.headers.cookie ?? "");
    res.writeHead(200, { "content-type": "text/html", ...(signedIn ? {} : { "set-cookie": "session=anna; Path=/; Max-Age=3600" }) });
    res.end(PAGE(`https://${SYNC}/v/t62.36144-24/sync_n.enc`));
  });
  await new Promise<void>((resolve) => site.listen(0, host, resolve));
  origin = `http://${host}:${(site.address() as net.AddressInfo).port}`;
  const { key, cert } = certificate([`*.${BARE}`, BARE, DEEPER]);
  spki = createHash("sha256").update(createPublicKey(key).export({ type: "spki", format: "der" })).digest("base64");
  cdn = https.createServer({ key, cert }, (req, res) => {
    cdnSeen.push(`${req.headers.host} ${req.url}`);
    res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" }).end('["Mila","Fietsclub"]');
  });
  onPort443 = await new Promise<boolean>((resolve) => (cdn.once("error", () => resolve(false)), cdn.listen(443, host, () => resolve(true))));
});
after(async () => {
  site.closeAllConnections();
  cdn.closeAllConnections();
  await Promise.all([new Promise((r) => site.close(r)), new Promise((r) => cdn.close(r))]);
});

const lookup = async (name: string) => (name.endsWith(`.${BARE}`) || name === BARE ? [host] : Promise.reject(new Error(`no name ${name}`)));

async function waitFor(ok: () => boolean, what: string) {
  for (let i = 0; i < 150 && !ok(); i++) await sleep(100);
  assert.ok(ok(), what);
}

test("a source with https://*.cdn.lab.test signs in and reads with its blob from a host under it; a deeper host and the bare suffix stay refused", async (t) => {
  if (!onPort443) return void t.skip("an ordinary user cannot listen on port 443 here");
  const pkg = withBrowser(loadPackage(CDNSYNC));
  const { home } = testHome(t);
  const db = openStore(home);
  const refused: Refused[] = [];
  const profiles = new Profiles({
    home, db, enginePorts: [], language: WHERE.locale, timeZone: WHERE.timeZone,
    extraArgs: [`--ignore-certificate-errors-spki-list=${spki}`],
    openProfile: (o) => openProfile({ ...o, lookup, onRefused: (r) => (refused.push(r), o.onRefused(r)) }),
  });
  t.after(async () => (await profiles.close(), db.close()));
  const account: Account = { id: "a-1", source: "cdnsync", name: "anna", settings: { server: origin }, addedAt: "" };
  db.prepare("insert into accounts (id, source, name, settings, added_at, added_by) values (?, ?, ?, ?, '', 'test')").run(account.id, account.source, account.name, JSON.stringify(account.settings));
  const blob = `${SYNC} /v/t62.36144-24/sync_n.enc`;

  await profiles.task(account, pkg, async (held) => {
    const plain = await (await held.profile()).launchPlain(held.source.login.url);
    await waitFor(() => cdnSeen.includes(blob), "the sign-in browser fetched the sync blob from a host under the pattern");
    await plain.close();
  });
  const signIn = cdnSeen.length;

  const checked = await profiles.task(account, pkg, async (held) => {
    const page = await (await held.automated()).context.newPage();
    await page.goto(held.source.login.url);
    return checkAccount(page, held.source, undefined, WHERE, 15_000);
  });
  assert.deepEqual(checked, { state: "account", name: "anna" }, "the account check after the sign-in sees the synced page");

  const operation = pkg.operations.find((o) => o.id === "chats.list")! as LoadedOperation;
  const read = await runRead({ db, profiles }, { who: "test", account, pkg, operation, input: {} });
  assert.equal(read.outcome, "verified", JSON.stringify(read));
  assert.deepEqual(read.outcome === "verified" && read.output, { items: [{ name: "Mila" }, { name: "Fietsclub" }] });
  assert.ok(cdnSeen.slice(signIn).includes(blob), "the run fetched the blob too");

  assert.deepEqual(cdnSeen.filter((s) => !s.startsWith(`${SYNC} `)), [], "no host but the one under the pattern was reached");
  const unlisted = new Set(refused.map((r) => r.unlisted).filter(Boolean));
  assert.ok(unlisted.has(`https://${DEEPER}`) && unlisted.has(`https://${BARE}`), `refused as off the list: ${[...unlisted].join(", ")}`);
  assert.ok(!unlisted.has(`https://${SYNC}`));
});
