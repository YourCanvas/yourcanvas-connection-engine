import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { ACCOUNT_HELPER, ACCOUNT_USERS_FILE } from "../../src/browser/users.ts";

function removeTestFolder(root: string): void {
  if (existsSync(ACCOUNT_USERS_FILE)) {
    const profiles = path.join(root, "home", "profiles");
    for (const name of existsSync(profiles) ? readdirSync(profiles) : []) {
      const dir = path.join(profiles, name);
      const { uid } = lstatSync(dir);
      if (uid === process.getuid!()) continue;
      execFileSync(ACCOUNT_HELPER, ["run", String(uid), process.execPath, "-e",
        `for (const f of require("node:fs").readdirSync(process.argv[1])) require("node:fs").rmSync(require("node:path").join(process.argv[1], f), { recursive: true, force: true })`, dir]);
    }
  }
  rmSync(root, { recursive: true, force: true });
}

export interface TestHome {
  home: string;
  keyFile: string;
  logins: string;
}

export function testHome(t: TestContext): TestHome {
  const root = mkdtempSync(path.join(os.tmpdir(), "yce-test-"));
  const home = path.join(root, "home");
  // A browser or engine on this home closes in a t.after registered later, and the hooks run in the order of
  // registration: in the engine machine a browser still running as its account user writes into its own profile, which
  // the test's user may not remove. A hook added while the hooks run goes last, after every close.
  t.after(() => t.after(() => removeTestFolder(root)));
  mkdirSync(home);
  return {
    home,
    keyFile: path.join(root, "device.key"),
    logins: path.join(root, "logins.sock"),
  };
}
