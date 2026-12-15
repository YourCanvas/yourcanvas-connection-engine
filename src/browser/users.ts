import { execFile } from "node:child_process";
import { constants, existsSync, readFileSync } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { prepareProfile } from "./prepare.ts";

export const ACCOUNT_USERS_FILE = "/etc/yce-account-users";
export const ACCOUNT_HELPER = "/usr/local/libexec/yce-account";
const CHROMIUM_AS_ACCOUNT = path.join(import.meta.dirname, "chromium-as-account.sh");
const PREPARE = path.join(import.meta.dirname, "prepare.ts");
const EMPTY = `const fs = require("node:fs"), path = require("node:path");
for (const f of fs.readdirSync(process.argv[1])) fs.rmSync(path.join(process.argv[1], f), { recursive: true, force: true });`;

export interface AccountUser {
  uid: number | undefined;
  filterHost: string;
  command(program: string, args: readonly string[]): { file: string; args: string[] };
  launcher(program: string): { executablePath: string; env: Record<string, string> };
  env: Record<string, string>;
  prepare(dir: string, language: string): Promise<void>;
  listens(port: number): Promise<boolean>;
  ended(dir: string): Promise<void>;
}

export interface AccountUsers {
  claim(dir: string): Promise<AccountUser>;
  release(dir: string): Promise<void>;
}

export const ONE_USER: AccountUser = {
  uid: undefined,
  filterHost: "127.0.0.1",
  command: (program, args) => ({ file: program, args: [...args] }),
  launcher: (program) => ({ executablePath: program, env: {} }),
  env: {},
  prepare: (dir, language) => prepareProfile(dir, { language }),
  listens: async () => true,
  ended: async () => {},
};

function oneUserForTests(): AccountUsers {
  return {
    async claim(dir) {
      await mkdir(dir, { recursive: true });
      return ONE_USER;
    },
    release: (dir) => rm(dir, { recursive: true, force: true }),
  };
}

const run = (file: string, args: string[]) => new Promise<void>((resolve, reject) => {
  execFile(file, args, { encoding: "utf8" }, (error, _out, stderr) => (error ? reject(new Error(stderr.trim() || error.message)) : resolve()));
});

export const HELPER_ENDS_MS = 10_000;

async function helperRuns(dir: string): Promise<boolean> {
  for (const pid of await readdir("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    const args = await readFile(`/proc/${pid}/cmdline`, "utf8").then((c) => c.split("\0"), (): string[] => []);
    if (args[0] === ACCOUNT_HELPER && args[1] === "run" && args.includes(`--user-data-dir=${dir}`)) return true;
  }
  return false;
}

async function listenerUid(port: number): Promise<number | undefined> {
  const local = `0100007F:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  for (const line of (await readFile("/proc/net/tcp", "utf8")).split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f[1] === local && f[3] === "0A") return Number(f[7]);
  }
  return undefined;
}

function accountUser(uid: number, dir: string): AccountUser {
  const command = (program: string, args: readonly string[]) => ({ file: ACCOUNT_HELPER, args: ["run", String(uid), program, ...args] });
  return {
    uid,
    filterHost: `127.1.${uid >> 8}.${uid & 255}`,
    command,
    launcher: (program) => ({ executablePath: CHROMIUM_AS_ACCOUNT, env: { YCE_ACCOUNT_UID: String(uid), YCE_ACCOUNT_PROGRAM: program } }),
    // Its own files (Chromium's certificate store, font cache) in its own folder, not in the engine's home.
    env: { HOME: dir },
    prepare: (folder, language) => {
      const c = command(process.execPath, [PREPARE, folder, language]);
      return run(c.file, c.args);
    },
    listens: async (port) => (await listenerUid(port)) === uid,
    ended: async (profile) => {
      for (const until = Date.now() + HELPER_ENDS_MS; Date.now() < until;) {
        if (!(await helperRuns(profile))) return;
        await sleep(50);
      }
      if (await helperRuns(profile)) throw new Error("This account's last browser has not closed yet, so no other starts on its profile.");
    },
  };
}

function separateUsers(file = ACCOUNT_USERS_FILE): AccountUsers {
  const [first, last] = readFileSync(file, "utf8").trim().split(/\s+/).map(Number) as [number, number];
  const engine = process.getuid!();
  let queue: Promise<unknown> = Promise.resolve();

  async function free(parent: string): Promise<number> {
    const taken = new Set<number>();
    for (const name of await readdir(parent)) taken.add((await lstat(path.join(parent, name))).uid);
    for (let uid = first; uid <= last; uid++) if (!taken.has(uid)) return uid;
    throw new Error(`This engine has room for the browsers of ${last - first + 1} accounts, and every place is taken.`);
  }

  async function passable(dir: string): Promise<void> {
    for (let d = dir; ; d = path.dirname(d)) {
      const s = await stat(d);
      if (s.uid !== engine) return;
      if (!(s.mode & 0o001)) await chmod(d, (s.mode & 0o7777) | 0o001);
      if (path.dirname(d) === d) return;
    }
  }

  async function claim(dir: string): Promise<AccountUser> {
    const parent = path.dirname(dir);
    await mkdir(parent, { recursive: true });
    for (const d of [path.dirname(parent), parent]) if ((await stat(d)).uid === engine) await chmod(d, 0o711);
    await passable(parent);
    await mkdir(dir, { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
    let s = await lstat(dir);
    if (!s.isDirectory()) throw new Error(`This profile's place is not a folder: ${dir}`);
    if (s.uid === engine) {
      if ((await readdir(dir)).length) throw new Error(`This profile's folder belongs to the engine's own user, not to an account user: ${dir}`);
      await run(ACCOUNT_HELPER, ["own", dir, String(await free(parent))]);
      s = await lstat(dir);
    }
    if (s.uid < first || s.uid > last) throw new Error(`This profile's folder belongs to a user that is not an account user (${s.uid}): ${dir}`);
    return accountUser(s.uid, dir);
  }

  async function release(dir: string): Promise<void> {
    const s = await lstat(dir).catch(() => undefined);
    if (!s) return;
    if (s.isDirectory() && s.uid >= first && s.uid <= last) {
      await run(ACCOUNT_HELPER, ["run", String(s.uid), process.execPath, "-e", EMPTY, dir]);
    }
    await rm(dir, { recursive: true, force: true });
  }

  const inTurn = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.catch(() => {}).then(fn);
    queue = next;
    return next;
  };
  return { claim: (dir) => inTurn(() => claim(dir)), release: (dir) => inTurn(() => release(dir)) };
}

let users: AccountUsers | undefined;

export function accountUsers(): AccountUsers {
  users ??= existsSync(ACCOUNT_USERS_FILE) ? separateUsers() : oneUserForTests();
  return users;
}

export async function readNoFollow(file: string): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}
