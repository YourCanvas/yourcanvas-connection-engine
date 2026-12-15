import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import type { Account } from "../../src/accounts.ts";
import { openProfile } from "../../src/browser/profile.ts";
import { ACCOUNT_HELPER } from "../../src/browser/users.ts";
import { loadPackage } from "@yourcanvas/protocol/format";
import { Profiles } from "../../src/runner/profiles.ts";
import { openStore } from "../../src/store.ts";
import { testHome } from "../support/home.ts";
import { siteHost, startLab } from "../support/lab.ts";

const MB = 1024 ** 2;

const SIZE_OF = `const fs = require("node:fs"), path = require("node:path");
const size = (d) => !fs.existsSync(d) ? 0 : fs.readdirSync(d, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? size(path.join(d, e.name)) : fs.statSync(path.join(d, e.name)).size), 0);
process.stdout.write(String(size(process.argv[1])));`;

function sizeOf(profile: string, dir: string): number {
  const { uid } = lstatSync(profile);
  const [file, args] = uid === process.getuid!()
    ? [process.execPath, ["-e", SIZE_OF, dir]]
    : [ACCOUNT_HELPER, ["run", String(uid), process.execPath, "-e", SIZE_OF, dir]];
  return Number(execFileSync(file, args, { encoding: "utf8" }));
}

function processesOn(dir: string): number[] {
  const found: number[] = [];
  for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
    try {
      const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      if (args.includes(`--user-data-dir=${dir}`) || args.includes(path.join(dir, "vnc.sock"))) found.push(Number(pid));
    } catch {}
  }
  return found;
}

test("a profile's disk cache stays near 50 MB, however much a site gives it to keep", async (t) => {
  const host = await siteHost();
  const chunk = Buffer.alloc(2 * MB, 7);
  const server = http.createServer((req, res) => {
    const name = new URL(req.url ?? "/", "http://site").pathname;
    if (name === "/") return void res.writeHead(200, { "content-type": "text/html" }).end("<p>Big site</p>");
    res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "public, max-age=3600" }).end(chunk);
  });
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  t.after(() => (server.closeAllConnections(), new Promise((resolve) => server.close(resolve))));
  const origin = `http://${host}:${(server.address() as net.AddressInfo).port}`;
  const dir = path.join(testHome(t).home, "profiles", "a-1");
  const profile = await openProfile({
    dir, source: { origins: [origin], loginOrigins: [], requests: [] }, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam", onRefused: () => {},
  });
  t.after(() => profile.close());
  const browser = await profile.launchAutomated();
  const page = browser.context.pages()[0] ?? (await browser.context.newPage());
  await page.goto(`${origin}/`);
  await page.evaluate(async () => {
    for (let i = 0; i < 60; i++) await (await fetch(`/big/${i}`)).arrayBuffer();
  });
  await browser.close();
  const cached = sizeOf(dir, path.join(dir, "Default", "Cache"));
  t.diagnostic(`kept in the cache: ${(cached / MB).toFixed(1)} MB`);
  assert.ok(cached > 10 * MB, `the cache keeps something: ${(cached / MB).toFixed(1)} MB`);
  assert.ok(cached < 60 * MB, `120 MB given, ${(cached / MB).toFixed(1)} MB kept`);
});

test("a profile left unused closes its browser and display for real; the next read opens it again", async (t) => {
  const host = await siteHost();
  const lab = await startLab(host);
  t.after(() => lab.close());
  const { home } = testHome(t);
  const db = openStore(home);
  const profiles = new Profiles({ home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam", idleMs: 1000 });
  t.after(async () => (await profiles.close(), db.close()));
  const pkg = loadPackage(path.join(import.meta.dirname, "../../fixtures/catalogue/webmail"));
  const anna: Account = { id: "anna", source: "webmail", name: "anna@webmail.test", settings: { server: lab.origin }, addedAt: "" };
  const dir = path.join(home, "profiles", "anna");
  const read = () => profiles.task(anna, pkg, async (held) => {
    const browser = await held.automated();
    const page = browser.context.pages()[0] ?? (await browser.context.newPage());
    await page.goto(`${lab.origin}/page`);
    return page.locator("p").innerText();
  });
  assert.equal(await read(), "A page");
  assert.ok(processesOn(dir).length >= 2, "a browser and a display run on the profile");
  for (let i = 0; i < 100 && processesOn(dir).length; i++) await sleep(100);
  assert.deepEqual(processesOn(dir), [], "nothing runs on the profile any more");
  assert.equal(profiles.socketOf("anna"), undefined);
  assert.equal(await read(), "A page");
  assert.ok(profiles.socketOf("anna"));
});
