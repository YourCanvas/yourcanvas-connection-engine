import { randomUUID } from "node:crypto";
import type { ElementHandle, Page, Request, Response, WebSocket } from "playwright-core";
import type { ActingWindow } from "../browser/gate.ts";
import { onList } from "@yourcanvas/protocol/format/origins";
import type { Account } from "../accounts.ts";
import { Refusal } from "../errors.ts";
import { type LoadedOperation, type SignedInPackage } from "@yourcanvas/protocol/format";
import { address, fill, fillSelector, lookup, placeholders, type Scope } from "@yourcanvas/protocol/format/templates";
import { kindOf, type Field, type Fields, type Operation, type Step } from "@yourcanvas/protocol/format/types";
import { type Clock, MissingValue, shape } from "@yourcanvas/protocol/format/conversions";
import { accountState, accountText, hasClosedShadowRoot, heldBytes, inIsolatedWorld, plainName, read, runCheck, type Raw, type ReadBack, type ReadBackRequest } from "../reader/reader.ts";
import type { Reason } from "@yourcanvas/protocol/codes";
import { RATE_LIMITED_MS, retryAfterMs, type FetchReason } from "../open/fetcher.ts";
import { listLimit } from "../open/values.ts";
import { addLog, type Store } from "../store.ts";
import { refuseWithdrawn } from "../bundle.ts";
import { dataBytes, hasPictures, heldAddress, MAX_CLIP_BYTES, MAX_PICTURE_BYTES, Pictures, withPictures } from "../pictures.ts";
import { pagesOf } from "@yourcanvas/protocol/format/rules";
import { looseCanonical } from "@yourcanvas/protocol/widget/values";
import { PERSON_IDLE_MS, Stopped, withoutQuery, type HeldProfile, type Phases, type Pinned, type Profiles } from "./profiles.ts";
import type { Refused } from "../browser/profile.ts";

export type ReadReason =
  | "signed-out"
  | "other-account"
  | "challenge"
  | "incomplete"
  | "refused-request"
  | "outside-origins"
  | "missing-value"
  | "closed-shadow-root"
  | "rate-limited"
  | FetchReason;

export type ReadResult<R extends Reason = ReadReason> =
  | { outcome: "verified"; output: Record<string, unknown>; end?: boolean; partial?: true; unlisted?: string[]; cursor?: string }
  | { outcome: "failed"; reason: R; detail: string; input?: string; unlisted?: string[] };

interface ReadParts {
  db: Store;
  profiles: Profiles;
}

interface ReadRequest {
  who: string;
  account: Account;
  pkg: SignedInPackage;
  operation: LoadedOperation;
  input: Record<string, unknown>;
  budgetMs?: number;
  pictures?: Pictures;
  originOnly?: boolean;
  person?: boolean;
  signal?: AbortSignal;
  hidden?: { page?: string };
  cursor?: string;
}

type StepReason = ReadReason | "read-back" | "not-confirmed";

const RUN_BUDGET_MS = 30_000;
const STABLE_MS = 300;
export const LONG_REQUEST_MS = 10_000;
const IDLE_SCROLLS = 5;
const FILL_SETTLE_MS = 1000;
/**
 * A site that shows the outcome at once may send it later, in a batch (Gmail: an archive's request after 0.5 s, a
 * star's after 2.3 s, while its notice and the star showed at once).
 */
export const ACT_SETTLE_MS = 5000;
const AFTER_TEXT_CAP = 2000;

export async function runRead(parts: ReadParts, request: ReadRequest): Promise<ReadResult> {
  const { operation, pkg, account } = request;
  if (operation.manifest.effect !== "read") throw new Refusal(400, "This operation is an action, not a read.");
  if (account.source !== pkg.source.id) throw new Refusal(400, "This account is not of this operation's source.");
  if (!operation.validateInput(request.input)) throw new Refusal(400, "The input does not fit this operation.");
  const phases: Phases & { steps?: string; quiet?: string } = {};
  const log = (detail: Record<string, string>) =>
    addLog(parts.db, request.who, "read", { account: account.id, source: pkg.source.id, operation: operation.id, digest: operation.digest, ...detail, ...(request.person ? { person: true } : {}), ...phases });
  let result: ReadResult;
  try {
    const asked = { ...request, ...(request.hidden ? {} : { pictures: new Pictures(parts.db) }), phases };
    result = await parts.profiles.task(account, pkg, async (held) => {
      refuseWithdrawn(parts.db, pkg.source.id);
      return readHeld(held, asked);
    }, { paced: true, person: request.person, signal: request.signal, phases, who: request.who, operation: operation.id, digest: operation.digest, originOnly: request.originOnly });
  } catch (error) {
    log({ outcome: request.signal?.aborted ? "stopped" : "error" });
    throw error;
  }
  if (request.signal?.aborted) {
    log({ outcome: "stopped" });
    throw new Stopped();
  }
  log(result.outcome === "verified" ? { outcome: "verified" } : { outcome: "failed", reason: result.reason });
  return result;
}

interface WarmRequest {
  account: Account;
  pkg: SignedInPackage;
  operation: LoadedOperation;
  input: Record<string, unknown>;
}

const WARM_LOAD_MS = 10_000;

export function warmRead(parts: ReadParts, { account, pkg, operation, input }: WarmRequest): Promise<void> {
  return parts.profiles.task(account, pkg, async (held) => {
    await held.automated();
    const first = operation.manifest.steps?.[0];
    if (held.robotCheckStreak || held.slowed || !first || !("goto" in first)) return;
    let url: string;
    try {
      url = address(first, { input, settings: account.settings }, held.source.operationOrigins);
    } catch {
      return;
    }
    if (!held.source.operationOrigins.includes(originOf(url))) return;
    const page = await freshPage(held);
    await page.goto(url, { waitUntil: "commit", timeout: WARM_LOAD_MS }).catch(noop);
  }, { person: true, who: "engine", operation: operation.id, digest: operation.digest });
}

class Stop extends Error {
  readonly reason: StepReason;
  readonly budget: boolean;
  readonly input?: string;
  constructor(reason: StepReason, message: string, budget = false, input?: string) {
    super(message);
    this.reason = reason;
    this.budget = budget;
    if (input !== undefined) this.input = input;
  }
}

const noop = () => {};
const GONE = /Execution context was destroyed|Cannot find context|Target closed|has been closed|frame was detached|Inspected target navigated/i;

export async function readHeld(held: HeldProfile, request: ReadRequest): Promise<ReadResult> {
  const { result, unlisted, cursor } = await runSteps(held, request);
  const out = cursor && result.outcome === "verified" ? { ...result, cursor } : result;
  return unlisted.length ? { ...out, unlisted } : out;
}

interface StepsRun<R extends Reason = StepReason> {
  result: ReadResult<R>;
  clicked: boolean;
  confirmed: boolean;
  leave(every: boolean): Promise<{ closed: boolean; late: string[] }>;
  after?: string;
  scope: Scope;
  unlisted: string[];
  cursor?: string;
}

interface Acting {
  aboutToClick(): void;
}

export function runSteps(held: HeldProfile, request: ReadRequest): Promise<StepsRun<ReadReason>>;
export function runSteps(held: HeldProfile, request: ReadRequest, acting: Acting): Promise<StepsRun>;
export async function runSteps(held: HeldProfile, request: ReadRequest, acting?: Acting): Promise<StepsRun> {
  const sockets = held.source.sockets?.length ? await held.profile() : undefined;
  sockets?.allowRunSockets(true);
  try {
    const from = acting ? undefined : goOnFrom(held, request);
    if (acting) held.pinned = undefined;
    const run = new Run(from?.page ?? await freshPage(held), held, request, acting, from);
    let result: StepsRun["result"];
    try {
      result = await run.steps();
    } catch (error) {
      if (!(error instanceof Stop)) {
        await run.end();
        throw error;
      }
      result = run.failed(error);
    }
    if (request.hidden) request.hidden.page = await run.pageShape();
    const after = await run.end();
    const pin = result.outcome === "verified" && !acting ? run.pin() : undefined;
    if (pin) held.pinned = pin;
    else if (from) held.pinned = undefined;
    return { result, clicked: run.clicked, confirmed: run.confirmed, leave: (every) => run.leave(every), after, scope: run.scope, unlisted: run.unlisted(), ...(pin ? { cursor: pin.id } : {}) };
  } finally {
    sockets?.allowRunSockets(false);
  }
}

interface PinnedParts {
  page: Page;
  digest: string;
  input: string;
  scope: Scope;
  rows: Map<string, unknown>;
  done: Map<string, unknown>;
  images: Images;
  stop: () => void;
}

class PinnedRead implements Pinned {
  readonly id = randomUUID();
  readonly at = Date.now();
  readonly page: Page;
  readonly digest: string;
  readonly input: string;
  readonly scope: Scope;
  readonly rows: Map<string, unknown>;
  readonly done: Map<string, unknown>;
  readonly images: Images;
  readonly #stop: () => void;

  constructor(parts: PinnedParts) {
    ({ page: this.page, digest: this.digest, input: this.input, scope: this.scope, rows: this.rows, done: this.done, images: this.images } = parts);
    this.#stop = parts.stop;
  }

  drop(): void {
    this.#stop();
  }
}

const restOf = (op: Operation, input: Record<string, unknown>): string | undefined => {
  const field = pagesOf(op)?.input;
  if (field === undefined) return undefined;
  const { [field]: _limit, ...rest } = input;
  return looseCanonical(rest);
};

function goOnFrom(held: HeldProfile, request: ReadRequest): PinnedRead | undefined {
  const pin = held.pinned;
  if (!request.cursor || !(pin instanceof PinnedRead)) return undefined;
  const fits = pin.id === request.cursor && request.person && !request.hidden && pin.digest === request.operation.digest
    && pin.input === restOf(request.operation.manifest, request.input) && !pin.page.isClosed()
    && !held.slowed && held.robotCheckStreak === 0 && Date.now() - pin.at < PERSON_IDLE_MS;
  if (fits) return pin;
  held.pinned = undefined;
  return undefined;
}

async function freshPage(held: HeldProfile): Promise<Page> {
  for (let tries = 0; ; tries++) {
    const { context } = await held.automated();
    const page = await context.newPage();
    const kept = held.pinned?.page;
    const closed = await Promise.all(context.pages().filter((other) => other !== page && other !== kept).map(closePage));
    if (closed.every(Boolean)) return page;
    await held.closeBrowser();
    if (tries > 0) throw new Error("The browser's pages did not close.");
  }
}

/**
 * Under load, closing a page in the middle of a navigation to another site can hang for good: its browser closes
 * instead.
 */
const CLOSE_PAGE_MS = 5_000;

export function busyPage(status: number, headers: Record<string, string>): { reason: "rate-limited"; waitMs: number } | { reason: "service-error" } | undefined {
  if ((status < 500 && status !== 429) || headers["cf-mitigated"] === "challenge") return undefined;
  const given = headers["retry-after"]?.trim() ?? "";
  const wait = status !== 429 && status !== 503 ? undefined : /^\d+$/.test(given) ? Number(given) * 1000 : retryAfterMs(status, headers);
  if (status === 429 || wait !== undefined) return { reason: "rate-limited", waitMs: wait ?? RATE_LIMITED_MS };
  return { reason: "service-error" };
}

/** What a page sends as it is closed reaches the gate up to a moment after; under load that took over 300 ms. */
const LEAVE_MS = 1_000;

async function closePage(page: Page): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), CLOSE_PAGE_MS)));
  try {
    return await Promise.race([page.close().then(() => true, () => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

function listOf(fields: Fields): { name: string; field: Field } | undefined {
  const names = Object.keys(fields);
  if (names.length !== 1) return undefined;
  const field = [fields[names[0]!]!].flat()[0]!;
  return field.each ? { name: names[0]!, field } : undefined;
}

const EMPTY = "yce:empty";
const NEXT = "yce:next";

type RunRequest = Pick<ReadRequest, "input" | "budgetMs" | "pictures" | "operation" | "signal" | "hidden" | "person"> & { phases?: { steps?: string; quiet?: string } };

const MAX_IMAGES = 3000;
const MAX_IMAGE_BYTES = 96 * 1024 * 1024;

const PICTURE_WAIT_MS = 3000;

class Images {
  readonly #taken = new Map<string, Promise<Buffer | null>>();
  #bytes = 0;

  take(response: Response): void {
    let first = response.request();
    if (first.resourceType() !== "image" || response.status() !== 200 || this.#taken.size >= MAX_IMAGES || this.#bytes >= MAX_IMAGE_BYTES) return;
    for (let r = first.redirectedFrom(); r; r = r.redirectedFrom()) first = r;
    if (Number(response.headers()["content-length"] ?? 0) > MAX_PICTURE_BYTES || this.#taken.has(first.url())) return;
    this.#taken.set(first.url(), response.body().then((b) => {
      if (b.length > MAX_PICTURE_BYTES || this.#bytes + b.length > MAX_IMAGE_BYTES) return null;
      this.#bytes += b.length;
      return b;
    }, () => null));
  }

  get(address: string): Promise<Buffer | null> | undefined {
    return this.#taken.get(address);
  }
}

class Run {
  readonly #page: Page;
  readonly #held: HeldProfile;
  readonly #request: RunRequest;
  readonly #scope: Scope;
  readonly #budgetMs: number;
  readonly #deadline: number;
  readonly #timer: ReturnType<typeof setTimeout>;
  readonly #stopped: Promise<never>;
  #stop!: (stop: Stop) => void;
  #stoppedBy: Stop | undefined;
  #where = "Before the first step";
  readonly #open = new Map<Request, number>();
  readonly #asked = new Set<string>();
  readonly #sockets = new Map<string, Set<string>>();
  #documents = 0;
  #checkedAt: number | undefined;
  #checkedDocument = "";
  #end: boolean | undefined;
  readonly #listeners: Array<() => void> = [];
  readonly #acting: Acting | undefined;
  #window: ActingWindow | undefined;
  #clickedAt = 0;
  #refusedAtClick = 0;
  clicked = false;
  confirmed = false;
  readonly #images: Images;
  readonly #from: PinnedRead | undefined;
  readonly #keepsImages: boolean;
  #rows: Map<string, unknown> | undefined;
  #listName: string | undefined;
  #output: Record<string, unknown> | undefined;
  readonly #took: string[] = [];
  readonly #holders = new Map<string, number>();

  constructor(page: Page, held: HeldProfile, request: RunRequest, acting?: Acting, from?: PinnedRead) {
    this.#page = page;
    this.#from = from;
    this.#images = from?.images ?? new Images();
    this.#held = held;
    this.#request = request;
    this.#acting = acting;
    this.#scope = { input: request.input, settings: held.account.settings };
    this.#budgetMs = request.budgetMs ?? RUN_BUDGET_MS;
    this.#deadline = Date.now() + this.#budgetMs;
    this.#stopped = new Promise<never>((_, reject) => {
      this.#stop = (stop) => {
        if (this.#stoppedBy) return;
        this.#stoppedBy = stop;
        reject(stop);
      };
    });
    this.#stopped.catch(noop);
    this.#timer = setTimeout(
      () => this.#stop(new Stop("incomplete", `${this.#where}: the page was not complete within ${this.#budgetMs} ms.`, true)),
      this.#budgetMs,
    );
    const { signal } = request;
    const abandoned = () => this.#stop(new Stop("incomplete", `${this.#where}: the read was stopped.`));
    if (signal?.aborted) abandoned();
    signal?.addEventListener("abort", abandoned, { once: true });
    this.#listeners.push(() => signal?.removeEventListener("abort", abandoned));
    const on = (event: "request" | "requestfinished" | "requestfailed", listener: (r: Request) => void) => {
      page.on(event as "request", listener);
      this.#listeners.push(() => page.off(event as "request", listener));
    };
    on("request", (r) => {
      this.#open.set(r, Date.now());
      this.#asked.add(originOf(r.url()));
      if (!r.isNavigationRequest()) return;
      this.#documents++;
      if (r.frame() === page.mainFrame() && !this.#allowed(r.url())) {
        const origin = originOf(r.url());
        const signIn = onList(held.source.loginOrigins ?? [], origin);
        // A sign-in address the browser may load can send the page straight back, as a session's refresh does: the
        // page is judged where it ends up, once loaded.
        if (signIn && onList(held.source.origins, origin)) return;
        this.#stop(signIn
          ? new Stop("signed-out", `${this.#where}: the site sent the page to its sign-in at ${origin}.`)
          : new Stop("outside-origins", `${this.#where}: the page went to ${origin}, outside the source's operation addresses.`));
      }
    });
    const onLoad = () => {
      const origin = originOf(page.url());
      if (!this.#allowed(page.url()) && onList(held.source.loginOrigins ?? [], origin)) {
        this.#stop(new Stop("signed-out", `${this.#where}: the site sent the page to its sign-in at ${origin}.`));
      }
    };
    page.on("load", onLoad);
    this.#listeners.push(() => page.off("load", onLoad));
    on("requestfinished", (r) => void this.#open.delete(r));
    on("requestfailed", (r) => void this.#open.delete(r));
    const returns = request.operation.manifest.steps?.findLast((s) => "extract" in s && s.as === request.operation.manifest.returns);
    const keepsImages = (this.#keepsImages = !!request.pictures && !!returns && "extract" in returns && hasPictures(returns.extract));
    const onResponse = (response: Response) => {
      if (response.request().isNavigationRequest() && response.request().frame() === page.mainFrame()) this.#status(response);
      if (response.headers()["content-type"]?.startsWith("text/event-stream")) this.#open.delete(response.request());
      if (keepsImages) this.#images.take(response);
    };
    page.on("response", onResponse);
    this.#listeners.push(() => page.off("response", onResponse));
    // A WebSocket is no request event. The filter sees only its host and port, so it is matched by those, and named by
    // the scheme the page used: http for ws, https for wss.
    const onSocket = (socket: WebSocket) => {
      const url = URL.parse(socket.url().replace(/^ws(s?):/, "http$1:"));
      if (!url) return;
      const at = `${url.hostname}:${url.port || (url.protocol === "https:" ? 443 : 80)}`;
      this.#sockets.set(at, (this.#sockets.get(at) ?? new Set<string>()).add(url.origin));
    };
    page.on("websocket", onSocket);
    this.#listeners.push(() => page.off("websocket", onSocket));
    this.#listeners.push(held.watchRefused((r) => {
      if (r.by === "gate" && r.method === "WEBSOCKET") {
        this.#stop(new Stop("outside-origins", `${this.#where}: the page opened a WebSocket the source does not name, ${withoutQuery(r.address)}.`));
      }
    }));
  }

  #status(response: Response): void {
    const busy = busyPage(response.status(), response.headers());
    if (!busy) return;
    if (busy.reason === "rate-limited") this.#held.slowDown(busy.waitMs);
    this.#stop(new Stop(busy.reason, `${this.#where}: the site answered ${response.status()}${busy.reason === "rate-limited" ? ", too many requests. Its runs wait a while." : "."}`));
  }

  get #op(): Operation {
    return this.#request.operation.manifest;
  }

  async steps(): Promise<ReadResult> {
    const steps = this.#op.steps ?? [];
    const returning = steps.findLastIndex((s) => "extract" in s && s.as === this.#op.returns);
    let output: Record<string, unknown> | undefined;
    if (this.#from) Object.assign(this.#scope, this.#from.scope);
    for (const [i, step] of steps.entries()) {
      if (this.#from && i < returning) continue;
      this.#where = `Step ${i + 1} (${kindOf(step)})`;
      const since = Date.now();
      try {
        if ("goto" in step) await this.#goto(step);
        else if ("wait" in step) {
          const next = steps.slice(i + 1).find((s) => !("wait" in s));
          await this.#wait(step.wait, !(next && "extract" in next));
        }
        else if ("click" in step && step.acts) await this.#act(step.click);
        else if ("click" in step) await this.#click(step.click);
        else if ("reveal" in step) await this.#reveal(step);
        else if ("fill" in step && step.acts) await this.#pressToAct(step);
        else if ("fill" in step) await this.#fill(step);
        else {
          await this.#settle();
          await this.#window?.close();
          const value = i === returning ? await this.#returned(step.extract) : await this.#extract(step.extract);
          this.#scope[step.as] = value;
          if (i === returning) output = value;
          if (this.#stoppedBy?.budget) break;
        }
      } finally {
        this.#took.push(`${kindOf(step)} ${Date.now() - since}`);
      }
    }
    this.#where = "After the last step";
    if (this.#stoppedBy && !this.#stoppedBy.budget) throw this.#stoppedBy;
    if (!this.#stoppedBy && this.#checkedAt !== this.#documents) await this.#check();
    const { validateOutput } = this.#request.operation;
    if (!validateOutput(output)) {
      const e = validateOutput.errors?.[0];
      throw new Stop("missing-value", `The result does not fit the operation's output: ${e ? `${e.instancePath || "(top)"} ${e.message}` : "it is missing"}.`);
    }
    const fields = (steps[returning] as Extract<Step, { extract: unknown }>).extract;
    if (hasPictures(fields)) output = await this.#pictured(output!, fields);
    this.#output = output;
    return { outcome: "verified", output: output!, ...(this.#end === undefined ? {} : { end: this.#end }) };
  }

  async #pictured(output: Record<string, unknown>, fields: Fields): Promise<Record<string, unknown>> {
    const at = Date.now();
    const take = (address: string, order: number) => this.#picture(address, at - order);
    const o = { rows: listLimit(this.#op, this.#scope), held: true as const };
    const list = listOf(fields);
    const more = this.#op.more;
    if (!this.#from || !list || !more) return withPictures(output, fields, take, o);
    const done = this.#from.done;
    const rows = output[list.name] as Array<Record<string, unknown>>;
    const added = rows.filter((row) => !done.has(JSON.stringify(row[more.key])));
    const took = (await withPictures({ [list.name]: added }, fields, take, o))[list.name] as unknown[];
    let next = 0;
    return { ...output, [list.name]: rows.map((row) => done.get(JSON.stringify(row[more.key])) ?? took[next++]) };
  }

  pin(): PinnedRead | undefined {
    const more = this.#op.more;
    const input = restOf(this.#op, this.#request.input);
    const list = this.#listName;
    if (this.#end !== false || !this.#request.person || this.#request.hidden || !more || !this.#rows || !this.#output || list === undefined || input === undefined || this.#page.isClosed()) return undefined;
    const images = this.#images;
    const listen = (response: Response) => images.take(response);
    if (this.#keepsImages) this.#page.on("response", listen);
    const done = new Map((this.#output[list] as Array<Record<string, unknown>>).map((row) => [JSON.stringify(row[more.key]), row] as const));
    const scope = Object.fromEntries(Object.entries(this.#scope).filter(([name]) => name !== "input" && name !== "settings"));
    const page = this.#page;
    return new PinnedRead({ page, digest: this.#request.operation.digest, input, scope, rows: new Map(this.#rows), done, images, stop: () => void page.off("response", listen) });
  }

  get scope(): Scope {
    return this.#scope;
  }

  unlisted(): string[] {
    const asked = (r: Refused): string[] =>
      !r.unlisted ? [] : r.method === "WEBSOCKET" ? [...(this.#sockets.get(r.address) ?? [])] : this.#asked.has(r.unlisted) ? [r.unlisted] : [];
    return [...new Set(this.#held.refused.flatMap(asked))].sort();
  }

  async leave(every: boolean): Promise<{ closed: boolean; late: string[] }> {
    if (!this.clicked) return { closed: true, late: [] };
    // Keep a blank tab open so closing the acting page does not exit Chromium and drop the gate's CDP connection before pagehide beacons arrive.
    await this.#page.context().newPage().catch(noop);
    const closed = await closePage(this.#page);
    await new Promise((resolve) => setTimeout(resolve, LEAVE_MS));
    return { closed, late: this.#refusedAfterClick(every) };
  }

  #refusedAfterClick(every: boolean): string[] {
    const { origins, loginOrigins = [] } = this.#held.source;
    const listed = (address: string) => {
      const origin = URL.parse(address)?.origin;
      return !origin || onList(origins, origin) || onList(loginOrigins, origin);
    };
    const writes = (list: readonly Refused[]) => list.filter((r) => r.by === "gate" && r.method !== "WEBSOCKET" && listed(r.address)).map((r) => `${r.method} ${withoutQuery(r.address)}`);
    const known = new Set(every ? [] : [...writes(this.#held.refused.slice(0, this.#refusedAtClick)), ...(this.#window?.sent ?? [])]);
    return [...new Set(writes(this.#held.refused.slice(this.#refusedAtClick)))].filter((w) => !known.has(w));
  }

  failed(stop: Stop): StepsRun["result"] {
    const refused = [...new Set(this.#held.refused.filter((r) => r.by === "gate" || r.method === "WEBSOCKET").map((r) => `${r.method} ${withoutQuery(r.address)}`))];
    if (stop.reason === "incomplete" && refused.length && !/another document/.test(stop.message)) {
      const named = refused.slice(0, 3).join(", ") + (refused.length > 3 ? ` and ${refused.length - 3} more` : "");
      return { outcome: "failed", reason: "incomplete", detail: `${stop.message} While it ran, the page's ${named} ${refused.length === 1 ? "was" : "were"} refused, which may have kept it from completing.` };
    }
    return { outcome: "failed", reason: stop.reason, detail: stop.message, ...(stop.input !== undefined ? { input: stop.input } : {}) };
  }

  async #picture(address: string, usedAt: number): Promise<string | null> {
    if (this.#request.hidden) return HIDDEN_PICTURE;
    if (heldAddress(address)) {
      const most = Math.max(MAX_PICTURE_BYTES, MAX_CLIP_BYTES);
      const bytes = address.startsWith("data:") ? dataBytes(address, most) : await Promise.race([heldBytes(this.#page, address, most), new Promise<null>((r) => setTimeout(r, Math.min(PICTURE_WAIT_MS, this.#left()), null).unref())]);
      return bytes && this.#request.pictures ? this.#request.pictures.keep(this.#held.account.id, bytes, usedAt) : null;
    }
    const until = Date.now() + Math.min(PICTURE_WAIT_MS, this.#left());
    while (!this.#images.get(address) && !this.#stoppedBy && Date.now() < until && [...this.#open.keys()].some((r) => r.url() === address)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const bytes = await Promise.race([this.#images.get(address), new Promise<null>((r) => setTimeout(r, this.#left(), null).unref()), this.#stopped.catch(() => null)]);
    return bytes && this.#request.pictures ? this.#request.pictures.keep(this.#held.account.id, bytes, usedAt) : null;
  }

  async pageShape(): Promise<string | undefined> {
    const late = new Promise<undefined>((resolve) => setTimeout(resolve, PAGE_SHAPE_MS, undefined).unref());
    const shape = inIsolatedWorld(this.#page, pageShape, MAX_PAGE_SHAPE).then((s) => (typeof s === "string" ? s : undefined), () => undefined);
    return Promise.race([shape, late]);
  }

  async end(): Promise<string | undefined> {
    clearTimeout(this.#timer);
    for (const off of this.#listeners) off();
    const { phases } = this.#request;
    if (phases) {
      phases.steps = this.#took.join(", ");
      const [held, ms] = [...this.#holders].sort((a, b) => b[1] - a[1])[0] ?? [];
      if (held) phases.quiet = `${held} ${ms}`;
    }
    await this.#window?.close();
    let after: string | undefined;
    if (this.clicked) {
      // Playwright's own world, not the page's: its text as a person sees it.
      const text = await this.#page.locator("body").innerText({ timeout: 2000 }).catch(() => undefined);
      after = `${this.#page.url()}\n${text === undefined ? "(The page could not be read.)" : text.trim().slice(0, AFTER_TEXT_CAP)}`;
    }
    if (this.#stoppedBy || this.#page.url().startsWith("chrome-error:")) {
      await this.#page.context().newPage().catch(noop);
      if (!(await closePage(this.#page))) await this.#held.closeBrowser();
    }
    return after;
  }

  async #goto(step: Extract<Step, { goto: unknown }>): Promise<void> {
    let url: string;
    try {
      url = address(step, this.#scope, this.#held.source.operationOrigins);
    } catch (e) {
      throw new Stop("incomplete", `${this.#where}: ${(e as Error).message}.`);
    }
    if (!this.#allowed(url)) throw new Stop("outside-origins", `${this.#where}: ${originOf(url)} is outside the source's operation addresses.`);
    this.#checkedAt = undefined;
    await this.#guard(this.#page.goto(url, { waitUntil: "commit", timeout: this.#left() }), "the page did not load");
  }

  async #wait(selector: string, checkFirst = true): Promise<void> {
    if (checkFirst && this.#checkedAt !== this.#documents) await this.#check();
    const target = this.#page.locator(this.#selector(selector)).first();
    const waiting = target.waitFor({ state: "attached", timeout: this.#left() });
    if (checkFirst || this.#checkedAt === this.#documents) {
      await this.#guard(waiting, `${selector} did not appear`);
      return;
    }
    let done = false;
    const stopWatch = new AbortController();
    const watch = this.#watchBadAccount(stopWatch.signal, () => done);
    try {
      await this.#guard(Promise.race([waiting, watch]), `${selector} did not appear`);
    } finally {
      done = true;
      stopWatch.abort();
      waiting.catch(noop);
      watch.catch(noop);
    }
  }

  async #watchBadAccount(signal: AbortSignal, done: () => boolean): Promise<never> {
    const { source, account } = this.#held;
    const check = runCheck(source, this.#held.unnamed());
    let previous: string | undefined;
    while (!done() && !this.#stoppedBy) {
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        const onAbort = () => (clearTimeout(t), resolve());
        const t = setTimeout(() => (signal.removeEventListener("abort", onAbort), resolve()), STABLE_MS);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      if (done() || this.#stoppedBy) break;
      const documents = this.#documents;
      const raw = await read(this.#page, { check }).catch(() => undefined);
      if (done() || this.#stoppedBy) break;
      if (raw && !this.#holding() && documents === this.#documents) {
        const state = accountState(raw, source.account, account.name, this.#clock(raw));
        if (state === "challenge" || state === "signedOut" || state === "otherAccount") {
          const key = `${documents}:${state}`;
          if (key === previous) this.#judge(state);
          previous = key;
          continue;
        }
      }
      previous = undefined;
    }
    return undefined as never;
  }

  async #click(selector: string): Promise<void> {
    const target = await this.#onCheckedDocument(selector);
    this.#checkedAt = undefined;
    await this.#guard(target.click({ timeout: this.#left() }), `${selector} could not be clicked`);
  }

  async #reveal(step: Extract<Step, { reveal: unknown }>): Promise<void> {
    const target = await this.#onCheckedDocument(step.reveal);
    this.#checkedAt = undefined;
    if (step.by === "hover") return void (await this.#guard(target.hover({ timeout: this.#left() }), `${step.reveal} could not be hovered`));
    await this.#guard(target.click({ button: "right", timeout: this.#left() }), `${step.reveal} could not be right-clicked`);
  }

  async #fill(step: Extract<Step, { fill: unknown }>): Promise<void> {
    const value = fillText(step.value, this.#scope, this.#where);
    if (value === undefined) return;
    if (!this.#acting && (step.press !== undefined || step.entries || /[\r\n]/.test(value))) {
      throw new Stop("incomplete", `${this.#where}: a read types one line into a search or text box, and presses nothing.`);
    }
    const parts = step.entries ? entriesOf(value) : [value];
    if (!parts.length) return;
    const target = await this.#onCheckedDocument(step.fill);
    const field = await this.#guard(target.elementHandle({ timeout: this.#left() }), `${step.fill} is not on the page`);
    if (!this.#acting) {
      const plain = await this.#guard(field.evaluate((el) => el instanceof HTMLInputElement && ["text", "search"].includes(el.type)), "the page could not be read");
      if (!plain) {
        void field.dispose().catch(noop);
        throw new Stop("incomplete", `${this.#where}: ${step.fill} is not a one-line search or text box, and a read types into nothing else.`);
      }
    }
    try {
      for (const part of parts) {
        await this.#guard(field.fill(part, { timeout: this.#left() }), `${step.fill} could not be filled in`);
        if (step.press === undefined) return;
        this.#checkedAt = undefined;
        await this.#guard(field.press(step.press, { timeout: this.#left() }), `${step.press} could not be pressed in ${step.fill}`);
      }
    } finally {
      void field.dispose().catch(noop);
    }
  }

  async #pressToAct(step: Extract<Step, { fill: unknown }>): Promise<void> {
    if (!this.#acting) throw new Stop("incomplete", `${this.#where}: a read has no acting step.`);
    const value = fillText(step.value, this.#scope, this.#where);
    if (value === undefined || !value.trim()) throw new Stop("incomplete", `${this.#where}: an acting press needs a value typed before it.`);
    await this.#fill({ fill: step.fill, value: step.value });
    await this.#act(step.fill, { key: step.press === "Mod+Enter" ? "ControlOrMeta+Enter" : "Enter", value });
  }

  async #act(selector: string, press?: { key: string; value: string }): Promise<void> {
    if (!this.#acting) throw new Stop("incomplete", `${this.#where}: a read has no acting click.`);
    await this.#guard(new Promise((resolve) => setTimeout(resolve, FILL_SETTLE_MS)), "");
    const readBack = this.#op.readBack ?? [];
    const raw = await this.#complete(undefined, readBack);
    for (const [i, { selector: field, input }] of readBack.entries()) {
      const found = raw.readBack![i]!;
      const given = this.#request.input[input];
      const wanted = given === undefined || given === null ? "" : String(given);
      if (typeof found === "object" && "found" in found) {
        throw new Stop("read-back", found.found === 0
          ? `${this.#where}: ${field} is not on the page, so what it will send cannot be read back.`
          : `${this.#where}: the page has ${found.found} elements ${field}, so which one it will send cannot be told.`, false, input);
      }
      if (sameAsApproved(found, wanted)) continue;
      throw new Stop("read-back", wanted === ""
        ? `${this.#where}: the page will send ${field}, which the approved input leaves out (the site filled it in).`
        : `${this.#where}: the page has another ${input} in ${field} than was approved.`, false, input);
    }
    const element = await this.#actingElement(selector, { raw, readBack });
    if (press && !(await element.evaluate(holdsFocusAndText, press.value).catch(() => false))) {
      void element.dispose().catch(noop);
      throw new Stop("read-back", `${this.#where}: ${selector} lost the focus or holds another text than was typed, so the key is not pressed.`);
    }
    const browser = await this.#guard(this.#held.automated(), "the browser is gone");
    this.#acting.aboutToClick();
    this.clicked = true;
    this.#refusedAtClick = this.#held.refused.length;
    this.#window = await this.#guard(browser.openActingWindow(), "the acting window could not be opened");
    this.#checkedAt = undefined;
    this.#clickedAt = Date.now();
    try {
      if (!press) return void (await this.#guard(element.click({ timeout: this.#left() }), `${selector} could not be clicked`));
      await this.#guard(element.press(press.key, { timeout: this.#left() }), `${press.key} could not be pressed in ${selector}`);
      await this.#cleared(element, selector);
      this.confirmed = true;
    } finally {
      void element.dispose().catch(noop);
    }
  }

  async #cleared(element: ElementHandle, selector: string): Promise<void> {
    const until = Date.now() + ACT_SETTLE_MS;
    do {
      if (await element.evaluate(isEmptyField).catch(() => false)) return;
      await this.#guard(new Promise((resolve) => setTimeout(resolve, 100)), "");
    } while (Date.now() < until);
    throw new Stop("not-confirmed", `${this.#where}: ${selector} did not clear after the key, so the send is not confirmed.`);
  }

  async #settle(): Promise<void> {
    if (!this.#window?.open) return;
    const left = this.#clickedAt + ACT_SETTLE_MS - Date.now();
    if (left > 0) await this.#guard(new Promise((resolve) => setTimeout(resolve, left)), "");
    while (this.#window.open && !this.#quiet()) await this.#guard(new Promise((resolve) => setTimeout(resolve, 100)), "");
  }

  async #actingElement(selector: string, readBack: { raw: Raw; readBack: ReadBackRequest[] }) {
    const target = await this.#onCheckedDocument(selector);
    const element = await this.#guard(target.elementHandle({ timeout: this.#left() }), `${selector} is not on the page`);
    try {
      await this.#guard(element.click({ trial: true, timeout: this.#left() }), `${selector} could not be clicked`);
      await this.#onCheckedDocument(selector, readBack);
      return element;
    } catch (error) {
      void element.dispose().catch(noop);
      throw error;
    }
  }

  async #onCheckedDocument(selector: string, readBack?: { raw: Raw; readBack: ReadBackRequest[] }) {
    if (this.#checkedAt !== this.#documents) await this.#check();
    const target = this.#page.locator(this.#selector(selector)).first();
    await this.#guard(target.scrollIntoViewIfNeeded({ timeout: this.#left() }), `${selector} is not on the page`);
    const { source, account } = this.#held;
    const check = runCheck(source, this.#held.unnamed());
    const now = await this.#guard(read(this.#page, { check, readBack: readBack?.readBack, input: this.#request.input, results: this.#scope }), "the page could not be read");
    if (this.#checkedAt !== this.#documents || now.document !== this.#checkedDocument) {
      throw new Stop("incomplete", `${this.#where}: another document arrived since the account check.`);
    }
    this.#judge(accountState(now, source.account, account.name, this.#clock(now)));
    this.#nameFrom(now);
    if (readBack && now.url !== readBack.raw.url) throw new Stop("incomplete", `${this.#where}: the page went to another address since it was read back.`);
    if (readBack && JSON.stringify(now.readBack) !== JSON.stringify(readBack.raw.readBack)) {
      throw new Stop("read-back", `${this.#where}: the page changed what it shows or will send after it was read back.`);
    }
    return target;
  }

  async #extract(fields: Fields): Promise<Record<string, unknown>> {
    return this.#shape(fields, await this.#complete(fields));
  }

  async #returned(fields: Fields): Promise<Record<string, unknown>> {
    const list = listOf(fields);
    if (!list) return this.#extract(fields);
    const { more, empty } = this.#op;
    const limit = listLimit(this.#op, this.#scope);
    const extra: Fields = {};
    if (empty) extra[EMPTY] = empty.selector === undefined ? { page: "body", default: "" } : empty.text === undefined ? { page: empty.selector, get: "exists" } : { page: empty.selector, default: "" };
    if (more && "next" in more) extra[NEXT] = { page: more.next, get: "exists" };
    const all = { ...fields, ...extra };
    const shows = (raw: Raw, name: string) => {
      const value = raw.values?.[name]?.[0];
      return empty?.text === undefined || name === NEXT ? value === true : typeof value === "string" && value.includes(empty.text);
    };
    const rows = new Map<string, unknown>(this.#from?.rows ?? []);
    if (more) (this.#rows = rows, this.#listName = list.name);
    const listed: unknown[] = [];
    const rowsOf = async (raw: Raw) => (await this.#shape(fields, raw))[list.name] as Array<Record<string, unknown>>;
    const keyOf = (row: Record<string, unknown>) => JSON.stringify(row[more!.key]);
    const merge = async (raw: Raw) => {
      const found = await rowsOf(raw);
      if (!more) return void listed.push(...found);
      let added = 0;
      for (const row of found) {
        const key = keyOf(row);
        if (!rows.has(key)) (rows.set(key, row), added++);
      }
      return added;
    };
    let raw = await this.#complete(all);
    await merge(raw);
    if (more) {
      try {
        let idle = 0;
        while (rows.size < limit) {
          if ("scroll" in more) {
            await this.#scroll(more.scroll);
            raw = await this.#complete(all);
            if ((await merge(raw))! > 0) idle = 0;
            else if (++idle >= IDLE_SCROLLS) break;
          } else {
            if (!shows(raw, NEXT)) break;
            const before = { document: raw.document, keys: new Set((await rowsOf(raw)).map(keyOf)) };
            await this.#click(more.next);
            raw = await this.#turned(all, async (next) => (await rowsOf(next)).map(keyOf), before);
            await merge(raw);
          }
        }
        this.#end = rows.size < limit || (rows.size === limit && "next" in more && !shows(raw, NEXT));
      } catch (e) {
        if (!(e instanceof Stop && e.budget && rows.size > 0)) throw e;
        this.#end = false;
      }
    }
    const found = more ? [...rows.values()] : listed;
    if (!found.length && !(empty && shows(raw, EMPTY))) {
      if (await this.#closedShadowRoot()) throw new Stop("closed-shadow-root", `${this.#where}: the list is empty, and the page holds a closed shadow root, which no reader can look into.`);
      throw new Stop("incomplete", `${this.#where}: the list is empty, and the page does not show that it is empty.`);
    }
    return { [list.name]: found.slice(0, limit) };
  }

  /**
   * A site that draws the next page in place, without a new document, can look complete before it has drawn it, or
   * draw the page shown again meanwhile (Gmail, when mail comes in).
   */
  async #turned(fields: Fields, keysOf: (raw: Raw) => Promise<string[]>, before: { document: string; keys: Set<string> }): Promise<Raw> {
    for (;;) {
      const raw = await this.#complete(fields);
      if (raw.document !== before.document) return raw;
      const keys = await keysOf(raw);
      if (keys.filter((key) => before.keys.has(key)).length * 2 <= keys.length) return raw;
      await this.#guard(new Promise((resolve) => setTimeout(resolve, STABLE_MS)), "");
    }
  }

  async #scroll(selector: string): Promise<void> {
    const target = this.#page.locator(this.#selector(selector)).first();
    await this.#guard(target.scrollIntoViewIfNeeded({ timeout: this.#left() }), `${selector} is not on the page`);
    const box = await this.#guard(target.boundingBox({ timeout: this.#left() }), `${selector} is not on the page`);
    if (!box) throw new Stop("incomplete", `${this.#where}: ${selector} is not shown.`);
    const [width, height] = await this.#guard(this.#page.evaluate(() => [innerWidth, innerHeight]), "the page is gone");
    const top = Math.max(box.y, 0);
    const bottom = Math.min(box.y + box.height, height);
    const left = Math.max(box.x, 0);
    const right = Math.min(box.x + box.width, width);
    await this.#guard(this.#page.mouse.move((left + right) / 2, (top + bottom) / 2), "the page is gone");
    await this.#guard(this.#page.mouse.wheel(0, Math.max(bottom - top, 100) * 0.9), "the page is gone");
  }

  async #check(): Promise<void> {
    await this.#complete(undefined);
  }

  async #complete(extract: Fields | undefined, readBack?: ReadBackRequest[]): Promise<Raw> {
    const { source, account } = this.#held;
    const check = runCheck(source, this.#held.unnamed());
    let previous: string | undefined;
    for (;;) {
      const documents = this.#documents;
      const since = Date.now();
      let raw: Raw | undefined;
      try {
        raw = await this.#guard(read(this.#page, { check, extract, readBack, input: this.#request.input, results: this.#scope }), "the page could not be read");
      } catch (e) {
        if (!(e instanceof Stop) || this.#stoppedBy) throw e;
        if (!GONE.test(e.message)) throw e;
      }
      const holding = this.#holding();
      if (raw && !holding && documents === this.#documents) {
        const key = JSON.stringify(raw);
        if (key === previous) {
          const state = accountState(raw, source.account, account.name, this.#clock(raw));
          if (state !== "none") {
            this.#judge(state);
            this.#nameFrom(raw);
            this.#checkedAt = documents;
            this.#checkedDocument = raw.document;
            return raw;
          }
        }
        previous = key;
      } else {
        previous = undefined;
      }
      await this.#guard(new Promise((resolve) => setTimeout(resolve, STABLE_MS)), "");
      if (holding) this.#holders.set(holding, (this.#holders.get(holding) ?? 0) + Date.now() - since);
    }
  }

  #nameFrom(raw: Raw): void {
    const { source } = this.#held;
    if (source.accountOpen !== undefined || source.account === undefined || !raw.unnamed || !this.#held.unnamed()) return;
    const name = plainName(accountText(raw, source.account, this.#clock(raw)));
    if (name) this.#held.named(name);
  }

  #judge(state: ReturnType<typeof accountState>): void {
    if (state === "account") return;
    if (state === "challenge") throw new Stop("challenge", `${this.#where}: the site asks for a person (a robot check or a second step).`);
    if (state === "signedOut") throw new Stop("signed-out", `${this.#where}: the site shows that nobody is signed in.`);
    throw new Stop("other-account", `${this.#where}: the page shows another account than ${this.#held.account.name}.`);
  }

  #quiet(): boolean {
    return this.#holding() === undefined;
  }

  #holding(): string | undefined {
    const now = Date.now();
    for (const [request, since] of this.#open) {
      const type = request.resourceType();
      if (type === "eventsource" || type === "websocket" || type === "image" || now - since >= LONG_REQUEST_MS) continue;
      return withoutQuery(request.url());
    }
    return undefined;
  }

  async #closedShadowRoot(): Promise<boolean> {
    if (this.#request.signal?.aborted) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), PAGE_SHAPE_MS)));
    timer!.unref();
    try {
      return await Promise.race([hasClosedShadowRoot(this.#page).catch(() => false as const), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** A page may write the browser's language whatever it declares. */
  async #shape(fields: Fields, raw: Raw): Promise<Record<string, unknown>> {
    const clock = this.#clock(raw);
    const convert = (locale: string, closedShadowRoot?: boolean) =>
      shape(fields, raw.values ?? {}, { url: raw.url, clock: { ...clock, locale }, closedShadowRoot });
    try {
      try {
        return convert(clock.locale);
      } catch (e) {
        if (e instanceof MissingValue && clock.locale !== this.#held.language) return convert(this.#held.language);
        throw e;
      }
    } catch (e) {
      if (e instanceof MissingValue) {
        if (await this.#closedShadowRoot()) {
          try {
            convert(clock.locale !== this.#held.language ? this.#held.language : clock.locale, true);
          } catch (withShadow) {
            if (withShadow instanceof MissingValue) throw new Stop(withShadow.reason, `${this.#where}: ${withShadow.message}`);
          }
        }
        throw new Stop(e.reason, `${this.#where}: ${e.message}`);
      }
      throw e;
    }
  }

  #clock(raw: Raw): Clock {
    return { now: Date.now(), locale: languageOf(raw.lang) ?? this.#held.language, timeZone: this.#held.timeZone };
  }

  #selector(selector: string): string {
    try {
      return fillSelector(selector, this.#scope);
    } catch (e) {
      throw new Stop("incomplete", `${this.#where}: ${(e as Error).message}.`);
    }
  }

  #allowed(url: string): boolean {
    return this.#held.source.operationOrigins.includes(originOf(url));
  }

  #left(): number {
    return Math.max(1, this.#deadline - Date.now());
  }

  async #guard<T>(work: Promise<T>, what: string): Promise<T> {
    work.catch(noop);
    try {
      return await Promise.race([work, this.#stopped]);
    } catch (e) {
      if (e instanceof Stop) throw e;
      if (this.#stoppedBy) throw this.#stoppedBy;
      const message = String((e as Error).message ?? e).split("\n")[0];
      throw new Stop("incomplete", `${this.#where}: ${what}: ${message}`);
    }
  }
}

/**
 * Chromium's text of a contenteditable box filled with an empty line holds two (`a\n\nb` reads `a\n\n\nb`) and one
 * space for two.
 */
const plain = (text: string) =>
  text.replace(/\r\n?/g, "\n").split("\n").map((line) => line.replace(/[^\S\n]+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();

export function fillText(template: string, scope: Scope, where: string): string | undefined {
  const values = placeholders(template).map((path) => lookup(path, scope));
  if (values.some((v) => v === undefined || v === null || v === "")) return undefined;
  if (values.some((v) => typeof v === "object")) throw new Stop("incomplete", `${where}: a value to fill in is not text.`);
  const text = String(fill(template, scope));
  return text === "" ? undefined : text;
}

const entriesOf = (value: string) => value.split(",").map((t) => t.trim()).filter((t) => t !== "");

function holdsFocusAndText(el: Element, want: string): boolean {
  const same = (text: string) => text.replace(/\s+/g, " ").trim();
  const active = el.ownerDocument.activeElement;
  const text = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : (el as HTMLElement).innerText;
  return (active === el || el.contains(active)) && same(text) === same(want);
}

function isEmptyField(el: Element): boolean {
  const text = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el.value : (el as HTMLElement).innerText;
  return el.isConnected && !text.trim();
}

export function sameAsApproved(found: Exclude<ReadBack, { found: number }>, wanted: string): boolean {
  if (Array.isArray(found)) return JSON.stringify(found) === JSON.stringify(entriesOf(wanted));
  if (typeof found === "object") return plain(found.text) === plain(wanted);
  return found === wanted;
}

export function languageOf(lang: string): string | undefined {
  try {
    const [tag] = Intl.getCanonicalLocales(lang.trim());
    return tag && /^[a-z]{2,3}(-|$)/.test(tag) && !tag.startsWith("und") ? tag : undefined;
  } catch {
    return undefined;
  }
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "null";
  }
}

export const HIDDEN_PICTURE = "yce:picture";
const PAGE_SHAPE_MS = 3000;
const MAX_PAGE_SHAPE = 24 * 1024;

function pageShape(most: number): string {
  const VALUED = ["role", "type", "name", "data-testid"];
  const SKIP = new Set(["script", "style", "noscript", "template", "link", "meta"]);
  const clean = (v: string) => v.split(/\s+/).filter((t) => t && t.length <= 40 && !t.includes("@")).map((t) => t.replace(/\d{4,}/g, "…"));
  const own = (el: Element) => [...el.childNodes].reduce((n, c) => n + (c.nodeType === 3 ? (c.textContent ?? "").trim().length : 0), 0);
  const label = (el: Element) => {
    let s = el.localName;
    const id = clean(el.id).join("");
    if (id) s += `#${id}`;
    const classes = clean(el.getAttribute("class") ?? "");
    if (classes.length) s += `.${classes.join(".")}`;
    for (const a of VALUED) {
      const v = el.getAttribute(a);
      if (v !== null) s += clean(v).length ? `[${a}=${clean(v).join(" ")}]` : `[${a}]`;
    }
    const others = [...el.attributes].map((a) => a.name).filter((n) => n !== "id" && n !== "class" && n !== "style" && !VALUED.includes(n)).slice(0, 8);
    if (others.length) s += `[${others.join(" ")}]`;
    return s;
  };
  type Node = { line: string; key: string; children: Node[] };
  const walk = (el: Element, depth: number): Node => {
    const text = own(el);
    const line = `${label(el)}${text ? ` text(${text})` : ""}`;
    const root = (el as Element & { shadowRoot?: ShadowRoot | null }).shadowRoot;
    const kids = depth > 40 || el.localName === "svg" ? [] : [...(root ? [...root.children] : []), ...el.children].filter((c) => !SKIP.has(c.localName));
    const children = kids.map((c) => walk(c, depth + 1));
    const key = `${label(el)}${text ? " text" : ""}(${children.map((c) => c.key).join(",")})`;
    return { line, key, children };
  };
  const out: string[] = [];
  let size = 0;
  const write = (node: Node, indent: string, times: number) => {
    if (size > most) return;
    const line = `${indent}${node.line}${times > 1 ? ` ×${times}` : ""}`;
    size += line.length + 1;
    out.push(size > most ? `${indent}… cut` : line);
    for (let i = 0; i < node.children.length; ) {
      let n = 1;
      while (node.children[i + n]?.key === node.children[i]!.key) n++;
      write(node.children[i]!, `${indent}  `, n);
      i += n;
    }
  };
  write(walk(document.body ?? document.documentElement, 0), "", 1);
  return out.join("\n");
}
