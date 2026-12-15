import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { loadPackage, type LoadedOperation } from "@yourcanvas/protocol/format";
import type { Account } from "../../src/accounts.ts";
import { withBrowser } from "../../src/packages.ts";
import { Profiles } from "../../src/runner/profiles.ts";
import { runRead } from "../../src/runner/read.ts";
import { openStore } from "../../src/store.ts";
import { testHome } from "../support/home.ts";
import { siteHost } from "../support/lab.ts";

type Site = { origin: string; close(): Promise<void> };

function serve(host: string, handle: (url: URL, res: http.ServerResponse) => void): Promise<Site> {
  const server = http.createServer((req, res) => handle(new URL(req.url ?? "/", "http://x"), res));
  return new Promise((resolve) => server.listen(0, host, () => resolve({
    origin: `http://${host}:${(server.address() as { port: number }).port}`,
    close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))),
  })));
}

const page = (body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>t</title></head><body>${body}</body></html>`;
let site: Site;
let signIn: Site;

before(async () => {
  const host = await siteHost();
  signIn = await serve(host, (url, res) => {
    if (url.pathname === "/refresh") return void (res.writeHead(302, { location: `${url.searchParams.get("back")}` }), res.end());
    res.writeHead(200, { "content-type": "text/html" });
    res.end(page(`<form id="login-form"><input type="email"></form>`));
  });
  site = await serve(host, (url, res) => {
    if (url.pathname === "/refreshed") return void (res.writeHead(302, { location: `${signIn.origin}/refresh?back=${encodeURIComponent(`${site.origin}/home`)}` }), res.end());
    if (url.pathname === "/lost") return void (res.writeHead(302, { location: `${signIn.origin}/login` }), res.end());
    res.writeHead(200, { "content-type": "text/html" });
    res.end(page(`<p id="me">anna@mail.test</p><ul><li class="row">Hello</li></ul>`));
  });
});
after(async () => (await site.close(), await signIn.close()));

test("a redirect through the sign-in service and straight back reads on; a page left on the sign-in reads signed out", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "yce-redirect-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "operations"));
  writeFileSync(path.join(dir, "source.json"), JSON.stringify({
    id: "refresher", name: "Refresher", category: "mail", origins: [site.origin, signIn.origin], loginOrigins: [signIn.origin],
    operationOrigins: [site.origin], login: { url: `${site.origin}/home` }, account: { page: "#me" }, signedOut: "#login-form",
  }));
  for (const at of ["refreshed", "lost"]) {
    writeFileSync(path.join(dir, "operations", `${at}.list.json`), JSON.stringify({
      id: `${at}.list`, title: at, description: at, effect: "read", input: { type: "object", additionalProperties: false },
      output: { type: "object" }, returns: "out",
      steps: [{ goto: `/${at}` }, { extract: { items: { css: "li.row", each: { text: {} } } }, as: "out" }],
    }));
  }
  const pkg = withBrowser(loadPackage(dir));
  const { home } = testHome(t);
  const db = openStore(home);
  const profiles = new Profiles({ home, db, enginePorts: [], language: "en-GB", timeZone: "Europe/Amsterdam" });
  t.after(async () => (await profiles.close(), db.close()));
  const account: Account = { id: "a-1", source: "refresher", name: "anna@mail.test", settings: {}, addedAt: "" };
  db.prepare("insert into accounts (id, source, name, settings, added_at, added_by) values (?, ?, ?, '{}', '', 'test')").run(account.id, account.source, account.name);
  const read = (id: string) => runRead({ db, profiles }, { who: "device-1", account, pkg, operation: pkg.operations.find((o) => o.id === id)! as LoadedOperation, input: {} });
  const refreshed = await read("refreshed.list");
  assert.equal(refreshed.outcome, "verified", JSON.stringify(refreshed));
  const lost = await read("lost.list");
  assert.equal(lost.outcome === "failed" && lost.reason, "signed-out", JSON.stringify(lost));
});
