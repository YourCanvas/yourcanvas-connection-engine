import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { testHome } from "./support/home.ts";

const realHome = os.userInfo().homedir;
const inside = (dir: string, p: string) => !path.relative(dir, p).startsWith("..");

test("a test gets an empty engine home, a key file and a socket for the saved logins, none in the real home", (t) => {
  const dirs = testHome(t);
  assert.deepEqual(readdirSync(dirs.home), []);
  for (const p of [dirs.home, dirs.keyFile, dirs.logins]) {
    assert.ok(!inside(realHome, p), `${p} is in the real home`);
  }
  assert.ok(!inside(dirs.home, dirs.logins));
});

test("two tests never share a home, key file or socket for the saved logins", (t) => {
  const a = testHome(t);
  const b = testHome(t);
  assert.notEqual(a.home, b.home);
  assert.notEqual(a.keyFile, b.keyFile);
  assert.notEqual(a.logins, b.logins);
});

test("the dirs are gone once the test ends", async (t) => {
  let home = "";
  await t.test("inner", (inner) => {
    home = testHome(inner).home;
    assert.ok(existsSync(home));
  });
  assert.ok(!existsSync(home));
});

test("the dirs stay until the test's later hooks have run, so a browser made on them closes first", async (t) => {
  let home = "";
  let during = false;
  await t.test("inner", (inner) => {
    home = testHome(inner).home;
    inner.after(() => void (during = existsSync(home)));
  });
  assert.ok(during, "still there in a hook registered after the home");
  assert.ok(!existsSync(home));
});

test("code that asks the system for the home folder gets a temporary one", () => {
  assert.notEqual(os.homedir(), realHome);
  assert.ok(!inside(realHome, os.homedir()));
});
