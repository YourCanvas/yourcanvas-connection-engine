import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { makeBundle, publicKeyOf, signBundle } from "@yourcanvas/protocol/bundle";
import { createKey, EngineClient } from "../src/client/client.ts";
import { packageFiles } from "@yourcanvas/protocol/format";
import { WEBMAIL_PACKAGE } from "./support/actions.ts";
import { hostKey, TEST_HOST_KEY } from "./support/engine.ts";
import { testHome } from "./support/home.ts";
import { standInHost } from "./support/logins.ts";

const run = promisify(execFile);
const main = new URL("../src/main.ts", import.meta.url).pathname;
const init = new URL("../vm/guest/init.sh", import.meta.url).pathname;

async function serve(t: TestContext, home: string, logins: string, more: string[] = []) {
  const child = spawn(process.execPath, [main, "serve", "--home", home, "--port", "0", "--logins", logins, ...(more.some((a) => a.startsWith("--host-key")) ? [] : await machineHostKeyArgument(TEST_HOST_KEY)), ...more], { stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  child.stderr!.setEncoding("utf8").on("data", (d) => (log += d));
  const exited = once(child, "exit");
  const stop = async () => {
    if (child.exitCode === null) child.kill("SIGTERM");
    await exited;
  };
  t.after(stop);
  for (let i = 0; i < 200 && !/listening on \S+ port \d+/.test(log); i++) await new Promise((r) => setTimeout(r, 50));
  const port = /listening on \S+ port (\d+)/.exec(log)?.[1];
  if (!port) throw new Error(`serve did not listen: ${log}`);
  return { url: `http://127.0.0.1:${port}`, log: () => log, stop };
}

const TRUSTS_TEST_KEYS = /This engine trusts the gallery keys given on its command line \(--test-gallery-key\), for a test, and not the gallery's own: its catalogue is a test's\./;

async function machineArguments(start: string, env: Record<string, string>): Promise<string[]> {
  const line = readFileSync(init, "utf8").split("\n").find((l) => l.startsWith(start))!;
  const { stdout } = await run("sh", ["-c", `set --\n${line}\nprintf '%s\\0' "$@"`], { env: { ...process.env, ...env } });
  return stdout.split("\0").slice(0, -1);
}

const machineKeyArguments = (keys: string[]) => machineArguments("for k in ${YCE_TEST_GALLERY_KEYS", { YCE_TEST_GALLERY_KEYS: keys.join(" ") });

const machineHostKeyArgument = (key: string) => machineArguments("set -- \"--host-key=$YCE_HOST_KEY\"", { YCE_HOST_KEY: key });

test("serve --test-gallery-key trusts the keys it is given instead of the gallery's, says so in its log at every start, and its catalogue's origin is a test's", async (t) => {
  const dirs = testHome(t);
  const host = await standInHost(t, dirs.logins);
  let pair = generateKeyPairSync("ed25519");
  while (!publicKeyOf(pair.privateKey).startsWith("-")) pair = generateKeyPairSync("ed25519");
  const bundle = makeBundle({ serial: 1, madeAt: "2026-11-26T20:00:00.000Z", packages: [{ files: packageFiles(WEBMAIL_PACKAGE) }], withdrawn: [] });
  host.gallery = { bundle, signature: signBundle(bundle, pair.privateKey) };
  const key = await machineKeyArguments([publicKeyOf(pair.privateKey)]);

  let engine = await serve(t, dirs.home, dirs.logins, key);
  assert.match(engine.log(), TRUSTS_TEST_KEYS);
  const device = new EngineClient(engine.url, createKey());
  device.key.device = "laptop";
  const listKeys = () => new EngineClient(engine.url, hostKey()).json("PUT", "/host/devices", [{ id: "laptop", publicKey: device.key.publicKey, role: "person" }]);
  await listKeys();
  const until = async (holds: (c: any) => boolean) => {
    for (let i = 0; i < 100; i++) {
      const c = await new EngineClient(engine.url, device.key).json("GET", "/catalogue");
      if (holds(c)) return c;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("the catalogue never came");
  };
  const listed = await until((c) => c.serial === 1);
  assert.equal(listed.from, "test", "never the gallery's, on any screen");
  assert.deepEqual(listed.sources.map((s: { id: string }) => s.id), ["webmail"]);

  await engine.stop();
  engine = await serve(t, dirs.home, dirs.logins, key);
  assert.match(engine.log(), TRUSTS_TEST_KEYS);
  await listKeys();
  assert.equal((await until((c) => c.serial === 1)).from, "test");

  await engine.stop();
  engine = await serve(t, dirs.home, dirs.logins);
  assert.doesNotMatch(engine.log(), /test-gallery-key|for a test/);
  await listKeys();
  const real = await until((c) => /signature is not one this engine trusts/.test(c.problem?.detail ?? ""));
  assert.equal(real.from, "gallery");
  assert.deepEqual(real.sources, []);
});

test("a store made by another version of the engine is refused by serve in one sentence, and left as it is", async (t) => {
  const dirs = testHome(t);
  const file = path.join(dirs.home, "engine.db");
  const old = new DatabaseSync(file);
  old.exec("create table devices (id text primary key); pragma user_version = 9");
  old.close();
  await assert.rejects(run(process.execPath, [main, "serve", "--port", "0", `--host-key=${TEST_HOST_KEY}`, "--home", dirs.home]), (error: { code: number; stderr: string }) => {
    assert.equal(error.code, 2);
    assert.equal(error.stderr, `The store ${file} was made by another version of the engine and is not read: move it out of the home to start empty.\n`);
    return true;
  });
  const after = new DatabaseSync(file, { readOnly: true });
  t.after(() => after.close());
  assert.equal((after.prepare("pragma user_version").get() as { user_version: number }).user_version, 9);
});

test("serve refuses a test gallery key that is not a raw Ed25519 public key, in a sentence", async (t) => {
  const dirs = testHome(t);
  for (const bad of ["", "nope", "A".repeat(44), `${"A".repeat(42)}+`]) {
    await assert.rejects(run(process.execPath, [main, "serve", "--home", dirs.home, "--port", "0", `--host-key=${TEST_HOST_KEY}`, "--test-gallery-key", bad]), (error: { code: number; stderr: string }) => {
      assert.equal(error.code, 2, bad);
      assert.equal(error.stderr, "A test gallery key must be the public half of an Ed25519 key, 43 characters of base64url.\n");
      return true;
    });
  }
});

test("serve starts only with a host key, given as one word as the engine machine passes it, and refuses one that is not one in a sentence", async (t) => {
  const dirs = testHome(t);
  await assert.rejects(run(process.execPath, [main, "serve", "--home", dirs.home, "--port", "0"]), (error: { code: number; stderr: string }) => {
    assert.equal(error.code, 2);
    assert.equal(error.stderr, "Give the host key with --host-key=<key>: the public half of the host's Ed25519 key, 43 characters of base64url.\n");
    return true;
  });
  for (const bad of ["", "nope", "A".repeat(44), `${"A".repeat(42)}+`]) {
    await assert.rejects(run(process.execPath, [main, "serve", "--home", dirs.home, "--port", "0", `--host-key=${bad}`]), (error: { code: number; stderr: string }) => {
      assert.equal(error.code, 2, bad);
      assert.equal(error.stderr, "The host key must be the public half of an Ed25519 key, 43 characters of base64url.\n");
      return true;
    });
  }
  let pair = generateKeyPairSync("ed25519");
  while (!publicKeyOf(pair.privateKey).startsWith("-")) pair = generateKeyPairSync("ed25519");
  const host = { device: "host", privateKey: pair.privateKey, publicKey: publicKeyOf(pair.privateKey) };
  assert.deepEqual(await machineHostKeyArgument(host.publicKey), [`--host-key=${host.publicKey}`]);
  await standInHost(t, dirs.logins);
  const engine = await serve(t, dirs.home, dirs.logins, await machineHostKeyArgument(host.publicKey));
  assert.deepEqual(await new EngineClient(engine.url, host).json("PUT", "/host/devices", []), { received: 1 });
});

test("the engine's machine has no command but serve: pairing is the host's", async (t) => {
  const dirs = testHome(t);
  for (const gone of ["pairing-code", "engine-code", "reset-pairing"]) {
    await assert.rejects(run(process.execPath, [main, gone, "--home", dirs.home]), (error: { code: number; stderr: string }) => {
      assert.equal(error.code, 2, gone);
      assert.equal(error.stderr, "The one command is serve. See the top of src/main.ts.\n");
      return true;
    });
  }
});
