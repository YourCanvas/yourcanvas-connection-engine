import { randomUUID } from "node:crypto";
import type net from "node:net";
import type { Reason } from "@yourcanvas/protocol/codes";
import { HOST_BRIDGE_LIMITS, type MailBridge } from "./bridge.ts";
import { encodeHeaderWords, encodeQuotedPrintable } from "./mime.ts";

export class SmtpError extends Error {
  readonly reason: Reason;
  readonly uncertain: boolean;
  readonly messageId?: string;
  constructor(reason: Reason, message: string, uncertain = false, messageId?: string) {
    super(message);
    this.reason = reason;
    this.uncertain = uncertain;
    this.messageId = messageId;
  }
}

export interface SmtpMessageInput {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string[];
  keepBcc?: boolean;
  attach?: { raw: Buffer; name: string };
}

const CMD_TIMEOUT_MS = 30_000;
const ACCEPT_TIMEOUT_MS = HOST_BRIDGE_LIMITS.writeIdleMs - 15_000;
const UPLOAD_TIMEOUT_MS = HOST_BRIDGE_LIMITS.writeMs - ACCEPT_TIMEOUT_MS - 10_000;
const MAX_WIRE_BYTES = HOST_BRIDGE_LIMITS.writeBytes - 64 * 1024;
const MAX_LINE = 8192;

function assertHeaderSafe(what: string, value: string): void {
  if (/[\x00-\x1f\x7f]/.test(value)) throw new SmtpError("mail mismatch", `${what} contains illegal control characters.`);
}

function assertAddressSafe(what: string, value: string): void {
  assertHeaderSafe(what, value);
  if (!/^[^\s,<>@]+@[^\s,<>@]+\.[^\s,<>@]+$/.test(value)) {
    throw new SmtpError("mail mismatch", `Invalid email address: ${value}`);
  }
}

function assertMsgIdSafe(what: string, value: string): void {
  if (!/^<[\x21-\x7e]+>$/.test(value) || value.slice(1, -1).includes("<") || value.slice(1, -1).includes(">")) {
    throw new SmtpError("mail mismatch", `Invalid ${what} header value.`);
  }
}

function isAscii(value: string): boolean {
  return /^[\x20-\x7e]*$/.test(value);
}

export function parseAddressList(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  for (const addr of parts) assertAddressSafe("address", addr);
  return parts;
}

export function buildRfc5322Message(input: SmtpMessageInput, now = new Date()): { messageId: string; raw: Buffer } {
  assertAddressSafe("from", input.from);
  assertHeaderSafe("subject", input.subject);
  for (const a of [...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])]) assertAddressSafe("recipient", a);

  const rawDomain = input.from.split("@")[1] ?? "";
  const domain = /^[A-Za-z0-9.-]+$/.test(rawDomain) ? rawDomain : "yourcanvas.local";
  const messageId = `<${randomUUID()}@${domain}>`;
  const headers: string[] = [`From: ${input.from}`];
  if (input.to.length) headers.push(`To: ${input.to.join(", ")}`);
  if (input.cc?.length) headers.push(`Cc: ${input.cc.join(", ")}`);
  if (input.keepBcc && input.bcc?.length) headers.push(`Bcc: ${input.bcc.join(", ")}`);
  headers.push(`Subject: ${encodeHeaderWords(input.subject)}`);
  headers.push(`Date: ${now.toUTCString().replace("GMT", "+0000")}`);
  headers.push(`Message-ID: ${messageId}`);
  if (input.inReplyTo) {
    assertMsgIdSafe("In-Reply-To", input.inReplyTo);
    headers.push(`In-Reply-To: ${input.inReplyTo}`);
  }
  if (input.references?.length) {
    for (const ref of input.references) assertMsgIdSafe("References", ref);
    // Folded, one id a line: a long thread's References stays within RFC 5322's 998-octet lines.
    headers.push(`References: ${input.references.join("\r\n ")}`);
  }
  headers.push("MIME-Version: 1.0");
  const text = ['Content-Type: text/plain; charset="utf-8"', "Content-Transfer-Encoding: quoted-printable", "", encodeQuotedPrintable(input.text)].join("\r\n");
  if (!input.attach) {
    // Preserve full UTF-8 bytes so non-ASCII SMTPUTF8 headers are never truncated mod 256 into CR/LF.
    return { messageId, raw: Buffer.from(`${headers.join("\r\n")}\r\n${text}\r\n`, "utf8") };
  }
  const attached = canonicalLines(input.attach.raw);
  const encoding = attached.some((b) => b > 0x7f) ? "8bit" : "7bit";
  let boundary = `yc-${randomUUID()}`;
  while (attached.includes(`--${boundary}`)) boundary = `yc-${randomUUID()}`;
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);
  // A multipart holding an 8bit part is itself 8bit (RFC 2045 §6.4).
  if (encoding === "8bit") headers.push("Content-Transfer-Encoding: 8bit");
  const part = [
    `--${boundary}`,
    text,
    `--${boundary}`,
    "Content-Type: message/rfc822",
    `Content-Disposition: attachment; ${attachmentName(input.attach.name)}`,
    // message/rfc822 is 7bit, 8bit or binary, never base64 (RFC 2046 §5.2.1): the original goes in as it is.
    `Content-Transfer-Encoding: ${encoding}`,
    "",
    "",
  ].join("\r\n");
  return {
    messageId,
    raw: Buffer.concat([
      Buffer.from(`${headers.join("\r\n")}\r\n\r\nThis is a message in MIME format.\r\n${part}`, "utf8"),
      attached,
      Buffer.from(`\r\n--${boundary}--\r\n`, "ascii"),
    ]),
  };
}

function canonicalLines(raw: Buffer): Buffer {
  let extra = 0;
  for (let i = 0; i < raw.length; i++) {
    const b = raw[i]!;
    if (b === 0x0d) {
      if (raw[i + 1] === 0x0a) i++;
      else extra++;
    } else if (b === 0x0a) {
      extra++;
    }
  }
  const out = Buffer.allocUnsafe(raw.length + extra);
  let n = 0;
  for (let i = 0; i < raw.length; i++) {
    const b = raw[i]!;
    if (b === 0x0d || b === 0x0a) {
      out[n++] = 0x0d;
      out[n++] = 0x0a;
      if (b === 0x0d && raw[i + 1] === 0x0a) i++;
    } else {
      out[n++] = b;
    }
  }
  return out.subarray(0, n);
}

/** The attached mail's file name from its subject: plain ASCII as a quoted name, anything else as RFC 2231 UTF-8. */
function attachmentName(subject: string): string {
  const base = subject.replace(/[\x00-\x1f\x7f"\\/:*?<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "Forwarded mail";
  const name = `${base}.eml`;
  if (/^[\x20-\x7e]*$/.test(name)) return `filename="${name}"`;
  const encoded = [...Buffer.from(name, "utf8")].map((b) => (/[A-Za-z0-9.\-_~]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, "0")}`)).join("");
  return `filename*=UTF-8''${encoded}`;
}

/**
 * RFC 5321 §4.5.2 dot-stuffing on bytes: line endings become CRLF, a line starting with `.` gets one more, the final line
 * break goes (the caller writes `\r\n.\r\n`). Bytes, so an attached mail in another charset goes out unchanged.
 */
export function dotStuff(raw: Buffer): Buffer {
  const all = canonicalLines(raw);
  // The message's own final CRLF is the first half of `\r\n.\r\n`: drop that one, and keep any blank lines before it.
  const lines = all.length >= 2 && all[all.length - 2] === 0x0d && all[all.length - 1] === 0x0a ? all.subarray(0, all.length - 2) : all;
  const parts: Buffer[] = [];
  let from = 0;
  for (let at = 0; at < lines.length; at = lines.indexOf(0x0a, at) + 1 || lines.length) {
    if (lines[at] !== 0x2e) continue;
    parts.push(lines.subarray(from, at), Buffer.from("."));
    from = at;
  }
  parts.push(lines.subarray(from));
  return Buffer.concat(parts);
}

function written(socket: net.Socket, bytes: Buffer, deadline: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new SmtpError("mail unreachable", "The mail did not finish uploading in time.")), Math.max(0, deadline - Date.now()));
    timer.unref();
    socket.write(bytes, (error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    });
  });
}

class SmtpLineReader {
  readonly #socket: net.Socket;
  #buf: Buffer;
  #ended = false;
  #error?: Error;
  #waiter?: { resolve: (line: string) => void; reject: (err: Error) => void };
  readonly #onData: (chunk: Buffer) => void;
  readonly #onClose: () => void;
  readonly #onError: (err: Error) => void;

  constructor(socket: net.Socket, tail: Buffer) {
    this.#socket = socket;
    this.#buf = tail.length ? Buffer.from(tail) : Buffer.alloc(0);
    this.#onData = (chunk: Buffer) => {
      this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk;
      this.#drain();
    };
    this.#onClose = () => { this.#ended = true; this.#drain(); };
    this.#onError = (err: Error) => { this.#error = err; this.#ended = true; this.#drain(); };
    socket.on("data", this.#onData);
    socket.on("close", this.#onClose);
    socket.on("error", this.#onError);
  }

  #drain(): void {
    if (!this.#waiter) return;
    const idx = this.#buf.indexOf(0x0a);
    if (idx >= 0) {
      if (idx > MAX_LINE) {
        const w = this.#waiter;
        this.#waiter = undefined;
        w.reject(new SmtpError("mail unreachable", "SMTP sent an oversized reply line."));
        return;
      }
      const end = idx > 0 && this.#buf[idx - 1] === 0x0d ? idx - 1 : idx;
      const line = this.#buf.subarray(0, end).toString("latin1");
      this.#buf = this.#buf.subarray(idx + 1);
      const w = this.#waiter;
      this.#waiter = undefined;
      w.resolve(line);
      return;
    }
    if (this.#ended) {
      const w = this.#waiter;
      this.#waiter = undefined;
      w.reject(this.#error ?? new SmtpError("mail unreachable", "The SMTP connection closed unexpectedly."));
    }
  }

  async readReply(deadline: number): Promise<{ code: number; text: string }> {
    const lines: string[] = [];
    for (let i = 0; i < 64; i++) {
      const left = deadline - Date.now();
      if (left <= 0) throw new SmtpError("mail unreachable", "The SMTP server did not answer in time.");
      const line = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (this.#waiter) {
            this.#waiter = undefined;
            reject(new SmtpError("mail unreachable", "The SMTP server did not answer in time."));
          }
        }, left);
        timer.unref();
        this.#waiter = {
          resolve: (l) => { clearTimeout(timer); resolve(l); },
          reject: (e) => { clearTimeout(timer); reject(e); },
        };
        this.#drain();
      });
      const m = /^(\d{3})([ -])(.*)$/.exec(line);
      if (!m) throw new SmtpError("mail unreachable", "The SMTP server sent an unexpected reply.");
      lines.push(m[3]!);
      if (m[2] === " ") return { code: Number(m[1]), text: lines.join(" ").trim() };
    }
    throw new SmtpError("mail unreachable", "The SMTP server sent too many reply lines.");
  }

  close(): void {
    this.#socket.off("data", this.#onData);
    this.#socket.off("close", this.#onClose);
    this.#socket.off("error", this.#onError);
    this.#socket.destroy();
  }
}

export async function sendViaSmtp(
  bridge: MailBridge,
  input: SmtpMessageInput,
  hooks: {
    beforeFinalDot: (messageId: string) => void;
    onAccepted?: (result: { messageId: string; notice: string }) => void;
    now?: () => Date;
  },
): Promise<{ messageId: string; raw: Buffer; notice: string }> {
  let reader: SmtpLineReader | undefined;
  let finalDotSent = false;
  let messageId = "";

  try {
    const allRecipients = [...input.to, ...(input.cc ?? []), ...(input.bcc ?? [])];
    if (!allRecipients.length) throw new SmtpError("mail mismatch", "At least one recipient is required.");

    const hasSmtpUtf8 = bridge.ehlo.some((e) => /^SMTPUTF8\b/i.test(e));
    const needsUtf8 = !isAscii(input.from) || allRecipients.some((r) => !isAscii(r));
    if (needsUtf8 && !hasSmtpUtf8) {
      throw new SmtpError("mail unsupported", "The SMTP server does not support non-ASCII email addresses (SMTPUTF8).");
    }

    const built = buildRfc5322Message(input, hooks.now?.());
    messageId = built.messageId;
    const raw = built.raw;
    // An attached mail may hold 8-bit bytes: they need 8BITMIME (RFC 6152), else nothing is sent.
    const eightBit = raw.some((b) => b > 0x7f);
    const has8BitMime = bridge.ehlo.some((e) => /^8BITMIME\b/i.test(e));
    if (eightBit && !needsUtf8 && !has8BitMime) {
      throw new SmtpError("mail unsupported", "The SMTP server does not take 8-bit mail (8BITMIME), which the attached mail needs.");
    }
    // The server's own size limit (RFC 1870): refuse before sending rather than have it refuse the message.
    const limit = Number(bridge.ehlo.map((e) => /^SIZE\s+(\d+)/i.exec(e)?.[1]).find((n) => n !== undefined) ?? 0);
    if (limit > 0 && raw.length > limit) {
      throw new SmtpError("too-large", `The mail is ${raw.length} bytes; this SMTP server takes at most ${limit}.`);
    }
    const stuffed = dotStuff(raw);
    if (stuffed.length > MAX_WIRE_BYTES) {
      throw new SmtpError("too-large", `The mail is ${stuffed.length} bytes on the wire; Your Canvas sends at most ${MAX_WIRE_BYTES}.`);
    }
    reader = new SmtpLineReader(bridge.socket, bridge.tail);

    const cmd = async (line: string) => {
      bridge.socket.write(Buffer.from(`${line}\r\n`, "utf8"));
      return reader!.readReply(Date.now() + CMD_TIMEOUT_MS);
    };

    const mailFrom = `MAIL FROM:<${input.from}>${needsUtf8 ? " SMTPUTF8" : ""}${eightBit && has8BitMime ? " BODY=8BITMIME" : ""}`;
    const fromReply = await cmd(mailFrom);
    if (fromReply.code < 200 || fromReply.code >= 300) {
      throw new SmtpError("service-error", `SMTP refused sender: ${fromReply.text}`);
    }

    for (const rcpt of allRecipients) {
      const r = await cmd(`RCPT TO:<${rcpt}>`);
      if (r.code < 200 || r.code >= 300) {
        try { await cmd("RSET"); await cmd("QUIT"); } catch {}
        throw new SmtpError("service-error", `SMTP refused recipient ${rcpt}: ${r.text}`);
      }
    }

    const dataStart = await cmd("DATA");
    if (dataStart.code !== 354) {
      try { await cmd("RSET"); await cmd("QUIT"); } catch {}
      throw new SmtpError("service-error", `SMTP refused DATA: ${dataStart.text}`);
    }

    const uploadBy = Date.now() + UPLOAD_TIMEOUT_MS;
    await written(bridge.socket, stuffed, uploadBy);
    hooks.beforeFinalDot(messageId);
    finalDotSent = true;
    await written(bridge.socket, Buffer.from("\r\n.\r\n", "ascii"), uploadBy);

    const accepted = await reader.readReply(Math.max(Date.now(), uploadBy) + ACCEPT_TIMEOUT_MS);
    if (accepted.code < 200 || accepted.code >= 300) {
      throw new SmtpError("service-error", `SMTP refused message: ${accepted.text}`, false);
    }

    const notice = accepted.text || "Message accepted by SMTP server.";
    hooks.onAccepted?.({ messageId, notice });

    try { await cmd("QUIT"); } catch {}
    return { messageId, raw, notice };
  } catch (error) {
    if (error instanceof SmtpError) {
      if (finalDotSent && !error.uncertain && error.reason === "mail unreachable") {
        throw new SmtpError("mail unreachable", error.message, true, messageId);
      }
      throw error;
    }
    throw new SmtpError("mail unreachable", error instanceof Error ? error.message : "SMTP delivery failed.", finalDotSent, finalDotSent ? messageId : undefined);
  } finally {
    if (reader) reader.close();
    else bridge.socket.destroy();
  }
}
