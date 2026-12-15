import assert from "node:assert/strict";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import type { Account } from "../src/accounts.ts";
import type { Profile, ProfileOptions } from "../src/browser/profile.ts";
import { loadPackage } from "@yourcanvas/protocol/format";
import { withBrowser } from "../src/packages.ts";
import { maxOpenProfiles, Profiles, type ProfilesOptions } from "../src/runner/profiles.ts";
import { openStore } from "../src/store.ts";
import { testHome } from "./support/home.ts";

const pkg = withBrowser(loadPackage(path.join(import.meta.dirname, "../fixtures/catalogue/webmail")));
const account = (id: string): Account => ({ id, source: "webmail", name: `${id}@webmail.test`, settings: { server: "http://192.0.2.1:8080" }, addedAt: "" });
const GiB = 1024 ** 3;

function profilesFor(t: TestContext, options: Partial<ProfilesOptions>, closeMs = 5) {
  const { home } = testHome(t);
  const db = openStore(home);
  const open = new Set<string>();
  const log: string[] = [];
  const peak = { open: 0 };
  const openProfile = async (o: ProfileOptions): Promise<Profile> => {
    const id = path.basename(o.dir);
    open.add(id);
    peak.open = Math.max(peak.open, open.size);
    log.push(`open ${id}`);
    return {
      display: { socket: `${id}.sock` },
      async close() {
        await sleep(closeMs);
        open.delete(id);
        log.push(`close ${id}`);
      },
    } as unknown as Profile;
  };
  const profiles = new Profiles({ home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam", openProfile, ...options });
  t.after(async () => (await profiles.close(), db.close()));
  return { profiles, open, log, peak };
}

const use = (profiles: Profiles, id: string, ms = 0) => profiles.task(account(id), pkg, async (held) => (await held.profile(), await sleep(ms)));

test("a profile left unused closes, with its display; the next task opens it again as a first use does", async (t) => {
  const { profiles, open, log } = profilesFor(t, { idleMs: 100 });
  await use(profiles, "anna");
  assert.deepEqual([...open], ["anna"]);
  assert.equal(profiles.socketOf("anna"), "anna.sock");
  await sleep(50);
  await use(profiles, "anna");
  await sleep(70);
  assert.deepEqual([...open], ["anna"], "a task in between starts the wait again");
  await sleep(150);
  assert.deepEqual([...open], []);
  assert.equal(profiles.socketOf("anna"), undefined);
  await use(profiles, "anna");
  assert.deepEqual(log, ["open anna", "close anna", "open anna"]);
});

test("a profile a task holds is never closed for being idle", async (t) => {
  const { profiles, open } = profilesFor(t, { idleMs: 50 });
  await use(profiles, "anna", 200);
  assert.deepEqual([...open], ["anna"]);
});

test("at most so many profiles are open: the least recently used goes first", async (t) => {
  const { profiles, open, log } = profilesFor(t, { maxOpen: 2 });
  t.mock.method(Date, "now", () => 1_000);
  await use(profiles, "anna");
  await use(profiles, "bram");
  await use(profiles, "anna");
  await use(profiles, "cees");
  assert.deepEqual([...open].sort(), ["anna", "cees"], "bram was used longest ago");
  assert.deepEqual(log, ["open anna", "open bram", "close bram", "open cees"]);
});

test("a profile opens only once the one closing for it has closed, however quickly tasks follow", async (t) => {
  const { profiles, peak } = profilesFor(t, { maxOpen: 2 }, 100);
  for (let i = 0; i < 10; i++) await use(profiles, `account-${i}`);
  await Promise.all(Array.from({ length: 6 }, (_, i) => use(profiles, `other-${i}`, 20)));
  assert.equal(peak.open, 2);
});

test("while every open profile is held, the next waits for one to be free; a held one is never closed", async (t) => {
  const { profiles, open, log } = profilesFor(t, { maxOpen: 2 });
  const anna = use(profiles, "anna", 150);
  const bram = use(profiles, "bram", 300);
  await sleep(20);
  const cees = use(profiles, "cees");
  await sleep(80);
  assert.deepEqual([...open].sort(), ["anna", "bram"], "cees waits");
  await Promise.all([anna, cees]);
  assert.deepEqual([...open].sort(), ["bram", "cees"]);
  assert.deepEqual(log, ["open anna", "open bram", "close anna", "open cees"]);
  await bram;
});

test("a task asked for a profile that is being closed waits for the close, then opens it again", async (t) => {
  const { profiles, log } = profilesFor(t, { idleMs: 30 }, 200);
  await use(profiles, "anna");
  await sleep(80);
  assert.deepEqual(log, ["open anna"], "still closing");
  await use(profiles, "anna");
  assert.deepEqual(log, ["open anna", "close anna", "open anna"]);
});

test("how many profiles stay open follows the machine's memory: two on a small machine, more on a larger one", () => {
  assert.equal(maxOpenProfiles(1 * GiB), 2);
  assert.equal(maxOpenProfiles(2 * GiB), 2);
  assert.ok(maxOpenProfiles(4 * GiB) >= 3 && maxOpenProfiles(4 * GiB) <= 6, String(maxOpenProfiles(4 * GiB)));
  assert.ok(maxOpenProfiles(16 * GiB) > maxOpenProfiles(4 * GiB));
});

test("once the engine stops opening profiles, a task waiting for room fails at once, while the held one goes on", async (t) => {
  const { profiles, open } = profilesFor(t, { maxOpen: 1 });
  const anna = use(profiles, "anna", 300);
  await sleep(20);
  const bram = use(profiles, "bram");
  await sleep(20);
  const asked = Date.now();
  profiles.stopOpening();
  await assert.rejects(bram, /stopping/);
  assert.ok(Date.now() - asked < 100, "not after anna's task");
  assert.deepEqual([...open], ["anna"]);
  await anna;
});

test("after a person's task the profile stays open longer than after a refresh", async (t) => {
  const launched: string[] = [];
  const { home } = testHome(t);
  const db = openStore(home);
  const open = new Set<string>();
  const openProfile = async (o: ProfileOptions): Promise<Profile> => {
    const id = path.basename(o.dir);
    open.add(id);
    return {
      display: { socket: `${id}.sock` },
      launchAutomated: async () => (launched.push(id), { context: { once() {} }, close: async () => {} }),
      close: async () => void open.delete(id),
    } as unknown as Profile;
  };
  const profiles = new Profiles({ home, db, enginePorts: [], language: "nl-NL", timeZone: "Europe/Amsterdam", openProfile, idleMs: 50, personIdleMs: 300 });
  t.after(async () => (await profiles.close(), db.close()));
  await use(profiles, "anna");
  await sleep(120);
  assert.deepEqual([...open], [], "a refresh's profile closes after the idle time");
  await profiles.task(account("anna"), pkg, async (held) => void (await held.automated()), { person: true });
  assert.deepEqual([[...open], launched], [["anna"], ["anna"]], "a person's task opened the profile and its browser");
  await sleep(120);
  assert.deepEqual([...open], ["anna"], "still open after the idle time");
  await profiles.task(account("anna"), pkg, async (held) => void (await held.automated()), { person: true });
  assert.equal(launched.length, 1, "the person's read found the browser open");
  await sleep(200);
  assert.deepEqual([...open], ["anna"], "each person's task starts the longer time again");
  await sleep(200);
  assert.deepEqual([...open], [], "then it closes");
});
