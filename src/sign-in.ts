import type { Coded } from "@yourcanvas/protocol/codes";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { Page, Response } from "playwright-core";
import { addSignedIn, getAccount, isPersonNamed, refreshAccountName, sourceAndSettings, type Account } from "./accounts.ts";
import { listedRequest } from "./browser/requests.ts";
import { jsonName } from "@yourcanvas/protocol/format/conversions";
import { clickPaths } from "@yourcanvas/protocol/format/rules";
import { onList } from "@yourcanvas/protocol/format/origins";
import type { PageAddress } from "./browser/page-address.ts";
import type { PlainBrowser, Profile } from "./browser/profile.ts";
import { Refusal } from "./errors.ts";
import { type LoadedPackage } from "@yourcanvas/protocol/format";
import { withBrowser } from "./packages.ts";
import { findAccountPackage } from "./operations.ts";
import type { EventHub } from "./protocol/events.ts";
import type { HeldProfile, Profiles } from "./runner/profiles.ts";
import { accountText, holdsName, inIsolatedWorld, plainName, read, runCheck } from "./reader/reader.ts";
import { noteSession } from "./sessions.ts";
import { addLog, type Store } from "./store.ts";
import type { Field, Logins } from "./logins.ts";
import type { Source } from "@yourcanvas/protocol/format/types";

type SignInState = "open" | "checking" | "signed in" | "refused" | "failed" | "cancelled";

type TimedOutCheck = "other account" | "robot check" | "not signed in" | "page unclear" | "check failed";

export interface SignIn {
  id: string;
  source: string;
  account?: string;
  state: SignInState;
  reason?: Coded;
  page?: PageAddress;
  fill?: { username: boolean; password: boolean };
  startedAt: string;
  endedAt?: string;
}

interface SignInsOptions {
  db: Store;
  events: EventHub;
  profiles: Profiles;
  packages: LoadedPackage[];
  logins?: Logins;
  log(line: string): void;
  now?: () => number;
  ended?(id: string): void;
}

const TIMEOUT_MS = 15 * 60_000;
const CHECK_MS = 30_000;
/** A site may show an in-between signed-out page first. */
const SIGNED_OUT_MS = 5_000;
const NAME_MS = 5_000;
const STEP_MS = 3_000;
const STATUS_MS = 10_000;
const MAX_NAME_BODY = 1024 * 1024;
/** The session file tells a move ~2.5 s late: a page that only just came is not trusted with a password yet. */
const STEADY_MS = 3_000;
const MAX_PASTE = 1000;

interface Running {
  signIn: SignIn;
  account: Account;
  adds: boolean;
  device: string;
  released: Promise<void>;
  held: HeldProfile;
  profile: Profile;
  plain: PlainBrowser;
  timer: NodeJS.Timeout;
  typing: Promise<void>;
  pageSince: { at: number };
  ended?: Promise<SignIn>;
}

export class SignIns {
  #options: SignInsOptions;
  #all = new Map<string, SignIn>();
  #running = new Map<string, Running>();
  #busy = new Set<string>();
  #starting = new Set<Promise<unknown>>();
  #releasing = new Set<Promise<unknown>>();
  #stopping = false;

  #now: () => number;

  constructor(options: SignInsOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  async start(device: string, accountId: string): Promise<SignIn> {
    const { db, packages } = this.#options;
    const { account, pkg } = findAccountPackage(db, packages, accountId);
    if (this.#busy.has(account.id)) throw new Refusal(409, "A sign-in for this account is going on already.", { code: "sign-in under way" });
    return this.#begin(device, account, pkg, false);
  }

  async add(device: string, request: { source: unknown; settings?: unknown }): Promise<SignIn> {
    const { pkg, settings } = sourceAndSettings(this.#options.packages, request);
    return this.#begin(device, { id: randomUUID(), source: pkg.source.id, name: "", settings, addedAt: "" }, pkg, true);
  }

  async #begin(device: string, account: Account, pkg: LoadedPackage, adds: boolean): Promise<SignIn> {
    const { db, profiles, packages } = this.#options;
    withBrowser(pkg);
    if (this.#stopping) throw new Refusal(503, "The engine is stopping.", { code: "engine stopping" });
    this.#busy.add(account.id);
    let release = () => {};
    const released = new Promise<void>((r) => (release = r));
    const started = new Promise<SignIn>((answer, refuse) => {
      const task = profiles.task(account, pkg, async (held) => {
        if (this.#stopping) throw new Refusal(503, "The engine is stopping.", { code: "engine stopping" });
        // The plain launch needs the profile to itself: a run's browser goes first.
        await held.closeBrowser();
        const profile = await held.profile();
        const fill = adds ? { username: false, password: false } : await this.#fillable(account.id);
        const signIn: SignIn = { id: randomUUID(), source: account.source, ...(adds ? {} : { account: account.id }), state: "open", startedAt: "" };
        const stillThere = () => (adds ? this.#sourceOf(account) : findAccountPackage(db, packages, account.id));
        stillThere();
        const pageSince = { at: this.#now() };
        const plain = await profile.launchPlain(held.source.login.url, (page) => {
          if (page?.host !== signIn.page?.host || page?.https !== signIn.page?.https) pageSince.at = this.#now();
          if (page) signIn.page = page;
          else delete signIn.page;
          if (this.#running.has(signIn.id)) this.#changed(signIn);
        });
        try {
          stillThere();
        } catch (error) {
          await plain.close();
          throw error;
        }
        signIn.startedAt = new Date().toISOString();
        signIn.fill = fill;
        const running: Running = {
          signIn, account, adds, device, released, held, profile, plain, typing: Promise.resolve(), pageSince,
          timer: setTimeout(() => void this.#check(running, "timeout"), TIMEOUT_MS).unref(),
        };
        this.#all.set(signIn.id, signIn);
        this.#running.set(signIn.id, running);
        const closed = plain.exited.then(() => this.#check(running, "closed"));
        addLog(db, device, "sign-in started", { ...about(running), signIn: signIn.id });
        this.#changed(signIn);
        answer({ ...signIn });
        await closed;
      }, { adds });
      task.catch(refuse).finally(() => this.#busy.delete(account.id));
      const releasing = task.catch(() => {}).then(async () => {
        if (adds && !getAccount(db, account.id)) await profiles.remove(account.id, new Refusal(410, "This sign-in ended without an account.", { code: "account removed" }));
      }).catch((error: Error) => this.#options.log(`The profile of a sign-in that added no account was not removed: ${error.message}`)).finally(release);
      this.#releasing.add(releasing);
      void releasing.finally(() => this.#releasing.delete(releasing));
    });
    this.#starting.add(started);
    void started.catch(() => {}).finally(() => this.#starting.delete(started));
    return started;
  }

  #sourceOf(account: Account): LoadedPackage {
    const pkg = this.#options.packages.find((p) => p.source.id === account.source);
    if (!pkg) throw new Refusal(409, "This source was removed or withdrawn while you signed in.", { code: "source removed" });
    return pkg;
  }

  viewOf(id: string): { profile: string; about: Record<string, string> } {
    const running = this.#open(id);
    return { profile: running.account.id, about: { ...about(running), signIn: id } };
  }

  get(id: string): SignIn {
    const signIn = this.#all.get(id);
    if (!signIn) throw new Refusal(404, "There is no sign-in with this id.");
    return { ...signIn };
  }

  async fill(device: string, id: string, field: unknown, account: unknown): Promise<SignIn> {
    if (field !== "username" && field !== "password") throw new Refusal(400, 'Say which to fill in: "username" or "password".');
    if (typeof account !== "string" || !account) throw new Refusal(400, "Say for which account to fill in: its id.");
    const running = this.#open(id);
    if (running.adds || running.account.id !== account) throw new Refusal(409, "This sign-in is for another account.");
    const { db, logins } = this.#options;
    if (!logins) throw new Refusal(409, "This engine has no saved logins.", { code: "no saved logins" });
    const saved = await logins.saved(account);
    if (!saved?.[field]) throw new Refusal(404, `No ${field} is saved for this account.`, { code: "no login saved", field });
    if (field === "password") {
      const claimed = db.prepare(`insert into password_fills (account, at, saved) values (?, ?, ?)
        on conflict (account) do update set at = excluded.at, saved = excluded.saved where password_fills.saved is not excluded.saved`)
        .run(account, new Date().toISOString(), saved.savedAt);
      if (claimed.changes !== 1) {
        throw new Refusal(409, "The saved password was filled in once already since this account was last signed in. Type it yourself this time.", { code: "saved password used" });
      }
    }
    let typing = false;
    try {
      const value = await logins.take(account, field as Field);
      this.#open(id);
      await this.#type(running, value, () => {
        this.#onSignInPage(running, field === "password");
        typing = true;
      });
    } catch (error) {
      if (field === "password" && !typing) db.prepare("delete from password_fills where account = ? and saved = ?").run(account, saved.savedAt);
      throw error;
    }
    addLog(db, device, "login filled in", { account, signIn: id, field });
    if (field === "password" && running.signIn.state === "open") {
      running.signIn.fill = await this.#fillable(account);
      this.#changed(running.signIn);
    }
    return this.get(id);
  }

  async paste(device: string, id: string, text: unknown): Promise<SignIn> {
    const line = typeof text === "string" ? text.replace(/\r?\n$/, "") : "";
    if (!line || line.length > MAX_PASTE || /[\p{Cc}\u2028\u2029]/u.test(line)) {
      throw new Refusal(400, `Paste one line of text, at most ${MAX_PASTE} characters.`, { code: "paste too long", max: MAX_PASTE });
    }
    const running = this.#open(id);
    await this.#type(running, line);
    addLog(this.#options.db, device, "text pasted", { ...about(running), signIn: id });
    return this.get(id);
  }

  async #type(running: Running, text: string, before = () => {}): Promise<void> {
    const typing = running.typing.then(() => (before(), running.profile.display.type(text)));
    running.typing = typing.catch(() => {});
    await typing;
  }

  async done(device: string, id: string): Promise<SignIn> {
    const running = this.#running.get(id);
    if (!running) throw new Refusal(409, `This sign-in has ended (${this.get(id).state}).`, { code: "sign-in ended", state: this.get(id).state });
    addLog(this.#options.db, device, "sign-in done pressed", { ...about(running), signIn: id });
    const ended = await this.#check(running, "done");
    await running.released;
    return ended;
  }

  async cancel(device: string, id: string): Promise<SignIn> {
    const running = this.#open(id);
    running.ended ??= this.#end(running, "cancelled", { code: "sign-in cancelled" }, async () => {
      await running.plain.close();
    });
    addLog(this.#options.db, device, "sign-in cancelled", { ...about(running), signIn: id });
    const ended = await running.ended;
    await running.released;
    return ended;
  }

  async endFor(account: string, why: Coded = { code: "account removed" }): Promise<void> {
    await Promise.all([...this.#running.values()].filter((r) => !r.adds && r.account.id === account).map((r) =>
      (r.ended ??= this.#end(r, "cancelled", why, () => r.plain.close()))));
  }

  async endAdding(source: string, why: Coded): Promise<void> {
    const adding = [...this.#running.values()].filter((r) => r.adds && r.account.source === source);
    await Promise.all(adding.map((r) => (r.ended ??= this.#end(r, "cancelled", why, () => r.plain.close()))));
    await Promise.all(adding.map((r) => r.released));
  }

  async close(): Promise<void> {
    this.#stopping = true;
    await Promise.allSettled(this.#starting);
    await Promise.all([...this.#running.values()].map((r) =>
      (r.ended ??= this.#end(r, "cancelled", { code: "engine stopped" }, () => r.plain.close()))));
    await Promise.allSettled(this.#releasing);
  }

  #onSignInPage(running: Running, steady: boolean): void {
    const { page } = running.signIn;
    const { source } = running.held;
    const login = URL.parse(source.login.url)?.origin;
    const signInOrigins = [...(login ? [login] : []), ...(source.loginOrigins ?? [])];
    if (!page || !onList(signInOrigins, `${page.https ? "https" : "http"}://${page.host}`)) {
      throw new Refusal(409, "The saved login goes only into the site's own sign-in page, and the sign-in browser is not on it (or the engine does not know its page yet, a few seconds after it moved). Go to the site's sign-in page and try again.", { code: "saved login wrong page" });
    }
    if (steady && this.#now() - running.pageSince.at < STEADY_MS) {
      throw new Refusal(409, "The sign-in page changed a moment ago. Wait a few seconds and try again.", { code: "saved login wrong page" });
    }
  }

  async #fillable(account: string): Promise<{ username: boolean; password: boolean }> {
    const saved = await this.#options.logins?.saved(account).catch(() => undefined);
    const filled = this.#options.db.prepare("select saved from password_fills where account = ?").get(account) as { saved: string | null } | undefined;
    return { username: !!saved?.username, password: !!saved?.password && filled?.saved !== saved.savedAt };
  }

  #open(id: string): Running {
    const running = this.#running.get(id);
    if (!running || running.signIn.state !== "open") throw new Refusal(409, `This sign-in is not open (${this.get(id).state}).`, { code: "sign-in ended", state: this.get(id).state });
    return running;
  }

  #changed(signIn: SignIn): void {
    this.#options.events.emit("sign-in state", { ...signIn });
  }

  #check(running: Running, why: "done" | "closed" | "timeout"): Promise<SignIn> {
    running.ended ??= this.#end(running, "checking", undefined, async () => {
      await running.plain.close();
      const outcome = await this.#accountCheck(running);
      if (outcome.state === "failed" && why === "timeout" && outcome.reason) outcome.reason = { code: "sign-in timed out", check: outcome.reason.code as TimedOutCheck };
      return outcome;
    });
    return running.ended;
  }

  async #end(
    running: Running,
    state: SignInState,
    reason: Coded | undefined,
    work: () => Promise<void | { state: SignInState; reason?: Coded }>,
  ): Promise<SignIn> {
    const { signIn, account } = running;
    const { db } = this.#options;
    clearTimeout(running.timer);
    signIn.state = state;
    delete signIn.fill;
    if (reason) signIn.reason = reason;
    this.#changed(signIn);
    let final: { state: SignInState; reason?: Coded } = { state, reason };
    try {
      await running.typing;
      final = (await work()) ?? final;
    } catch (error) {
      this.#options.log(`sign-in ${signIn.id}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      final = { state: "failed", reason: { code: "check failed" } };
    } finally {
      this.#running.delete(signIn.id);
    }
    signIn.state = final.state === "checking" ? "failed" : final.state;
    if (final.reason) signIn.reason = final.reason;
    else delete signIn.reason;
    signIn.endedAt = new Date().toISOString();
    addLog(db, "engine", "sign-in ended", { ...about(running), signIn: signIn.id, outcome: signIn.state });
    if (signIn.state === "signed in") {
      db.prepare("delete from password_fills where account = ?").run(account.id);
      noteSession(db, this.#options.events, account.id, "signed-in", "sign-in");
    }
    this.#changed(signIn);
    this.#options.ended?.(signIn.id);
    return { ...signIn };
  }

  async #accountCheck(running: Running): Promise<{ state: SignInState; reason?: Coded }> {
    const { source } = running.held;
    const sockets = source.sockets?.length ? await running.held.profile() : undefined;
    sockets?.allowRunSockets(true);
    try {
      return await this.#checkOn(running, sockets ? 2 * CHECK_MS : CHECK_MS);
    } finally {
      sockets?.allowRunSockets(false);
    }
  }

  async #checkOn(running: Running, waitMs: number): Promise<{ state: SignInState; reason?: Coded }> {
    const { account, held, adds } = running;
    const { source } = held;
    const { db } = this.#options;
    const where = { locale: held.language, timeZone: held.timeZone };
    const browser = await held.automated();
    const page = await browser.context.newPage();
    await Promise.all(browser.context.pages().filter((p) => p !== page).map((p) => p.close().catch(() => {})));
    await freshOnly(page);
    const heard = listen(page, source);
    await page.goto(source.login.url, { timeout: CHECK_MS, waitUntil: "commit" }).catch(() => {});
    const personNamed = !adds && isPersonNamed(db, account.id);
    const found = await checkAccount(page, source, undefined, where, waitMs, { heard: heard.name, status: true });
    heard.stop();
    if (found.state !== "account") return verdict(found.state, account.name);
    if (adds) return this.#addAccount(running, found.name);
    if (!personNamed && found.name) {
      const refreshed = refreshAccountName(db, account.id, found.name);
      if (!refreshed.ok) return { state: "refused", reason: { code: "account exists" } };
      if (refreshed.changed) {
        account.name = found.name.trim();
        for (const { id: action, operation } of refreshed.cancelled) {
          this.#options.events.emit("run finished", { kind: "action", action, account: account.id, operation, outcome: "failed" });
        }
        this.#options.events.emit("account changed", { account: account.id });
      }
    }
    return { state: "signed in" };
  }

  #addAccount(running: Running, name: string | undefined): { state: SignInState; reason?: Coded } {
    const { db } = this.#options;
    let added: Account;
    try {
      const { language, timeZone } = running.held;
      added = addSignedIn(db, running.device, this.#sourceOf(running.account), { id: running.account.id, name, settings: running.account.settings, locale: { language, timeZone } });
    } catch (error) {
      if (error instanceof Refusal) return { state: "refused", reason: error.coded ?? { code: "internal", where: "connection engine" } };
      throw error;
    }
    running.account.name = added.name;
    running.signIn.account = running.account.id;
    return { state: "signed in" };
  }
}

type Found = { state: "account" | "otherAccount" | "challenge" | "signedOut" | "none"; name?: string };
type StatusAnswer = { state: "in" | "out"; name?: string } | undefined;

interface Tiers {
  heard?: () => string | undefined;
  status?: boolean;
}

async function freshOnly(page: Page): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
}

export function listen(page: Page, source: Source): { name: () => string | undefined; stop(): void } {
  let heard: string | undefined;
  const entries = (source.accountResponse ?? []).map((r) => ({
    entry: r,
    listed: [{ method: r.method ?? "GET", origin: r.origin, path: r.path, ...(r.query ? { query: r.query } : {}), ...(r.json ? { json: r.json } : {}) }],
  }));
  const onResponse = (response: Response) => {
    if (heard !== undefined || response.status() < 200 || response.status() > 299 || response.fromServiceWorker()) return;
    const request = response.request();
    const match = entries.find((e) => listedRequest(e.listed, request.method(), response.url(), request.postData()));
    if (!match) return;
    void nameIn(response, match.entry.name).then((name) => void (name !== undefined && (heard ??= name)), () => {});
  };
  if (entries.length) page.on("response", onResponse);
  return { name: () => heard, stop: () => void page.off("response", onResponse) };
}

async function nameIn(response: Response, name: Parameters<typeof jsonName>[0]): Promise<string | undefined> {
  const length = Number(response.headers()["content-length"] ?? 0);
  if (length > MAX_NAME_BODY) return undefined;
  const body = await response.body();
  if (body.length > MAX_NAME_BODY) return undefined;
  try {
    return plainName(jsonName(name, JSON.parse(body.toString("utf8"))));
  } catch {
    return undefined;
  }
}

/**
 * The status address's first answer (`accountStatus`): a GET from the loaded check page's isolated world, with its
 * cookies, no cache and no redirect followed, so nothing it answers runs. Playwright still shows a redirect's Location.
 */
async function askStatus(page: Page, source: Source): Promise<StatusAnswer> {
  const status = source.accountStatus!;
  const target = URL.parse(status.url)?.href;
  if (!target) return undefined;
  try {
    const first = page.waitForResponse((r) => r.url() === target && r.request().resourceType() === "fetch", { timeout: STATUS_MS });
    // Its body is read in the page too: an answer whose body nobody reads never finishes loading.
    void inIsolatedWorld(page, (url: string) => void fetch(url, { credentials: "include", redirect: "manual", cache: "no-store" }).then((r) => r.text()).catch(() => {}), target).catch(() => {});
    const response = await first;
    if (response.fromServiceWorker()) return undefined;
    const code = response.status();
    if (code === 401 || code === 403) return { state: "out" };
    if (code >= 300 && code < 400) {
      const location = URL.parse(response.headers().location ?? "", target);
      return location && signsIn(location, source) ? { state: "out" } : undefined;
    }
    if (code < 200 || code > 299) return undefined;
    if (!status.name) return { state: "in" };
    const name = await nameIn(response, status.name);
    return name === undefined ? undefined : { state: "in", name };
  } catch {
    return undefined;
  }
}

function signsIn(location: URL, source: Source): boolean {
  const login = URL.parse(source.login.url);
  if (login && location.origin === login.origin && location.pathname === login.pathname) return true;
  if (onList(source.loginOrigins ?? [], location.origin)) return true;
  const prefix = source.accountStatus?.signedOut;
  const own = URL.parse(source.accountStatus!.url)?.origin;
  return prefix !== undefined && location.origin === own && location.pathname.startsWith(prefix);
}

export async function checkAccount(
  page: Page,
  source: Source,
  name: string | undefined,
  where: { locale: string; timeZone: string },
  waitMs = CHECK_MS,
  tiers: Tiers = {},
): Promise<Found> {
  const check = runCheck(source, true);
  const deadline = Date.now() + waitMs;
  let status: StatusAnswer;
  let asked = false;
  const named = (found: string): Found => (name === undefined || holdsName(found, name) ? { state: "account", name: found } : { state: "otherAccount" });
  let signedOutSince: number | undefined;
  let signedInSince: number | undefined;
  let decided = false;
  try {
    while (Date.now() < deadline) {
      // A read across a navigation fails; the next one reads the new page.
      const raw = await read(page, { check }).catch(() => undefined);
      const clock = { now: Date.now(), ...where };
      if (raw?.state === "challenge") return { state: "challenge" };
      if (raw && tiers.status && source.accountStatus && !asked) {
        asked = true;
        // Once the page has loaded: a site may set or turn its session while it loads.
        void page.waitForLoadState("load", { timeout: STATUS_MS }).then(async () => {
          if (!decided) status = await askStatus(page, source);
        }, () => {});
      }
      const shown = raw?.state === "account" ? plainName(accountText(raw, source.account, clock)) : undefined;
      const found = tiers.heard?.() ?? status?.name ?? shown;
      if (found !== undefined) return named(found);
      if (raw?.state === "account" && (source.signedIn !== undefined || source.account === undefined)) {
        signedOutSince = undefined;
        signedInSince ??= Date.now();
        if (source.accountOpen !== undefined) return await opened(page, source, where, deadline, named, () => tiers.heard?.() ?? status?.name);
        if (name === undefined && Date.now() - signedInSince >= NAME_MS) return { state: "account" };
      } else if (raw && (raw.state === "signedOut" || status?.state === "out")) {
        signedInSince = undefined;
        signedOutSince ??= Date.now();
        if (Date.now() - signedOutSince >= SIGNED_OUT_MS) return { state: "signedOut" };
      } else if (raw) {
        signedOutSince = undefined;
      }
      await sleep(250);
    }
    return status?.state === "in" && name === undefined && signedOutSince === undefined ? { state: "account" } : { state: "none" };
  } finally {
    decided = true;
  }
}

async function opened(
  page: Page,
  source: Source,
  where: { locale: string; timeZone: string },
  deadline: number,
  named: (found: string) => Found,
  heard: () => string | undefined,
): Promise<Found> {
  const { signedIn: _, unnamed: __, ...check } = runCheck(source, true);
  for (const [i, path] of clickPaths(source.accountOpen!).entries()) {
    if (i > 0) await page.keyboard.press("Escape").catch(() => {});
    let whole = true;
    for (const step of path) {
      const left = Math.min(STEP_MS, deadline - Date.now());
      if (heard() !== undefined || left <= 0 || !(await page.locator(step).first().click({ timeout: left }).then(() => true, () => false))) {
        whole = false;
        break;
      }
    }
    const until = whole ? Math.min(Date.now() + STEP_MS, deadline) : 0;
    do {
      const known = heard();
      if (known !== undefined) return named(known);
      if (!whole) break;
      const raw = await read(page, { check }).catch(() => undefined);
      if (raw?.state === "challenge") return { state: "challenge" };
      const found = heard() ?? (raw?.state === "account" ? plainName(accountText(raw, source.account, { now: Date.now(), ...where })) : undefined);
      if (found !== undefined) return named(found);
      await sleep(250);
    } while (Date.now() < until);
  }
  const last = await read(page, { check }).catch(() => undefined);
  if (last?.state === "challenge") return { state: "challenge" };
  const known = heard();
  return known === undefined ? { state: "account" } : named(known);
}

function verdict(state: Found["state"], name: string): { state: SignInState; reason?: Coded } {
  if (state === "otherAccount") return { state: "refused", reason: { code: "other account", account: name } };
  if (state === "challenge") return { state: "failed", reason: { code: "robot check" } };
  if (state === "signedOut") return { state: "failed", reason: { code: "not signed in" } };
  return { state: "failed", reason: { code: "page unclear" } };
}

const about = (running: Running): Record<string, string> =>
  running.signIn.account ? { account: running.signIn.account } : { source: running.account.source };
