import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { ACCOUNT_HELPER } from "../../src/browser/users.ts";
import { childFetcher, FETCHER_USER_FILE } from "../../src/open/child.ts";
import { openStore } from "../../src/store.ts";
import { testHome } from "../support/home.ts";

const separate = existsSync(FETCHER_USER_FILE);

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
const vsock = () => {
  const r = spawnSync("socat", ["-u", "OPEN:/dev/null", "VSOCK-CONNECT:1:5001"], { encoding: "utf8" });
  return /Permission denied/.test(r.stderr) ? "EACCES" : r.status === 0 ? "connected" : "tried: " + r.stderr.trim().split("\\n").pop();
};
const ioUring = () => spawnSync("perl", ["-e", 'my $p = "\\\\0" x 120; my $r = syscall(425, 1, $p); print $r < 0 ? $! + 0 : "set up"'], { encoding: "utf8" }).stdout;
(async () => {
  const r = { uid: String(process.getuid()), groups: process.getgroups().join(" ") };
  for (const [name, file] of Object.entries(plan.read)) r[name] = read(file);
  for (const [name, dir] of Object.entries(plan.list)) r[name] = list(dir);
  for (const [name, to] of Object.entries(plan.connect)) r[name] = await connect(to);
  r.vsock = vsock();
  r.ioUring = ioUring();
  process.stdout.write(JSON.stringify(r));
})();`;

const run = (args: string[]) => new Promise<{ code: number; out: string; err: string }>((resolve) => {
  execFile(ACCOUNT_HELPER, args, { encoding: "utf8" }, (error, out, err) => resolve({ code: error ? Number(error.code ?? 1) : 0, out, err }));
});

test("the fetcher's user reaches nothing of the engine's, no loopback, no home network, no vsock", {
  skip: !separate && "only in the engine machine: this machine has no fetcher's user",
}, async (t) => {
  const uid = readFileSync(FETCHER_USER_FILE, "utf8").trim();
  const [first, last] = readFileSync("/etc/yce-account-users", "utf8").trim().split(/\s+/).map(Number) as [number, number];
  assert.ok(Number(uid) < first || Number(uid) > last, "outside the account users");
  const { home } = testHome(t);
  openStore(home).close();
  const profile = path.join(home, "profiles", "x");
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  const engine = net.createServer((c) => c.end());
  await new Promise<void>((r) => engine.listen(0, "127.0.0.1", r));
  t.after(() => engine.close());
  const probe = path.join(path.dirname(home), "probe.cjs");
  writeFileSync(probe, PROBE);
  chmodSync(probe, 0o644);
  for (const dir of [path.dirname(home), home, path.join(home, "profiles")]) chmodSync(dir, 0o711);
  const plan = {
    read: { store: path.join(home, "engine.db") },
    list: { home, profiles: path.join(home, "profiles"), profile },
    connect: {
      enginePort: { host: "127.0.0.1", port: (engine.address() as net.AddressInfo).port },
      filterAddress: { host: "127.1.7.209", port: 80 },
      homeNetwork: { host: "192.168.1.1", port: 80 },
      gatewayWeb: { host: "10.0.2.2", port: 80 },
    },
  };
  const got = await run(["run", uid, process.execPath, probe, JSON.stringify(plan)]);
  assert.equal(got.code, 0, got.err);
  const as = JSON.parse(got.out);
  assert.equal(as.uid, uid);
  assert.equal(as.groups, uid, "its own group only, none of the engine's");
  assert.equal(as.store, "EACCES");
  for (const name of ["home", "profiles", "profile"]) assert.equal(as[name], "EACCES", name);
  for (const name of ["enginePort", "filterAddress", "homeNetwork", "gatewayWeb"]) assert.match(as[name], /^(ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EACCES)$/, `${name}: ${as[name]}`);
  assert.equal(as.vsock, "EACCES");
  assert.equal(as.ioUring, "38");

  const chromium = await run(["run", uid, "/usr/bin/chromium", "--version"]);
  assert.notEqual(chromium.code, 0);
  assert.match(chromium.err, /runs Node only/);
});

test("the fetcher program, run as its user, refuses this machine by its own check", {
  skip: !separate && "only in the engine machine: this machine has no fetcher's user",
}, async (t) => {
  const server = https.createServer((_req, res) => res.end("{}"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const origin = `https://localhost:${(server.address() as net.AddressInfo).port}`;
  const answer = await childFetcher()({ url: `${origin}/x`, origins: [origin], body: "json" });
  assert.deepEqual(answer.ok ? "fetched" : answer.reason, "refused-address");
});
