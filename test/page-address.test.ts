import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { addressOf, currentPage, pageIn, readLine, sessionFiles } from "../src/browser/page-address.ts";

/** A session file as Chromium writes it: "SNSS", version 3, then commands of a size, an id and their bytes. */
function snss(commands: Buffer[]): Buffer {
  const header = Buffer.from("SNSS\x03\x00\x00\x00", "latin1");
  return Buffer.concat([header, ...commands]);
}
function command(id: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(3);
  head.writeUInt16LE(payload.length + 1);
  head[2] = id;
  return Buffer.concat([head, payload]);
}
const ints = (...n: number[]) => Buffer.concat(n.map((x) => { const b = Buffer.alloc(4); b.writeInt32LE(x); return b; }));
/** UpdateTabNavigation: a pickle of its size, the tab, the entry's index and the address, then more (a title). */
function navigation(tab: number, index: number, url: string): Buffer {
  const u = Buffer.from(url, "latin1");
  const padded = Buffer.concat([u, Buffer.alloc((4 - (u.length % 4)) % 4)]);
  const rest = Buffer.concat([ints(tab, index, u.length), padded, ints(0), Buffer.from("title-bytes!")]);
  return command(6, Buffer.concat([ints(rest.length), rest]));
}
const selected = (tab: number, index: number) => command(7, ints(tab, index));
const active = (tab: number) => command(21, Buffer.concat([ints(tab, 0), Buffer.alloc(8)]));
const closed = (tab: number) => command(16, Buffer.concat([ints(tab, 0), Buffer.alloc(8)]));

test("the page is the active tab's selected entry, as host and https, never its path or query", () => {
  const file = snss([
    navigation(1, 0, "https://login.example.test/sign-in?next=%2Finbox&token=s3cret"),
    selected(1, 0),
    active(1),
    navigation(1, 1, "http://accounts.example.test:8080/oauth/authorize?code=abc#frag"),
    selected(1, 1),
  ]);
  const page = currentPage(file);
  assert.deepEqual(page, { host: "accounts.example.test:8080", https: false });
  assert.ok(!JSON.stringify(page).includes("oauth") && !JSON.stringify(page).includes("code"), "no path, no query");
  assert.deepEqual(currentPage(snss([navigation(1, 0, "https://a.test/x"), navigation(1, 1, "https://b.test/y"), selected(1, 0), active(1)])),
    { host: "a.test", https: true }, "back in the history: the selected entry");
});

test("another tab: the one last active counts; a closed one does not", () => {
  const two = [navigation(1, 0, "https://one.test/"), active(1), navigation(2, 0, "https://two.test/p?q"), active(2)];
  assert.deepEqual(currentPage(snss(two)), { host: "two.test", https: true });
  assert.deepEqual(currentPage(snss([...two, active(1)])), { host: "one.test", https: true });
  assert.deepEqual(currentPage(snss([...two, closed(2), active(1)])), { host: "one.test", https: true });
});

test("a sign-in's pop-up that closes: the page is the site's window again, also when Chromium then names no tab active", () => {
  // As Chromium wrote it: the pop-up's tab active, the site's tab moving on, the pop-up's tab closed, then a last active
  // time for tab -1 (none).
  const site = [navigation(1, 0, "https://site.test/login"), active(1)];
  const popup = [navigation(2, 0, "https://provider.test/authorize"), active(2)];
  const back = [navigation(1, 1, "https://site.test/home"), selected(1, 1), closed(2), active(-1)];
  assert.deepEqual(currentPage(snss([...site, ...popup, ...back])), { host: "site.test", https: true });
});

test("no page: no file yet, a new tab, a half-written command, or anything but SNSS", () => {
  assert.equal(currentPage(Buffer.alloc(0)), undefined);
  assert.equal(currentPage(Buffer.from("not a session file")), undefined);
  assert.equal(currentPage(snss([navigation(1, 0, "chrome://newtab/"), active(1)])), undefined);
  const whole = snss([navigation(1, 0, "https://kept.test/"), active(1)]);
  const half = Buffer.concat([whole, navigation(1, 1, "https://half.test/").subarray(0, 10)]);
  assert.deepEqual(currentPage(half), { host: "kept.test", https: true });
});

test("an address gives its host and https only; the watcher's line is checked before it counts", () => {
  assert.deepEqual(addressOf("https://user:pw@Mail.Example.TEST/path?q=1"), { host: "mail.example.test", https: true });
  assert.equal(addressOf("about:blank"), undefined);
  assert.equal(addressOf("data:text/html,hi"), undefined);
  assert.deepEqual(readLine('{"host":"mail.example.test","https":true}'), { host: "mail.example.test", https: true });
  assert.deepEqual(readLine('{"host":"[::1]:8080","https":false,"path":"/x"}'), { host: "[::1]:8080", https: false }, "only host and https are taken");
  assert.equal(readLine("null"), null);
  for (const bad of ['{"host":"a.test/secret","https":true}', '{"host":"a.test?q","https":true}', '{"host":"a.test","https":"yes"}', '{"host":"x"}', "garbage", `{"host":"${"a".repeat(300)}","https":true}`]) {
    assert.equal(readLine(bad), undefined, bad);
  }
});

test("the sign-in window's Apps_ file and a site's new tab's Session_ file are both read: the page of the one written last that names one", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "yce-sessions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const folder = path.join(dir, "Default", "Sessions");
  mkdirSync(folder, { recursive: true });
  const since = Date.now() - 60_000;
  const name = (kind: string, ms: number) => `${kind}_${(ms + 11_644_473_600_000) * 1000}`;
  const write = (file: string, bytes: Buffer, secondsAgo: number) => {
    writeFileSync(path.join(folder, file), bytes);
    const at = new Date(Date.now() - secondsAgo * 1000);
    utimesSync(path.join(folder, file), at, at);
  };
  const app = name("Apps", since + 1000);
  write(name("Session", since - 600_000), snss([navigation(1, 0, "https://earlier.test/"), active(1)]), 1);
  write(app, snss([navigation(1, 0, "https://site.test/login"), active(1)]), 5);
  write(name("Tabs", since + 1000), snss([navigation(1, 0, "https://tabs.test/"), active(1)]), 0);
  assert.deepEqual(sessionFiles(dir, since).map((f) => path.basename(f)), [app], "an earlier launch's file and the Tabs_ file are not this launch's pages");
  assert.deepEqual(pageIn(sessionFiles(dir, since)), { host: "site.test", https: true });
  const tab = name("Session", since + 3000);
  write(tab, snss([navigation(2, 0, "https://provider.test/authorize"), active(2)]), 2);
  assert.deepEqual(pageIn(sessionFiles(dir, since)), { host: "provider.test", https: true }, "a new tab the site opened, written last");
  write(tab, snss([navigation(2, 0, "https://provider.test/authorize"), active(2), closed(2)]), 0);
  assert.deepEqual(pageIn(sessionFiles(dir, since)), { host: "site.test", https: true }, "that tab closed: back to the sign-in window");
  assert.equal(pageIn(sessionFiles(path.join(dir, "none"), since)), undefined);
});
