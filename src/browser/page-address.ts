// The plain sign-in browser has no debugging port, so Chromium's session files (Default/Sessions/, written about 2.5
// seconds after a page moves) are read instead: Apps_<time> for the sign-in's own window (it opens with --app),
// Session_<time> for a window a site opens as a new tab. A site's pop-up is in neither. The files are the account
// user's own (mode 0600), so the watcher runs as that user.
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import type { AccountUser } from "./users.ts";

export interface PageAddress {
  host: string;
  https: boolean;
}

const WATCHER = import.meta.filename;
const EVERY_MS = 500;
/** Chromium's session commands (components/sessions/core/session_service_commands.cc). */
const UPDATE_TAB_NAVIGATION = 6;
const SET_SELECTED_NAVIGATION_INDEX = 7;
const TAB_CLOSED = 16;
const SET_LAST_ACTIVE_TIME = 21;
/** A file's name holds its start in microseconds since 1601; this many ms lie between 1601 and 1970. */
const EPOCH_1601_MS = 11_644_473_600_000;

export function currentPage(bytes: Buffer): PageAddress | undefined {
  if (bytes.length < 8 || bytes.toString("latin1", 0, 4) !== "SNSS") return undefined;
  const urls = new Map<string, string>();
  const selected = new Map<number, number>();
  let active: number | undefined;
  let lastNavigated: number | undefined;
  for (let at = 8; at + 3 <= bytes.length;) {
    const size = bytes.readUInt16LE(at);
    if (size < 1 || at + 2 + size > bytes.length) break;
    const id = bytes[at + 2];
    const p = bytes.subarray(at + 3, at + 2 + size);
    at += 2 + size;
    if (id === UPDATE_TAB_NAVIGATION && p.length >= 16) {
      // A pickle: its payload's size, the tab, the entry's index, then the address as a length and its bytes.
      const [tab, index, length] = [p.readInt32LE(4), p.readInt32LE(8), p.readInt32LE(12)];
      if (length < 0 || 16 + length > p.length) continue;
      urls.set(`${tab}:${index}`, p.toString("latin1", 16, 16 + length));
      lastNavigated = tab;
    } else if (id === SET_SELECTED_NAVIGATION_INDEX && p.length >= 8) {
      selected.set(p.readInt32LE(0), p.readInt32LE(4));
    } else if (id === SET_LAST_ACTIVE_TIME && p.length >= 4) {
      // -1 names no tab: Chromium writes it after a pop-up's window closed.
      const tab = p.readInt32LE(0);
      if (tab >= 0) active = tab;
    } else if (id === TAB_CLOSED && p.length >= 4) {
      const tab = p.readInt32LE(0);
      if (active === tab) active = undefined;
      if (lastNavigated === tab) lastNavigated = undefined;
    }
  }
  const tab = active ?? lastNavigated;
  if (tab === undefined) return undefined;
  const url = urls.get(`${tab}:${selected.get(tab) ?? 0}`) ?? [...urls].filter(([k]) => k.startsWith(`${tab}:`)).at(-1)?.[1];
  return url === undefined ? undefined : addressOf(url);
}

export function addressOf(url: string): PageAddress | undefined {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return undefined;
    return { host: u.host, https: u.protocol === "https:" };
  } catch {
    return undefined;
  }
}

const HOST = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*\.?|\[[0-9a-f:.]+\])(?::\d{1,5})?$/;

export function readLine(line: string): PageAddress | null | undefined {
  try {
    const v = JSON.parse(line);
    if (v === null) return null;
    if (typeof v?.host === "string" && v.host.length <= 260 && HOST.test(v.host) && typeof v.https === "boolean") {
      return { host: v.host, https: v.https };
    }
  } catch {}
  return undefined;
}

export function watchPage(user: AccountUser, dir: string, since: number, onPage: (page: PageAddress | null) => void): () => void {
  const c = user.command(process.execPath, [WATCHER, dir, String(since)]);
  const child = spawn(c.file, c.args, { env: { ...process.env, ...user.env }, stdio: ["ignore", "pipe", "ignore"] });
  child.on("error", () => {});
  createInterface({ input: child.stdout! }).on("line", (line) => {
    const page = readLine(line);
    if (page !== undefined) onPage(page);
  });
  return () => void child.kill("SIGTERM");
}

export function sessionFiles(dir: string, since: number): string[] {
  const folder = path.join(dir, "Default", "Sessions");
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  const started = (name: string) => Number(/^(?:Session|Apps)_(\d+)$/.exec(name)?.[1] ?? NaN) / 1000 - EPOCH_1601_MS;
  const written = (file: string) => {
    try {
      return statSync(file).mtimeMs;
    } catch {
      return 0;
    }
  };
  return names.filter((n) => started(n) >= since - 2000).map((n) => path.join(folder, n))
    .map((file) => [file, written(file)] as const).sort((a, b) => b[1] - a[1]).map(([file]) => file);
}

export function pageIn(files: readonly string[]): PageAddress | undefined {
  for (const file of files) {
    try {
      const page = currentPage(readFileSync(file));
      if (page) return page;
    } catch {}
  }
  return undefined;
}

if (import.meta.main) {
  const [dir, since] = process.argv.slice(2);
  if (!dir || !since) {
    process.stderr.write("Give the profile's folder and the launch's time: node src/browser/page-address.ts <folder> <ms>\n");
    process.exit(2);
  }
  let said: string | undefined;
  const parent = process.ppid;
  process.stdout.on("error", () => process.exit(0));
  setInterval(() => {
    if (process.ppid !== parent) process.exit(0);
    const line = JSON.stringify(pageIn(sessionFiles(dir, Number(since))) ?? null);
    if (line !== said) process.stdout.write(`${(said = line)}\n`);
  }, EVERY_MS);
}
