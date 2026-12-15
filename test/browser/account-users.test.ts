import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { Account } from "../../src/accounts.ts";
import type { Display } from "../../src/browser/display.ts";
import { openProfile } from "../../src/browser/profile.ts";
import { ACCOUNT_HELPER, ACCOUNT_USERS_FILE, accountUsers, HELPER_ENDS_MS } from "../../src/browser/users.ts";
import { loadPackage } from "@yourcanvas/protocol/format";
import { Refusal } from "../../src/errors.ts";
import { Profiles } from "../../src/runner/profiles.ts";
import { openStore } from "../../src/store.ts";
import { WEBMAIL_PACKAGE } from "../support/actions.ts";
import { testHome } from "../support/home.ts";
import { siteHost } from "../support/lab.ts";

const separate = existsSync(ACCOUNT_USERS_FILE);
const pkg = loadPackage(WEBMAIL_PACKAGE);
const account = (id: string): Account => ({ id, source: "webmail", name: `${id}@webmail.test`, settings: { server: "http://192.0.2.1:8080" }, addedAt: "" });

function browserOf(dir: string): { pid: number; uid: number; args: string[] } {
  for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
    let args: string[];
    try {
      args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    } catch {
      continue;
    }
    if (!args[0]?.endsWith("/chromium") || !args.includes(`--user-data-dir=${dir}`) || args.some((a) => a.startsWith("--type="))) continue;
    const uid = Number(/^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]);
    return { pid: Number(pid), uid, args };
  }
  throw new Error(`No browser on ${dir}.`);
}

function displayUid(dir: string): number {
  for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
    try {
      const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
      if (/Xvnc|Xtigervnc/.test(args[0] ?? "") && args.includes(path.join(dir, "vnc.sock"))) return Number(/^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]);
    } catch {}
  }
  throw new Error(`No display server for ${dir}.`);
}

const connects = (to: net.NetConnectOpts) => new Promise<string>((resolve) => {
  const s = net.connect(to);
  s.setTimeout(3000, () => (s.destroy(), resolve("timeout")));
  s.on("connect", () => (s.destroy(), resolve("connected")));
  s.on("error", (e: NodeJS.ErrnoException) => resolve(e.code ?? "error"));
});

function probeAs(uid: number, dir: string, plan: unknown): Promise<Record<string, string>> {
  const file = path.join(dir, "probe.cjs");
  writeFileSync(file, PROBE);
  chmodSync(file, 0o644);
  return new Promise((resolve, reject) => {
    execFile(ACCOUNT_HELPER, ["run", String(uid), process.execPath, file, JSON.stringify(plan)], { encoding: "utf8" }, (error, stdout, stderr) =>
      error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(JSON.parse(stdout)));
  });
}

const PROBE = `
const fs = require("node:fs"), net = require("node:net"), { spawnSync } = require("node:child_process");
const plan = JSON.parse(process.argv[2]);
const read = (file) => { try { fs.readFileSync(file); return "read"; } catch (e) { return e.code; } };
const list = (dir) => { try { fs.readdirSync(dir); return "listed"; } catch (e) { return e.code; } };
const connect = (to) => new Promise((done) => {
  const s = net.connect(to);
  s.setTimeout(3000, () => (s.destroy(), done("timeout")));
  s.on("connect", () => (s.destroy(), done("connected")));
  s.on("error", (e) => done(e.code));
});
// A vsock connection to this machine's own control port (vsock 5001, which init serves in a serving machine).
const vsock = () => {
  const r = spawnSync("socat", ["-u", "OPEN:/dev/null", "VSOCK-CONNECT:1:5001"], { encoding: "utf8" });
  return /Permission denied/.test(r.stderr) ? "EACCES" : r.status === 0 ? "connected" : "tried: " + r.stderr.trim().split("\\n").pop();
};
// io_uring (system call 425 on ARM64 and x86-64), which opens sockets past the filtered calls: its errno.
const ioUring = () => spawnSync("perl", ["-e", 'my $p = "\\\\0" x 120; my $r = syscall(425, 1, $p); print $r < 0 ? $! + 0 : "set up"'], { encoding: "utf8" }).stdout;
// An X client's first words without a cookie: the server answers 1 for "welcome", 0 or 2 for "no".
const x11 = (path) => new Promise((done) => {
  const s = net.connect({ path });
  s.setTimeout(3000, () => (s.destroy(), done("timeout")));
  s.on("connect", () => s.write(Buffer.from([0x6c, 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0])));
  s.once("data", (b) => (s.destroy(), done(b[0] === 1 ? "welcome" : "refused")));
  s.on("error", (e) => done(e.code));
});
(async () => {
  const r = { uid: String(process.getuid()) };
  for (const [name, file] of Object.entries(plan.read)) r[name] = read(file);
  for (const [name, dir] of Object.entries(plan.list)) r[name] = list(dir);
  for (const [name, to] of Object.entries(plan.connect)) r[name] = await connect(to);
  for (const [name, path] of Object.entries(plan.x11)) r[name] = await x11(path);
  r.vsock = vsock();
  r.ioUring = ioUring();
  process.stdout.write(JSON.stringify(r));
})();`;

test("one account's user reaches nothing of another account's, nor the engine's store or port", {
  skip: !separate && "only in the engine machine: this machine has no account users",
}, async (t) => {
  const { home } = testHome(t);
  const db = openStore(home);
  const engine = net.createServer((c) => c.end());
  await new Promise<void>((r) => engine.listen(0, "127.0.0.1", r));
  t.after(() => engine.close());
  const enginePort = (engine.address() as net.AddressInfo).port;
  const site = net.createServer((c) => c.end());
  const siteAt = await siteHost();
  await new Promise<void>((r) => site.listen(0, siteAt, r));
  t.after(() => site.close());
  const siteAddress = site.address() as net.AddressInfo;

  const profiles = new Profiles({ home, db, enginePorts: [enginePort], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  t.after(async () => (await profiles.close(), db.close()));
  const [a, b] = [account("a"), account("b")];
  const open = async (who: Account) => {
    let display!: Display;
    await profiles.task(who, pkg, async (held) => {
      const browser = await held.automated();
      display = (await held.profile()).display;
      const page = await browser.context.newPage();
      await page.goto("chrome://sandbox");
      await page.getByText("adequately sandboxed").waitFor({ timeout: 10_000 });
      await page.close();
    });
    const dir = path.join(home, "profiles", who.id);
    const browser = browserOf(dir);
    const proxy = /^--proxy-server=http=([\d.]+):(\d+);https=[^;]+;socks=socks5:\/\/[\d.]+:(\d+)$/.exec(browser.args.find((x) => x.startsWith("--proxy-server="))!)!;
    const [debugPort] = readFileSync(path.join(dir, "DevToolsActivePort"), "utf8").split("\n");
    return {
      dir, uid: statSync(dir).uid, browser, display,
      filter: { host: proxy[1]!, port: Number(proxy[2]), socks: Number(proxy[3]) }, debugPort: Number(debugPort),
    };
  };
  const [A, B] = [await open(a), await open(b)];

  const [first, last] = readFileSync(ACCOUNT_USERS_FILE, "utf8").trim().split(/\s+/).map(Number);
  for (const x of [A, B]) {
    assert.ok(x.uid >= first! && x.uid <= last!, `${x.uid} is an account user`);
    assert.equal(x.browser.uid, x.uid, "the browser runs as the account's user");
    assert.equal(displayUid(x.dir), x.uid, "the display runs as the account's user");
    assert.notEqual(x.filter.host, "127.0.0.1", "each filter on a loopback address of its own");
  }
  assert.notEqual(A.uid, B.uid);
  assert.notEqual(A.uid, os.userInfo().uid);

  const engineSide = {
    debug: await connects({ port: A.debugPort, host: "127.0.0.1" }),
    screen: await connects({ path: path.join(A.dir, "vnc.sock") }),
    filter: await connects({ port: A.filter.port, host: A.filter.host }),
  };
  assert.deepEqual(engineSide, { debug: "connected", screen: "connected", filter: "connected" });

  const xSocket = `/tmp/.X11-unix/X${A.display.name.slice(1)}`;
  assert.ok(!A.display.env.XAUTHORITY.startsWith(`${A.dir}/`), A.display.env.XAUTHORITY);
  assert.equal(statSync(A.display.env.XAUTHORITY).mode & 0o777, 0o600);
  const probeDir = mkdtempSync(path.join(os.tmpdir(), "yce-probe-"));
  chmodSync(probeDir, 0o755);
  t.after(() => rmSync(probeDir, { recursive: true, force: true }));
  const asB = await probeAs(B.uid, probeDir, {
    read: {
      cookies: path.join(A.dir, "Default", "Cookies"), prefs: path.join(A.dir, "Default", "Preferences"),
      store: path.join(home, "engine.db"), engineCookie: A.display.env.XAUTHORITY, ownEngineCookie: B.display.env.XAUTHORITY,
      ownPrefs: path.join(B.dir, "Default", "Preferences"),
    },
    list: { profile: A.dir, home, profiles: path.join(home, "profiles") },
    connect: {
      debug: { port: A.debugPort, host: "127.0.0.1" },
      screen: { path: path.join(A.dir, "vnc.sock") },
      filter: { port: A.filter.port, host: A.filter.host },
      filterSocks: { port: A.filter.socks, host: A.filter.host },
      engine: { port: enginePort, host: "127.0.0.1" },
      site: { port: siteAddress.port, host: siteAddress.address },
      ownFilter: { port: B.filter.port, host: B.filter.host },
    },
    x11: { display: xSocket, displayAbstract: `\0${xSocket}` },
  });
  const refused = (what: string) => assert.ok(!["read", "listed", "connected", "welcome", "timeout"].includes(asB[what]!), `${what}: ${asB[what]}`);
  assert.equal(asB.uid, String(B.uid));
  for (const what of ["cookies", "prefs", "store", "profile", "home", "profiles", "debug", "screen", "filter", "filterSocks", "engine", "site", "display", "displayAbstract", "engineCookie", "ownEngineCookie"]) refused(what);
  assert.equal(asB.ioUring, "38", "no io_uring for an account user (ENOSYS): it opens sockets past the filter");
  assert.equal(asB.vsock, "EACCES", "no vsock socket for an account user: through it the machine reaches its own control port");
  assert.equal(asB.ownPrefs, "read", "its own profile is its own");
  assert.equal(asB.ownFilter, "connected", "its own filter is the one place it reaches");

  await profiles.close();
  const again = new Profiles({ home, db, enginePorts: [enginePort], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  t.after(() => again.close());
  await again.task(a, pkg, async (held) => void (await held.profile()));
  assert.equal(statSync(A.dir).uid, A.uid);
  assert.equal(displayUid(A.dir), A.uid);
});

test("a removed account's profile goes, emptied by its account user, and the next new profile takes that user", {
  skip: !separate && "only in the engine machine: this machine has no account users",
}, async (t) => {
  const { home } = testHome(t);
  const db = openStore(home);
  const profiles = new Profiles({ home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam" });
  t.after(async () => (await profiles.close(), db.close()));
  const [a, b, c] = [account("a"), account("b"), account("c")];
  for (const who of [a, b]) await profiles.task(who, pkg, async (held) => void (await held.automated()));
  const uidOf = (who: Account) => statSync(path.join(home, "profiles", who.id)).uid;
  const freed = uidOf(a);
  assert.notEqual(freed, uidOf(b));
  await profiles.remove(a.id, new Refusal(410, "This account was removed.", { code: "account removed" }));
  assert.equal(existsSync(path.join(home, "profiles", a.id)), false);
  assert.throws(() => browserOf(path.join(home, "profiles", a.id)), /No browser/);
  await profiles.task(c, pkg, async (held) => void (await held.profile()));
  assert.equal(uidOf(c), freed);
});

test("the account helper ends once all its program started has ended, and kills what stays", {
  skip: !separate && "only in the engine machine: this machine has no account users",
}, async () => {
  const [uid] = readFileSync(ACCOUNT_USERS_FILE, "utf8").trim().split(/\s+/).map(Number);
  const leaving = (ms: number) => `const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, ${ms})"], { detached: true, stdio: "ignore" });
c.unref(); process.stdout.write(String(c.pid));`;
  const run = (script: string) => new Promise<{ left: number; ms: number }>((resolve, reject) => {
    const started = Date.now();
    execFile(ACCOUNT_HELPER, ["run", String(uid), process.execPath, "-e", script], { encoding: "utf8" }, (error, stdout, stderr) =>
      error ? reject(new Error(stderr.trim() || error.message)) : resolve({ left: Number(stdout), ms: Date.now() - started }));
  });
  const brief = await run(leaving(1000));
  assert.equal(existsSync(`/proc/${brief.left}`), false, "what it left had ended before the helper did");
  assert.ok(brief.ms >= 1000, `${brief.ms} ms`);
  const staying = await run(leaving(600_000));
  assert.equal(existsSync(`/proc/${staying.left}`), false, "what stays is killed");
  assert.ok(staying.ms < 15_000, `${staying.ms} ms`);
  const deaf = execFile(ACCOUNT_HELPER, ["run", String(uid), process.execPath, "-e", `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); process.stdout.write("up");`]);
  await new Promise((resolve) => deaf.stdout!.once("data", resolve));
  const asked = Date.now();
  deaf.kill("SIGTERM");
  await new Promise((resolve) => deaf.once("exit", resolve));
  assert.ok(Date.now() - asked >= 4000 && Date.now() - asked < 10_000, `${Date.now() - asked} ms`);
});

test("after its browser crashed, a profile opens a browser again only once the old one's helper has ended", {
  skip: !separate && "only in the engine machine: this machine has no account users",
}, async (t) => {
  const { home } = testHome(t);
  const dir = path.join(home, "profiles", "p1");
  const profile = await openProfile({ dir, source: { origins: ["https://example.test"] }, enginePorts: [], language: "en-GB", timeZone: "Europe/Amsterdam", onRefused: () => {} });
  t.after(() => profile.close());
  const crashing = await profile.launchAutomated();
  const main = browserOf(dir);
  const processes = () => readdirSync("/proc").filter((p) => /^\d+$/.test(p)).map((pid) => {
    try {
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      return { pid: Number(pid), args: readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"), ppid: Number(/^PPid:\s+(\d+)/m.exec(status)![1]) };
    } catch {
      return undefined;
    }
  }).filter((p) => p !== undefined);
  const helper = processes().find((p) => p.args[0] === ACCOUNT_HELPER && p.args.includes(`--user-data-dir=${dir}`))!;
  const other = processes().find((p) => p.ppid === main.pid && p.args.join(" ").includes("--type=zygote"))!;
  const closed = new Promise((resolve) => crashing.context.once("close", resolve));
  await new Promise<void>((resolve, reject) => execFile(ACCOUNT_HELPER, ["run", String(main.uid), process.execPath, "-e",
    `process.kill(${other.pid}, "SIGSTOP"); process.kill(${main.pid}, "SIGKILL");`], (error) => (error ? reject(error) : resolve())));
  await closed;
  const again = await profile.launchAutomated();
  assert.equal(existsSync(`/proc/${helper.pid}`), false, "the crashed browser's helper ended before the next browser opened");
  assert.equal(existsSync(`/proc/${other.pid}`), false, "what the crashed browser left has ended");
  await again.close();
});

test("a profile whose last browser has not exited after the wait starts no second browser on it: the launch is refused", {
  skip: !separate && "only in the engine machine: this machine has no account users",
}, async (t) => {
  const { home } = testHome(t);
  const dir = path.join(home, "profiles", "p1");
  const user = await accountUsers().claim(dir);
  const hanging = execFile(ACCOUNT_HELPER, [
    "run", String(user.uid), process.execPath, "-e",
    `setInterval(() => {}, 1000); process.stdout.write("up");`, "--", `--user-data-dir=${dir}`,
  ]);
  const exited = new Promise<number | NodeJS.Signals | null>((resolve) => hanging.once("exit", (code, signal) => resolve(code ?? signal)));
  let stderr = "";
  hanging.stderr?.on("data", (chunk) => { stderr += chunk; });
  t.after(async () => {
    hanging.kill("SIGTERM");
    await exited;
  });
  const started = await Promise.race([
    new Promise<"up">((resolve) => hanging.stdout!.once("data", () => resolve("up"))),
    exited.then((how) => `exited (${how}): ${stderr.trim()}`),
  ]);
  assert.equal(started, "up", "the stand-in browser started");
  const asked = Date.now();
  const profile = await openProfile({ dir, source: { origins: ["https://example.test"] }, enginePorts: [], language: "en-GB", timeZone: "Europe/Amsterdam", onRefused: () => {} });
  t.after(() => profile.close());
  await assert.rejects(profile.launchAutomated(), /has not closed yet/, "the profile's first launch waits for it and is refused");
  assert.ok(Date.now() - asked >= HELPER_ENDS_MS, `${Date.now() - asked} ms`);
});
