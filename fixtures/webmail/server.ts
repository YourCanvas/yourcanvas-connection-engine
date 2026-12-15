import { randomBytes } from "node:crypto";
import http from "node:http";
import { dateLabel, webmailClient } from "./client.ts";
import { addDraft, addOlderMail, gmailApi, gmailClient, gmailShell, GMAIL_SWITCHES, seedGmail, type GDraft, type GmailState, type GmailSwitches } from "./gmail.ts";

export const WEBMAIL_USERS = [
  { email: "anna@webmail.test", password: "anna-mail-2026" },
  { email: "bram@webmail.test", password: "bram-mail-2026" },
] as const;

interface InboxMessage {
  id: string;
  from: string;
  subject: string;
  body: string;
  receivedAt: string;
  unread: boolean;
  starred: boolean;
}

interface SentMessage {
  id: string;
  to: string;
  cc: string;
  subject: string;
  body: string;
  sentAt: string;
}

export interface Draft {
  id: string;
  to: string;
  cc: string;
  subject: string;
  body: string;
  savedAt: string;
}

interface WebmailOptions {
  port?: number;
  host?: string;
  foreignOrigin?: string;
  emptyInboxFor?: string;
}

interface WebmailControl {
  expireSessions(): void;
  setChallenge(on: boolean): void;
  setBusy(busy: { status: number; retryAfter?: number } | null): void;
  setRedesigned(on: boolean): void;
  setSendDrops(on: boolean): void;
  setDelayMs(ms: number): void;
  setMoreDelayMs(ms: number): void;
  setIdentityCc(user: string, cc: string | null): void;
  setDraftAutosave(user: string, on: boolean): void;
  setSendInPage(on: boolean): void;
  setSendOnLeave(on: boolean | string): void;
  setSecondBatchDelayMs(ms: number): void;
  addMessage(user: string, message: Partial<InboxMessage> & { from: string; subject: string }): string;
  clearInbox(user: string): void;
  sentOf(user: string): SentMessage[];
  inboxOf(user: string): InboxMessage[];
  gmailOf(user: string): GmailState;
  setGmail(switches: Partial<GmailSwitches>): void;
  addOlderGmail(user: string, count: number): void;
  addGmailDraft(user: string, draft: Omit<GDraft, "id">): void;
  reset(): void;
}

export interface Webmail {
  origin: string;
  port: number;
  control: WebmailControl;
  close(): Promise<void>;
}

const DEFAULT_SECOND_BATCH_DELAY_MS = 1500;
const SIGNED_IN_PATHS = new Set(["/inbox", "/sent", "/compose", "/write", "/send", "/archive", "/all", "/contacts", "/updates", "/starred", "/snoozed", "/spam", "/drafts", "/dates"]);

function seedInbox(email: string): InboxMessage[] {
  if (email === "anna@webmail.test") {
    return [
      {
        id: "m-1003", from: "Sanne de Vries <sanne@bakkerij-devries.test>", subject: "Bestelling taart voor zaterdag",
        body: "Hoi Anna, je appeltaart voor twaalf personen staat zaterdag vanaf 10 uur voor je klaar. Wil je er slagroom bij? Laat het me vrijdag even weten.",
        receivedAt: "2026-11-19T15:42:00.000Z", unread: true, starred: true,
      },
      {
        id: "m-1002", from: "Gemeente Utrecht <noreply@utrecht.test>", subject: "Uw afspraak op 25 november",
        body: "U heeft een afspraak op 25 november om 14.15 uur in het Stadskantoor. Neem een geldig legitimatiebewijs mee.",
        receivedAt: "2026-11-19T09:05:00.000Z", unread: true, starred: false,
      },
      {
        id: "m-1001", from: "Joris Bakker <joris@fietsclub.test>", subject: "Rit van zondag gaat door",
        body: "De rit van zondag gaat door, het wordt droog. We vertrekken om 9 uur bij de molen. Neem een reservebinnenband mee.",
        receivedAt: "2026-11-18T19:30:00.000Z", unread: false, starred: true,
      },
    ];
  }
  return [
    {
      id: "m-2002", from: "Lotte Jansen <lotte@werk.test>", subject: "Notulen overleg dinsdag",
      body: "Hierbij de notulen van dinsdag. Actiepunt voor jou: de planning voor januari voor vrijdag rondsturen.",
      receivedAt: "2026-11-19T11:20:00.000Z", unread: true, starred: false,
    },
    {
      id: "m-2001", from: "Huisarts Oost <balie@huisarts-oost.test>", subject: "Herinnering griepprik",
      body: "U bent uitgenodigd voor de griepprik op woensdag 26 november tussen 13 en 16 uur. U hoeft geen afspraak te maken.",
      receivedAt: "2026-11-17T08:00:00.000Z", unread: false, starred: false,
    },
  ];
}

function seedSent(email: string): SentMessage[] {
  if (email !== "anna@webmail.test") return [];
  return [{ id: "s-1001", to: "joris@fietsclub.test", cc: "", subject: "Re: Rit van zondag", body: "Ik ben erbij.", sentAt: "2026-11-18T20:02:00.000Z" }];
}

const ARCHIVE_SENDERS = ["Joris Bakker", "Sanne de Vries", "Gemeente Utrecht", "Lotte Jansen", "Huisarts Oost"];
const ARCHIVE: readonly { id: string; from: string; subject: string; receivedAt: string }[] = Array.from({ length: 35 }, (_, i) => {
  const n = 35 - i;
  return {
    id: `a-${String(n).padStart(3, "0")}`,
    from: ARCHIVE_SENDERS[n % ARCHIVE_SENDERS.length]!,
    subject: `Archiefbericht ${n}`,
    receivedAt: new Date(Date.UTC(2026, 9, 1, 8) + n * 3_600_000 * 7).toISOString(),
  };
});
const ARCHIVE_PAGE = 10;
const ALL_BATCH = 10;

const SNOOZED = [
  { id: "z-1", from: "Sanne de Vries", subject: "Proeverij in december", receivedAt: "2026-11-12T10:15:00.000Z" },
  { id: "z-2", from: "Joris Bakker", subject: "Ledenvergadering", receivedAt: "2026-11-11T18:40:00.000Z" },
  { id: "z-3", from: "Lotte Jansen", subject: "Jaarplanning 2027", receivedAt: "2026-11-10T08:05:00.000Z" },
  { id: "z-4", from: "Huisarts Oost", subject: "Uitslag bloedonderzoek", receivedAt: "2026-11-09T13:30:00.000Z" },
  { id: "z-5", from: "Gemeente Utrecht", subject: "Parkeervergunning verlengen", receivedAt: "2026-11-06T09:00:00.000Z" },
  { id: "z-6", from: "Pieter de Buurman", subject: "Sleutel terug", receivedAt: "2026-11-04T20:10:00.000Z" },
];

const CONTACTS = [
  { id: "c-1", name: "Sanne de Vries", email: "sanne@bakkerij-devries.test", state: "online" },
  { id: "c-2", name: "Joris Bakker", email: "joris@fietsclub.test", state: "away" },
  { id: "c-3", name: "Lotte Jansen", email: "lotte@werk.test", state: "offline" },
  { id: "c-4", name: "Pieter de Buurman", email: "pieter@buren.test", state: "online" },
];

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const shortTime = (iso: string) => iso.slice(0, 16).replace("T", " ");

export const APP_JS = `${dateLabel.toString()}\n(${webmailClient.toString()})();\n`;

const GMAIL_JS = `(${gmailClient.toString()})();\n`;

export async function startWebmail(options: WebmailOptions = {}): Promise<Webmail> {
  const users = WEBMAIL_USERS.map((u) => u.email as string);
  const addressBySession = new Map<string, string>();
  let inbox = new Map<string, InboxMessage[]>();
  let sent = new Map<string, SentMessage[]>();
  let drafts = new Map<string, Draft[]>();
  let identityCc = new Map<string, string>();
  let autosave = new Set<string>();
  let flags = { challenge: false, redesigned: false, sendDrops: false, sendInPage: false, sendOnLeave: false as boolean | string, busy: null as { status: number; retryAfter?: number } | null, delayMs: 0, moreDelayMs: 0, secondBatchDelayMs: DEFAULT_SECOND_BATCH_DELAY_MS };
  let nextId = 5000;
  let gmail = new Map<string, GmailState>();
  let gmailSwitches: GmailSwitches = { ...GMAIL_SWITCHES };

  const known = (user: string) => {
    if (!users.includes(user)) throw new Error(`unknown user ${user}`);
    return user;
  };
  const mailboxOf = (user: string) => inbox.get(known(user))!;

  const control: WebmailControl = {
    expireSessions: () => addressBySession.clear(),
    setChallenge: (on) => void (flags.challenge = on),
    setBusy: (busy) => void (flags.busy = busy),
    setRedesigned: (on) => void (flags.redesigned = on),
    setSendDrops: (on) => void (flags.sendDrops = on),
    setSendInPage: (on) => void (flags.sendInPage = on),
    setSendOnLeave: (on) => void (flags.sendOnLeave = on),
    setDelayMs: (ms) => void (flags.delayMs = ms),
    setIdentityCc: (user, cc) => void (cc ? identityCc.set(known(user), cc) : identityCc.delete(known(user))),
    setDraftAutosave: (user, on) => void (on ? autosave.add(known(user)) : autosave.delete(known(user))),
    setSecondBatchDelayMs: (ms) => void (flags.secondBatchDelayMs = ms),
    setMoreDelayMs: (ms) => void (flags.moreDelayMs = ms),
    addMessage(user, message) {
      const full: InboxMessage = {
        id: message.id ?? `m-${nextId++}`,
        receivedAt: message.receivedAt ?? new Date().toISOString(),
        unread: message.unread ?? true,
        starred: message.starred ?? false,
        from: message.from,
        subject: message.subject,
        body: message.body ?? `Bericht over: ${message.subject}.`,
      };
      mailboxOf(user).unshift(full);
      return full.id;
    },
    clearInbox: (user) => void mailboxOf(user).splice(0),
    sentOf: (user) => structuredClone(sent.get(known(user))!),
    inboxOf: (user) => structuredClone(mailboxOf(user)),
    gmailOf: (user) => structuredClone(gmail.get(known(user))!),
    setGmail: (switches) => void (gmailSwitches = { ...gmailSwitches, ...switches }),
    addOlderGmail: (user, count) => addOlderMail(gmail.get(known(user))!, count),
    addGmailDraft: (user, draft) => addDraft(gmail.get(known(user))!, draft),
    reset() {
      gmail = new Map(users.map((u) => [u, seedGmail(u)]));
      gmailSwitches = { ...GMAIL_SWITCHES };
      addressBySession.clear();
      inbox = new Map(users.map((u) => [u, u === options.emptyInboxFor ? [] : seedInbox(u)]));
      sent = new Map(users.map((u) => [u, seedSent(u)]));
      drafts = new Map(users.map((u) => [u, []]));
      identityCc = new Map();
      autosave = new Set();
      flags = { challenge: false, redesigned: false, sendDrops: false, sendInPage: false, sendOnLeave: false, busy: null, delayMs: 0, moreDelayMs: 0, secondBatchDelayMs: DEFAULT_SECOND_BATCH_DELAY_MS };
    },
  };
  control.reset();

  const foreign = options.foreignOrigin;

  function page(title: string, content: string, user?: string, script?: string, lang = "en"): string {
    const shell = user
      ? `<header class="topbar" data-signed-in>
  <a class="brand" href="/inbox">Webpost</a>
  <nav><a href="/inbox">Inbox</a> <a href="/starred">Starred</a> <a href="/snoozed">Snoozed</a> <a href="/updates">Updates</a> <a href="/all">All mail</a> <a href="/archive">Archive</a> <a href="/sent">Sent</a> <a href="/drafts">Drafts</a> <a href="/spam">Spam</a> <a href="/contacts">Contacts</a> <a href="/compose">Compose</a></nav>
  <span class="account" id="account-email">${esc(user)}</span>
</header>${foreign ? `\n<img class="tracker" src="${esc(foreign)}/pixel.png" alt=""><script src="${esc(foreign)}/track.js"></script>` : ""}`
      : `<header class="topbar"><span class="brand">Webpost</span></header>`;
    return `<!doctype html><html lang="${esc(lang)}"><head><meta charset="utf-8"><title>${esc(title)} - Webpost</title></head>
<body${script ? ` data-page="${script}"` : ""}>${shell}
<main>${content}</main>${script ? `\n<script type="module" src="/app.js"></script>` : ""}</body></html>`;
  }

  function loginPage(error?: string): string {
    return page(
      "Sign in",
      `<h1>Sign in to Webpost</h1>
${error ? `<p id="login-error" role="alert">${esc(error)}</p>` : ""}
<form id="login-form" method="post" action="/login">
  <label>Mail address <input id="username" name="username" type="email" autocomplete="username"></label>
  <label>Password <input id="password" name="password" type="password" autocomplete="current-password"></label>
  <button id="login-submit" type="submit">Sign in</button>
</form>`,
    );
  }

  const challengePage = () =>
    page("Security check", `<section id="challenge"><h1>Check that you are a person</h1><p>Solve the puzzle to continue.</p></section>`);

  function inboxPage(user: string, unreadOnly: boolean): string {
    const all = mailboxOf(user);
    const messages = unreadOnly ? all.filter((m) => m.unread) : all;
    if (flags.redesigned) {
      const rows = messages
        .map((m) => `<article class="mx-row${m.unread ? " mx-new" : ""}" data-key="${esc(m.id)}"><b class="mx-who">${esc(m.from)}</b><i class="mx-what">${esc(m.subject)}</i><span class="mx-when">${esc(m.receivedAt)}</span></article>`)
        .join("\n");
      return page("Inbox", `<h1>Your mail</h1><div class="mx-list">${rows}</div>`, user);
    }
    const rows = messages
      .map((m) => `<li class="message" data-id="${esc(m.id)}" data-unread="${m.unread}">
  <span class="from">${esc(m.from)}</span> <a class="subject" href="/message/${encodeURIComponent(m.id)}">${esc(m.subject)}</a>
  <time class="received" datetime="${esc(m.receivedAt)}">${esc(shortTime(m.receivedAt))}</time>
</li>`)
      .join("\n");
    const list = messages.length
      ? `<ul id="messages">${rows}</ul>`
      : `<p id="inbox-empty">${unreadOnly ? "No unread messages." : "Your inbox is empty."}</p>`;
    const link = foreign ? `\n<p><a id="foreign-link" href="${esc(foreign)}/">Offers from our partner</a></p>` : "";
    return page("Inbox", `<h1>Inbox</h1>\n${list}${link}`, user);
  }

  function datesPage(user: string, lang: string): string {
    const titles = lang === "nl" ? ["wo 2 dec 2026, 15:39", "di 1 dec 2026, 09:05"] : ["Wed, Dec 2, 2026, 3:39 PM", "Tue, Dec 1, 2026, 9:05 AM"];
    const rows = titles.map((t, i) => `<tr class="dated" data-id="d-${i + 1}"><td class="xW"><span title="${esc(t)}">${esc(t.split(", ").pop()!)}</span></td></tr>`).join("\n");
    return page("Inbox", `<table id="dated">${rows}</table>`, user, undefined, lang);
  }

  function messagePage(user: string, m: InboxMessage): string {
    return page(
      m.subject,
      `<article id="message" data-id="${esc(m.id)}">
  <h1 class="subject">${esc(m.subject)}</h1>
  <p>From <span class="from">${esc(m.from)}</span>, <time class="received" datetime="${esc(m.receivedAt)}">${esc(shortTime(m.receivedAt))}</time></p>
  <div class="body">${esc(m.body)}</div>
</article>
<form id="archive-form" method="post" action="/message/${encodeURIComponent(m.id)}/archive"><button id="archive" type="submit">Archive</button></form>`,
      user,
    );
  }

  function sentPage(user: string): string {
    const messages = sent.get(user)!;
    if (flags.redesigned) {
      const rows = messages
        .map((m) => `<article class="sx-row" data-key="${esc(m.id)}"><b class="sx-to">${esc(m.to)}</b><i class="sx-what">${esc(m.subject)}</i><span class="sx-when">${esc(m.sentAt)}</span></article>`)
        .join("\n");
      return page("Sent", `<h1>Sent mail</h1><div class="sx-list">${rows}</div>`, user);
    }
    const rows = messages
      .map((m) => `<li class="sent-message" data-id="${esc(m.id)}">
  <span class="to">${esc(m.to)}</span>${m.cc ? ` <span class="cc">${esc(m.cc)}</span>` : ""} <span class="subject">${esc(m.subject)}</span>
  <time class="sent-at" datetime="${esc(m.sentAt)}">${esc(shortTime(m.sentAt))}</time>
</li>`)
      .join("\n");
    const list = messages.length ? `<ul id="sent">${rows}</ul>` : `<p id="sent-empty">You have not sent anything yet.</p>`;
    return page("Sent", `<h1>Sent</h1>\n${list}`, user);
  }

  function composePage(user: string): string {
    const cc = identityCc.get(user) ?? "";
    const saving = autosave.has(user);
    const script = saving || flags.sendInPage;
    return page(
      "Compose",
      `<h1>New message</h1>
<form id="compose-form" method="post" action="/send"${saving ? " data-autosave" : ""}${flags.sendInPage ? " data-in-page" : ""}${flags.sendOnLeave ? ` data-on-leave="${flags.sendOnLeave === true ? "" : flags.sendOnLeave}"` : ""}>
  <label>To <input id="to" name="to" type="email"></label>
  <label>Cc <input id="cc" name="cc" type="email" value="${esc(cc)}"></label>
  <label>Subject <input id="subject" name="subject"></label>
  <label>Message <textarea id="body" name="body"></textarea></label>
  <button id="send" type="submit">Send</button>
</form>${saving ? `\n<p id="draft-status"></p>` : ""}`,
      user,
      script ? "compose" : undefined,
    );
  }

  function writePage(user: string): string {
    const cc = identityCc.get(user);
    return page(
      "Write",
      `<h1>New message</h1>
<form id="write-form" method="post" action="/send">
  <div class="recipients">To <span id="to-chips"></span><input id="to-entry" aria-label="To" autocomplete="off"></div>
  <div class="recipients">Cc <span id="cc-chips">${cc ? `<span class="chip">${esc(cc)}</span>` : ""}</span></div>
  <label>Subject <input id="subject" name="subject"></label>
  <div id="body" contenteditable="true" role="textbox" aria-label="Message" aria-multiline="true"></div>
  <input type="hidden" name="to"><input type="hidden" name="cc"><input type="hidden" name="body">
  <button id="send" type="submit">Send</button>
</form>`,
      user,
      "write",
    );
  }

  const archivedResult = (m: InboxMessage) =>
    `<p id="archived">Archived <span class="subject">${esc(m.subject)}</span> from <span class="from">${esc(m.from)}</span>. Reference <span id="archived-id">${esc(m.id)}</span></p>`;

  const sendResult = (m: SentMessage) =>
    `<p id="send-result">Your message to <span class="to">${esc(m.to)}</span> about <span class="subject">${esc(m.subject)}</span> was sent at <time class="sent-at" datetime="${esc(m.sentAt)}">${esc(shortTime(m.sentAt))}</time>. Reference <span id="sent-id">${esc(m.id)}</span></p>`;

  function archivePage(user: string, n: number): string | undefined {
    const pages = Math.ceil(ARCHIVE.length / ARCHIVE_PAGE);
    if (!(n >= 1 && n <= pages)) return undefined;
    const rows = ARCHIVE.slice((n - 1) * ARCHIVE_PAGE, n * ARCHIVE_PAGE)
      .map((m) => `<li class="archived" data-id="${m.id}">
  <span class="from">${esc(m.from)}</span> <span class="subject">${esc(m.subject)}</span>
  <time class="received" datetime="${m.receivedAt}">${shortTime(m.receivedAt)}</time>
</li>`)
      .join("\n");
    const newer = n > 1 ? `<a id="newer" href="/archive?page=${n - 1}">Newer</a> ` : "";
    const older = n < pages ? ` <a id="older" rel="next" href="/archive?page=${n + 1}">Older</a>` : "";
    return page(
      "Archive",
      `<h1>Archive</h1>\n<ul id="archive">${rows}</ul>\n<nav class="pager">${newer}<span id="page-info">Page ${n} of ${pages}</span>${older}</nav>`,
      user,
    );
  }

  const allPage = (user: string) =>
    page(
      "All mail",
      `<h1>All mail</h1>\n<div id="all" style="height: 400px; overflow-y: auto"><ul id="all-rows"></ul><p id="all-end" hidden>That is all your mail.</p></div>`,
      user,
      "all",
    );

  const contactsPage = (user: string) => {
    const rows = CONTACTS.map(
      (c) =>
        `<li class="contact" data-id="${c.id}"><span class="name">${esc(c.name)}</span> <span class="email">${esc(c.email)}</span> <wm-presence><template shadowrootmode="open"><span class="state">${c.state}</span></template></wm-presence></li>`,
    ).join("\n");
    return page(
      "Contacts",
      `<h1>Contacts</h1>
<wm-addressbook id="addressbook"><template shadowrootmode="open"><ul class="contacts">${rows}</ul></template></wm-addressbook>
<h2>Notes</h2>
<wm-notes id="notes"><template shadowrootmode="closed"><p class="note">Bel Sanne voor vrijdag over de slagroom.</p></template></wm-notes>`,
      user,
    );
  };

  function updatesPage(user: string): string {
    const now = Date.now();
    const ago = (ms: number) => new Date(now - ms).toISOString();
    const [min, hour, day] = [60_000, 3_600_000, 86_400_000];
    const groups: { name: string; rows: { id: string; from: string; subject: string; tag?: string; at: string; size?: string; ad?: true }[] }[] = [
      {
        name: "Fietsclub De Molen",
        rows: [
          { id: "u-1", from: "Joris Bakker", subject: "Nieuwe route voor zondag", tag: "Nieuwsbrief", at: ago(5 * min), size: "1.2k" },
          { id: "u-90", from: "FietsXL", subject: "Winterbanden met 30% korting", at: ago(20 * min), ad: true },
          { id: "u-2", from: "Joris Bakker", subject: "Verslag van de clubavond", at: ago(3 * hour), size: "860" },
        ],
      },
      {
        name: "Gemeente Utrecht",
        rows: [
          { id: "u-3", from: "Gemeente Utrecht", subject: "Afvalkalender 2027", tag: "Belangrijk", at: ago(26 * hour), size: "14k" },
          { id: "u-4", from: "Gemeente Utrecht", subject: "Werkzaamheden Oudegracht", at: ago(9 * day), size: "3.4k" },
          { id: "u-5", from: "Gemeente Utrecht", subject: "Uitslag bewonerspeiling", at: "2025-03-03T10:00:00.000Z", size: "2.1k" },
        ],
      },
    ];
    const sections = groups.map(
      (g) =>
        `<section class="list"><h2 class="list-name">${esc(g.name)}</h2>\n<ul>${g.rows
          .map(
            (r) =>
              `<li class="update" data-id="${r.id}"><span class="from">${esc(r.from)}</span> ${r.ad ? `<span class="badge">Ad</span> ` : ""}<span class="subject">${esc(r.subject)}${r.tag ? ` <span class="tag">${esc(r.tag)}</span>` : ""}</span> <time class="when" datetime="${r.at}"></time>${r.size ? ` <span class="size">${r.size}</span>` : ""}</li>`,
          )
          .join("\n")}</ul></section>`,
    );
    return page("Updates", `<h1>Updates</h1>\n${sections.join("\n")}`, user, "updates");
  }

  const starredPage = (user: string) =>
    page("Starred", `<h1>Starred</h1>\n<p id="counts"></p>\n<ul id="starred"></ul>`, user, "starred");

  const snoozedPage = (user: string) => page("Snoozed", `<h1>Snoozed</h1>\n<ul id="snoozed"></ul>`, user, "snoozed");

  function draftsPage(user: string): string {
    const list = drafts.get(user)!;
    const rows = list
      .map((d) => `<li class="draft" data-id="${esc(d.id)}"><span class="to">${esc(d.to)}</span> <span class="subject">${esc(d.subject)}</span></li>`)
      .join("\n");
    return page("Drafts", `<h1>Drafts</h1>\n${list.length ? `<ul id="drafts">${rows}</ul>` : `<p id="drafts-empty">No drafts.</p>`}`, user);
  }

  async function api(user: string, req: http.IncomingMessage, url: URL): Promise<[number, unknown]> {
    if (url.pathname === "/api/all" && req.method === "GET") {
      const from = Math.max(0, Number(url.searchParams.get("from")) || 0);
      if (from > 0 && flags.moreDelayMs) await new Promise((r) => setTimeout(r, flags.moreDelayMs));
      const rows = ARCHIVE.slice(from, from + ALL_BATCH);
      return [200, { rows, next: from + ALL_BATCH < ARCHIVE.length ? from + ALL_BATCH : null }];
    }
    if (url.pathname === "/api/snoozed" && req.method === "GET") {
      const batch = Number(url.searchParams.get("batch"));
      if (batch !== 1 && batch !== 2) return [404, { error: "No such batch." }];
      if (batch === 2) await new Promise((r) => setTimeout(r, flags.secondBatchDelayMs));
      return [200, { rows: SNOOZED.slice((batch - 1) * 3, batch * 3) }];
    }
    if (url.pathname === "/api/draft" && req.method === "POST") {
      const form = new URLSearchParams(await readBody(req));
      const list = drafts.get(user)!;
      const id = form.get("draft") || `d-${nextId++}`;
      const draft: Draft = {
        id, to: form.get("to") ?? "", cc: form.get("cc") ?? "", subject: form.get("subject") ?? "", body: form.get("body") ?? "",
        savedAt: new Date().toISOString(),
      };
      const at = list.findIndex((d) => d.id === id);
      if (at >= 0) list[at] = draft;
      else list.unshift(draft);
      return [200, { id }];
    }
    // A list read through POST, as Gmail and X read theirs: one folder per call, the folder one path segment.
    const folder = /^\/api\/rows\/([^/]+)$/.exec(url.pathname)?.[1];
    if (folder) {
      if (req.method !== "POST") return [405, { error: "Use POST." }];
      await readBody(req);
      const mail = mailboxOf(user);
      const rows = folder === "inbox" ? mail : folder === "starred" ? mail.filter((m) => m.starred) : undefined;
      if (!rows) return [404, { error: "No such folder." }];
      return [200, { rows: rows.map(({ id, from, subject, receivedAt, unread }) => ({ id, from, subject, receivedAt, unread })) }];
    }
    // One address for a read and a write alike, told apart only by the body, as Gmail's i/s.
    if (url.pathname === "/api/sync" && req.method === "POST") {
      let call: { op?: unknown; id?: unknown };
      try {
        call = JSON.parse(await readBody(req));
      } catch {
        return [400, { error: "Not JSON." }];
      }
      const mail = mailboxOf(user);
      if (call.op === "counts") {
        return [200, { inbox: { total: mail.length, unread: mail.filter((m) => m.unread).length }, starred: mail.filter((m) => m.starred).length }];
      }
      if (call.op === "markRead") {
        const message = mail.find((m) => m.id === call.id);
        if (!message) return [404, { error: "No such message." }];
        message.unread = false;
        return [200, { ok: true }];
      }
      return [400, { error: "Unknown op." }];
    }
    return [404, { error: "Not found." }];
  }

  async function readBody(req: http.IncomingMessage): Promise<string> {
    let body = "";
    for await (const chunk of req) body += chunk;
    return body;
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://webmail");
    const send = (status: number, html: string, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers });
      res.end(html);
    };
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    const redirect = (to: string, headers: Record<string, string> = {}) => {
      res.writeHead(303, { location: to, ...headers });
      res.end();
    };

    if (url.pathname.startsWith("/__control/")) {
      const name = url.pathname.slice("/__control/".length) as keyof WebmailControl;
      if (req.method !== "POST" || !Object.hasOwn(control, name)) return send(404, "unknown control");
      const raw = await readBody(req);
      try {
        const result = (control[name] as (...args: unknown[]) => unknown)(...(raw ? JSON.parse(raw) : []));
        return json(200, { ok: true, result: result ?? null });
      } catch (error) {
        return json(400, { ok: false, error: String(error) });
      }
    }

    if (flags.delayMs) await new Promise((r) => setTimeout(r, flags.delayMs));

    if (url.pathname === "/app.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      return void res.end(APP_JS);
    }

    const sid = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
    const user = sid ? addressBySession.get(sid) : undefined;

    if (url.pathname === "/mail/gmail.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      return void res.end(GMAIL_JS);
    }
    if (url.pathname === "/mail/u/0/" || url.pathname === "/mail/u/0") {
      if (!user) return redirect("/login");
      return send(200, gmailShell(gmail.get(user)!, gmailSwitches));
    }
    if (url.pathname.startsWith("/sync/") || url.pathname === "/mail/u/0/logstreamz") {
      if (!user) return json(401, { error: "You are signed out." });
      const empty = () => void (res.writeHead(204), res.end());
      if (await gmailApi(gmail.get(user)!, gmailSwitches, url, req, () => readBody(req), json, empty)) return;
      return json(404, { error: "Not found." });
    }

    if (url.pathname === "/login" && req.method === "POST") {
      const form = new URLSearchParams(await readBody(req));
      const match = WEBMAIL_USERS.find((u) => u.email === form.get("username") && u.password === form.get("password"));
      if (!match) return send(200, loginPage("That mail address and password do not match."));
      const id = randomBytes(16).toString("hex");
      addressBySession.set(id, match.email);
      return redirect("/inbox", { "set-cookie": `sid=${id}; Path=/; HttpOnly; SameSite=Lax` });
    }

    if (flags.busy) {
      const { status, retryAfter } = flags.busy;
      return send(status, page("Busy", "<h1>Please try again later</h1>", user), retryAfter === undefined ? {} : { "retry-after": String(retryAfter) });
    }
    if (flags.challenge) return send(200, challengePage());

    // Signing out through a link, as many sites do: a GET that ends the session.
    if (url.pathname === "/logout") {
      if (sid) addressBySession.delete(sid);
      return redirect("/login");
    }

    if (url.pathname === "/out") {
      const to = url.searchParams.get("to");
      return to ? redirect(to) : send(400, page("Bad link", "<h1>This link goes nowhere</h1>", user));
    }

    if (url.pathname === "/" || url.pathname === "/login") {
      if (!user) return send(200, loginPage());
      return send(200, page("Signed in", `<p id="signed-in-note">You are signed in. <a href="/inbox">Go to your inbox</a></p>`, user));
    }

    if (url.pathname.startsWith("/api/")) {
      if (!user) return json(401, { error: "You are signed out." });
      const [status, value] = await api(user, req, url);
      return json(status, value);
    }

    const [, messageId, archiving] = /^\/message\/([^/]+)(\/archive)?$/.exec(url.pathname) ?? [];
    if (!messageId && !SIGNED_IN_PATHS.has(url.pathname)) {
      return send(404, page("Not found", "<h1>Not found</h1>", user));
    }
    if (!user) return redirect("/login");

    if (messageId) {
      const message = mailboxOf(user).find((m) => m.id === decodeURIComponent(messageId));
      if (!message) return send(404, page("Not found", "<h1>This message does not exist</h1>", user));
      if (archiving) {
        if (req.method !== "POST") return redirect(`/message/${messageId}`);
        const mail = mailboxOf(user);
        mail.splice(mail.indexOf(message), 1);
        return send(200, page("Archived", archivedResult(message), user));
      }
      // Opening a message marks it read, as real webmail does: a GET that changes something.
      message.unread = false;
      return send(200, messagePage(user, message));
    }

    if (url.pathname === "/inbox") return send(200, inboxPage(user, url.searchParams.get("unread") === "1"));
    if (url.pathname === "/sent") return send(200, sentPage(user));
    if (url.pathname === "/drafts") return send(200, draftsPage(user));
    if (url.pathname === "/spam") return send(200, page("Spam", `<h1>Spam</h1>\n<p class="notice">Nothing in Spam. Nice and tidy.</p>`, user));
    if (url.pathname === "/snoozed") return send(200, snoozedPage(user));
    if (url.pathname === "/starred") return send(200, starredPage(user));
    if (url.pathname === "/updates") return send(200, updatesPage(user));
    if (url.pathname === "/contacts") return send(200, contactsPage(user));
    if (url.pathname === "/all") return send(200, allPage(user));
    if (url.pathname === "/dates") return send(200, datesPage(user, url.searchParams.get("lang") ?? "en"));
    if (url.pathname === "/archive") {
      const html = archivePage(user, Number(url.searchParams.get("page") ?? "1"));
      return html ? send(200, html) : send(404, page("Not found", "<h1>There is no such page</h1>", user));
    }
    if (url.pathname === "/compose") return send(200, composePage(user));
    if (url.pathname === "/write") return send(200, writePage(user));
    if (req.method !== "POST") return redirect("/compose");

    const form = new URLSearchParams(await readBody(req));
    const message: SentMessage = {
      id: `s-${nextId++}`,
      to: form.get("to") ?? "",
      cc: form.get("cc") ?? "",
      subject: form.get("subject") ?? "",
      body: form.get("body") ?? "",
      sentAt: new Date().toISOString(),
    };
    if (!flags.sendDrops) sent.get(user)!.unshift(message);
    if (req.headers["x-in-page"]) return send(200, sendResult(message));
    return send(200, page("Sent", sendResult(message), user));
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      if (!res.headersSent) res.writeHead(500);
      res.end(String(error));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, options.host ?? "127.0.0.1", resolve);
  });
  const { address, port } = server.address() as { address: string; port: number };
  return {
    origin: `http://${address.includes(":") ? `[${address}]` : address}:${port}`,
    port,
    control,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
