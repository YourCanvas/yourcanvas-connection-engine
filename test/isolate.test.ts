import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { REFUSED_COMMANDS } from "./support/isolate.ts";

test("a test's home and config folders are a temporary folder, not the person's own", () => {
  const home = os.homedir();
  assert.notEqual(home, os.userInfo().homedir);
  assert.ok(home.startsWith(os.tmpdir()), `${home} is not in ${os.tmpdir()}`);
  for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "APPDATA", "LOCALAPPDATA"]) {
    assert.ok(process.env[name]?.startsWith(home + path.sep), `${name} is ${process.env[name]}`);
  }
});

test("launchctl, systemctl, security and docker are refusing stand-ins, also for a child's shell", () => {
  assert.deepEqual(REFUSED_COMMANDS, ["launchctl", "systemctl", "security", "docker"]);
  for (const name of REFUSED_COMMANDS) {
    const found = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
    assert.ok(found.startsWith(os.homedir() + path.sep), `${name} is ${found || "not found"}, not the test's stand-in`);
    const run = spawnSync(name, ["list"], { encoding: "utf8" });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /is refused in a test/);
  }
});

test("a test reaches only this computer: a request to another machine fails before it is sent", async () => {
  await assert.rejects(fetch("https://example.com/"), (error: Error) => {
    assert.match(String((error.cause as Error | undefined)?.message), /example\.com \(.+\) is outside it \(use a stand-in\)/);
    return true;
  });
});
