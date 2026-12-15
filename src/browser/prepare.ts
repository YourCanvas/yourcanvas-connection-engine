import { mkdir, readFile, readlink, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import path from "node:path";

function parsed(text: string): Record<string, any> {
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

// Chromium's lock names the host and process that hold the profile. Ours go only when that process is gone, or the
// lock is from another computer, which Chromium would refuse; a live one stays, so a second browser does not start.
async function staleLock(dir: string): Promise<boolean> {
  const to = await readlink(path.join(dir, "SingletonLock")).catch(() => undefined);
  const at = to?.lastIndexOf("-") ?? -1;
  if (to === undefined || at < 0 || to.slice(0, at) !== hostname()) return true;
  try {
    process.kill(Number(to.slice(at + 1)), 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

const acceptLanguages = (language: string) => [language, language.split("-")[0]!].filter((l, i, all) => all.indexOf(l) === i).join(",");

// Chromium reads these only from the profile and rewrites the file on exit. Session restore keeps a sign-in that is
// only a session cookie, and the saved tabs go, so a launch loads no page a run then closes; WebRTC goes only through
// the proxy, or it sends UDP past the filter; a crash mark read as a normal close, or Chromium asks to restore pages at
// every launch.
export async function prepareProfile(dir: string, options: { language: string }): Promise<void> {
  const file = path.join(dir, "Default", "Preferences");
  await mkdir(path.dirname(file), { recursive: true });
  const prefs = parsed(await readFile(file, "utf8").catch(() => "{}"));
  prefs.session = { ...prefs.session, restore_on_startup: 1 };
  prefs.webrtc = { ...prefs.webrtc, ip_handling_policy: "disable_non_proxied_udp", multiple_routes_enabled: false, nonproxied_udp_enabled: false };
  prefs.signin = { ...prefs.signin, allowed: false };
  prefs.credentials_enable_service = false;
  prefs.profile = { ...prefs.profile, password_manager_enabled: false };
  if (prefs.profile.exit_type === "Crashed") prefs.profile.exit_type = "Normal";
  prefs.search = { ...prefs.search, suggest_enabled: false };
  prefs.intl = { ...prefs.intl, accept_languages: acceptLanguages(options.language) };
  await writeFile(`${file}.yc-new`, JSON.stringify(prefs));
  await rename(`${file}.yc-new`, file);
  if (await staleLock(dir)) await Promise.all(["SingletonLock", "SingletonSocket", "SingletonCookie"].map((lock) => rm(path.join(dir, lock), { force: true })));
  await rm(path.join(dir, "Default", "Sessions"), { recursive: true, force: true });
}

if (import.meta.main) {
  const [dir, language] = process.argv.slice(2);
  if (!dir || !language) {
    process.stderr.write("Give the profile's folder and its language: node src/browser/prepare.ts <folder> <language>\n");
    process.exit(2);
  }
  await prepareProfile(dir, { language });
}
