import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright-core";
import { Refusal } from "../errors.ts";

const CHROMIUM = "/usr/bin/chromium";
/** A name no resolver answers. */
const ORIGIN = "https://render.invalid";
const MOST = 6;
const TIMEOUT_MS = 30_000;
const LOOKS = ["glass", "paper"];
const BACKDROP = { glass: "#2a3140", paper: "#F8EBB8" };

const protocolFile = (name: string) => fileURLToPath(import.meta.resolve(`@yourcanvas/protocol/${name}`));
const here = (name: string) => path.join(import.meta.dirname, name);

let files: Map<string, { type: string; body: Buffer }> | undefined;
function pageFiles() {
  files ??= new Map([
    ["/", { type: "text/html; charset=utf-8", body: Buffer.from(PAGE) }],
    ["/render.js", { type: "text/javascript", body: readFileSync(protocolFile("view")) }],
    ["/view.css", { type: "text/css", body: readFileSync(protocolFile("view.css")) }],
    ["/page.js", { type: "text/javascript", body: readFileSync(here("page.js")) }],
    ["/fonts/bricolage-grotesque.woff2", { type: "font/woff2", body: readFileSync(here("fonts/bricolage-grotesque-latin-opsz-normal.woff2")) }],
    ["/fonts/instrument-sans.woff2", { type: "font/woff2", body: readFileSync(here("fonts/instrument-sans-latin-wght-normal.woff2")) }],
  ]);
  return files;
}

const PAGE = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/view.css">
<style>
@font-face{font-family:"Bricolage Grotesque";src:url("/fonts/bricolage-grotesque.woff2") format("woff2");font-weight:200 800;font-display:block}
@font-face{font-family:"Instrument Sans";src:url("/fonts/instrument-sans.woff2") format("woff2");font-weight:400 700;font-display:block}
html,body{margin:0}body{padding:16px;display:inline-block}#cell{position:relative}
</style></head><body><div id="cell"></div><script type="module" src="/page.js"></script></body></html>`;

export interface Drawing {
  view: Record<string, unknown>;
  label?: string;
  sub?: string;
  foot?: string;
  bare?: boolean;
  width: number;
  height: number;
}

export interface RenderRequest {
  look: "glass" | "paper";
  lang?: string;
  timeZone?: string;
  now?: number;
  picture?: boolean;
  drawings: Drawing[];
}

const knownZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const words = (v: unknown, most: number) => v === undefined || (typeof v === "string" && v.length <= most);
const side = (v: unknown) => Number.isInteger(v) && (v as number) >= 80 && (v as number) <= 1440;

export function renderRequest(body: Record<string, unknown>): RenderRequest {
  const { look, lang, timeZone, now, picture, drawings } = body;
  if (!LOOKS.includes(look as string)) throw new Refusal(400, `look is one of ${LOOKS.join(", ")}.`);
  if (lang !== undefined && !(typeof lang === "string" && /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(lang))) throw new Refusal(400, "lang is a language tag, such as en-GB.");
  if (timeZone !== undefined && !(typeof timeZone === "string" && timeZone.length <= 60 && knownZone(timeZone))) throw new Refusal(400, "timeZone is a time zone, such as Europe/Amsterdam.");
  if (now !== undefined && !Number.isFinite(now)) throw new Refusal(400, "now is a time in milliseconds.");
  if (picture !== undefined && typeof picture !== "boolean") throw new Refusal(400, "picture is true or false.");
  if (!Array.isArray(drawings) || drawings.length < 1 || drawings.length > MOST) throw new Refusal(400, `drawings is one to ${MOST} drawings.`);
  drawings.forEach((d, i) => {
    const known = ["view", "label", "sub", "foot", "bare", "width", "height"];
    if (!isObject(d) || Object.keys(d).some((k) => !known.includes(k)) || !isObject(d.view) || typeof d.view.type !== "string") throw new Refusal(400, `drawings[${i}] is { view, width, height, label?, sub?, foot?, bare? }, its view resolved.`);
    if (!words(d.label, 30) || !words(d.sub, 30) || !words(d.foot, 80) || (d.bare !== undefined && typeof d.bare !== "boolean")) throw new Refusal(400, `drawings[${i}]'s label and sub are at most 30 characters, its foot 80.`);
    if (!side(d.width) || !side(d.height)) throw new Refusal(400, `drawings[${i}]'s width and height are whole pixels from 80 to 1440.`);
  });
  return { look: look as RenderRequest["look"], ...(lang ? { lang: lang as string } : {}), ...(timeZone ? { timeZone: timeZone as string } : {}), ...(now !== undefined ? { now: now as number } : {}), ...(picture ? { picture: true } : {}), drawings: drawings as Drawing[] };
}

export interface Rendered {
  drawings: Array<{ findings: string[]; text: string; picture?: string }>;
}

let queue: Promise<unknown> = Promise.resolve();

export function render(request: RenderRequest, executablePath = CHROMIUM, timeoutMs = TIMEOUT_MS): Promise<Rendered> {
  const run = queue.then(() => drawAll(request, executablePath, timeoutMs), () => drawAll(request, executablePath, timeoutMs));
  queue = run.catch(() => {});
  return run;
}

const NOWHERE_PROXY = "socks5://127.0.0.1:9";

function launch(executablePath: string, timeoutMs: number): Promise<Browser> {
  return chromium.launch({
    executablePath, headless: true, chromiumSandbox: true,
    args: [`--proxy-server=${NOWHERE_PROXY}`, "--proxy-bypass-list=<-loopback>", "--disable-shared-workers", "--disable-background-networking", "--no-first-run"],
    timeout: timeoutMs,
  }).catch(() => {
    throw new Refusal(503, "The engine could not start its browser to draw the widget.");
  });
}

async function pageOf(browser: Browser, look: RenderRequest["look"], lang: string, timeZone: string): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1500, height: 1500 }, deviceScaleFactor: 1, locale: lang, timezoneId: timeZone, serviceWorkers: "block", acceptDownloads: false });
  const own = pageFiles();
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const file = url.origin === ORIGIN ? own.get(url.pathname) : undefined;
    return file ? route.fulfill({ status: 200, contentType: file.type, body: file.body }) : route.abort("blockedbyclient");
  });
  const page = await context.newPage();
  await page.goto(`${ORIGIN}/`);
  await page.waitForFunction(() => typeof (globalThis as any).draw === "function");
  await page.evaluate(([look, backdrop]) => {
    const body = (globalThis as any).document.body;
    body.className = `look-${look}`;
    body.style.background = backdrop;
  }, [look, BACKDROP[look]]);
  return page;
}

export async function renderPage(executablePath = CHROMIUM, look: RenderRequest["look"] = "glass", lang = "en", timeZone = "UTC"): Promise<{ page: Page; close(): Promise<void> }> {
  const browser = await launch(executablePath, TIMEOUT_MS);
  const close = () => browser.close().catch(() => {});
  try {
    return { page: await pageOf(browser, look, lang, timeZone), close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function drawAll(request: RenderRequest, executablePath: string, timeoutMs: number): Promise<Rendered> {
  const options = { lang: request.lang ?? "en", timeZone: request.timeZone ?? "UTC", now: request.now ?? Date.now() };
  const late = new Refusal(503, "The engine could not draw the widget in time.");
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const deadline = Date.now() + timeoutMs;
  const clock = new Promise<never>((_, reject) => (timer = setTimeout(() => ((timedOut = true), reject(late)), timeoutMs)));
  let browser: Browser | undefined;
  const work = (async () => {
    browser = await launch(executablePath, timeoutMs).catch((error: unknown) => {
      throw Date.now() >= deadline ? late : error;
    });
    if (timedOut) throw late;
    const page = await pageOf(browser, request.look, options.lang, options.timeZone);
    const drawings: Rendered["drawings"] = [];
    for (const drawing of request.drawings) {
      const { findings, text } = await page.evaluate(([d, o]) => (globalThis as any).draw(d, o), [drawing, options] as const) as { findings: string[]; text: string };
      const picture = request.picture ? (await page.locator("#cell").screenshot({ type: "png" })).toString("base64") : undefined;
      drawings.push({ findings, text, ...(picture ? { picture } : {}) });
    }
    return { drawings };
  })();
  void work.catch(() => {}).finally(() => timedOut && browser?.close().catch(() => {}));
  try {
    return await Promise.race([work, clock]);
  } catch (error) {
    if (error instanceof Refusal) throw error;
    throw late;
  } finally {
    clearTimeout(timer);
    const closing = browser?.close().catch(() => {});
    if (!timedOut) await closing;
  }
}
