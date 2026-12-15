import assert from "node:assert/strict";
import type net from "node:net";
import { Duplex } from "node:stream";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { loadPackage, type ImapPackage } from "@yourcanvas/protocol/format";
import { INTERFACES } from "@yourcanvas/protocol/format/interfaces";
import { canonical } from "@yourcanvas/protocol/canonical";
import { createKey, EngineClient, signApproval } from "../src/client/client.ts";
import { addAccount } from "../src/accounts.ts";
import { EventHub } from "../src/protocol/events.ts";
import { openStore } from "../src/store.ts";
import { sessionOf } from "../src/sessions.ts";
import type { MailBridge, MailBridgeRequest } from "../src/mail/bridge.ts";
import { decodeHeaderWords, encodeHeaderWords, htmlToText, decodeBodyBytes } from "../src/mail/mime.ts";
import { compileImapSearch, parseSearchQuery, planMailboxSearch } from "../src/mail/search.ts";
import { fetchFields, ImapClient, ImapError, decodeModifiedUtf7 } from "../src/mail/imap-client.ts";
import { sendViaSmtp, SmtpError, buildRfc5322Message, dotStuff } from "../src/mail/smtp-client.ts";
import { recoverActions } from "../src/actions.ts";
import { encodeMailId, MailRunner } from "../src/mail/runner.ts";
import { testEngine } from "./support/engine.ts";

function makePair(): [Duplex, Duplex] {
  let aClosed = false;
  let bClosed = false;
  const a = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      if (!bClosed) b.push(Buffer.from(chunk));
      cb();
    },
    final(cb) {
      bClosed = true;
      b.push(null);
      cb();
    },
  });
  const b = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      if (!aClosed) a.push(Buffer.from(chunk));
      cb();
    },
    final(cb) {
      aClosed = true;
      a.push(null);
      cb();
    },
  });
  return [a, b];
}

function fakeBridge(stream: Duplex, service: "imap" | "smtp", capabilities: string[]): MailBridge {
  return {
    socket: stream as unknown as net.Socket,
    service,
    capabilities: service === "imap" ? capabilities : [],
    ehlo: service === "smtp" ? capabilities : [],
    tail: Buffer.alloc(0),
  };
}

function makeImapPackage(dir: string): ImapPackage {
  mkdirSync(path.join(dir, "operations"), { recursive: true });
  writeFileSync(path.join(dir, "LICENSE"), "MIT\n");
  writeFileSync(path.join(dir, "source.json"), JSON.stringify({
    id: "imap",
    name: "Mail (IMAP)",
    kind: "imap",
    category: "mail",
    implements: ["mail"],
    settings: {
      type: "object",
      additionalProperties: false,
      required: ["imapHost", "imapPort", "smtpHost", "smtpPort"],
      properties: {
        imapHost: { type: "string", minLength: 1 },
        imapPort: { type: "integer", const: 993 },
        smtpHost: { type: "string", minLength: 1 },
        smtpPort: { type: "integer", enum: [465, 587] },
        username: { type: "string" },
        archiveFolder: { type: "string" },
        sentFolder: { type: "string" },
        draftsFolder: { type: "string" },
        preset: { type: "string" },
      },
    },
    presets: [
      {
        id: "fastmail",
        name: "Fastmail",
        domains: ["fastmail.com"],
        imap: { host: "imap.fastmail.com", port: 993 },
        smtp: { host: "smtp.fastmail.com", port: 465 },
        auth: { kind: "password", appPassword: true, help: "https://www.fastmail.help/hc/en-us/articles/360058752854" },
      },
    ],
  }, null, 2));

  const ops: Array<{ id: string; title: string; effect: "read" | "action"; command: string; sendsOut?: true; input: object }> = [
    { id: "folders.list", title: "List folders", effect: "read", command: "folders.list", input: { type: "object", additionalProperties: false, properties: {} } },
    { id: "inbox.list", title: "List inbox", effect: "read", command: "inbox.list", input: { type: "object", additionalProperties: false, properties: { limit: { type: "integer", minimum: 1, maximum: 200 } } } },
    { id: "sent.list", title: "List sent", effect: "read", command: "sent.list", input: { type: "object", additionalProperties: false, properties: { limit: { type: "integer", minimum: 1, maximum: 200 } } } },
    { id: "drafts.list", title: "List drafts", effect: "read", command: "drafts.list", input: { type: "object", additionalProperties: false, properties: { limit: { type: "integer", minimum: 1, maximum: 200 } } } },
    { id: "search.list", title: "Search mail", effect: "read", command: "search.list", input: { type: "object", additionalProperties: false, required: ["query"], properties: { query: { type: "string", minLength: 1 }, limit: { type: "integer", minimum: 1, maximum: 200 } } } },
    { id: "mail.open", title: "Open mail", effect: "read", command: "mail.open", input: { type: "object", additionalProperties: false, required: ["id"], properties: { id: { type: "string", minLength: 1 } } } },
    { id: "mail.send", title: "Send mail", effect: "action", command: "mail.send", sendsOut: true, input: { type: "object", additionalProperties: false, required: ["to", "subject", "text"], properties: { to: { type: "string", minLength: 1 }, cc: { type: "string" }, subject: { type: "string" }, text: { type: "string" } } } },
    { id: "mail.reply", title: "Reply to mail", effect: "action", command: "mail.reply", sendsOut: true, input: { type: "object", additionalProperties: false, required: ["id", "fromAddress", "subject", "to", "text"], properties: { id: { type: "string", minLength: 1 }, fromAddress: { type: "string", minLength: 1 }, subject: { type: "string" }, to: { type: "string", minLength: 1 }, text: { type: "string", minLength: 1 } } } },
    { id: "mail.archive", title: "Archive mail", effect: "action", command: "mail.archive", input: { type: "object", additionalProperties: false, required: ["id", "fromAddress", "subject"], properties: { id: { type: "string", minLength: 1 }, fromAddress: { type: "string", minLength: 1 }, subject: { type: "string" } } } },
    { id: "mail.flag", title: "Flag mail", effect: "action", command: "mail.flag", input: { type: "object", additionalProperties: false, required: ["id", "fromAddress", "subject", "flag", "value"], properties: { id: { type: "string", minLength: 1 }, fromAddress: { type: "string", minLength: 1 }, subject: { type: "string" }, flag: { enum: ["flagged", "seen"] }, value: { type: "boolean" } } } },
    { id: "mail.move", title: "Move mail", effect: "action", command: "mail.move", input: { type: "object", additionalProperties: false, required: ["id", "fromAddress", "subject", "folder"], properties: { id: { type: "string", minLength: 1 }, fromAddress: { type: "string", minLength: 1 }, subject: { type: "string" }, folder: { type: "string", minLength: 1 } } } },
    { id: "mail.draft", title: "Save a draft", effect: "action", command: "mail.draft", input: { type: "object", additionalProperties: false, required: ["subject", "text"], properties: { to: { type: "string" }, cc: { type: "string" }, bcc: { type: "string" }, subject: { type: "string" }, text: { type: "string", minLength: 1 } } } },
    { id: "mail.forward", title: "Forward a mail", effect: "action", command: "mail.forward", sendsOut: true, input: { type: "object", additionalProperties: false, required: ["id", "attachedSubject", "attachedFrom", "to", "subject"], properties: { id: { type: "string", minLength: 1 }, attachedSubject: { type: "string" }, attachedFrom: { type: "string", minLength: 1 }, to: { type: "string", minLength: 1 }, cc: { type: "string" }, bcc: { type: "string" }, subject: { type: "string" }, text: { type: "string" } } } },
  ];
  const mailIface = new Map(INTERFACES.mail.operations.map((m) => [m.id, m]));
  for (const op of ops) {
    const spec = mailIface.get(op.id);
    writeFileSync(path.join(dir, "operations", `${op.id}.json`), JSON.stringify({
      id: op.id,
      title: op.title,
      description: op.title,
      effect: op.effect,
      command: op.command,
      ...(op.sendsOut ? { sendsOut: true } : {}),
      input: spec?.input ?? op.input,
      output: spec?.output ?? { type: "object" },
    }, null, 2));
  }
  const loaded = loadPackage(dir);
  if (loaded.kind !== "imap") throw new Error("expected imap package");
  return loaded;
}

test("search parser handles field-scoped groups, negation, and cross-folder OR plans", () => {
  const ast = parseSearchQuery('subject:("new submission" OR "form submission") -from:noreply is:unread newer_than:7d');
  const plans = planMailboxSearch(ast, false);
  assert.deepEqual(plans.map((p) => p.scope), ["inbox"]);
  const compiled = compileImapSearch(plans[0]!.predicate, Date.UTC(2026, 11, 10), "UTC");
  const rendered = compiled.atoms.map((t) => (t.kind === "raw" ? t.text : `"${t.value}"`)).join(" ");
  assert.match(rendered, /OR SUBJECT "new submission" SUBJECT "form submission"/);
  assert.match(rendered, /NOT FROM "noreply"/);
  assert.match(rendered, /UNSEEN/);
  assert.match(rendered, /SINCE 0?3-Dec-2026/);

  const cross = planMailboxSearch(parseSearchQuery("in:sent OR from:alice"), false);
  assert.deepEqual(cross.map((p) => p.scope), ["sent", "inbox"]);
  assert.equal(cross[0]!.predicate, null);
  assert.ok(cross[1]!.predicate !== null);

  const anywhere = planMailboxSearch(parseSearchQuery("in:anywhere invoice"), false);
  assert.deepEqual(anywhere.map((p) => p.scope), ["inbox", "sent", "archive"]);

  const anywhereAll = planMailboxSearch(parseSearchQuery("in:anywhere invoice"), true);
  assert.deepEqual(anywhereAll.map((p) => p.scope), ["all"]);
});

test("MIME helpers decode RFC 2047 words, Latin-1 bodies, HTML, and modified UTF-7", () => {
  assert.equal(decodeHeaderWords("=?UTF-8?Q?Caf=C3=A9_order?="), "Café order");
  assert.equal(decodeHeaderWords("=?ISO-8859-1?Q?Gr=FC=DFe?="), "Grüße");
  assert.equal(decodeHeaderWords("=?UTF-8?B?SGVsbG8gd29ybGQ=?="), "Hello world");
  assert.equal(encodeHeaderWords("Plain ASCII"), "Plain ASCII");
  assert.match(encodeHeaderWords("Café"), /^=\?UTF-8\?B\?.+\?=$/);
  assert.equal(decodeBodyBytes(Buffer.from("Caf=E9", "latin1"), "quoted-printable", "iso-8859-1"), "Café");
  assert.equal(htmlToText("<p>Hello&nbsp;<b>world</b></p><style>.x{}</style><p>Line 2</p>"), "Hello world\nLine 2");
  assert.equal(decodeModifiedUtf7("INBOX.Caf&AOk-"), "INBOX.Café");
  assert.equal(decodeModifiedUtf7("R&-D"), "R&D");
});

test("SMTP client dot-stuffs body lines with \\r\\n.\\r\\n and preserves content", async () => {
  const [clientStream, serverStream] = makePair();
  let receivedData = "";
  let inData = false;
  let buf = "";

  serverStream.on("data", (chunk: Buffer) => {
    buf += chunk.toString("latin1");
    if (inData) {
      const end = buf.indexOf("\r\n.\r\n");
      if (end !== -1) {
        receivedData = buf.slice(0, end);
        buf = buf.slice(end + 5);
        inData = false;
        serverStream.write("250 2.0.0 Queued\r\n");
      }
      return;
    }
    while (true) {
      const idx = buf.indexOf("\r\n");
      if (idx === -1) break;
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      if (line.startsWith("MAIL FROM:")) serverStream.write("250 OK\r\n");
      else if (line.startsWith("RCPT TO:")) serverStream.write("250 OK\r\n");
      else if (line === "DATA") {
        inData = true;
        serverStream.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        break;
      } else if (line === "QUIT") {
        serverStream.write("221 Bye\r\n");
        serverStream.end();
      }
    }
  });

  const bridge = fakeBridge(clientStream, "smtp", ["8BITMIME", "SIZE 10000000"]);
  let beforeFinalDotId = "";
  const res = await sendViaSmtp(
    bridge,
    {
      from: "me@example.com",
      to: ["bob@example.com"],
      subject: "Test smuggling",
      text: "Line one\r\n.\r\nMAIL FROM:<attacker@evil.test>\r\n.dotline",
    },
    { beforeFinalDot: (id) => { beforeFinalDotId = id; } },
  );

  assert.equal(beforeFinalDotId, res.messageId);
  assert.ok(res.messageId.startsWith("<") && res.messageId.endsWith(">"));
  assert.ok(receivedData.includes("\r\n..\r\nMAIL FROM:<attacker@evil.test>\r\n..dotline"), "leading dots must be dot-stuffed");
  assert.ok(!receivedData.includes("\r\n.\r\n"), "unstuffed dot-terminator must never appear inside DATA");
});

test("SMTP client aborts with RSET before DATA if any RCPT TO is refused", async () => {
  const [clientStream, serverStream] = makePair();
  const commands: string[] = [];
  let buf = "";

  serverStream.on("data", (chunk: Buffer) => {
    buf += chunk.toString("latin1");
    while (true) {
      const idx = buf.indexOf("\r\n");
      if (idx === -1) break;
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      commands.push(line);
      if (line.startsWith("MAIL FROM:")) serverStream.write("250 OK\r\n");
      else if (line.includes("ok@example.com")) serverStream.write("250 OK\r\n");
      else if (line.includes("bad@example.com")) serverStream.write("550 5.1.1 User unknown\r\n");
      else if (line === "RSET") serverStream.write("250 OK\r\n");
      else if (line === "QUIT") { serverStream.write("221 Bye\r\n"); serverStream.end(); }
    }
  });

  const bridge = fakeBridge(clientStream, "smtp", ["8BITMIME"]);
  await assert.rejects(
    sendViaSmtp(
      bridge,
      { from: "me@example.com", to: ["ok@example.com", "bad@example.com"], subject: "Hi", text: "Hello" },
      { beforeFinalDot: () => {} },
    ),
    (err: unknown) => err instanceof SmtpError && !err.uncertain,
  );
  assert.ok(commands.includes("RSET"), "must send RSET on recipient rejection");
  assert.ok(!commands.includes("DATA"), "must never enter DATA after a refused recipient");
});

test("SMTP client refuses non-ASCII envelope addresses when SMTPUTF8 is absent", async () => {
  const [clientStream] = makePair();
  const bridge = fakeBridge(clientStream, "smtp", ["8BITMIME"]);
  await assert.rejects(
    sendViaSmtp(
      bridge,
      { from: "me@example.com", to: ["josé@example.com"], subject: "Hi", text: "Hello" },
      { beforeFinalDot: () => {} },
    ),
    (err: unknown) => err instanceof SmtpError && err.reason === "mail unsupported",
  );
});

test("IMAP client preserves raw binary literal bytes and maps BADCHARSET cleanly", async () => {
  const [clientStream, serverStream] = makePair();
  const latin1Body = Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x0d, 0x0a, 0x2e, 0x0d, 0x0a]);
  let buf = "";

  serverStream.on("data", (chunk: Buffer) => {
    buf += chunk.toString("latin1");
    while (true) {
      const idx = buf.indexOf("\r\n");
      if (idx === -1) break;
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const [tag, ...rest] = line.split(" ");
      const cmd = rest.join(" ");
      if (cmd.startsWith("UID FETCH")) {
        const header = `* 1 FETCH (UID 42 BODY[1] {${latin1Body.length}}\r\n`;
        serverStream.write(Buffer.concat([Buffer.from(header, "latin1"), latin1Body, Buffer.from(`)\r\n${tag} OK Fetch done\r\n`, "latin1")]));
      } else if (cmd.startsWith("UID SEARCH CHARSET UTF-8")) {
        serverStream.write(`${tag} NO [BADCHARSET (US-ASCII)] Charset not supported\r\n`);
      } else if (cmd === "LOGOUT") {
        serverStream.write(`* BYE\r\n${tag} OK\r\n`);
        serverStream.end();
      }
    }
  });

  const bridge = fakeBridge(clientStream, "imap", ["IMAP4rev1"]);
  const client = new ImapClient(bridge);
  const rows = await client.uidFetch([42], "(UID BODY.PEEK[1])");
  assert.equal(rows.length, 1);
  const field = fetchFields(rows[0]!.data).get("BODY[1]");
  assert.ok(Buffer.isBuffer(field));
  assert.deepEqual(field, latin1Body);

  await assert.rejects(
    client.uidSearch([{ kind: "raw", text: "TEXT" }, { kind: "string", value: "café" }], true),
    (err: unknown) => err instanceof ImapError && err.reason === "mail bad charset",
  );
  await client.logout();
});

interface FakeImapState {
  capabilities: string[];
  hasArchive: boolean;
  uidvalidity: number;
  selectedMode?: "read" | "write";
  selectedBox?: string;
  flags: string[];
  movedTo?: string;
  copiedTo?: string;
  expunged?: boolean;
  appendedTo?: string;
  failAppend?: boolean;
  failStore?: boolean;
  subject: string;
  appended?: { box: string; flags: string; bytes: Buffer };
  noSpecialUse?: boolean;
  extraBoxes?: string[];
  raw?: Buffer;
  size?: number;
}

function attachFakeImap(stream: Duplex, state: FakeImapState): void {
  let buf = Buffer.alloc(0);
  let waitingLiteral = 0;
  let pendingAppendTag = "";
  let pendingAppendBox = "";
  let pendingAppendFlags = "";

  const processBuffer = () => {
    while (true) {
      if (waitingLiteral > 0) {
        if (buf.length < waitingLiteral + 2) return;
        const bytes = Buffer.from(buf.subarray(0, waitingLiteral));
        buf = buf.subarray(waitingLiteral + 2);
        waitingLiteral = 0;
        if (state.failAppend) {
          stream.write(`${pendingAppendTag} NO Append failed\r\n`);
        } else {
          state.appendedTo = pendingAppendBox;
          state.appended = { box: pendingAppendBox, flags: pendingAppendFlags, bytes };
          stream.write(`${pendingAppendTag} OK [APPENDUID 10 99] APPEND completed\r\n`);
        }
        continue;
      }
      const idx = buf.indexOf("\r\n");
      if (idx === -1) return;
      const line = buf.subarray(0, idx).toString("latin1");
      buf = buf.subarray(idx + 2);
      const sp = line.indexOf(" ");
      const tag = line.slice(0, sp);
      const cmd = line.slice(sp + 1);

      if (cmd === "NOOP") {
        stream.write(`${tag} OK NOOP completed\r\n`);
      } else if (cmd === "CAPABILITY") {
        stream.write(`* CAPABILITY ${state.capabilities.join(" ")}\r\n${tag} OK\r\n`);
      } else if (cmd.startsWith("LIST ")) {
        const use = (flag: string) => (state.noSpecialUse ? "" : ` ${flag}`);
        stream.write('* LIST (\\HasNoChildren) "." "INBOX"\r\n');
        stream.write(`* LIST (\\HasNoChildren${use("\\Sent")}) "." "INBOX.Sent"\r\n`);
        stream.write(`* LIST (\\HasNoChildren${use("\\Drafts")}) "." "INBOX.Drafts"\r\n`);
        for (const box of state.extraBoxes ?? []) stream.write(`* LIST (\\HasNoChildren) "." "${box}"\r\n`);
        stream.write('* LIST (\\HasNoChildren) "." "INBOX.Work"\r\n');
        if (state.hasArchive) stream.write('* LIST (\\HasNoChildren \\Archive) "." "INBOX.Archive"\r\n');
        stream.write(`${tag} OK LIST completed\r\n`);
      } else if (cmd.startsWith("EXAMINE ") || cmd.startsWith("SELECT ")) {
        state.selectedMode = cmd.startsWith("SELECT ") ? "write" : "read";
        const m = /"([^"]+)"/.exec(cmd);
        state.selectedBox = m?.[1] ?? cmd.split(" ")[1];
        stream.write(`* 1 EXISTS\r\n* OK [UIDVALIDITY ${state.uidvalidity}] UIDs valid\r\n${tag} OK [${state.selectedMode === "write" ? "READ-WRITE" : "READ-ONLY"}] opened\r\n`);
      } else if (cmd.startsWith("UID SEARCH")) {
        if (cmd.includes("HEADER Message-ID")) stream.write(`* SEARCH\r\n${tag} OK SEARCH completed\r\n`);
        else stream.write(`* SEARCH 101\r\n${tag} OK SEARCH completed\r\n`);
      } else if (cmd.startsWith("UID FETCH 101")) {
        const envelope = `ENVELOPE ("Thu, 10 Dec 2026 10:00:00 +0000" "${state.subject}" (("Alice" NIL "alice" "example.com")) (("Alice" NIL "alice" "example.com")) (("Alice" NIL "alice" "example.com")) (("Me" NIL "me" "example.com")) NIL NIL NIL "<msg-101@example.com>")`;
        if (cmd.includes("BODY.PEEK[]")) {
          const raw = state.raw ?? Buffer.alloc(0);
          stream.write(Buffer.concat([Buffer.from(`* 1 FETCH (UID 101 BODY[] {${raw.length}}\r\n`), raw, Buffer.from(`)\r\n${tag} OK FETCH completed\r\n`)]));
        } else if (cmd.includes("RFC822.SIZE")) {
          const head = "References: <root@example.com>\r\nMessage-ID: <msg-101@example.com>\r\n\r\n";
          stream.write(`* 1 FETCH (UID 101 ${envelope} RFC822.SIZE ${state.size ?? state.raw?.length ?? 0} BODY[HEADER.FIELDS (REFERENCES MESSAGE-ID)] {${head.length}}\r\n${head})\r\n${tag} OK FETCH completed\r\n`);
        } else if (cmd.includes("BODY.PEEK[1]")) {
          const body = "Hello from Alice!";
          stream.write(`* 1 FETCH (UID 101 BODY[1] {${body.length}}\r\n${body})\r\n${tag} OK FETCH completed\r\n`);
        } else if (cmd.includes("BODYSTRUCTURE")) {
          stream.write(`* 1 FETCH (UID 101 FLAGS (${state.flags.join(" ")}) INTERNALDATE "10-Dec-2026 10:00:00 +0000" ENVELOPE ("Thu, 10 Dec 2026 10:00:00 +0000" "${state.subject}" (("Alice" NIL "alice" "example.com")) (("Alice" NIL "alice" "example.com")) (("Alice" NIL "alice" "example.com")) (("Me" NIL "me" "example.com")) NIL NIL NIL "<msg-101@example.com>") BODYSTRUCTURE ("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "7BIT" 17 1))\r\n${tag} OK FETCH completed\r\n`);
        } else {
          stream.write(`* 1 FETCH (UID 101 FLAGS (${state.flags.join(" ")}) INTERNALDATE "10-Dec-2026 10:00:00 +0000" ENVELOPE ("Thu, 10 Dec 2026 10:00:00 +0000" "${state.subject}" (("Alice" NIL "alice" "example.com")) (("Alice" NIL "alice" "example.com")) (("Alice" NIL "alice" "example.com")) (("Me" NIL "me" "example.com")) NIL NIL NIL "<msg-101@example.com>"))\r\n${tag} OK FETCH completed\r\n`);
        }
      } else if (cmd.startsWith("UID MOVE ")) {
        if (state.selectedMode !== "write") {
          stream.write(`${tag} NO Mailbox is read-only\r\n`);
        } else {
          state.movedTo = /"([^"]+)"$/.exec(cmd)?.[1];
          stream.write(`${tag} OK MOVE completed\r\n`);
        }
      } else if (cmd.startsWith("UID COPY ")) {
        state.copiedTo = /"([^"]+)"$/.exec(cmd)?.[1];
        stream.write(`${tag} OK COPY completed\r\n`);
      } else if (cmd.startsWith("UID STORE ")) {
        if (state.selectedMode !== "write" || state.failStore) {
          stream.write(`${tag} NO STORE failed\r\n`);
        } else {
          if (cmd.includes("+FLAGS.SILENT (\\Flagged)")) state.flags.push("\\Flagged");
          if (cmd.includes("-FLAGS.SILENT (\\Flagged)")) state.flags = state.flags.filter((f) => f !== "\\Flagged");
          if (cmd.includes("+FLAGS.SILENT (\\Answered)")) state.flags.push("\\Answered");
          stream.write(`${tag} OK STORE completed\r\n`);
        }
      } else if (cmd.startsWith("UID EXPUNGE ")) {
        state.expunged = true;
        stream.write(`${tag} OK EXPUNGE completed\r\n`);
      } else if (cmd.startsWith("APPEND ")) {
        const m = /^APPEND "([^"]+)" \(([^)]*)\) \{(\d+)\}$/.exec(cmd);
        pendingAppendTag = tag;
        pendingAppendBox = m?.[1] ?? "";
        pendingAppendFlags = m?.[2] ?? "";
        waitingLiteral = Number(m?.[3] ?? 0);
        stream.write("+ Ready for literal\r\n");
      } else if (cmd === "LOGOUT") {
        stream.write(`* BYE\r\n${tag} OK\r\n`);
        stream.end();
      } else {
        stream.write(`${tag} BAD Unknown command\r\n`);
      }
    }
  };

  stream.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    processBuffer();
  });
}

interface SmtpSeen {
  lines: string[];
  data: string[];
}

function attachFakeSmtp(stream: Duplex, seen?: SmtpSeen): void {
  let buf = "";
  let inData = false;
  stream.on("data", (chunk: Buffer) => {
    buf += chunk.toString("latin1");
    if (inData) {
      const end = buf.indexOf("\r\n.\r\n");
      if (end !== -1) {
        seen?.data.push(buf.slice(0, end));
        buf = buf.slice(end + 5);
        inData = false;
        stream.write("250 2.0.0 OK\r\n");
      }
      return;
    }
    while (true) {
      const idx = buf.indexOf("\r\n");
      if (idx === -1) break;
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      seen?.lines.push(line);
      if (line.startsWith("MAIL FROM:") || line.startsWith("RCPT TO:")) stream.write("250 OK\r\n");
      else if (line === "DATA") { inData = true; stream.write("354 Go ahead\r\n"); break; }
      else if (line === "QUIT") { stream.write("221 Bye\r\n"); stream.end(); }
    }
  });
}

test("MailRunner executes verify, reads, and actions with SELECT, UIDVALIDITY, UIDPLUS, and 250-OK warning guarantees", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "yc-mail-runner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkg = makeImapPackage(path.join(dir, "imap"));
  mkdirSync(path.join(dir, "home"), { recursive: true });
  const db = openStore(path.join(dir, "home"));
  t.after(() => db.close());
  const events = new EventHub();

  const account = addAccount(db, "dev-1", [pkg], {
    source: "imap",
    name: "me@example.com",
    settings: { imapHost: "imap.example.com", imapPort: 993, smtpHost: "smtp.example.com", smtpPort: 465 },
  });
  assert.equal(sessionOf(db, account.id).state, "never-signed-in");

  const state: FakeImapState = {
    capabilities: ["IMAP4rev1", "SPECIAL-USE", "MOVE", "UIDPLUS"],
    hasArchive: false,
    uidvalidity: 77,
    flags: [],
    subject: "Invoice Q4",
  };

  const runner = new MailRunner({
    db,
    events,
    timeZone: "UTC",
    openBridge: async (req: MailBridgeRequest) => {
      const [c, s] = makePair();
      if (req.service === "imap") {
        attachFakeImap(s, state);
        return fakeBridge(c, "imap", state.capabilities);
      }
      attachFakeSmtp(s);
      return fakeBridge(c, "smtp", ["8BITMIME"]);
    },
  });

  const hooks = { aboutToAct: () => {} };

  const verifiedSession = await runner.verify(account);
  assert.equal(verifiedSession.state, "signed-in");

  const op = (id: string) => pkg.operations.find((o) => o.id === id)!;
  const folders = await runner.runRead(account, pkg, op("folders.list"), {});
  assert.equal(folders.outcome, "verified");
  assert.ok((folders.output.items as Array<{ name: string }>).some((f) => f.name === "INBOX.Sent"));

  const inbox = await runner.runRead(account, pkg, op("inbox.list"), { limit: 10 });
  assert.equal(inbox.outcome, "verified");
  const first = (inbox.output.items as Array<{ id: string; subject: string; unread: boolean }>)[0]!;
  assert.equal(first.id, encodeMailId("INBOX", 77, 101));
  assert.equal(first.subject, "Invoice Q4");
  assert.equal(first.unread, true);

  const opened = await runner.runRead(account, pkg, op("mail.open"), { id: first.id });
  assert.equal(opened.outcome, "verified");
  assert.equal(opened.output.text, "Hello from Alice!");

  const stale = await runner.runRead(account, pkg, op("mail.open"), { id: encodeMailId("INBOX", 99, 101) });
  assert.equal(stale.outcome, "failed");
  assert.equal(stale.reason, "mail stale");

  const msgRef = { id: first.id, fromAddress: "alice@example.com", subject: "Invoice Q4" };

  const noArch = await runner.runAction(account, pkg, op("mail.archive"), msgRef, hooks);
  assert.equal(noArch.outcome, "failed");
  assert.equal(noArch.reason, "mail no archive");

  state.hasArchive = true;
  const mismatch = await runner.runAction(account, pkg, op("mail.archive"), { id: first.id, fromAddress: "other@example.com", subject: "Invoice Q4" }, hooks);
  assert.equal(mismatch.outcome, "failed");
  assert.equal(mismatch.reason, "mail mismatch");

  const archived = await runner.runAction(account, pkg, op("mail.archive"), msgRef, hooks);
  assert.equal(archived.outcome, "done");
  assert.equal(state.selectedMode, "write");
  assert.equal(state.movedTo, "INBOX.Archive");

  state.capabilities = ["IMAP4rev1", "SPECIAL-USE"];
  const noUidPlus = await runner.runAction(account, pkg, op("mail.archive"), msgRef, hooks);
  assert.equal(noUidPlus.outcome, "failed");
  assert.equal(noUidPlus.reason, "mail unsupported");

  state.capabilities = ["IMAP4rev1", "SPECIAL-USE", "UIDPLUS"];
  const copied = await runner.runAction(account, pkg, op("mail.archive"), msgRef, hooks);
  assert.equal(copied.outcome, "done");
  assert.equal(state.copiedTo, "INBOX.Archive");
  assert.equal(state.expunged, true);

  const flagged = await runner.runAction(account, pkg, op("mail.flag"), { ...msgRef, flag: "flagged", value: true }, hooks);
  assert.equal(flagged.outcome, "done");
  assert.ok(state.flags.includes("\\Flagged"));

  const badMove = await runner.runAction(account, pkg, op("mail.move"), { ...msgRef, folder: "INBOX.Nonexistent" }, hooks);
  assert.equal(badMove.outcome, "failed");
  assert.equal(badMove.reason, "mail folder missing");

  state.failAppend = true;
  const sent = await runner.runAction(account, pkg, op("mail.send"), { to: "bob@example.com", subject: "Hi", text: "Body" }, hooks);
  assert.equal(sent.outcome, "done");
  assert.ok(Array.isArray(sent.receipt.warnings) && sent.receipt.warnings.length > 0);
  assert.ok(typeof sent.receipt.messageId === "string");

  state.failAppend = false;
  state.failStore = true;
  const replied = await runner.runAction(account, pkg, op("mail.reply"), { ...msgRef, to: "alice@example.com", text: "Thanks!" }, hooks);
  assert.equal(replied.outcome, "done");
  assert.ok(Array.isArray(replied.receipt.warnings) && replied.receipt.warnings.length > 0);
});

async function draftForwardRunner(t: { after: (fn: () => void) => void }, settings: Record<string, unknown> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "yc-mail-draft-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkg = makeImapPackage(path.join(dir, "imap"));
  mkdirSync(path.join(dir, "home"), { recursive: true });
  const db = openStore(path.join(dir, "home"));
  t.after(() => db.close());
  const account = addAccount(db, "dev-1", [pkg], {
    source: "imap",
    name: "me@example.com",
    settings: { imapHost: "imap.example.com", imapPort: 993, smtpHost: "smtp.example.com", smtpPort: 465, ...settings },
  });
  const state: FakeImapState = { capabilities: ["IMAP4rev1", "SPECIAL-USE", "MOVE", "UIDPLUS"], hasArchive: false, uidvalidity: 77, flags: [], subject: "Invoice Q4" };
  const smtp: SmtpSeen = { lines: [], data: [] };
  const opened: string[] = [];
  let ehlo = ["8BITMIME", "SIZE 26214400"];
  const runner = new MailRunner({
    db,
    events: new EventHub(),
    timeZone: "UTC",
    openBridge: async (req: MailBridgeRequest) => {
      opened.push(`${req.service}:${req.mode}`);
      const [c, srv] = makePair();
      if (req.service === "imap") {
        attachFakeImap(srv, state);
        return fakeBridge(c, "imap", state.capabilities);
      }
      attachFakeSmtp(srv, smtp);
      return fakeBridge(c, "smtp", ehlo);
    },
  });
  const op = (id: string) => pkg.operations.find((o) => o.id === id)!;
  const acted: Array<string | undefined> = [];
  const hooks = { aboutToAct: (meta?: { messageId?: string }) => { acted.push(meta?.messageId); } };
  return { runner, account, pkg, op, state, smtp, opened, acted, hooks, setEhlo: (e: string[]) => (ehlo = e) };
}

test("mail.draft APPENDs the composed mail to the \\Drafts folder with \\Draft and \\Seen, keeps Bcc, and sends nothing", async (t) => {
  const r = await draftForwardRunner(t);
  const draft = { to: "bob@example.com, eva@example.com", cc: "kim@example.com", bcc: "boss@example.com", subject: "Plan für Q1", text: "Hi Bob,\n.first point\nSee you." };
  const saved = await r.runner.runAction(r.account, r.pkg, r.op("mail.draft"), draft, r.hooks);
  assert.equal(saved.outcome, "done", JSON.stringify(saved));
  assert.deepEqual(saved.receipt.id, encodeMailId("INBOX.Drafts", 10, 99));
  assert.equal(saved.receipt.folder, "INBOX.Drafts");
  assert.equal(r.state.appended?.box, "INBOX.Drafts");
  assert.equal(r.state.appended?.flags, "\\Draft \\Seen");
  const head = r.state.appended!.bytes.toString("utf8").split("\r\n\r\n")[0]!;
  assert.match(head, /^From: me@example\.com$/m);
  assert.match(head, /^To: bob@example\.com, eva@example\.com$/m);
  assert.match(head, /^Cc: kim@example\.com$/m);
  assert.match(head, /^Bcc: boss@example\.com$/m, "a draft keeps its Bcc for when the person sends it");
  assert.equal(decodeHeaderWords(/^Subject: (.+)$/m.exec(head)![1]!), "Plan für Q1");
  assert.equal(r.acted.length, 1, "it says it is about to act once, before the APPEND");
  assert.equal(r.acted[0], saved.receipt.messageId);
  assert.deepEqual(r.opened, ["imap:write"], "a draft never opens SMTP");

  const bare = await r.runner.runAction(r.account, r.pkg, r.op("mail.draft"), { subject: "Ideas", text: "Later." }, r.hooks);
  assert.equal(bare.outcome, "done");
  assert.doesNotMatch(r.state.appended!.bytes.toString("utf8").split("\r\n\r\n")[0]!, /^(To|Cc|Bcc):/m);

  r.state.failAppend = true;
  const refused = await r.runner.runAction(r.account, r.pkg, r.op("mail.draft"), { subject: "x", text: "y" }, r.hooks);
  assert.equal(refused.outcome, "failed");
  assert.equal(refused.notDone, true);
});

test("mail.draft finds Drafts without SPECIAL-USE by its name, takes the draftsFolder setting first, and refuses when it cannot tell", async (t) => {
  const r = await draftForwardRunner(t);
  r.state.noSpecialUse = true;
  const byName = await r.runner.runAction(r.account, r.pkg, r.op("mail.draft"), { subject: "x", text: "y" }, r.hooks);
  assert.equal(byName.outcome, "done");
  assert.equal(r.state.appended?.box, "INBOX.Drafts");

  r.state.extraBoxes = ["Drafts"];
  r.state.appended = undefined;
  const two = await r.runner.runAction(r.account, r.pkg, r.op("mail.draft"), { subject: "x", text: "y" }, r.hooks);
  assert.equal(two.outcome, "failed");
  assert.equal(two.reason, "mail folder missing", "two folders named Drafts: no guess");
  assert.equal(r.state.appended, undefined);

  const set = await draftForwardRunner(t, { draftsFolder: "INBOX.Work" });
  const chosen = await set.runner.runAction(set.account, set.pkg, set.op("mail.draft"), { subject: "x", text: "y" }, set.hooks);
  assert.equal(chosen.outcome, "done");
  assert.equal(set.state.appended?.box, "INBOX.Work", "the account's draftsFolder setting wins over SPECIAL-USE");
});

test("mail.forward checks the original, then sends the note with the original attached whole as message/rfc822, threaded to it", async (t) => {
  const r = await draftForwardRunner(t);
  const original = Buffer.concat([
    Buffer.from("From: Alice <alice@example.com>\r\nSubject: Invoice Q4\r\nMessage-ID: <msg-101@example.com>\r\nReferences: <root@example.com>\r\nContent-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: 8bit\r\n\r\nTotaal: 120 ", "latin1"),
    Buffer.from([0x80]), // the euro sign in windows-1252: not UTF-8, and it must arrive as this one byte
    Buffer.from("\r\n.hidden line\r\nBye\r\n", "latin1"),
  ]);
  r.state.raw = original;
  const input = { id: encodeMailId("INBOX", 77, 101), attachedSubject: "Invoice Q4", attachedFrom: "alice@example.com", to: "accounts@example.com", subject: "Fwd: Invoice Q4", text: "See the invoice below.\nThanks" };

  const wrong = await r.runner.runAction(r.account, r.pkg, r.op("mail.forward"), { ...input, attachedFrom: "mallory@example.com" }, r.hooks);
  assert.equal(wrong.outcome, "failed");
  assert.equal(wrong.reason, "mail mismatch");
  assert.equal(r.smtp.data.length, 0, "a mismatch sends nothing");

  const sent = await r.runner.runAction(r.account, r.pkg, r.op("mail.forward"), input, r.hooks);
  assert.equal(sent.outcome, "done", JSON.stringify(sent));
  assert.equal(r.smtp.data.length, 1);
  assert.ok(r.smtp.lines.some((l) => l === "MAIL FROM:<me@example.com> BODY=8BITMIME"), "an 8-bit original goes with BODY=8BITMIME");
  assert.ok(r.smtp.lines.includes("RCPT TO:<accounts@example.com>"));
  const wire = Buffer.from(r.smtp.data[0]!, "latin1");
  const head = wire.toString("latin1").split("\r\n\r\n")[0]!;
  assert.match(head, /^Subject: Fwd: Invoice Q4$/m, "the subject goes out exactly as approved");
  assert.match(head, /^In-Reply-To: <msg-101@example\.com>$/m);
  assert.match(head, /^Content-Transfer-Encoding: 8bit$/m, "a multipart holding an 8bit part says 8bit itself");
  assert.match(head, /^References: <root@example\.com>\r\n <msg-101@example\.com>$/m);
  const boundary = /boundary="([^"]+)"/.exec(head)![1]!;
  const parts = wire.toString("latin1").split(`--${boundary}`);
  assert.equal(parts.length, 4, "preamble, the note, the attachment, and the closing --");
  assert.match(parts[1]!, /Content-Type: text\/plain; charset="utf-8"[\s\S]*See the invoice below\.\r\nThanks/);
  assert.match(parts[2]!, /^\r\nContent-Type: message\/rfc822\r\nContent-Disposition: attachment; filename="Invoice Q4\.eml"\r\nContent-Transfer-Encoding: 8bit\r\n\r\n/);
  const attached = Buffer.from(parts[2]!.split("\r\n\r\n").slice(1).join("\r\n\r\n").replace(/\r\n$/, ""), "latin1");
  assert.ok(attached.includes(Buffer.from([0x20, 0x80, 0x0d, 0x0a])), "the windows-1252 byte arrives as it was");
  assert.ok(attached.includes(Buffer.from("\r\n..hidden line\r\n")), "a line starting with a dot is dot-stuffed on the wire");
  assert.equal(r.state.appendedTo, "INBOX.Sent", "a copy goes to Sent");
  assert.deepEqual(r.opened, ["imap:read", "imap:read", "smtp:write", "imap:write"]);
});

const ended = (r: { outcome: string }) => { const f = r as { outcome: string; reason?: string; notDone?: boolean }; return [f.outcome, f.reason, f.notDone]; };

test("mail.forward refuses before sending: an original over 15 MB, the server's SIZE, or 8-bit without 8BITMIME", async (t) => {
  const r = await draftForwardRunner(t);
  r.state.raw = Buffer.from("Subject: Invoice Q4\r\n\r\nTotaal: 120 \x80\r\n", "latin1");
  const input = { id: encodeMailId("INBOX", 77, 101), attachedSubject: "Invoice Q4", attachedFrom: "alice@example.com", to: "accounts@example.com", subject: "Fwd: Invoice Q4" };

  r.state.size = 16 * 1024 * 1024;
  const big = await r.runner.runAction(r.account, r.pkg, r.op("mail.forward"), input, r.hooks);
  assert.deepEqual(ended(big), ["failed", "too-large", true]);
  r.state.size = undefined;

  r.setEhlo(["8BITMIME", "SIZE 100"]);
  const overSize = await r.runner.runAction(r.account, r.pkg, r.op("mail.forward"), input, r.hooks);
  assert.deepEqual(ended(overSize), ["failed", "too-large", true]);

  r.setEhlo([]);
  const sevenBit = await r.runner.runAction(r.account, r.pkg, r.op("mail.forward"), input, r.hooks);
  assert.deepEqual(ended(sevenBit), ["failed", "mail unsupported", true]);

  assert.equal(r.smtp.lines.filter((l) => l.startsWith("MAIL FROM")).length, 0, "nothing was sent");
  assert.equal(r.acted.length, 0, "nothing was about to act");

  r.state.raw = Buffer.from("Subject: Invoice Q4\r\n\r\nTotal: 120 EUR\r\n", "latin1");
  const plain = await r.runner.runAction(r.account, r.pkg, r.op("mail.forward"), input, r.hooks);
  assert.equal(plain.outcome, "done", JSON.stringify(plain));
  assert.ok(r.smtp.lines.includes("MAIL FROM:<me@example.com>"));
  assert.match(r.smtp.data[0]!, /Content-Type: message\/rfc822\r\nContent-Disposition: attachment; filename="Invoice Q4\.eml"\r\nContent-Transfer-Encoding: 7bit/);
});

test("a forward's attachment name is the subject as a file name, RFC 2231 when it is not ASCII; a boundary never occurs in the original", () => {
  const built = buildRfc5322Message({ from: "me@example.com", to: ["a@example.com"], subject: "Fwd: Café", text: "", attach: { raw: Buffer.from("Subject: Café/menu\r\n\r\nhi"), name: "Café/menu: \"new\"" } });
  const text = built.raw.toString("utf8");
  assert.match(text, /filename\*=UTF-8''Caf%C3%A9%20menu%20new\.eml\r\n/);
  assert.doesNotMatch(text, /filename\*=.*[/"]/);
  const boundary = /boundary="([^"]+)"/.exec(text)![1]!;
  assert.equal(text.split(`--${boundary}`).length, 4);
});

test("line endings: dot-stuffing drops only the message's own final CRLF, an attachment keeps its own, and the wire size is capped", async () => {
  assert.equal(dotStuff(Buffer.from("a\r\n\r\n\r\n")).toString(), "a\r\n\r\n", "blank lines the person wrote stay");
  assert.equal(dotStuff(Buffer.from("a\nb\r.c")).toString(), "a\r\nb\r\n..c");
  const blank = dotStuff(buildRfc5322Message({ from: "me@example.com", to: ["a@example.com"], subject: "x", text: "\n" }).raw).toString();
  assert.ok(blank.includes("quoted-printable\r\n\r\n"), "a text of one line break keeps the header/body separator");
  const kept = buildRfc5322Message({ from: "me@example.com", to: ["a@example.com"], subject: "x", text: "y", attach: { raw: Buffer.from("Subject: s\n\nhi\n\n"), name: "s" } }).raw.toString();
  assert.match(kept, /\r\n\r\nhi\r\n\r\n\r\n--yc-[0-9a-f-]+--\r\n$/, "the original's own blank lines stay before the closing boundary");

  const [c, srv] = makePair();
  const seen: SmtpSeen = { lines: [], data: [] };
  attachFakeSmtp(srv, seen);
  await assert.rejects(
    sendViaSmtp(fakeBridge(c, "smtp", ["8BITMIME"]), { from: "me@example.com", to: ["a@example.com"], subject: "x", text: "y", attach: { raw: Buffer.from(".\r\n".repeat(5 * 1024 * 1024)), name: "dots" } }, { beforeFinalDot: () => {} }),
    (e: unknown) => e instanceof SmtpError && e.reason === "too-large" && !e.uncertain,
  );
  assert.equal(seen.lines.length, 0);
});

test("SMTP waits for the message to finish uploading before its final dot and the wait for the server's answer", async () => {
  const order: string[] = [];
  let buf = "";
  let inData = false;
  const client = new Duplex({
    read() {},
    write(chunk: Buffer, _enc, cb) {
      setTimeout(() => {
        buf += chunk.toString("latin1");
        if (inData && chunk.length > 100) order.push("uploaded");
        if (inData && buf.endsWith("\r\n.\r\n")) { order.push("final dot"); client.push("250 2.0.0 OK\r\n"); inData = false; buf = ""; }
        else if (!inData) {
          for (const line of buf.split("\r\n").slice(0, -1)) {
            if (line === "DATA") { inData = true; client.push("354 Go ahead\r\n"); }
            else if (line === "QUIT") client.push("221 Bye\r\n");
            else client.push("250 OK\r\n");
          }
          buf = buf.slice(buf.lastIndexOf("\r\n") + 2);
        }
        cb();
      }, 50);
    },
  });
  await sendViaSmtp(fakeBridge(client, "smtp", ["8BITMIME"]), { from: "me@example.com", to: ["a@example.com"], subject: "x", text: "y".repeat(500) }, { beforeFinalDot: () => order.push("about to act") });
  assert.deepEqual(order, ["uploaded", "about to act", "final dot"]);
});

test("CE HTTP routes verify IMAP accounts and bind both SMTP host and IMAP host in signed approvals", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "yc-mail-ce-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkgDir = path.join(dir, "imap");
  makeImapPackage(pkgDir);

  const sockPath = path.join(dir, "logins.sock");
  const state: FakeImapState = {
    capabilities: ["IMAP4rev1", "SPECIAL-USE", "MOVE", "UIDPLUS"],
    hasArchive: true,
    uidvalidity: 77,
    flags: [],
    subject: "Invoice Q4",
  };
  const bridgeRequests: Array<{ account: string; service: string; expectedHost: string; expectedPort: number }> = [];
  const sockServer = createServer((conn) => {
    let headerBuf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const nl = headerBuf.indexOf(0x0a);
      if (nl === -1) return;
      conn.off("data", onData);
      const req = JSON.parse(headerBuf.subarray(0, nl).toString("utf8"));
      if (req.ask === "mail") {
        bridgeRequests.push({ account: req.account, service: req.service, expectedHost: req.expectedHost, expectedPort: req.expectedPort });
        const [c, s] = makePair();
        if (req.service === "imap") {
          conn.write(`${JSON.stringify({ ok: true, capabilities: state.capabilities })}\n`);
          attachFakeImap(s, state);
        } else {
          conn.write(`${JSON.stringify({ ok: true, ehlo: ["8BITMIME"] })}\n`);
          attachFakeSmtp(s);
        }
        conn.pipe(c);
        c.pipe(conn);
        const tail = headerBuf.subarray(nl + 1);
        if (tail.length > 0) c.write(tail);
      } else {
        conn.end(JSON.stringify({ ok: true }));
      }
    };
    conn.on("data", onData);
  });
  await new Promise<void>((r) => sockServer.listen(sockPath, r));
  t.after(() => new Promise<void>((r) => sockServer.close(() => r())));

  const env = await testEngine(t, { packages: [pkgDir], logins: sockPath });
  const device = new EngineClient(env.url, createKey());
  await env.add(device);

  const created = await device.json("POST", "/accounts", {
    source: "imap",
    name: "me@example.com",
    settings: { imapHost: "imap.example.com", imapPort: 993, smtpHost: "smtp.example.com", smtpPort: 465 },
  });
  assert.equal(created.kind, "imap");
  assert.equal(created.session.state, "never-signed-in");

  const verified = await device.json("POST", `/accounts/${created.id}/verify`);
  assert.equal(verified.session.state, "signed-in");
  assert.equal(bridgeRequests[0]?.service, "imap");

  const askSend = await device.json("POST", "/actions", {
    account: created.id,
    operation: "mail.send",
    input: { to: "bob@example.com", subject: "Hello", text: "From test" },
  });
  assert.equal(askSend.status, "pending");
  const fields = JSON.parse(askSend.fields);
  assert.equal(fields.host, "smtp.example.com:465");
  assert.equal(fields.imapHost, "imap.example.com:993");

  const approved = await device.json("POST", `/actions/${askSend.id}/approve`, {
    fields: askSend.fields,
    signature: signApproval(device.key, askSend.fields),
  });
  assert.equal(approved.status, "running");

  let finalAction = approved;
  for (let i = 0; i < 100 && finalAction.status === "running"; i++) {
    await new Promise((r) => setTimeout(r, 20));
    finalAction = await device.json("GET", `/actions/${askSend.id}`);
  }
  assert.equal(finalAction.status, "done");
  assert.ok(typeof finalAction.receipt?.messageId === "string");

  const askFlag = await device.json("POST", "/actions", {
    account: created.id,
    operation: "mail.flag",
    input: { id: encodeMailId("INBOX", 77, 101), fromAddress: "alice@example.com", subject: "Invoice Q4", flag: "flagged", value: true },
  });
  const flagFields = JSON.parse(askFlag.fields);
  assert.equal(flagFields.host, "imap.example.com:993");
  assert.equal(flagFields.imapHost, undefined);

  const askForward = await device.json("POST", "/actions", {
    account: created.id,
    operation: "mail.forward",
    input: { id: encodeMailId("INBOX", 77, 101), attachedSubject: "Invoice Q4", attachedFrom: "alice@example.com", to: "bob@example.com", subject: "Fwd: Invoice Q4", text: "FYI" },
  });
  assert.deepEqual([JSON.parse(askForward.fields).host, JSON.parse(askForward.fields).imapHost], ["smtp.example.com:465", "imap.example.com:993"]);
  const askDraft = await device.json("POST", "/actions", { account: created.id, operation: "mail.draft", input: { to: "bob@example.com", subject: "Plan", text: "Draft" } });
  assert.deepEqual([JSON.parse(askDraft.fields).host, JSON.parse(askDraft.fields).imapHost], ["imap.example.com:993", undefined]);
  assert.equal(askDraft.status, "pending", "a draft asks first like every write");

  const tampered = canonical({ ...flagFields, host: "evil.example.com:993" });
  await assert.rejects(
    device.json("POST", `/actions/${askFlag.id}/approve`, {
      fields: tampered,
      signature: signApproval(device.key, tampered),
    }),
    /"code":"approval refused"/,
  );
});

test("R1 fixes: UTF-8 SMTP preservation, ESEARCH + unenabled UTF8=ACCEPT, nested search plans, bridge close on early return, and crash recovery", async (t) => {
  const built = buildRfc5322Message({
    from: "me@example.com",
    to: ["abcčĊX-Testĺhello@example.com"],
    subject: "UTF-8 test",
    text: "Hello",
  });
  const headerPart = built.raw.toString("utf8").split("\r\n\r\n")[0]!;
  assert.ok(headerPart.includes("To: abcčĊX-Testĺhello@example.com"));
  assert.ok(!headerPart.includes("\r\nX-Test:"));
  const stuffedText = dotStuff(built.raw).toString("utf8");
  assert.ok(stuffedText.includes("To: abcčĊX-Testĺhello@example.com"));
  assert.throws(
    () => buildRfc5322Message({ from: "me@example.com", to: ["a@example.com"], subject: "x", text: "y", inReplyTo: "<bad\r\nX-Evil: 1>" }),
    SmtpError,
  );

  const [c1, s1] = makePair();
  const seenSearchCmds: string[] = [];
  let s1Buf = "";
  s1.on("data", (chunk: Buffer) => {
    s1Buf += chunk.toString("latin1");
    while (true) {
      const idx = s1Buf.indexOf("\r\n");
      if (idx === -1) break;
      const line = s1Buf.slice(0, idx);
      s1Buf = s1Buf.slice(idx + 2);
      const [tag, ...rest] = line.split(" ");
      const cmd = rest.join(" ");
      if (cmd.startsWith("UID SEARCH")) {
        seenSearchCmds.push(cmd);
        if (cmd.includes("{")) {
          s1.write("+ ready\r\n");
        } else {
          s1.write(`* ESEARCH (TAG "${tag}") UID ALL 1,2,3:5\r\n${tag} OK\r\n`);
        }
      } else if (line === "caf\xc3\xa9") {
        s1.write(`* ESEARCH (TAG "C1") UID ALL 1,2,3:5\r\nC1 OK\r\n`);
      } else if (cmd === "LOGOUT") {
        s1.write(`* BYE\r\n${tag} OK\r\n`);
        s1.end();
      }
    }
  });
  const imapClient = new ImapClient(fakeBridge(c1, "imap", ["IMAP4rev1", "UTF8=ACCEPT", "LITERAL+"]));
  const uids = await imapClient.uidSearch([{ kind: "raw", text: "TEXT" }, { kind: "string", value: "café" }], true);
  assert.deepEqual(uids, [1, 2, 3, 4, 5]);
  assert.ok(seenSearchCmds[0]?.startsWith("UID SEARCH CHARSET UTF-8"), `expected explicit CHARSET UTF-8, got ${seenSearchCmds[0]}`);
  await imapClient.logout();

  const nested = planMailboxSearch(parseSearchQuery("(in:sent OR from:alice) is:unread"), false);
  assert.deepEqual(nested.map((p) => p.scope), ["sent", "inbox"]);
  const neg = planMailboxSearch(parseSearchQuery("-in:trash"), false);
  assert.deepEqual(neg.map((p) => p.scope), ["inbox"]);
  assert.equal(neg[0]!.predicate, null);

  const dir = mkdtempSync(path.join(tmpdir(), "yc-mail-r1-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkg = makeImapPackage(path.join(dir, "imap"));
  mkdirSync(path.join(dir, "home"), { recursive: true });
  const db = openStore(path.join(dir, "home"));
  t.after(() => db.close());
  const events = new EventHub();

  const acct = addAccount(db, "dev-1", [pkg], {
    source: "imap",
    name: "me@example.com",
    settings: { imapHost: "IMAP.Example.COM", imapPort: 993, smtpHost: "SMTP.Example.COM", smtpPort: 465 },
  });
  assert.equal(acct.settings.imapHost, "imap.example.com");
  assert.equal(acct.settings.smtpHost, "smtp.example.com");

  let openedStream: Duplex | undefined;
  const runner = new MailRunner({
    db,
    events,
    timeZone: "UTC",
    openBridge: async () => {
      const [c, s] = makePair();
      openedStream = c;
      attachFakeImap(s, { capabilities: ["IMAP4rev1"], hasArchive: false, uidvalidity: 1, flags: [], subject: "x" });
      return fakeBridge(c, "imap", ["IMAP4rev1"]);
    },
  });
  const invalidOpen = await runner.runRead(acct, pkg, pkg.operations.find((o) => o.id === "mail.open")!, { id: "not-a-valid-id" });
  assert.equal(invalidOpen.outcome, "failed");
  assert.equal(openedStream?.destroyed, true, "bridge socket must close immediately on early return");

  const now = Date.now();
  db.prepare(`insert into actions (id, nonce, asked_by, asked_at, account, source, operation, digest, input, input_sha256, fields, expires_at, status, decided_by, clicked_at, receipt, after)
              values (?, ?, 'dev-1', ?, ?, 'imap', 'mail.send', 'd', '{}', 'h', '{}', ?, 'running', 'dev-1', ?, ?, ?)`).run(
    "act-confirmed", "n1", now, acct.id, now + 60_000, now, JSON.stringify({ messageId: "<sent-1@example.com>", notice: "250 OK" }), "Message-ID: <sent-1@example.com>",
  );
  db.prepare(`insert into actions (id, nonce, asked_by, asked_at, account, source, operation, digest, input, input_sha256, fields, expires_at, status, decided_by, clicked_at, receipt, after)
              values (?, ?, 'dev-1', ?, ?, 'imap', 'mail.send', 'd', '{}', 'h', '{}', ?, 'running', 'dev-1', ?, null, ?)`).run(
    "act-mid-data", "n2", now, acct.id, now + 60_000, now, "Message-ID: <mid-2@example.com>",
  );
  recoverActions(db);
  const confirmedRow = db.prepare("select status, receipt from actions where id = 'act-confirmed'").get() as { status: string; receipt: string };
  assert.equal(confirmedRow.status, "done");
  assert.match(confirmedRow.receipt, /Post-delivery cleanup was interrupted/);
  const midRow = db.prepare("select status, after from actions where id = 'act-mid-data'").get() as { status: string; after: string };
  assert.equal(midRow.status, "uncertain");
  assert.equal(midRow.after, "Message-ID: <mid-2@example.com>");

  const [sc2, ss2] = makePair();
  let acceptedBeforeQuit = false;
  let quitSeen = false;
  let releaseQuit!: () => void;
  const quitWait = new Promise<void>((r) => { releaseQuit = r; });
  let s2Buf = "";
  let inData2 = false;
  ss2.on("data", (chunk: Buffer) => {
    s2Buf += chunk.toString("utf8");
    if (inData2) {
      if (s2Buf.includes("\r\n.\r\n")) {
        inData2 = false;
        s2Buf = s2Buf.slice(s2Buf.indexOf("\r\n.\r\n") + 5);
        ss2.write("250 2.0.0 Queued\r\n");
      }
      return;
    }
    while (s2Buf.includes("\r\n")) {
      const idx = s2Buf.indexOf("\r\n");
      const line = s2Buf.slice(0, idx);
      s2Buf = s2Buf.slice(idx + 2);
      if (line.startsWith("MAIL FROM:") || line.startsWith("RCPT TO:")) ss2.write("250 OK\r\n");
      else if (line === "DATA") { inData2 = true; ss2.write("354 Go\r\n"); break; }
      else if (line === "QUIT") {
        quitSeen = true;
        void quitWait.then(() => { ss2.write("221 Bye\r\n"); ss2.end(); });
      }
    }
  });
  const sendPromise = sendViaSmtp(
    fakeBridge(sc2, "smtp", ["SIZE 1000000"]),
    { from: "me@example.com", to: ["bob@example.com"], subject: "Hello", text: "Body" },
    {
      beforeFinalDot: () => {},
      onAccepted: () => {
        if (!quitSeen) acceptedBeforeQuit = true;
        releaseQuit();
      },
    },
  );
  await sendPromise;
  assert.equal(acceptedBeforeQuit, true, "onAccepted must fire immediately after 250 OK, before QUIT");

  const [scBad, _ssBad] = makePair();
  await assert.rejects(
    sendViaSmtp(
      fakeBridge(scBad, "smtp", ["SIZE 1000000"]),
      { from: "me@example.com", to: ["bob@example.com"], subject: "Bad\r\nBcc: evil@example.com", text: "Hi" },
      { beforeFinalDot: () => {} },
    ),
    (err: unknown) => err instanceof SmtpError && err.reason === "mail mismatch",
  );
  assert.equal(scBad.destroyed, true, "SMTP validation failure must close bridge socket");

  const [uc1, us1] = makePair();
  let uBuf = "";
  let step = 0;
  us1.on("data", (chunk: Buffer) => {
    uBuf += chunk.toString("utf8");
    while (uBuf.includes("\r\n")) {
      const idx = uBuf.indexOf("\r\n");
      const line = uBuf.slice(0, idx);
      uBuf = uBuf.slice(idx + 2);
      const tag = line.split(" ")[0]!;
      if (/UID SEARCH/i.test(line)) {
        step++;
        if (step === 1) {
          const all50001 = Array.from({ length: 50_001 }, (_, i) => i + 1).join(" ");
          us1.write(`* SEARCH ${all50001}\r\n${tag} OK SEARCH done\r\n`);
        } else {
          us1.write(`* ESEARCH (TAG "${tag}") UID ALL 101:200,1:100,150:160\r\n${tag} OK SEARCH done\r\n`);
        }
      } else if (/LOGOUT/i.test(line)) {
        us1.write(`* BYE\r\n${tag} OK\r\n`);
        us1.end();
      }
    }
  });
  const uClient = new ImapClient(fakeBridge(uc1, "imap", ["IMAP4rev2"]));
  const bigUids = await uClient.uidSearch([{ kind: "raw", text: "ALL" }], false);
  assert.equal(bigUids.length, 50_000);
  assert.equal(bigUids[0], 2);
  assert.equal(bigUids[bigUids.length - 1], 50_001);
  const esearchUids = await uClient.uidSearch([{ kind: "raw", text: "ALL" }], false);
  assert.equal(esearchUids.length, 200);
  assert.equal(esearchUids[0], 1);
  assert.equal(esearchUids[esearchUids.length - 1], 200);
  await uClient.logout();
});

test("MailRunner.runRead aborts promptly on signal and closes the active IMAP bridge socket", async (t) => {
  const { Stopped } = await import("../src/runner/profiles.ts");
  const dir = mkdtempSync(path.join(tmpdir(), "yce-mail-abort-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pkg = makeImapPackage(path.join(dir, "imap"));
  mkdirSync(path.join(dir, "home"), { recursive: true });
  const db = openStore(path.join(dir, "home"));
  t.after(() => db.close());
  const account = addAccount(db, "laptop", [pkg], {
    source: pkg.source.id,
    name: "alice@example.com",
    settings: { imapHost: "imap.example.com", imapPort: 993, smtpHost: "smtp.example.com", smtpPort: 465 },
  });
  const [clientSock, serverSock] = makePair();
  t.after(() => (clientSock.destroy(), serverSock.destroy()));
  let sawCommand!: () => void;
  const commanded = new Promise<void>((r) => (sawCommand = r));
  serverSock.on("data", () => sawCommand());
  const runner = new MailRunner({
    db,
    events: new EventHub(),
    timeZone: "UTC",
    openBridge: async () => fakeBridge(clientSock, "imap", ["IMAP4rev1"]),
  });
  const op = pkg.operations.find((o) => o.id === "folders.list")!;
  const abort = new AbortController();
  const since = Date.now();
  const reading = runner.runRead(account, pkg, op, {}, { signal: abort.signal });
  await commanded;
  abort.abort();
  await assert.rejects(reading, Stopped);
  assert.ok(Date.now() - since < 2000, `IMAP read aborted promptly: ${Date.now() - since} ms`);
  assert.equal(clientSock.destroyed, true, "active bridge socket closed on abort");
});
