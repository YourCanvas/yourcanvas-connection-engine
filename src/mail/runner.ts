import type { Reason } from "@yourcanvas/protocol/codes";
import type { ImapPackage, LoadedOperation } from "@yourcanvas/protocol/format";
import type { ImapOperation } from "@yourcanvas/protocol/format/types";
import type { Account } from "../accounts.ts";
import type { ActionResult } from "../actions.ts";
import type { EventHub } from "../protocol/events.ts";
import { Stopped } from "../runner/profiles.ts";
import type { ReadResult } from "../runner/read.ts";
import { noteSession, sessionOf, type Session } from "../sessions.ts";
import type { Store } from "../store.ts";
import { HOST_BRIDGE_LIMITS, MailBridgeError, openMailBridge, type MailBridge, type MailBridgeRequest } from "./bridge.ts";
import { asBuffer, asText, decodeModifiedUtf7, fetchFields, ImapClient, ImapError, type ImapMailbox, type Sexp } from "./imap-client.ts";
import { decodeBodyBytes, decodeHeaderWords, htmlToText, toSnippet } from "./mime.ts";
import { compileImapSearch, parseSearchQuery, planMailboxSearch, type FolderScope } from "./search.ts";
import { buildRfc5322Message, parseAddressList, sendViaSmtp, SmtpError } from "./smtp-client.ts";

export interface MailSettings {
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  username?: string;
  archiveFolder?: string;
  sentFolder?: string;
  draftsFolder?: string;
  preset?: string;
}

export function mailSettingsOf(account: Account): MailSettings {
  const s = account.settings as Record<string, unknown>;
  return {
    imapHost: String(s.imapHost ?? "").trim().toLowerCase(),
    imapPort: Number(s.imapPort ?? 993),
    smtpHost: String(s.smtpHost ?? "").trim().toLowerCase(),
    smtpPort: Number(s.smtpPort ?? 465),
    ...(typeof s.username === "string" && s.username ? { username: s.username } : {}),
    ...(typeof s.archiveFolder === "string" && s.archiveFolder ? { archiveFolder: s.archiveFolder } : {}),
    ...(typeof s.sentFolder === "string" && s.sentFolder ? { sentFolder: s.sentFolder } : {}),
    ...(typeof s.draftsFolder === "string" && s.draftsFolder ? { draftsFolder: s.draftsFolder } : {}),
    ...(typeof s.preset === "string" && s.preset ? { preset: s.preset } : {}),
  };
}

export function encodeMailId(mailbox: string, uidvalidity: number, uid: number): string {
  return `${Buffer.from(mailbox, "utf8").toString("base64url")}:${uidvalidity}:${uid}`;
}

export function decodeMailId(id: string): { mailbox: string; uidvalidity: number; uid: number } | undefined {
  const m = /^([A-Za-z0-9_-]{1,256}):(\d{1,10}):(\d{1,10})$/.exec(id);
  if (!m) return undefined;
  const uidvalidity = Number(m[2]);
  const uid = Number(m[3]);
  if (!Number.isSafeInteger(uidvalidity) || uidvalidity <= 0 || !Number.isSafeInteger(uid) || uid <= 0) return undefined;
  try {
    const mailbox = Buffer.from(m[1]!, "base64url").toString("utf8");
    return mailbox ? { mailbox, uidvalidity, uid } : undefined;
  } catch {
    return undefined;
  }
}

interface ParsedAddress {
  name: string;
  address: string;
}

interface ParsedEnvelope {
  date: string;
  subject: string;
  from: ParsedAddress[];
  replyTo: ParsedAddress[];
  to: ParsedAddress[];
  messageId: string;
}

function parseAddressArray(sexp: Sexp | undefined): ParsedAddress[] {
  if (!Array.isArray(sexp)) return [];
  const out: ParsedAddress[] = [];
  for (const item of sexp) {
    if (!Array.isArray(item) || item.length < 4) continue;
    const rawName = decodeHeaderWords(asText(item[0])).trim();
    const mailbox = asText(item[2]).trim();
    const host = asText(item[3]).trim();
    if (!mailbox || !host) continue;
    const address = `${mailbox}@${host}`;
    out.push({ name: rawName || address, address });
  }
  return out;
}

function parseEnvelope(sexp: Sexp | undefined): ParsedEnvelope {
  if (!Array.isArray(sexp)) {
    return { date: "", subject: "", from: [], replyTo: [], to: [], messageId: "" };
  }
  return {
    date: asText(sexp[0]),
    subject: decodeHeaderWords(asText(sexp[1])).trim(),
    from: parseAddressArray(sexp[2]),
    replyTo: parseAddressArray(sexp[4]),
    to: parseAddressArray(sexp[5]),
    messageId: asText(sexp[9]).trim(),
  };
}

function parseIsoDate(internalDate: string, envelopeDate: string): string {
  for (const raw of [internalDate, envelopeDate]) {
    if (!raw) continue;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date(0).toISOString();
}

interface TextPartChoice {
  section: string;
  subtype: "plain" | "html";
  encoding: string;
  charset: string;
}

function findBodyParam(params: Sexp | undefined, key: string): string | undefined {
  if (!Array.isArray(params)) return undefined;
  const want = key.toLowerCase();
  for (let i = 0; i + 1 < params.length; i += 2) {
    if (asText(params[i]).toLowerCase() === want) return asText(params[i + 1]);
  }
  return undefined;
}

export function pickTextPart(bs: Sexp | undefined, prefix = ""): TextPartChoice | undefined {
  if (!Array.isArray(bs) || !bs.length) return undefined;
  // Multipart: first element is itself an array (nested part).
  if (Array.isArray(bs[0])) {
    let htmlFallback: TextPartChoice | undefined;
    for (let idx = 0; idx < bs.length; idx++) {
      if (!Array.isArray(bs[idx])) break;
      const partNum = prefix ? `${prefix}.${idx + 1}` : `${idx + 1}`;
      const found = pickTextPart(bs[idx], partNum);
      if (found?.subtype === "plain") return found;
      if (found && !htmlFallback) htmlFallback = found;
    }
    return htmlFallback;
  }
  const type = asText(bs[0]).toLowerCase();
  const subtype = asText(bs[1]).toLowerCase();
  if (type === "text" && (subtype === "plain" || subtype === "html")) {
    const charset = findBodyParam(bs[2], "charset") ?? "utf-8";
    const encoding = asText(bs[5]) || "7bit";
    return { section: prefix || "1", subtype, encoding, charset };
  }
  return undefined;
}

type MailboxRole = "inbox" | "sent" | "drafts" | "archive" | "trash" | "junk" | "all";

function roleOfMailbox(box: ImapMailbox): MailboxRole | null {
  if (box.name.toUpperCase() === "INBOX") return "inbox";
  const lower = new Set(box.flags.map((f) => f.toLowerCase()));
  if (lower.has("\\sent")) return "sent";
  if (lower.has("\\drafts")) return "drafts";
  if (lower.has("\\archive")) return "archive";
  if (lower.has("\\trash")) return "trash";
  if (lower.has("\\junk")) return "junk";
  if (lower.has("\\all")) return "all";
  return null;
}

/**
 * Resolves a mailbox by explicit exact-case account setting or RFC 6154 SPECIAL-USE. Drafts alone falls back to the one
 * selectable folder named `Drafts` or `Draft` (last part, any case), as a server without SPECIAL-USE names it; two is none.
 */
function resolveRoleMailbox(boxes: ImapMailbox[], settings: MailSettings, role: MailboxRole): ImapMailbox | undefined {
  if (role === "inbox") return boxes.find((b) => b.name.toUpperCase() === "INBOX" && b.selectable);
  const explicit = role === "archive" ? settings.archiveFolder : role === "sent" ? settings.sentFolder : role === "drafts" ? settings.draftsFolder : undefined;
  if (explicit) {
    return boxes.find((b) => b.name === explicit && b.selectable);
  }
  const flagged = boxes.find((b) => b.selectable && roleOfMailbox(b) === role);
  if (flagged || role !== "drafts") return flagged;
  const named = boxes.filter((b) => b.selectable && /^drafts?$/i.test(b.delimiter ? b.name.split(b.delimiter).at(-1)! : b.name));
  return named.length === 1 ? named[0] : undefined;
}

const MAX_FORWARD_BYTES = HOST_BRIDGE_LIMITS.inBytes - 1024 * 1024;
const FORWARD_FETCH_MS = 55_000;

/** A mail id fit for In-Reply-To and References: `<...>` of visible ASCII without more angle brackets. */
const isMsgId = (v: string) => /^<[\x21-\x3b\x3d\x3f-\x7e]+>$/.test(v);

/**
 * A mail's Message-ID and References, from its ENVELOPE and a fetched `HEADER.FIELDS (REFERENCES MESSAGE-ID)`, for a
 * reply or forward to thread to it (RFC 5322 §3.6.4). Ids that are not plain `<...>` are left out.
 */
function threadOf(fields: Map<string, Sexp>, envelopeId: string): { messageId: string; references: string[] } {
  const hdrKey = [...fields.keys()].find((k) => k.startsWith("BODY["));
  const hdrText = hdrKey ? asBuffer(fields.get(hdrKey)).toString("latin1").replace(/\r?\n[ \t]+/g, " ") : "";
  const references = (/^References:\s*(.+)$/im.exec(hdrText)?.[1] ?? "").trim().split(/\s+/).filter(isMsgId);
  const messageId = [envelopeId, /^Message-ID:\s*(<[^>]+>)/im.exec(hdrText)?.[1] ?? ""].find(isMsgId) ?? "";
  return { messageId, references };
}

const MAX_OPEN_BYTES = 256 * 1024;
const MAX_SNIPPET_BYTES = 2048;
const MAX_SEARCH_MAILBOXES = 4;

export interface MailRunnerOptions {
  db: Store;
  events: EventHub;
  socket?: string;
  now?: () => number;
  timeZone: string;
  openBridge?: (req: MailBridgeRequest, signal?: AbortSignal) => Promise<MailBridge>;
}

export class MailRunner {
  readonly #o: MailRunnerOptions;

  constructor(options: MailRunnerOptions) {
    this.#o = options;
  }

  #open(req: MailBridgeRequest, signal?: AbortSignal): Promise<MailBridge> {
    if (signal?.aborted) return Promise.reject(new Stopped());
    const opening = this.#o.openBridge ? this.#o.openBridge(req, signal) : openMailBridge(this.#o.socket, req, undefined, signal);
    if (!signal) return opening;
    return new Promise<MailBridge>((resolve, reject) => {
      const onAbort = () => reject(new Stopped());
      signal.addEventListener("abort", onAbort, { once: true });
      opening.then(
        (bridge) => {
          signal.removeEventListener("abort", onAbort);
          if (signal.aborted) {
            bridge.socket.destroy();
            reject(new Stopped());
          } else {
            resolve(bridge);
          }
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(signal.aborted ? new Stopped() : error);
        },
      );
    });
  }

  #noteAuthFailure(account: Account, reason: Reason): void {
    if (reason === "mail auth failed" || reason === "mail needs sign-in") {
      noteSession(this.#o.db, this.#o.events, account.id, "signed-out", "read");
    }
  }

  async verify(account: Account): Promise<Session> {
    const s = mailSettingsOf(account);
    let client: ImapClient | undefined;
    try {
      const bridge = await this.#open({ account: account.id, service: "imap", expectedHost: s.imapHost, expectedPort: s.imapPort, mode: "read" });
      client = new ImapClient(bridge);
      await client.noop();
      await client.logout();
      noteSession(this.#o.db, this.#o.events, account.id, "signed-in", "sign-in");
      return sessionOf(this.#o.db, account.id);
    } catch (error) {
      client?.close();
      if (error instanceof MailBridgeError) this.#noteAuthFailure(account, error.reason);
      throw error;
    }
  }

  async runRead(
    account: Account,
    pkg: ImapPackage,
    operation: LoadedOperation<ImapOperation>,
    input: Record<string, unknown>,
    options: { timeZone?: string; signal?: AbortSignal } = {},
  ): Promise<ReadResult<Reason>> {
    const s = mailSettingsOf(account);
    const tz = options.timeZone ?? this.#o.timeZone;
    const { signal } = options;
    if (signal?.aborted) throw new Stopped();
    let client: ImapClient | undefined;
    const onAbort = () => client?.close();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const bridge = await this.#open({ account: account.id, service: "imap", expectedHost: s.imapHost, expectedPort: s.imapPort, mode: "read" }, signal);
      client = new ImapClient(bridge);
      if (signal?.aborted) throw new Stopped();
      await client.ensureCapabilities();
      const cmd = operation.manifest.command;
      let output: Record<string, unknown>;
      let partial = false;

      if (cmd === "folders.list") {
        const boxes = await client.list();
        output = {
          items: boxes.map((b) => ({
            name: b.name,
            displayName: decodeModifiedUtf7(b.name),
            delimiter: b.delimiter,
            role: roleOfMailbox(b),
            selectable: b.selectable,
          })),
        };
      } else if (cmd === "inbox.list" || cmd === "sent.list" || cmd === "drafts.list") {
        const limit = typeof input.limit === "number" ? Math.max(1, Math.min(200, Math.floor(input.limit))) : 50;
        const boxes = await client.list();
        const role = cmd === "inbox.list" ? "inbox" : cmd === "sent.list" ? "sent" : "drafts";
        const target = resolveRoleMailbox(boxes, s, role);
        if (!target) {
          output = { items: [] };
        } else {
          const sel = await client.openMailbox(target.name, true);
          const allUids = sel.exists > 0 ? await client.uidSearch([{ kind: "raw", text: "ALL" }], false) : [];
          const picked = allUids.slice(-limit).reverse();
          const rows = await this.#fetchSummaries(client, target.name, sel.uidvalidity, picked, account.name);
          if (cmd === "inbox.list") {
            output = {
              items: rows.map((r) => ({
                id: r.id, from: r.from, fromAddress: r.fromAddress, subject: r.subject, snippet: r.snippet,
                receivedAt: r.date, unread: r.unread, messages: 1, lastFromMe: r.lastFromMe, picture: null,
              })),
            };
          } else if (cmd === "sent.list") {
            output = {
              items: rows.map((r) => ({
                id: r.id, to: r.to, toAddress: r.toAddress, subject: r.subject, snippet: r.snippet,
                sentAt: r.date, messages: 1,
              })),
            };
          } else {
            output = {
              items: rows.map((r) => ({
                id: r.id, subject: r.subject, snippet: r.snippet, savedAt: r.date,
              })),
            };
          }
        }
      } else if (cmd === "search.list") {
        const query = String(input.query ?? "").trim();
        const limit = typeof input.limit === "number" ? Math.max(1, Math.min(200, Math.floor(input.limit))) : 50;
        const boxes = await client.list();
        const hasAll = resolveRoleMailbox(boxes, s, "all") !== undefined;
        const ast = parseSearchQuery(query);
        const plans = planMailboxSearch(ast, hasAll);
        const targetPlans = plans.slice(0, MAX_SEARCH_MAILBOXES);
        if (plans.length > MAX_SEARCH_MAILBOXES) partial = true;

        const collected: Array<{
          id: string; messageId: string; from: string; fromAddress: string; subject: string; snippet: string;
          receivedAt: string; unread: boolean; starred: boolean; sortMs: number;
        }> = [];
        const seenKeys = new Set<string>();
        const nowMs = (this.#o.now ?? Date.now)();

        for (const plan of targetPlans) {
          const role = plan.scope as Exclude<FolderScope, "anywhere"> | "all";
          const box = resolveRoleMailbox(boxes, s, role);
          if (!box) continue;
          try {
            const sel = await client.openMailbox(box.name, true);
            if (sel.exists === 0) continue;
            const { atoms, hasNonAscii } = compileImapSearch(plan.predicate, nowMs, tz);
            const uids = await client.uidSearch(atoms, hasNonAscii);
            const picked = uids.slice(-limit).reverse();
            const rows = await this.#fetchSummaries(client, box.name, sel.uidvalidity, picked, account.name);
            for (const r of rows) {
              const dedupe = r.messageId || r.id;
              if (seenKeys.has(dedupe)) continue;
              seenKeys.add(dedupe);
              collected.push({
                id: r.id, messageId: r.messageId, from: r.from, fromAddress: r.fromAddress, subject: r.subject,
                snippet: r.snippet, receivedAt: r.date, unread: r.unread, starred: r.starred, sortMs: Date.parse(r.date) || 0,
              });
            }
          } catch (err) {
            if (err instanceof ImapError && err.reason === "mail bad charset") throw err;
            partial = true;
          }
        }
        collected.sort((a, b) => b.sortMs - a.sortMs);
        output = {
          items: collected.slice(0, limit).map(({ id, from, fromAddress, subject, snippet, receivedAt, unread, starred }) => ({
            id, from, fromAddress, subject, snippet, receivedAt, unread, starred, messages: 1, labels: null,
          })),
        };
      } else if (cmd === "mail.open") {
        const parsed = decodeMailId(String(input.id ?? ""));
        if (!parsed) return { outcome: "failed", reason: "mail not found", detail: "The message id is not valid." };
        const sel = await client.openMailbox(parsed.mailbox, true);
        if (sel.uidvalidity !== parsed.uidvalidity) {
          return { outcome: "failed", reason: "mail stale", detail: "The mailbox UIDVALIDITY changed since this message was listed." };
        }
        const metaRows = await client.uidFetch([parsed.uid], "UID ENVELOPE INTERNALDATE BODYSTRUCTURE");
        const meta = metaRows[0];
        if (!meta) return { outcome: "failed", reason: "mail not found", detail: "That message is no longer in the mailbox." };
        const fields = fetchFields(meta.data);
        const env = parseEnvelope(fields.get("ENVELOPE"));
        const sentAt = parseIsoDate(asText(fields.get("INTERNALDATE")), env.date);
        const part = pickTextPart(fields.get("BODYSTRUCTURE"));
        let text = "";
        if (part) {
          const bodyRows = await client.uidFetch([parsed.uid], `BODY.PEEK[${part.section}]<0.${MAX_OPEN_BYTES}>`);
          const bFields = bodyRows[0] ? fetchFields(bodyRows[0].data) : new Map<string, Sexp>();
          const bodyKey = [...bFields.keys()].find((k) => k.startsWith("BODY["));
          const raw = bodyKey ? asBuffer(bFields.get(bodyKey)) : Buffer.alloc(0);
          const decoded = decodeBodyBytes(raw, part.encoding, part.charset);
          text = part.subtype === "html" ? htmlToText(decoded, MAX_OPEN_BYTES) : decoded.slice(0, MAX_OPEN_BYTES);
        } else {
          const bodyRows = await client.uidFetch([parsed.uid], `BODY.PEEK[TEXT]<0.${MAX_OPEN_BYTES}>`);
          const bFields = bodyRows[0] ? fetchFields(bodyRows[0].data) : new Map<string, Sexp>();
          const bodyKey = [...bFields.keys()].find((k) => k.startsWith("BODY["));
          text = bodyKey ? asBuffer(bFields.get(bodyKey)).toString("utf8").slice(0, MAX_OPEN_BYTES) : "";
        }
        const sender = env.from[0] ?? { name: "", address: "unknown@invalid" };
        output = {
          id: encodeMailId(parsed.mailbox, sel.uidvalidity, parsed.uid),
          from: sender.name,
          fromAddress: sender.address,
          subject: env.subject,
          sentAt,
          text,
        };
      } else {
        return { outcome: "failed", reason: "error", detail: `Unknown IMAP read command: ${cmd}` };
      }

      await client.logout();
      client = undefined;
      if (signal?.aborted) throw new Stopped();
      noteSession(this.#o.db, this.#o.events, account.id, "signed-in", "read");
      if (!operation.validateOutput(output)) {
        return { outcome: "failed", reason: "missing-value", detail: "The mail answer did not fit the operation's output schema." };
      }
      return { outcome: "verified", output, ...(partial ? { partial: true } : {}) };
    } catch (error) {
      if (error instanceof Stopped || signal?.aborted) throw new Stopped();
      if (error instanceof MailBridgeError) {
        this.#noteAuthFailure(account, error.reason);
        return { outcome: "failed", reason: error.reason, detail: error.message };
      }
      if (error instanceof ImapError) {
        return { outcome: "failed", reason: error.reason, detail: error.message };
      }
      return { outcome: "failed", reason: "mail unreachable", detail: error instanceof Error ? error.message : "IMAP read failed." };
    } finally {
      signal?.removeEventListener("abort", onAbort);
      client?.close();
    }
  }

  async runAction(
    account: Account,
    pkg: ImapPackage,
    operation: LoadedOperation<ImapOperation>,
    input: Record<string, unknown>,
    hooks: { aboutToAct(meta?: { messageId?: string }): void; deliveryConfirmed?: (receipt: Record<string, unknown>) => void },
  ): Promise<ActionResult> {
    const s = mailSettingsOf(account);
    const cmd = operation.manifest.command;
    const preset = pkg.source.presets?.find((p) => p.id === s.preset);
    const autoSavesSent = preset?.autoSavesSent === true;

    try {
      if (cmd === "mail.send") {
        const to = parseAddressList(String(input.to ?? ""));
        const cc = parseAddressList(typeof input.cc === "string" ? input.cc : undefined);
        const bcc = parseAddressList(typeof input.bcc === "string" ? input.bcc : undefined);
        const subject = String(input.subject ?? "");
        const text = String(input.text ?? "");

        const smtpBridge = await this.#open({ account: account.id, service: "smtp", expectedHost: s.smtpHost, expectedPort: s.smtpPort, mode: "write" });
        const sent = await sendViaSmtp(
          smtpBridge,
          { from: account.name, to, cc, bcc, subject, text },
          {
            beforeFinalDot: (messageId) => hooks.aboutToAct({ messageId }),
            onAccepted: (accepted) => hooks.deliveryConfirmed?.({ messageId: accepted.messageId, notice: accepted.notice }),
            now: () => new Date((this.#o.now ?? Date.now)()),
          },
        );

        const warnings: string[] = [];
        if (!autoSavesSent) {
          const warn = await this.#appendToSent(account, s, sent.messageId, sent.raw);
          if (warn) warnings.push(warn);
        }
        const receipt: Record<string, unknown> = {
          messageId: sent.messageId,
          notice: warnings.length ? `${sent.notice} (${warnings.join("; ")})` : sent.notice,
          ...(warnings.length ? { warnings } : {}),
        };
        return { outcome: "done", receipt, receiptRef: sent.messageId };
      }

      if (cmd === "mail.reply") {
        const parsed = decodeMailId(String(input.id ?? ""));
        if (!parsed) return { outcome: "failed", reason: "mail not found", detail: "The message id is not valid.", notDone: true };
        const wantSubject = String(input.subject ?? "");
        const wantFrom = String(input.fromAddress ?? "").trim().toLowerCase();
        const toAddr = String(input.to ?? "").trim();
        const text = String(input.text ?? "");

        const imapReadBridge = await this.#open({ account: account.id, service: "imap", expectedHost: s.imapHost, expectedPort: s.imapPort, mode: "read" });
        const imapRead = new ImapClient(imapReadBridge);
        let origMessageId = "";
        let origReferences: string[] = [];
        let replySubject = wantSubject;
        try {
          const sel = await imapRead.openMailbox(parsed.mailbox, true);
          if (sel.uidvalidity !== parsed.uidvalidity) {
            return { outcome: "failed", reason: "mail stale", detail: "The mailbox UIDVALIDITY changed since this message was listed.", notDone: true };
          }
          const rows = await imapRead.uidFetch([parsed.uid], "UID ENVELOPE BODY.PEEK[HEADER.FIELDS (REFERENCES MESSAGE-ID REPLY-TO)]");
          const row = rows[0];
          if (!row) return { outcome: "failed", reason: "mail not found", detail: "That message is no longer in the mailbox.", notDone: true };
          const fields = fetchFields(row.data);
          const env = parseEnvelope(fields.get("ENVELOPE"));
          const actualFrom = (env.from[0]?.address ?? "").toLowerCase();
          if (actualFrom !== wantFrom || env.subject !== wantSubject) {
            return { outcome: "failed", reason: "mail mismatch", detail: "The message's sender or subject no longer matches what was approved.", notDone: true };
          }
          const allowedTargets = new Set([
            ...env.from.map((a) => a.address.toLowerCase()),
            ...env.replyTo.map((a) => a.address.toLowerCase()),
          ]);
          if (!allowedTargets.has(toAddr.toLowerCase())) {
            return { outcome: "failed", reason: "mail mismatch", detail: "The reply recipient does not match the message's From or Reply-To address.", notDone: true };
          }
          ({ messageId: origMessageId, references: origReferences } = threadOf(fields, env.messageId));
          replySubject = /^re:\s/i.test(wantSubject) ? wantSubject : `Re: ${wantSubject}`;
          await imapRead.logout();
        } finally {
          imapRead.close();
        }

        const refs = [...origReferences, ...(origMessageId && !origReferences.includes(origMessageId) ? [origMessageId] : [])];
        const smtpBridge = await this.#open({ account: account.id, service: "smtp", expectedHost: s.smtpHost, expectedPort: s.smtpPort, mode: "write" });
        const sent = await sendViaSmtp(
          smtpBridge,
          { from: account.name, to: [toAddr], subject: replySubject, text, ...(origMessageId ? { inReplyTo: origMessageId } : {}), ...(refs.length ? { references: refs } : {}) },
          {
            beforeFinalDot: (messageId) => hooks.aboutToAct({ messageId }),
            onAccepted: (accepted) => hooks.deliveryConfirmed?.({ messageId: accepted.messageId, notice: accepted.notice }),
            now: () => new Date((this.#o.now ?? Date.now)()),
          },
        );

        const warnings: string[] = [];
        if (!autoSavesSent) {
          const warn = await this.#appendToSent(account, s, sent.messageId, sent.raw);
          if (warn) warnings.push(warn);
        }
        const ansWarn = await this.#markAnswered(account, s, parsed, wantSubject, wantFrom);
        if (ansWarn) warnings.push(ansWarn);
        const receipt: Record<string, unknown> = {
          messageId: sent.messageId,
          notice: warnings.length ? `${sent.notice} (${warnings.join("; ")})` : sent.notice,
          ...(warnings.length ? { warnings } : {}),
        };
        return { outcome: "done", receipt, receiptRef: sent.messageId };
      }

      if (cmd === "mail.draft") {
        const to = parseAddressList(typeof input.to === "string" ? input.to : undefined);
        const cc = parseAddressList(typeof input.cc === "string" ? input.cc : undefined);
        const bcc = parseAddressList(typeof input.bcc === "string" ? input.bcc : undefined);
        const built = buildRfc5322Message(
          { from: account.name, to, cc, bcc, keepBcc: true, subject: String(input.subject ?? ""), text: String(input.text ?? "") },
          new Date((this.#o.now ?? Date.now)()),
        );
        const bridge = await this.#open({ account: account.id, service: "imap", expectedHost: s.imapHost, expectedPort: s.imapPort, mode: "write" });
        const client = new ImapClient(bridge);
        let acted = false;
        try {
          const drafts = resolveRoleMailbox(await client.list(), s, "drafts");
          if (!drafts) {
            await client.logout();
            return { outcome: "failed", reason: "mail folder missing", detail: "This mailbox has no Drafts folder the server marks as such. Set the Drafts folder in the account's settings.", notDone: true };
          }
          hooks.aboutToAct({ messageId: built.messageId });
          acted = true;
          const saved = await client.append(drafts.name, ["\\Draft", "\\Seen"], built.raw);
          await client.logout();
          const id = saved.uid && saved.uidvalidity ? encodeMailId(drafts.name, saved.uidvalidity, saved.uid) : null;
          const receipt = { id, folder: drafts.name, messageId: built.messageId, notice: `Saved in ${decodeModifiedUtf7(drafts.name)}.` };
          return { outcome: "done", receipt, receiptRef: id ?? built.messageId };
        } catch (err) {
          // A tagged NO or BAD means the server kept nothing; a connection lost mid-APPEND may have kept it.
          if (acted && !(err instanceof ImapError && err.reason !== "mail unreachable")) {
            return { outcome: "uncertain", reason: err instanceof MailBridgeError || err instanceof ImapError ? err.reason : "mail unreachable", detail: err instanceof Error ? err.message : "IMAP APPEND interrupted.", after: `Message-ID: ${built.messageId}` };
          }
          throw err;
        } finally {
          client.close();
        }
      }

      if (cmd === "mail.forward") {
        const parsed = decodeMailId(String(input.id ?? ""));
        if (!parsed) return { outcome: "failed", reason: "mail not found", detail: "The message id is not valid.", notDone: true };
        const wantSubject = String(input.attachedSubject ?? "");
        const wantFrom = String(input.attachedFrom ?? "").trim().toLowerCase();
        const to = parseAddressList(String(input.to ?? ""));
        const cc = parseAddressList(typeof input.cc === "string" ? input.cc : undefined);
        const bcc = parseAddressList(typeof input.bcc === "string" ? input.bcc : undefined);

        const imapRead = new ImapClient(await this.#open({ account: account.id, service: "imap", expectedHost: s.imapHost, expectedPort: s.imapPort, mode: "read" }));
        let original: Buffer;
        let origMessageId = "";
        let origReferences: string[] = [];
        try {
          const sel = await imapRead.openMailbox(parsed.mailbox, true);
          if (sel.uidvalidity !== parsed.uidvalidity) {
            return { outcome: "failed", reason: "mail stale", detail: "The mailbox UIDVALIDITY changed since this message was listed.", notDone: true };
          }
          const rows = await imapRead.uidFetch([parsed.uid], "UID ENVELOPE RFC822.SIZE BODY.PEEK[HEADER.FIELDS (REFERENCES MESSAGE-ID)]");
          const row = rows[0];
          if (!row) return { outcome: "failed", reason: "mail not found", detail: "That message is no longer in the mailbox.", notDone: true };
          const fields = fetchFields(row.data);
          const env = parseEnvelope(fields.get("ENVELOPE"));
          if ((env.from[0]?.address ?? "").toLowerCase() !== wantFrom || env.subject !== wantSubject) {
            return { outcome: "failed", reason: "mail mismatch", detail: "The attached mail's sender or subject no longer matches what was approved.", notDone: true };
          }
          const size = Number(asText(fields.get("RFC822.SIZE")));
          if (size > MAX_FORWARD_BYTES) {
            return { outcome: "failed", reason: "too-large", detail: `The mail to forward is ${(size / 1048576).toFixed(1)} MB; a forward attaches at most ${MAX_FORWARD_BYTES / 1048576} MB.`, notDone: true };
          }
          ({ messageId: origMessageId, references: origReferences } = threadOf(fields, env.messageId));
          const bodyRows = await imapRead.uidFetch([parsed.uid], "UID BODY.PEEK[]", FORWARD_FETCH_MS);
          const bodyFields = bodyRows[0] ? fetchFields(bodyRows[0].data) : new Map<string, Sexp>();
          const bodyKey = [...bodyFields.keys()].find((k) => k.startsWith("BODY["));
          original = bodyKey ? asBuffer(bodyFields.get(bodyKey)) : Buffer.alloc(0);
          if (!original.length) return { outcome: "failed", reason: "mail not found", detail: "The server sent the mail to forward empty.", notDone: true };
          await imapRead.logout();
        } finally {
          imapRead.close();
        }

        const refs = [...origReferences, ...(origMessageId && !origReferences.includes(origMessageId) ? [origMessageId] : [])];
        const smtpBridge = await this.#open({ account: account.id, service: "smtp", expectedHost: s.smtpHost, expectedPort: s.smtpPort, mode: "write" });
        const sent = await sendViaSmtp(
          smtpBridge,
          {
            from: account.name, to, cc, bcc, subject: String(input.subject ?? ""), text: String(input.text ?? ""),
            attach: { raw: original, name: wantSubject },
            ...(origMessageId ? { inReplyTo: origMessageId } : {}), ...(refs.length ? { references: refs } : {}),
          },
          {
            beforeFinalDot: (messageId) => hooks.aboutToAct({ messageId }),
            onAccepted: (accepted) => hooks.deliveryConfirmed?.({ messageId: accepted.messageId, notice: accepted.notice }),
            now: () => new Date((this.#o.now ?? Date.now)()),
          },
        );
        const warnings: string[] = [];
        if (!autoSavesSent) {
          const warn = await this.#appendToSent(account, s, sent.messageId, sent.raw);
          if (warn) warnings.push(warn);
        }
        const receipt: Record<string, unknown> = {
          messageId: sent.messageId,
          notice: warnings.length ? `${sent.notice} (${warnings.join("; ")})` : sent.notice,
          ...(warnings.length ? { warnings } : {}),
        };
        return { outcome: "done", receipt, receiptRef: sent.messageId };
      }

      if (cmd === "mail.archive" || cmd === "mail.move" || cmd === "mail.flag") {
        const parsed = decodeMailId(String(input.id ?? ""));
        if (!parsed) return { outcome: "failed", reason: "mail not found", detail: "The message id is not valid.", notDone: true };
        const wantSubject = String(input.subject ?? "");
        const wantFrom = String(input.fromAddress ?? "").trim().toLowerCase();

        const bridge = await this.#open({ account: account.id, service: "imap", expectedHost: s.imapHost, expectedPort: s.imapPort, mode: "write" });
        const client = new ImapClient(bridge);
        let acted = false;
        let copiedDestUid: number | null = null;
        let phase = "pre-check";
        try {
          await client.ensureCapabilities();
          let destFolder: string | undefined;
          if (cmd === "mail.archive") {
            const boxes = await client.list();
            const archive = resolveRoleMailbox(boxes, s, "archive");
            if (!archive) {
              await client.logout();
              return { outcome: "failed", reason: "mail no archive", detail: "This mailbox has no advertised Archive folder or archiveFolder setting.", notDone: true };
            }
            destFolder = archive.name;
          } else if (cmd === "mail.move") {
            const folder = String(input.folder ?? "");
            const boxes = await client.list();
            const found = boxes.find((b) => b.name === folder && b.selectable);
            if (!found) {
              await client.logout();
              return { outcome: "failed", reason: "mail folder missing", detail: `Folder ${folder} does not exist or cannot hold mail.`, notDone: true };
            }
            destFolder = found.name;
          }

          // For move/archive, require MOVE or UIDPLUS before any mutation (never bare EXPUNGE).
          if ((cmd === "mail.archive" || cmd === "mail.move") && !client.has("MOVE") && !client.has("UIDPLUS") && !client.has("IMAP4REV2")) {
            await client.logout();
            return { outcome: "failed", reason: "mail unsupported", detail: "The IMAP server supports neither MOVE nor UIDPLUS, so moving cannot be done safely.", notDone: true };
          }

          const sel = await client.openMailbox(parsed.mailbox, false);
          if (sel.uidvalidity !== parsed.uidvalidity) {
            await client.logout();
            return { outcome: "failed", reason: "mail stale", detail: "The mailbox UIDVALIDITY changed since this message was listed.", notDone: true };
          }
          const rows = await client.uidFetch([parsed.uid], "UID ENVELOPE");
          const row = rows[0];
          if (!row) {
            await client.logout();
            return { outcome: "failed", reason: "mail not found", detail: "That message is no longer in the mailbox.", notDone: true };
          }
          const env = parseEnvelope(fetchFields(row.data).get("ENVELOPE"));
          if ((env.from[0]?.address ?? "").toLowerCase() !== wantFrom || env.subject !== wantSubject) {
            await client.logout();
            return { outcome: "failed", reason: "mail mismatch", detail: "The message's sender or subject no longer matches what was approved.", notDone: true };
          }

          if (cmd === "mail.flag") {
            const flagName = input.flag === "seen" ? "\\Seen" : "\\Flagged";
            const value = input.value === true;
            hooks.aboutToAct();
            acted = true;
            phase = "store";
            await client.uidStore(parsed.uid, [flagName], value ? "+" : "-");
            await client.logout();
            const receipt = { id: encodeMailId(parsed.mailbox, sel.uidvalidity, parsed.uid), flag: String(input.flag), value, notice: `Updated ${flagName}.` };
            return { outcome: "done", receipt, receiptRef: receipt.id };
          }

          hooks.aboutToAct();
          acted = true;
          let moved: { destUid: number | null; destUidValidity: number | null };
          if (client.has("MOVE") || client.has("IMAP4REV2")) {
            phase = "move";
            moved = await client.uidMove(parsed.uid, destFolder!);
          } else {
            phase = "copy";
            moved = await client.uidCopy(parsed.uid, destFolder!);
            copiedDestUid = moved.destUid;
            phase = "delete";
            await client.uidStore(parsed.uid, ["\\Deleted"], "+");
            phase = "expunge";
            await client.uidExpunge(parsed.uid);
          }
          await client.logout();
          const newId = moved.destUid && moved.destUidValidity ? encodeMailId(destFolder!, moved.destUidValidity, moved.destUid) : null;
          const receipt = { id: newId, folder: destFolder!, notice: `Moved to ${destFolder!}.` };
          return { outcome: "done", receipt, receiptRef: newId ?? `${destFolder!}:${parsed.uid}` };
        } catch (err) {
          if (acted) {
            const extra = copiedDestUid !== null ? ` (phase=${phase}, copiedUid=${copiedDestUid})` : ` (phase=${phase})`;
            const msg = `${err instanceof Error ? err.message : "IMAP write interrupted."}${extra}`;
            const reason: Reason = err instanceof ImapError ? err.reason : err instanceof MailBridgeError ? err.reason : "mail unreachable";
            return { outcome: "uncertain", reason, detail: msg };
          }
          throw err;
        } finally {
          client.close();
        }
      }

      return { outcome: "failed", reason: "error", detail: `Unknown IMAP action command: ${cmd}`, notDone: true };
    } catch (error) {
      if (error instanceof SmtpError) {
        return error.uncertain
          ? { outcome: "uncertain", reason: error.reason, detail: error.message, ...(error.messageId ? { after: `Message-ID: ${error.messageId}` } : {}) }
          : { outcome: "failed", reason: error.reason, detail: error.message, notDone: true };
      }
      if (error instanceof MailBridgeError) {
        this.#noteAuthFailure(account, error.reason);
        return { outcome: "failed", reason: error.reason, detail: error.message, notDone: true };
      }
      if (error instanceof ImapError) {
        return { outcome: "failed", reason: error.reason, detail: error.message, notDone: true };
      }
      return { outcome: "failed", reason: "mail unreachable", detail: error instanceof Error ? error.message : "Mail action failed.", notDone: true };
    }
  }

  async #appendToSent(account: Account, s: MailSettings, messageId: string, raw: Buffer): Promise<string | undefined> {
    let client: ImapClient | undefined;
    try {
      const bridge = await this.#open({ account: account.id, service: "imap", expectedHost: s.imapHost, expectedPort: s.imapPort, mode: "write" });
      client = new ImapClient(bridge);
      const boxes = await client.list();
      const sentBox = resolveRoleMailbox(boxes, s, "sent");
      if (!sentBox) {
        await client.logout();
        return undefined;
      }
      await client.openMailbox(sentBox.name, true);
      const existing = await client.uidSearch([{ kind: "raw", text: "HEADER Message-ID" }, { kind: "string", value: messageId }], false);
      if (!existing.length) {
        await client.append(sentBox.name, ["\\Seen"], raw);
      }
      await client.logout();
      return undefined;
    } catch (err) {
      client?.close();
      return `Could not save a copy in Sent: ${err instanceof Error ? err.message : "IMAP error"}`;
    }
  }

  async #markAnswered(
    account: Account,
    s: MailSettings,
    parsed: { mailbox: string; uidvalidity: number; uid: number },
    wantSubject: string,
    wantFrom: string,
  ): Promise<string | undefined> {
    let client: ImapClient | undefined;
    try {
      const bridge = await this.#open({ account: account.id, service: "imap", expectedHost: s.imapHost, expectedPort: s.imapPort, mode: "write" });
      client = new ImapClient(bridge);
      const sel = await client.openMailbox(parsed.mailbox, false);
      if (sel.uidvalidity !== parsed.uidvalidity) {
        await client.logout();
        return "Could not mark the original message as answered (mailbox changed).";
      }
      const rows = await client.uidFetch([parsed.uid], "UID ENVELOPE");
      const env = rows[0] ? parseEnvelope(fetchFields(rows[0].data).get("ENVELOPE")) : undefined;
      if (!env || env.subject !== wantSubject || (env.from[0]?.address ?? "").toLowerCase() !== wantFrom) {
        await client.logout();
        return "Could not mark the original message as answered (message moved or changed).";
      }
      await client.uidStore(parsed.uid, ["\\Answered"], "+");
      await client.logout();
      return undefined;
    } catch (err) {
      client?.close();
      return `Could not mark original message as answered: ${err instanceof Error ? err.message : "IMAP error"}`;
    }
  }

  async #fetchSummaries(client: ImapClient, mailbox: string, uidvalidity: number, uids: number[], ownAddress: string) {
    if (!uids.length) return [];
    const hasPreview = client.has("PREVIEW") || client.has("PREVIEW=FUZZY");
    const items = hasPreview
      ? "UID FLAGS INTERNALDATE ENVELOPE PREVIEW"
      : `UID FLAGS INTERNALDATE ENVELOPE BODY.PEEK[TEXT]<0.${MAX_SNIPPET_BYTES}>`;
    const fetched = await client.uidFetch(uids, items);
    const byUid = new Map<number, {
      id: string; messageId: string; from: string; fromAddress: string; to: string; toAddress: string;
      subject: string; snippet: string; date: string; unread: boolean; starred: boolean; lastFromMe: boolean;
    }>();
    const me = ownAddress.toLowerCase();
    for (const row of fetched) {
      const fields = fetchFields(row.data);
      const uid = Number(asText(fields.get("UID")));
      if (!uid) continue;
      const flagsRaw = fields.get("FLAGS");
      const flags = new Set(Array.isArray(flagsRaw) ? flagsRaw.map((f) => asText(f).toLowerCase()) : []);
      const env = parseEnvelope(fields.get("ENVELOPE"));
      const date = parseIsoDate(asText(fields.get("INTERNALDATE")), env.date);
      const sender = env.from[0] ?? { name: "", address: "" };
      const recipient = env.to[0] ?? { name: "", address: "" };
      let snippet = "";
      if (hasPreview && fields.has("PREVIEW")) {
        snippet = toSnippet(asText(fields.get("PREVIEW")));
      } else {
        const bodyKey = [...fields.keys()].find((k) => k.startsWith("BODY["));
        if (bodyKey) snippet = toSnippet(decodeBodyBytes(asBuffer(fields.get(bodyKey)), "quoted-printable", "utf-8"));
      }
      byUid.set(uid, {
        id: encodeMailId(mailbox, uidvalidity, uid),
        messageId: env.messageId,
        from: sender.name,
        fromAddress: sender.address,
        to: recipient.name,
        toAddress: recipient.address,
        subject: env.subject,
        snippet,
        date,
        unread: !flags.has("\\seen"),
        starred: flags.has("\\flagged"),
        lastFromMe: sender.address.toLowerCase() === me,
      });
    }
    return uids.map((u) => byUid.get(u)).filter((r): r is NonNullable<typeof r> => r !== undefined);
  }
}
