import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const ISOLATE = path.join(import.meta.dirname, "support", "isolate.ts");

test("a test file that hangs is stopped at its time limit, with a plain reason", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "yce-hang-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "hangs.test.ts");
  writeFileSync(file, `import { test } from "node:test";
test("hangs in its cleanup", (t) => { t.after(() => new Promise(() => setInterval(() => {}, 1000))); });\n`);
  const started = Date.now();
  const child = spawn(process.execPath, ["--import", ISOLATE, "--test", "--test-timeout=500", file], {
    // Without the outer run's context and shard, so the child runs its file instead of reporting to this one.
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "NODE_TEST_CONTEXT" && k !== "NODE_OPTIONS")), YCE_TEST_FILE_LIMIT_MS: "1500" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (b) => (out += b));
  child.stderr.on("data", (b) => (out += b));
  const code = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => (child.kill("SIGKILL"), resolve(null)), 20_000);
    child.once("exit", (c) => (clearTimeout(timer), resolve(c)));
  });
  assert.notEqual(code, null, `the run did not end in 20 s:\n${out}`);
  assert.notEqual(code, 0, out);
  assert.ok(Date.now() - started < 15_000, `ended after ${Date.now() - started} ms`);
  assert.match(out, /ran for more than 1\.5 s and is stopped/, out);
});

test("the run that starts the files has no such limit: only each file's own process does", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "yce-hang-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ["a", "b"]) writeFileSync(path.join(dir, `${name}.test.ts`), `import { test } from "node:test";
test("takes a second", () => new Promise((r) => setTimeout(r, 1000)));\n`);
  const child = spawn(process.execPath, ["--import", ISOLATE, "--test", "--test-concurrency=1", path.join(dir, "*.test.ts")], {
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "NODE_TEST_CONTEXT" && k !== "NODE_OPTIONS")), YCE_TEST_FILE_LIMIT_MS: "1500" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (b) => (out += b));
  child.stderr.on("data", (b) => (out += b));
  const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
  assert.equal(code, 0, out);
  assert.match(out, /ℹ pass 2/, out);
});
