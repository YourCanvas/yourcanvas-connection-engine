import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { prepareProfile } from "../src/browser/prepare.ts";
import { testHome } from "./support/home.ts";

test("a new profile gets its preferences before the first launch", async (t) => {
  const dir = path.join(testHome(t).home, "profiles", "a-1");
  await prepareProfile(dir, { language: "nl-NL" });
  const prefs = JSON.parse(readFileSync(path.join(dir, "Default", "Preferences"), "utf8"));
  assert.equal(prefs.session.restore_on_startup, 1, "session cookies survive a restart only with session restore");
  assert.deepEqual(prefs.webrtc, { ip_handling_policy: "disable_non_proxied_udp", multiple_routes_enabled: false, nonproxied_udp_enabled: false });
  assert.equal(prefs.signin.allowed, false, "the browser's own Google sign-in is off");
  assert.equal(prefs.credentials_enable_service, false);
  assert.equal(prefs.profile.password_manager_enabled, false);
  assert.equal(prefs.search.suggest_enabled, false, "nothing typed into the address bar goes out as a suggestion");
  assert.equal(prefs.intl.accept_languages, "nl-NL,nl");
});

test("what the browser wrote itself stays, and stale locks go", async (t) => {
  const dir = path.join(testHome(t).home, "profiles", "a-1");
  mkdirSync(path.join(dir, "Default"), { recursive: true });
  writeFileSync(path.join(dir, "Default", "Preferences"), JSON.stringify({
    session: { restore_on_startup: 5, startup_urls: ["https://x.test"] },
    webrtc: { ip_handling_policy: "default", other: 1 },
    browser: { window_placement: { left: 0 } },
  }));
  symlinkSync("some-host-123", path.join(dir, "SingletonLock"));
  writeFileSync(path.join(dir, "SingletonCookie"), "");
  symlinkSync("/tmp/gone/SingletonSocket", path.join(dir, "SingletonSocket"));
  await prepareProfile(dir, { language: "en-GB" });
  const prefs = JSON.parse(readFileSync(path.join(dir, "Default", "Preferences"), "utf8"));
  assert.deepEqual(prefs.session, { restore_on_startup: 1, startup_urls: ["https://x.test"] });
  assert.equal(prefs.webrtc.ip_handling_policy, "disable_non_proxied_udp");
  assert.equal(prefs.webrtc.other, 1);
  assert.deepEqual(prefs.browser, { window_placement: { left: 0 } });
  assert.equal(prefs.intl.accept_languages, "en-GB,en");
  for (const lock of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) assert.equal(lstatSync(path.join(dir, lock), { throwIfNoEntry: false }), undefined, lock);
});

test("a lock whose browser still runs stays, so a second browser on the profile does not start; one whose browser is gone goes", async (t) => {
  const { home } = testHome(t);
  const locked = (name: string, holder: string) => {
    const dir = path.join(home, "profiles", name);
    mkdirSync(dir, { recursive: true });
    symlinkSync(holder, path.join(dir, "SingletonLock"));
    writeFileSync(path.join(dir, "SingletonCookie"), "");
    return dir;
  };
  const live = locked("live", `${hostname()}-${process.pid}`);
  await prepareProfile(live, { language: "nl-NL" });
  assert.equal(lstatSync(path.join(live, "SingletonLock")).isSymbolicLink(), true, "a live browser's lock stays");
  assert.equal(lstatSync(path.join(live, "SingletonCookie")).isFile(), true);
  const gone = locked("gone", `${hostname()}-2147483646`);
  await prepareProfile(gone, { language: "nl-NL" });
  assert.equal(lstatSync(path.join(gone, "SingletonLock"), { throwIfNoEntry: false }), undefined, "a gone browser's lock goes");
});

test("Preferences a power cut left half written count as empty: the profile still opens, and the file is written whole", async (t) => {
  const dir = path.join(testHome(t).home, "profiles", "a-1");
  mkdirSync(path.join(dir, "Default"), { recursive: true });
  writeFileSync(path.join(dir, "Default", "Preferences"), '{"session":{"restore_on_star');
  await prepareProfile(dir, { language: "nl-NL" });
  assert.equal(preferences(dir).session.restore_on_startup, 1);
  assert.deepEqual(readdirSync(path.join(dir, "Default")), ["Preferences"], "no file is left beside it");
});

const preferences = (dir: string) => JSON.parse(readFileSync(path.join(dir, "Default", "Preferences"), "utf8"));

test("a profile marked as crashed opens as one that closed normally, so the browser asks nothing about restoring pages", async (t) => {
  const dir = path.join(testHome(t).home, "profiles", "a-1");
  mkdirSync(path.join(dir, "Default"), { recursive: true });
  writeFileSync(path.join(dir, "Default", "Preferences"), JSON.stringify({ profile: { exit_type: "Crashed", name: "Person 1", content_settings: { x: 1 } } }));
  await prepareProfile(dir, { language: "nl-NL" });
  assert.deepEqual(preferences(dir).profile, { exit_type: "Normal", name: "Person 1", content_settings: { x: 1 }, password_manager_enabled: false });
});

test("a profile without the crash mark keeps the exit its browser wrote, and a new profile gets none", async (t) => {
  const { home } = testHome(t);
  for (const exit of ["Normal", "SessionEnded"]) {
    const dir = path.join(home, "profiles", exit);
    mkdirSync(path.join(dir, "Default"), { recursive: true });
    writeFileSync(path.join(dir, "Default", "Preferences"), JSON.stringify({ profile: { exit_type: exit } }));
    await prepareProfile(dir, { language: "nl-NL" });
    assert.equal(preferences(dir).profile.exit_type, exit);
  }
  const fresh = path.join(home, "profiles", "new");
  await prepareProfile(fresh, { language: "nl-NL" });
  assert.equal("exit_type" in preferences(fresh).profile, false);
});
