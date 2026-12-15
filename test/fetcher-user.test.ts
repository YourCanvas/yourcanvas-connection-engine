import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ACCOUNT_HELPER } from "../src/browser/users.ts";
import { fetcherCommand } from "../src/open/child.ts";

const root = path.resolve(import.meta.dirname, "..");
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const arg = (name: string) => Number(new RegExp(`^ARG ${name}=(\\d+)$`, "m").exec(read("vm/Dockerfile"))?.[1]);

test("the fetcher's user is outside the account users' range, which has room for 256 accounts", () => {
  const [first, last, fetcher] = [arg("ACCOUNT_FIRST"), arg("ACCOUNT_LAST"), arg("FETCHER_UID")];
  assert.deepEqual([first, last], [2001, 2256]);
  assert.ok(Number.isInteger(fetcher) && (fetcher < first || fetcher > last), `${fetcher} is not in ${first}–${last}`);
  assert.match(read("vm/Dockerfile"), /-DFETCHER_UID=\$\{FETCHER_UID\}/, "the helper is built with it");
  assert.match(read("vm/Dockerfile"), /echo "\$\{FETCHER_UID\}" > \/etc\/yce-fetcher-user/);
  assert.match(read("vm/account/yce-account.c"), /#if FETCHER_UID >= ACCOUNT_FIRST && FETCHER_UID <= ACCOUNT_LAST\n#error/, "the helper's build refuses one inside");
  assert.match(read("vm/account/yce-account.c"), /fail\("the fetcher's user runs Node only"\)/);
});

test("the guest's firewall keeps the fetcher's user off loopback, before loopback is allowed to the rest", () => {
  const init = read("vm/guest/init.sh");
  const refuse = init.indexOf('meta skuid $FETCHER oif "lo" reject');
  assert.ok(refuse > 0 && refuse < init.indexOf('    oif "lo" accept'));
  assert.match(init, /pkill -KILL -u "\$\(seq -s, "\$ACCOUNT_FIRST" "\$ACCOUNT_LAST"\),\$FETCHER"/, "a stop ends its programs too");
});

test("in the engine machine the fetcher runs as its user through the account helper; elsewhere as the engine's own", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "yce-fetcher-user-"));
  try {
    const file = path.join(dir, "yce-fetcher-user");
    writeFileSync(file, "2300\n");
    const main = path.join(root, "src/open/fetcher-main.ts");
    assert.deepEqual(fetcherCommand(file), { file: ACCOUNT_HELPER, args: ["run", "2300", process.execPath, main] });
    assert.deepEqual(fetcherCommand(path.join(dir, "none")), { file: process.execPath, args: [main] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
