import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

test("the root disk gets vm/boot/init.sh as /vm/init.sh and nothing of vm/guest", () => {
  const copies = read("vm/Dockerfile").split("\n").filter((line) => /^COPY\b/.test(line) && !line.includes("--from="));
  assert.deepEqual(copies, ["COPY vm/account/yce-account.c /tmp/", "COPY --chmod=755 vm/boot/init.sh /vm/init.sh"]);
});

test("the start mounts the engine's code and hands over to vm/guest/init.sh there", () => {
  const boot = read("vm/boot/init.sh");
  assert.ok(boot.indexOf("mount -t virtiofs -o ro,nodev,nosuid engine /app") < boot.indexOf("exec /bin/sh $INIT"));
  assert.match(boot, /^INIT=\/app\/vm\/guest\/init\.sh$/m);
});

test("the guest's scripts name their files at /app, never on the root disk's /vm", () => {
  for (const file of readdirSync(path.join(root, "vm/guest"))) {
    assert.doesNotMatch(read(`vm/guest/${file}`), /[\s:"']\/vm\//, file);
  }
  assert.match(read("vm/guest/init.sh"), /perl \/app\/vm\/guest\/dhcp\.pl /);
  assert.match(read("vm/guest/init.sh"), /EXEC:\/app\/vm\/guest\/control\.sh/);
});
