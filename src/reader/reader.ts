// Runs in an isolated world of its own, so the page's overrides of the DOM's functions do not reach it. No code from a
// package runs.
import type { CDPSession, Page } from "playwright-core";
import { fillSelector, type Scope } from "@yourcanvas/protocol/format/templates";
import type { AccountField, Field, Fields, RowMatch } from "@yourcanvas/protocol/format/types";
import { type Clock, MissingValue, valueOfField } from "@yourcanvas/protocol/format/conversions";

interface PageRead {
  check: AccountCheck;
  extract?: Fields;
  input?: Record<string, unknown>;
  results?: Record<string, unknown>;
  readBack?: Array<ReadBackRequest>;
}

export interface AccountCheck {
  challenge?: string;
  signedOut: string;
  account?: AccountField | AccountField[];
  signedIn?: string;
  unnamed?: boolean;
  storageOrigins?: string[];
}

export const runCheck = (
  source: { challenge?: string; signedOut: string; account?: AccountField | AccountField[]; signedIn?: string; accountOpen?: unknown; operationOrigins: string[]; login: { url: string } },
  unnamed = false,
): AccountCheck => ({
  ...(source.challenge === undefined ? {} : { challenge: source.challenge }),
  signedOut: source.signedOut,
  ...(source.account === undefined ? {} : { account: source.account }),
  ...(source.signedIn === undefined ? {} : { signedIn: source.signedIn }),
  ...(unnamed || source.accountOpen !== undefined || source.account === undefined ? { unnamed: true } : {}),
  storageOrigins: [...new Set([...source.operationOrigins, URL.parse(source.login.url)?.origin ?? ""])].filter(Boolean),
});

export interface Raw {
  url: string;
  document: string;
  lang: string;
  state: "challenge" | "signedOut" | "account" | "none";
  account?: unknown[];
  unnamed?: true;
  values?: Record<string, unknown[]>;
  readBack?: Array<ReadBack>;
  closedShadowRoot?: true;
}

export interface ReadBackRequest {
  selector: string;
  entries?: string;
  get?: string;
  without?: string;
}

export type ReadBack = string | { text: string } | string[] | { found: number };

export async function read(page: Page, request: PageRead): Promise<Raw> {
  const scope: Scope = { ...request.results, input: request.input ?? {} };
  const description = {
    challenge: request.check.challenge === undefined ? null : selector(request.check.challenge, scope),
    signedOut: selector(request.check.signedOut, scope),
    signedIn: request.check.signedIn === undefined ? null : selector(request.check.signedIn, scope),
    unnamed: !!request.check.unnamed,
    storageOrigins: request.check.storageOrigins ?? [],
    account: request.check.account === undefined ? [] : [request.check.account].flat().map((f) => ("storage" in f ? { storage: f.storage } : field(f, scope))),
    extract: request.extract === undefined ? null : fields(request.extract, scope),
    readBack: request.readBack === undefined ? null : request.readBack.map((r) => ({
      selector: selector(r.selector, scope), entries: r.entries === undefined ? null : selector(r.entries, scope),
      get: r.get === undefined ? null : r.get.slice(1), without: r.without === undefined ? null : selector(r.without, scope),
    })),
  };
  return (await inPage(page, `(${pageReader.toString()})(${JSON.stringify(description)})`)) as Raw;
}

export function accountState(raw: Raw, account: AccountField | AccountField[] | undefined, name: string, clock: Clock): Raw["state"] | "otherAccount" {
  if (raw.state !== "account") return raw.state;
  if (raw.unnamed) return "account";
  const text = accountText(raw, account, clock);
  if (text === undefined) return "none";
  return holdsName(text, name) ? "account" : "otherAccount";
}

export function accountText(raw: Raw, account: AccountField | AccountField[] | undefined, clock: Clock): string | undefined {
  if (account === undefined) return undefined;
  for (const [i, alternative] of [account].flat().entries()) {
    try {
      const text = String(valueOfField(alternative as Field, [raw.account?.[i]], { url: raw.url, clock }, "account")).trim();
      if (text) return text;
    } catch (e) {
      if (!(e instanceof MissingValue)) throw e;
    }
  }
  return undefined;
}

export function plainName(text: string | undefined): string | undefined {
  const name = text?.trim();
  if (!name || name.length > 120 || /[\p{Cc}\u2028\u2029]/u.test(name)) return undefined;
  if (/^[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}$/.test(name) || /[\w-]{60,}/.test(name)) return undefined;
  return name;
}

const NAME_CHARACTER = /[\p{L}\p{N}\p{M}_+@-]/u;
const continues = (text: string, i: number, step: 1 | -1): boolean =>
  (NAME_CHARACTER.test(text[i] ?? "") && !(step === -1 && text[i] === "@")) ||
  (text[i] === "." && NAME_CHARACTER.test(text[i + step] ?? ""));

export function holdsName(text: string, name: string): boolean {
  const hay = text.toLowerCase();
  const needle = name.trim().toLowerCase();
  if (!needle) return false;
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + 1)) {
    if (!continues(hay, at - 1, -1) && !continues(hay, at + needle.length, 1)) return true;
  }
  return false;
}

interface Compiled {
  text: string;
  groups: Array<Array<[string, string]>>;
}

export function splitSelector(text: string): Compiled {
  const groups: Array<Array<[string, string]>> = [];
  let group: Array<[string, string]> = [];
  let compound = "";
  let combinator = "";
  let depth = 0;
  let quote = "";
  const bad = () => new Error(`the selector ${text} is not valid`);
  const end = () => {
    if (!compound) {
      if (combinator.trim()) throw bad();
      return;
    }
    group.push([group.length ? combinator.trim() || " " : "", compound]);
    compound = "";
    combinator = "";
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\\") {
      // An escape: one character, or up to six hex digits and the one space that may end them.
      let j = i + 1;
      while (j < text.length && j - i <= 6 && /[0-9a-f]/i.test(text[j]!)) j++;
      if (j === i + 1) j = Math.min(i + 2, text.length);
      else if (text[j] === " ") j++;
      compound += text.slice(i, j);
      i = j - 1;
    } else if (quote) {
      compound += c;
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") {
      compound += c;
      quote = c;
    } else if (c === "(" || c === "[") {
      compound += c;
      depth++;
    } else if (c === ")" || c === "]") {
      compound += c;
      depth--;
    } else if (depth > 0) {
      compound += c;
    } else if (c === ",") {
      end();
      if (!group.length || combinator.trim()) throw bad();
      combinator = "";
      groups.push(group);
      group = [];
    } else if (c === " " || c === "\t" || c === "\n" || c === ">" || c === "+" || c === "~") {
      if (compound) end();
      if (!group.length && c !== " " && c !== "\t" && c !== "\n") throw bad();
      combinator += c;
    } else {
      compound += c;
    }
  }
  end();
  if (quote || depth !== 0 || !group.length || combinator.trim()) throw bad();
  groups.push(group);
  return { text, groups };
}

const selector = (text: string, scope: Scope) => splitSelector(fillSelector(text, scope));

const rowMatch = (m: RowMatch, scope: Scope) =>
  typeof m === "string" ? { sel: selector(m, scope) } : { text: m.text, css: m.css === undefined ? null : selector(m.css, scope) };

function field(f: Field, scope: Scope): unknown {
  const out: Record<string, unknown> = {};
  for (const key of ["css", "up", "page", "self", "without"] as const) if (f[key] !== undefined) out[key] = selector(f[key], scope);
  if (f.skip !== undefined) out.skip = rowMatch(f.skip, scope);
  if (f.only !== undefined) out.only = rowMatch(f.only, scope);
  if (f.get !== undefined) out.get = f.get;
  if (f.type === "picture") out.picture = true;
  if (f.each !== undefined) out.each = fields(f.each, scope);
  return out;
}

function fields(map: Fields, scope: Scope): unknown {
  return Object.fromEntries(Object.entries(map).map(([name, f]) => [name, [f].flat().map((one) => field(one, scope))]));
}

const sessions = new WeakMap<Page, { cdp: CDPSession; world?: number }>();

async function inPage(page: Page, expression: string): Promise<unknown> {
  let s = sessions.get(page);
  if (!s) sessions.set(page, (s = { cdp: await page.context().newCDPSession(page) }));
  for (let attempt = 0; ; attempt++) {
    if (s.world === undefined) {
      const { frameTree } = await s.cdp.send("Page.getFrameTree");
      s.world = (await s.cdp.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "yce-reader" })).executionContextId;
    }
    try {
      const { result, exceptionDetails } = await s.cdp.send("Runtime.evaluate", { expression, contextId: s.world, returnByValue: true, awaitPromise: true });
      if (exceptionDetails) throw new Error(String(exceptionDetails.exception?.description ?? exceptionDetails.text).split("\n")[0]);
      return result.value;
    } catch (e) {
      // A new document has its own worlds: make the reader's again, once.
      if (attempt === 0 && /Cannot find context/.test((e as Error).message)) {
        s.world = undefined;
        continue;
      }
      throw e;
    }
  }
}

export const inIsolatedWorld = <A>(page: Page, fn: (arg: A) => unknown, arg: A): Promise<unknown> => inPage(page, `(${fn.toString()})(${JSON.stringify(arg)})`);

export async function heldBytes(page: Page, address: string, most: number): Promise<Buffer | null> {
  const read = async ({ address, most }: { address: string; most: number }) => {
    try {
      const blob = await (await fetch(address)).blob();
      if (blob.size === 0 || blob.size > most) return null;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let text = "";
      for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return btoa(text);
    } catch {
      return null;
    }
  };
  const got = await inIsolatedWorld(page, read, { address, most }).catch(() => null);
  return typeof got === "string" ? Buffer.from(got, "base64") : null;
}

type DomNode = { shadowRoots?: Array<DomNode & { shadowRootType?: string }>; children?: DomNode[] };

export async function hasClosedShadowRoot(page: Page): Promise<boolean> {
  let s = sessions.get(page);
  if (!s) sessions.set(page, (s = { cdp: await page.context().newCDPSession(page) }));
  const { root } = await s.cdp.send("DOM.getDocument", { depth: -1, pierce: true });
  await s.cdp.send("DOM.disable").catch(() => {});
  const walk = (node: DomNode): boolean =>
    (node.shadowRoots ?? []).some((r) => r.shadowRootType === "closed" || walk(r)) || (node.children ?? []).some(walk);
  return walk(root as DomNode);
}

function pageReader(d: any): unknown {
  type Sel = { text: string; groups: Array<Array<[string, string]>> };
  const parent = (el: Element): Element | null => {
    if (el.parentElement) return el.parentElement;
    const node = el.parentNode;
    return node && node.nodeType === 11 ? (node as ShadowRoot).host : null;
  };
  const roots: ShadowRoot[] = [];
  const collect = (tree: Document | ShadowRoot) => {
    for (const el of Array.from(tree.querySelectorAll("*"))) {
      if (el.shadowRoot) {
        roots.push(el.shadowRoot);
        collect(el.shadowRoot);
      }
    }
  };
  collect(document);
  const probe = document.createDocumentFragment();
  const valid = (sel: Sel) => {
    for (const group of sel.groups) {
      for (const [, compound] of group) {
        try {
          probe.querySelector(compound);
        } catch {
          throw new Error(`the selector ${sel.text} is not valid`);
        }
      }
    }
  };
  const at = (el: Element, group: Array<[string, string]>, i: number): boolean => {
    const [, compound] = group[i]!;
    if (!el.matches(compound)) return false;
    if (i === 0) return true;
    const combinator = group[i]![0];
    if (combinator === ">") {
      const p = parent(el);
      return !!p && at(p, group, i - 1);
    }
    if (combinator === "+") {
      const s = el.previousElementSibling;
      return !!s && at(s, group, i - 1);
    }
    if (combinator === "~") {
      for (let s = el.previousElementSibling; s; s = s.previousElementSibling) if (at(s, group, i - 1)) return true;
      return false;
    }
    for (let a = parent(el); a; a = parent(a)) if (at(a, group, i - 1)) return true;
    return false;
  };
  const matches = (el: Element, sel: Sel) => sel.groups.some((group) => at(el, group, group.length - 1));
  const inside = (el: Element, scope: Element) => {
    for (let a: Element | null = el; a; a = parent(a)) if (a === scope) return true;
    return false;
  };
  const query = (scope: Element | Document, sel: Sel): Element[] => {
    valid(sel);
    const last = sel.groups.map((group) => group[group.length - 1]![1]).join(",");
    const trees: Array<Element | Document | ShadowRoot> = [scope];
    for (const r of roots) if (scope === document || inside(r.host, scope as Element)) trees.push(r);
    const found: Element[] = [];
    for (const tree of trees) for (const el of Array.from(tree.querySelectorAll(last))) if (matches(el, sel)) found.push(el);
    return found;
  };
  // A site that draws emoji as pictures (WhatsApp, X) keeps the emoji in the picture's alt, which innerText leaves out:
  // such a picture reads as its alt. Only an alt without letters or digits counts, so a photo's description does not.
  const emoji = (el: Element) => el.localName === "img" && !!(el as HTMLImageElement).alt && !/[\p{L}\p{N}]/u.test((el as HTMLImageElement).alt);
  const NOTHING = { text: "", groups: [] } as unknown as Sel;
  const textOf = (el: Element): string => Array.from(el.querySelectorAll("img[alt]")).some(emoji)
    ? textWithout(el, NOTHING, true)
    : (el as HTMLElement).innerText ?? el.textContent ?? "";
  const textWithout = (el: Element, sel: Sel, blocks = false) => {
    let text = "";
    const breakLine = () => {
      if (text && !/\n[^\S\n]*$/.test(text)) text += "\n";
    };
    const visit = (node: Element) => {
      const breaks = ["preserve", "preserve-breaks", "break-spaces"].includes(getComputedStyle(node).whiteSpaceCollapse);
      for (const child of Array.from(node.childNodes)) {
        if (child.nodeType === 3) text += breaks ? (child as Text).data : (child as Text).data.replace(/\n/g, " ");
        else if (child.nodeType !== 1) continue;
        else if ((child as Element).localName === "br" && !(blocks && matches(child as Element, sel))) text += "\n";
        else if (emoji(child as Element) && !matches(child as Element, sel)) text += (child as HTMLImageElement).alt;
        else if (matches(child as Element, sel)) continue;
        else if (!blocks) visit(child as Element);
        else {
          const display = getComputedStyle(child as Element).display;
          if (display === "none") continue;
          const block = !display.startsWith("inline") && display !== "contents";
          if (block) breakLine();
          visit(child as Element);
          if (block) breakLine();
        }
      }
    };
    visit(el);
    let out = "";
    for (const c of text) {
      if (c === "\n") out = out.replace(/ $/, "") + "\n";
      else if (!(c <= " " || c === "\u00a0")) out += c;
      else if (out && !out.endsWith(" ") && !out.endsWith("\n")) out += " ";
    }
    return out.trim();
  };
  const select = (row: Element, f: any): Element[] => {
    if (f.up !== undefined) {
      valid(f.up);
      const ups: Element[] = [];
      for (let a = parent(row); a; a = parent(a)) if (matches(a, f.up)) ups.push(a);
      if (f.css === undefined) return ups;
      return ups[0] ? query(ups[0], f.css) : [];
    }
    if (f.css !== undefined) return query(row, f.css);
    if (f.page !== undefined) return query(document, f.page);
    if (f.self !== undefined) {
      valid(f.self);
      return matches(row, f.self) ? [row] : [];
    }
    return [row];
  };
  const rowMatches = (row: Element, m: any) => {
    if (m.sel) {
      valid(m.sel);
      return matches(row, m.sel);
    }
    const el = m.css ? query(row, m.css)[0] : row;
    return !!el && textOf(el).includes(m.text);
  };
  const value = (row: Element, f: any): unknown => {
    const found = select(row, f);
    if (f.each !== undefined) {
      let rows = found;
      if (f.only) rows = rows.filter((r) => rowMatches(r, f.only));
      if (f.skip) rows = rows.filter((r) => !rowMatches(r, f.skip));
      return rows.map((r) => all(r, f.each));
    }
    if (f.get === "count") return found.length;
    if (f.get === "exists") return found.length > 0;
    const first = found[0];
    if (!first) return null;
    if (f.picture && f.get === undefined) return still(first);
    if (typeof f.get === "string" && f.get.startsWith("@")) return first.getAttribute(f.get.slice(1));
    if (f.without) {
      valid(f.without);
      return textWithout(first, f.without);
    }
    return textOf(first);
  };
  // What a picture field without `get` shows: an image's address, what a canvas draws, a video's poster or else its
  // frame now (at most 1280 pixels a side), or the picture another element's style sets as its background. A canvas or
  // a frame of another origin's pixels cannot be read: then null.
  const still = (el: Element): string | null => {
    if (el.localName === "img") return (el as HTMLImageElement).currentSrc || el.getAttribute("src");
    if (el.localName !== "canvas" && el.localName !== "video") return /url\(\s*(["']?)(.*?)\1\s*\)/.exec(getComputedStyle(el).backgroundImage)?.[2] ?? null;
    const video = el.localName === "video" ? (el as HTMLVideoElement) : null;
    if (video?.poster) return video.poster;
    const [w, h] = video ? [video.videoWidth, video.videoHeight] : [(el as HTMLCanvasElement).width, (el as HTMLCanvasElement).height];
    if (!w || !h || (video && video.readyState < 2)) return null;
    const scale = Math.min(1, 1280 / Math.max(w, h));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(w * scale));
    c.height = Math.max(1, Math.round(h * scale));
    try {
      c.getContext("2d")!.drawImage(el as CanvasImageSource, 0, 0, c.width, c.height);
      return c.toDataURL("image/webp", 0.85);
    } catch {
      return null;
    }
  };
  const all = (row: Element, map: any): Record<string, unknown[]> => {
    const out: Record<string, unknown[]> = {};
    for (const name of Object.keys(map)) out[name] = map[name].map((f: any) => value(row, f));
    return out;
  };
  const top = document.documentElement;
  const base = { url: location.href, document: String(performance.timeOrigin), lang: top.lang };
  if (d.challenge && query(document, d.challenge).length) return { ...base, state: "challenge" };
  if (query(document, d.signedOut).length) return { ...base, state: "signedOut" };
  if (d.signedIn && !query(document, d.signedIn).length) return { ...base, state: "none" };
  const stored = (key: string): string | null => {
    if (!d.storageOrigins.includes(location.origin)) return null;
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  };
  const account = d.account.map((f: { storage?: string }) => (f.storage !== undefined ? stored(f.storage) : value(top, f)));
  const shown = account.some((v: unknown) => (typeof v === "string" ? v.trim() !== "" : v !== null && v !== undefined));
  if (!shown && (!d.unnamed || !d.signedIn)) return { ...base, state: "none" };
  const out: Record<string, unknown> = { ...base, state: "account", account, ...(d.unnamed ? { unnamed: true } : {}) };
  if (d.extract) out.values = all(top, d.extract);
  if (d.readBack) {
    out.readBack = d.readBack.map((r: { selector: Sel; entries: Sel | null; get: string | null; without: Sel | null }) => {
      const found = query(document, r.selector);
      if (found.length !== 1) return { found: found.length };
      const one = found[0] as HTMLInputElement;
      if (r.entries) return query(one, r.entries).map((el) => (r.get === null ? textOf(el).trim() : el.getAttribute(r.get) ?? ""));
      if (r.get !== null) return one.getAttribute(r.get) ?? "";
      if (r.without) return { text: textWithout(one, r.without, true) };
      if (["INPUT", "TEXTAREA", "SELECT"].includes(one.tagName)) return one.value;
      return { text: textOf(one) };
    });
  }
  return out;
}
