import type net from "node:net";
import type { Reason } from "@yourcanvas/protocol/codes";
import { HOST_BRIDGE_LIMITS, type MailBridge } from "./bridge.ts";
import type { ImapSearchAtom } from "./search.ts";

export class ImapError extends Error {
  readonly reason: Reason;
  constructor(reason: Reason, message: string) {
    super(message);
    this.reason = reason;
  }
}

export interface ImapMailbox {
  name: string;
  delimiter: string | null;
  flags: string[];
  selectable: boolean;
}

export interface SelectedMailbox {
  name: string;
  uidvalidity: number;
  exists: number;
  readOnly: boolean;
}

export type Sexp = string | Buffer | null | Sexp[];

export interface ParsedResponse {
  line: string;
  literals: Buffer[];
}

const MAX_RESPONSE_BYTES = HOST_BRIDGE_LIMITS.inBytes;
const CMD_TIMEOUT_MS = 25_000;

/** Decodes IMAP modified UTF-7 (RFC 3501 §5.1.3) for display/comparison when UTF8=ACCEPT is not used. */
export function decodeModifiedUtf7(input: string): string {
  return input.replace(/&([A-Za-z0-9+,]*)-/g, (_m, body: string) => {
    if (body === "") return "&";
    try {
      const b64 = body.replace(/,/g, "/");
      const buf = Buffer.from(b64, "base64");
      let out = "";
      for (let i = 0; i + 1 < buf.length; i += 2) {
        out += String.fromCharCode((buf[i]! << 8) | buf[i + 1]!);
      }
      return out;
    } catch {
      return `&${body}-`;
    }
  });
}

function escapeQuoted(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function isSimpleAscii(s: string): boolean {
  return /^[\x20-\x7e]*$/.test(s);
}

export class ImapClient {
  readonly #socket: net.Socket;
  #buf: Buffer;
  #ended = false;
  #error?: Error;
  #tagNum = 0;
  #caps: Set<string>;
  #utf8Enabled = false;
  #waiter?: { resolve: () => void; reject: (err: Error) => void };
  readonly #onData: (chunk: Buffer) => void;
  readonly #onClose: () => void;
  readonly #onError: (err: Error) => void;

  constructor(bridge: MailBridge) {
    this.#socket = bridge.socket;
    this.#buf = bridge.tail.length ? Buffer.from(bridge.tail) : Buffer.alloc(0);
    this.#caps = new Set(bridge.capabilities.map((c) => c.toUpperCase()));
    this.#onData = (chunk: Buffer) => {
      this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk;
      this.#wake();
    };
    this.#onClose = () => {
      this.#ended = true;
      this.#wake();
    };
    this.#onError = (err: Error) => {
      this.#error = err;
      this.#ended = true;
      this.#wake();
    };
    this.#socket.on("data", this.#onData);
    this.#socket.on("close", this.#onClose);
    this.#socket.on("error", this.#onError);
  }

  get capabilities(): ReadonlySet<string> {
    return this.#caps;
  }

  has(cap: string): boolean {
    return this.#caps.has(cap.toUpperCase());
  }

  #wake(): void {
    const w = this.#waiter;
    if (!w) return;
    this.#waiter = undefined;
    w.resolve();
  }

  #waitMore(deadline: number): Promise<void> {
    if (this.#ended) {
      return Promise.reject(this.#error ?? new ImapError("mail unreachable", "The IMAP connection closed unexpectedly."));
    }
    const left = deadline - Date.now();
    if (left <= 0) return Promise.reject(new ImapError("mail unreachable", "The IMAP server did not answer in time."));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#waiter) {
          this.#waiter = undefined;
          reject(new ImapError("mail unreachable", "The IMAP server did not answer in time."));
        }
      }, left);
      timer.unref();
      this.#waiter = {
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      };
    });
  }

  async #readExact(n: number, deadline: number): Promise<Buffer> {
    while (this.#buf.length < n) {
      if (this.#buf.length > MAX_RESPONSE_BYTES) throw new ImapError("too-large", "The IMAP response is too large.");
      await this.#waitMore(deadline);
    }
    const slice = this.#buf.subarray(0, n);
    this.#buf = this.#buf.subarray(n);
    return slice;
  }

  async #readLineRaw(deadline: number): Promise<string> {
    for (;;) {
      const idx = this.#buf.indexOf(0x0a);
      if (idx >= 0) {
        const end = idx > 0 && this.#buf[idx - 1] === 0x0d ? idx - 1 : idx;
        const line = this.#buf.subarray(0, end).toString("latin1");
        this.#buf = this.#buf.subarray(idx + 1);
        return line;
      }
      if (this.#buf.length > MAX_RESPONSE_BYTES) throw new ImapError("too-large", "The IMAP response line is too large.");
      await this.#waitMore(deadline);
    }
  }

  async #readResponse(deadline: number): Promise<ParsedResponse> {
    let line = await this.#readLineRaw(deadline);
    const literals: Buffer[] = [];
    for (;;) {
      const m = /\{(\d+)\}$/.exec(line);
      if (!m) return { line, literals };
      const size = Number(m[1]);
      if (!Number.isSafeInteger(size) || size > MAX_RESPONSE_BYTES) {
        throw new ImapError("too-large", "The IMAP server sent an oversized literal.");
      }
      const lit = await this.#readExact(size, deadline);
      const idx = literals.length;
      literals.push(lit);
      const rest = await this.#readLineRaw(deadline);
      line = `${line.slice(0, m.index)}\x00LIT${idx}\x00${rest}`;
    }
  }

  #nextTag(): string {
    return `C${++this.#tagNum}`;
  }

  async command(
    parts: Array<{ kind: "raw"; text: string } | { kind: "string"; value: string } | { kind: "literal"; bytes: Buffer }>,
    timeoutMs = CMD_TIMEOUT_MS,
  ): Promise<{ tagLine: string; untagged: ParsedResponse[] }> {
    const tag = this.#nextTag();
    const deadline = Date.now() + timeoutMs;
    const literalPlus = this.has("LITERAL+") || this.has("LITERAL-");
    const untagged: ParsedResponse[] = [];

    // Build segments separated by synchronizing literal pauses when LITERAL+ is unavailable.
    let pending: Buffer[] = [Buffer.from(`${tag} `, "ascii")];
    const flush = async (needContinuation: boolean) => {
      const chunk = Buffer.concat(pending);
      pending = [];
      this.#socket.write(chunk);
      if (needContinuation) {
        for (;;) {
          const resp = await this.#readResponse(deadline);
          if (resp.line.startsWith("+")) break;
          if (resp.line.startsWith(`${tag} `)) {
            const rest = resp.line.slice(tag.length + 1);
            if (/\[BADCHARSET\b/i.test(rest)) {
              throw new ImapError("mail bad charset", "The mail server does not support UTF-8 search.");
            }
            throw new ImapError("service-error", `IMAP rejected literal command: ${rest}`);
          }
          untagged.push(resp);
        }
      }
    };

    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      const prev = parts[i - 1];
      const needSpace = i > 0
        && !(p.kind === "raw" && p.text === ")")
        && !(prev?.kind === "raw" && prev.text === "(");
      if (needSpace) pending.push(Buffer.from(" ", "ascii"));
      if (p.kind === "raw") {
        pending.push(Buffer.from(p.text, "ascii"));
      } else if (p.kind === "string" && isSimpleAscii(p.value) && p.value.length <= 256) {
        pending.push(Buffer.from(escapeQuoted(p.value), "ascii"));
      } else {
        const bytes = p.kind === "literal" ? p.bytes : Buffer.from(p.value, "utf8");
        const canNonSync = literalPlus && (this.has("LITERAL+") || bytes.length <= 4096);
        pending.push(Buffer.from(`{${bytes.length}${canNonSync ? "+" : ""}}\r\n`, "ascii"));
        if (!canNonSync) await flush(true);
        pending.push(bytes);
      }
    }
    pending.push(Buffer.from("\r\n", "ascii"));
    await flush(false);

    for (;;) {
      const resp = await this.#readResponse(deadline);
      if (resp.line.startsWith(`${tag} `)) {
        const rest = resp.line.slice(tag.length + 1);
        const capMatch = /\[CAPABILITY\s+([^\]]+)\]/i.exec(rest);
        if (capMatch) {
          this.#caps = new Set(capMatch[1]!.trim().split(/\s+/).map((c) => c.toUpperCase()));
        }
        if (/^OK\b/i.test(rest)) return { tagLine: rest, untagged };
        if (/\[BADCHARSET\b/i.test(rest)) throw new ImapError("mail bad charset", "The IMAP server does not support UTF-8 search.");
        if (/\[TRYCREATE\b/i.test(rest)) throw new ImapError("mail folder missing", "The target folder does not exist.");
        throw new ImapError("service-error", `IMAP command failed: ${rest.slice(0, 200)}`);
      }
      if (/^\*\s+CAPABILITY\s+/i.test(resp.line)) {
        const found = resp.line.replace(/^\*\s+CAPABILITY\s+/i, "").trim().split(/\s+/);
        this.#caps = new Set(found.map((c) => c.toUpperCase()));
      }
      untagged.push(resp);
    }
  }

  async ensureCapabilities(): Promise<ReadonlySet<string>> {
    if (!this.#caps.size) await this.command([{ kind: "raw", text: "CAPABILITY" }]);
    return this.#caps;
  }

  async noop(): Promise<void> {
    await this.command([{ kind: "raw", text: "NOOP" }]);
  }

  async list(): Promise<ImapMailbox[]> {
    await this.ensureCapabilities();
    const cmd = this.has("SPECIAL-USE") || this.has("IMAP4REV2")
      ? 'LIST "" "*" RETURN (SPECIAL-USE)'
      : 'LIST "" "*"';
    const { untagged } = await this.command([{ kind: "raw", text: cmd }]);
    const boxes: ImapMailbox[] = [];
    for (const resp of untagged) {
      if (!/^\*\s+LIST\s+/i.test(resp.line)) continue;
      const parsed = parseSexpList(resp.line.replace(/^\*\s+LIST\s+/i, ""), resp.literals);
      if (parsed.length < 3) continue;
      const flags = Array.isArray(parsed[0]) ? parsed[0].map((f) => asText(f)) : [];
      const delim = parsed[1] === null ? null : asText(parsed[1]);
      const rawName = asText(parsed[2]);
      if (!rawName) continue;
      const upperFlags = new Set(flags.map((f) => f.toLowerCase()));
      boxes.push({
        name: rawName,
        delimiter: delim,
        flags,
        selectable: !upperFlags.has("\\noselect") && !upperFlags.has("\\nonexistent"),
      });
    }
    return boxes;
  }

  async openMailbox(name: string, readOnly: boolean): Promise<SelectedMailbox> {
    const verb = readOnly ? "EXAMINE" : "SELECT";
    const { untagged } = await this.command([{ kind: "raw", text: verb }, { kind: "string", value: name }]);
    let uidvalidity = 0;
    let exists = 0;
    for (const r of untagged) {
      const uv = /\[UIDVALIDITY\s+(\d+)\]/i.exec(r.line);
      if (uv) uidvalidity = Number(uv[1]);
      const ex = /^\*\s+(\d+)\s+EXISTS\b/i.exec(r.line);
      if (ex) exists = Number(ex[1]);
    }
    if (!uidvalidity) throw new ImapError("service-error", `Mailbox ${name} reported no UIDVALIDITY.`);
    return { name, uidvalidity, exists, readOnly };
  }

  async uidSearch(atoms: ImapSearchAtom[], hasNonAscii: boolean): Promise<number[]> {
    const parts: Array<{ kind: "raw"; text: string } | { kind: "string"; value: string }> = [{ kind: "raw", text: "UID SEARCH" }];
    // Only omit CHARSET UTF-8 once UTF8=ACCEPT or IMAP4rev2 has actually been ENABLEd on this session.
    if (hasNonAscii && !this.#utf8Enabled) {
      parts.push({ kind: "raw", text: "CHARSET UTF-8" });
    }
    parts.push(...atoms);
    const { untagged } = await this.command(parts);
    const MAX_EXPANDED_UIDS = 50_000;
    const ranges: Array<[number, number]> = [];
    const addUidSet = (setText: string) => {
      for (const piece of setText.split(",")) {
        const trimmed = piece.trim();
        if (!trimmed) continue;
        const colon = trimmed.indexOf(":");
        if (colon < 0) {
          const n = Number(trimmed);
          if (Number.isInteger(n) && n > 0) ranges.push([n, n]);
        } else {
          const a = Number(trimmed.slice(0, colon));
          const b = Number(trimmed.slice(colon + 1));
          if (!Number.isInteger(a) || !Number.isInteger(b) || a <= 0 || b <= 0) continue;
          ranges.push([Math.min(a, b), Math.max(a, b)]);
        }
      }
    };
    for (const r of untagged) {
      if (/^\*\s+SEARCH\b/i.test(r.line)) {
        const nums = r.line.replace(/^\*\s+SEARCH\s*/i, "").trim();
        if (!nums) continue;
        for (const tok of nums.split(/\s+/)) {
          const n = Number(tok);
          if (Number.isInteger(n) && n > 0) ranges.push([n, n]);
        }
      } else if (/^\*\s+ESEARCH\b/i.test(r.line)) {
        // RFC 9051 / RFC 4731 ESEARCH response carrying a UID ALL sequence-set.
        const allMatch = /\bALL\s+([0-9,:]+)/i.exec(r.line);
        if (allMatch) addUidSet(allMatch[1]!);
      }
    }
    if (!ranges.length) return [];
    ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged: Array<[number, number]> = [ranges[0]!];
    for (let i = 1; i < ranges.length; i++) {
      const [lo, hi] = ranges[i]!;
      const prev = merged[merged.length - 1]!;
      if (lo <= prev[1] + 1) prev[1] = Math.max(prev[1], hi);
      else merged.push([lo, hi]);
    }
    const descending: number[] = [];
    for (let i = merged.length - 1; i >= 0 && descending.length < MAX_EXPANDED_UIDS; i--) {
      const [lo, hi] = merged[i]!;
      for (let u = hi; u >= lo && descending.length < MAX_EXPANDED_UIDS; u--) {
        descending.push(u);
      }
    }
    descending.reverse();
    return descending;
  }

  async uidFetch(uids: number[], items: string, timeoutMs = CMD_TIMEOUT_MS): Promise<Array<{ seq: number; data: Sexp[] }>> {
    if (!uids.length) return [];
    const set = uids.join(",");
    const { untagged } = await this.command([{ kind: "raw", text: `UID FETCH ${set} (${items})` }], timeoutMs);
    const out: Array<{ seq: number; data: Sexp[] }> = [];
    for (const r of untagged) {
      const m = /^\*\s+(\d+)\s+FETCH\s+([\s\S]+)$/i.exec(r.line);
      if (!m) continue;
      const list = parseSexpList(m[2]!, r.literals);
      const inner = list.length === 1 && Array.isArray(list[0]) ? list[0] : list;
      out.push({ seq: Number(m[1]), data: inner });
    }
    return out;
  }

  async uidMove(uid: number, dest: string): Promise<{ destUid: number | null; destUidValidity: number | null }> {
    const { tagLine, untagged } = await this.command([
      { kind: "raw", text: `UID MOVE ${uid}` },
      { kind: "string", value: dest },
    ]);
    return parseCopyUid([tagLine, ...untagged.map((u) => u.line)]);
  }

  async uidCopy(uid: number, dest: string): Promise<{ destUid: number | null; destUidValidity: number | null }> {
    const { tagLine, untagged } = await this.command([
      { kind: "raw", text: `UID COPY ${uid}` },
      { kind: "string", value: dest },
    ]);
    return parseCopyUid([tagLine, ...untagged.map((u) => u.line)]);
  }

  async uidStore(uid: number, flags: string[], mode: "+" | "-"): Promise<void> {
    await this.command([{ kind: "raw", text: `UID STORE ${uid} ${mode}FLAGS.SILENT (${flags.join(" ")})` }]);
  }

  async uidExpunge(uid: number): Promise<void> {
    await this.command([{ kind: "raw", text: `UID EXPUNGE ${uid}` }]);
  }

  /** APPENDs a message; with UIDPLUS (RFC 4315) the server names where it went (`APPENDUID`), else both are null. */
  async append(mailbox: string, flags: string[], message: Buffer): Promise<{ uidvalidity: number | null; uid: number | null }> {
    const { tagLine } = await this.command([
      { kind: "raw", text: "APPEND" },
      { kind: "string", value: mailbox },
      { kind: "raw", text: `(${flags.join(" ")})` },
      { kind: "literal", bytes: message },
    ]);
    const m = /\[APPENDUID\s+(\d+)\s+(\d+)\]/i.exec(tagLine);
    return m ? { uidvalidity: Number(m[1]), uid: Number(m[2]) } : { uidvalidity: null, uid: null };
  }

  async logout(): Promise<void> {
    try {
      await this.command([{ kind: "raw", text: "LOGOUT" }], 5_000);
    } catch {}
    this.close();
  }

  close(): void {
    this.#ended = true;
    this.#socket.off("data", this.#onData);
    this.#socket.off("close", this.#onClose);
    this.#socket.off("error", this.#onError);
    this.#socket.destroy();
    this.#wake();
  }
}

function parseCopyUid(lines: string[]): { destUid: number | null; destUidValidity: number | null } {
  for (const line of lines) {
    const m = /\[COPYUID\s+(\d+)\s+\d+(?::\d+)?\s+(\d+)/i.exec(line);
    if (m) return { destUidValidity: Number(m[1]), destUid: Number(m[2]) };
  }
  return { destUid: null, destUidValidity: null };
}

export function parseSexpList(input: string, literals: Buffer[]): Sexp[] {
  let i = 0;
  const len = input.length;

  function skipWs() {
    while (i < len && (input[i] === " " || input[i] === "\t" || input[i] === "\r" || input[i] === "\n")) i++;
  }

  function parseOne(): Sexp {
    skipWs();
    if (i >= len) return null;
    const ch = input[i]!;
    if (ch === "(") {
      i++;
      const arr: Sexp[] = [];
      for (;;) {
        skipWs();
        if (i >= len) break;
        if (input[i] === ")") { i++; break; }
        arr.push(parseOne());
      }
      return arr;
    }
    if (ch === '"') {
      i++;
      let out = "";
      while (i < len && input[i] !== '"') {
        if (input[i] === "\\" && i + 1 < len) { i++; out += input[i]!; }
        else out += input[i]!;
        i++;
      }
      if (i < len && input[i] === '"') i++;
      return out;
    }
    if (ch === "\x00") {
      const m = /^\x00LIT(\d+)\x00/.exec(input.slice(i));
      if (m) {
        i += m[0].length;
        return literals[Number(m[1])] ?? Buffer.alloc(0);
      }
    }
    // Atom (may include bracketed section names like BODY[HEADER.FIELDS (MESSAGE-ID)]<0>)
    const start = i;
    let brackets = 0;
    while (i < len) {
      const c = input[i]!;
      if (c === "[") { brackets++; i++; continue; }
      if (c === "]" && brackets > 0) { brackets--; i++; continue; }
      if (brackets === 0 && (c === " " || c === "\t" || c === "(" || c === ")" || c === "\r" || c === "\n")) break;
      i++;
    }
    const atom = input.slice(start, i);
    if (atom.toUpperCase() === "NIL") return null;
    return atom;
  }

  const result: Sexp[] = [];
  while (i < len) {
    skipWs();
    if (i >= len || input[i] === ")") break;
    result.push(parseOne());
  }
  return result;
}

export function asText(v: Sexp | undefined): string {
  if (v === null || v === undefined) return "";
  if (Buffer.isBuffer(v)) return v.toString("utf8");
  if (typeof v === "string") return v;
  return "";
}

export function asBuffer(v: Sexp | undefined): Buffer {
  if (Buffer.isBuffer(v)) return v;
  if (typeof v === "string") return Buffer.from(v, "latin1");
  return Buffer.alloc(0);
}

export function fetchFields(list: Sexp[]): Map<string, Sexp> {
  const map = new Map<string, Sexp>();
  for (let i = 0; i + 1 < list.length; i += 2) {
    const key = asText(list[i]).toUpperCase();
    if (key) map.set(key, list[i + 1]!);
  }
  return map;
}
