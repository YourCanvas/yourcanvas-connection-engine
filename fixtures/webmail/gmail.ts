import type http from "node:http";

export interface GPerson {
  name: string;
  email: string;
}

export interface GMessage {
  id: string;
  from: GPerson;
  to: GPerson[];
  cc: GPerson[];
  bcc: GPerson[];
  at: string;
  text: string;
}

export interface GThread {
  id: string;
  subject: string;
  messages: GMessage[];
  labels: string[];
  unread: boolean;
  starred: boolean;
}

export interface GDraft {
  id: string;
  thread?: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  savedAt: string;
}

export interface GmailState {
  me: GPerson;
  signature?: string;
  threads: GThread[];
  drafts: GDraft[];
  labels: string[];
  writes: Array<Array<Record<string, unknown>>>;
}

export interface GmailSwitches {
  writeDelayMs: number;
  starDelayMs: number;
  autosaveMs: number;
  chatterMs: number;
  pageSize: number;
  drawMs: number;
  mailBeforePage: number | null;
  mailWhileLoadingPage: number | null;
  writesFail: boolean;
  undoSendMs: number;
}

export const GMAIL_SWITCHES: GmailSwitches = { writeDelayMs: 500, starDelayMs: 2300, autosaveMs: 1000, chatterMs: 700, pageSize: 50, drawMs: 120, mailBeforePage: null, mailWhileLoadingPage: null, writesFail: false, undoSendMs: 0 };

export const GMAIL_CONTACTS: readonly GPerson[] = [
  { name: "Sanne de Vries", email: "sanne@bakkerij-devries.test" },
  { name: "Joris Bakker", email: "joris@fietsclub.test" },
  { name: "Lotte Jansen", email: "lotte@werk.test" },
  { name: "Pieter de Buurman", email: "pieter@buren.test" },
];

const at = (iso: string) => iso;
const person = (email: string): GPerson => GMAIL_CONTACTS.find((c) => c.email === email) ?? { name: email, email };

export function seedGmail(email: string): GmailState {
  const me = { name: email === "anna@webmail.test" ? "Anna de Wit" : "Bram Smit", email };
  const sanne = person("sanne@bakkerij-devries.test"), joris = person("joris@fietsclub.test"), lotte = person("lotte@werk.test");
  const postnl = { name: "PostNL", email: "noreply@postnl.test" }, gemeente = { name: "Gemeente Utrecht", email: "noreply@utrecht.test" };
  const message = (id: string, from: GPerson, to: GPerson[], when: string, text: string): GMessage => ({ id, from, to, cc: [], bcc: [], at: at(when), text });
  const threads: GThread[] = [
    {
      id: "19b0c1d2e3f40001", subject: "Bestelling taart voor zaterdag", labels: ["INBOX"], unread: true, starred: false,
      messages: [message("19b0c1d2e3f40001", sanne, [me], "2026-11-19T15:42:00.000Z", "Hoi, je appeltaart voor twaalf personen staat zaterdag vanaf 10 uur klaar. Wil je er slagroom bij?")],
    },
    {
      id: "19b0c1d2e3f40006", subject: "Bestelling taart voor zaterdag: de slagroom", labels: ["INBOX"], unread: false, starred: false,
      messages: [message("19b0c1d2e3f40006", sanne, [me], "2026-11-19T12:10:00.000Z", "En de slagroom, zal ik die apart doen?")],
    },
    {
      id: "19b0c1d2e3f40002", subject: "Je pakket is onderweg", labels: ["INBOX"], unread: true, starred: false,
      messages: [message("19b0c1d2e3f40002", postnl, [me], "2026-11-19T09:05:00.000Z", "Je pakket van Fietsenwinkel De Molen wordt morgen tussen 14:00 en 16:00 bezorgd. Volg het met 3SABC1234567.")],
    },
    {
      id: "19b0c1d2e3f40003", subject: "Rit van zondag gaat door", labels: ["INBOX", "Fietsclub"], unread: false, starred: true,
      messages: [
        message("19b0c1d2e3f40003", joris, [me], "2026-11-18T19:30:00.000Z", "De rit van zondag gaat door, het wordt droog. We vertrekken om 9 uur bij de molen."),
        message("19b0c1d2e3f40013", me, [joris], "2026-11-18T20:02:00.000Z", "Ik ben erbij."),
        message("19b0c1d2e3f40023", joris, [me], "2026-11-18T20:15:00.000Z", "Mooi. Neem een reservebinnenband mee."),
      ],
    },
    {
      id: "19b0c1d2e3f40004", subject: "Uw afspraak op 25 november", labels: [], unread: false, starred: false,
      messages: [message("19b0c1d2e3f40004", gemeente, [me], "2026-11-17T08:00:00.000Z", "U heeft een afspraak op 25 november om 14.15 uur in het Stadskantoor.")],
    },
    {
      id: "19b0c1d2e3f40005", subject: "Notulen overleg dinsdag", labels: ["SENT"], unread: false, starred: false,
      messages: [message("19b0c1d2e3f40005", me, [lotte], "2026-11-16T11:20:00.000Z", "Hierbij de notulen van dinsdag.")],
    },
  ];
  return {
    me,
    signature: email === "anna@webmail.test" ? "Groet,\nAnna" : undefined,
    threads,
    drafts: [{ id: "19b0c1d2e3f40f01", to: ["pieter@buren.test"], cc: [], bcc: [], subject: "Sleutel terug", text: "Ik leg de sleutel vrijdag onder de mat.", savedAt: "2026-11-15T10:00:00.000Z" }],
    labels: ["Facturen", "Familie", "Fietsclub"],
    writes: [],
  };
}

let nextId = 0x19b0c1d2e3f50000n;
const newId = () => (nextId++).toString(16);

export function addOlderMail(state: GmailState, count: number): void {
  const club = { name: "Fietsclub De Molen", email: "nieuws@fietsclub.test" };
  const oldest = state.threads.reduce((least, t) => Math.min(least, Date.parse(t.messages[0]!.at)), Date.parse("2026-11-15T07:00:00.000Z"));
  for (let i = 1; i <= count; i++) {
    const id = newId();
    const at = new Date(oldest - i * 86_400_000).toISOString();
    state.threads.push({ id, subject: "Nieuwsbrief Fietsclub De Molen", labels: ["INBOX"], unread: false, starred: false,
      messages: [{ id, from: club, to: [state.me], cc: [], bcc: [], at, text: `De ritten van deze week, en het clubhuis is zaterdag open.` }] });
  }
}

export function addDraft(state: GmailState, draft: Omit<GDraft, "id">): void {
  state.drafts.unshift({ id: newId(), ...draft });
}

function arrive(state: GmailState): void {
  const id = newId();
  state.threads.unshift({ id, subject: "Ben je zondag ook bij de rit?", labels: ["INBOX"], unread: true, starred: false,
    messages: [{ id, from: person("joris@fietsclub.test"), to: [state.me], cc: [], bcc: [], at: new Date().toISOString(), text: "We vertrekken om negen uur." }] });
}

const addresses = (list: unknown): string[] => (Array.isArray(list) ? list.filter((a): a is string => typeof a === "string") : []);

const SYSTEM: Record<string, string> = { INBOX: "Inbox", TRASH: "Trash" };

function rowsOf(state: GmailState, view: string, q: string) {
  const live = state.threads.filter((t) => !t.labels.includes("TRASH"));
  let threads: GThread[];
  if (view === "inbox") threads = live.filter((t) => t.labels.includes("INBOX"));
  else if (view === "sent") threads = live.filter((t) => t.messages.some((m) => m.from.email === state.me.email));
  else if (view === "search" && /\bin:drafts\b/.test(q)) return draftRows(state, q.replace(/\bin:drafts\b/, "").trim());
  else if (view === "search") threads = search(state, q);
  else threads = [];
  const rows = threads.map((t) => {
    const last = t.messages.at(-1)!;
    const people = [...new Map(t.messages.map((m) => [m.from.email, m.from])).values()];
    return {
      id: t.id, lastId: last.id, subject: t.subject, snippet: last.text.slice(0, 80), at: last.at, unread: t.unread, starred: t.starred,
      count: t.messages.length, labels: t.labels.filter((l) => l !== "SENT" && (view === "search" || l !== "INBOX")).map((l) => SYSTEM[l] ?? l),
      people: people.map((p) => (p.email === state.me.email ? { name: "me", email: p.email } : p)),
      to: (view === "sent" ? [...t.messages].reverse().find((m) => m.from.email === state.me.email)! : last).to,
    };
  });
  return rows.sort((a, b) => b.at.localeCompare(a.at));
}

function draftRows(state: GmailState, q: string) {
  const subject = /subject:"([^"]*)"/.exec(q)?.[1]?.toLowerCase() ?? "";
  return state.drafts.filter((d) => d.subject.toLowerCase().includes(subject)).map((d) => ({
    id: d.thread ?? d.id, lastId: d.id, subject: d.subject, snippet: d.text.slice(0, 80), at: d.savedAt, unread: false, starred: false, count: 1, labels: [] as string[],
    people: [{ name: "Draft", email: "" }], to: [] as GPerson[],
  }));
}

function search(state: GmailState, q: string): GThread[] {
  const terms: string[] = [];
  const re = /(\w+):"([^"]*)"|(\w+):(\S+)|"([^"]*)"|(\S+)/g;
  for (const m of q.matchAll(re)) terms.push(m[0]);
  const anywhere = terms.includes("in:anywhere");
  const group = /from:\(([^)]*)\)/.exec(q)?.[1];
  if (group) {
    const names = group.split(/\s+OR\s+/).map((n) => n.trim().toLowerCase());
    const rest = q.replace(/from:\([^)]*\)/, "").trim();
    return search(state, rest).filter((t) => t.messages.some((m) => names.some((n) => `${m.from.name} ${m.from.email}`.toLowerCase().includes(n))));
  }
  return state.threads.filter((t) => (anywhere || !t.labels.includes("TRASH")) && terms.every((term) => {
    const [, key1, phrase, key2, word, quoted, plain] = /^(?:(\w+):"([^"]*)"|(\w+):(\S+)|"([^"]*)"|(\S+))$/.exec(term) ?? [];
    const key = key1 ?? key2, value = (phrase ?? word ?? quoted ?? plain ?? "").toLowerCase();
    if (key === "in") return value === "anywhere" || t.labels.map((l) => l.toLowerCase()).includes(value);
    if (key === "is") return value === "unread" ? t.unread : value === "starred" ? t.starred : true;
    if (key === "newer_than") return true;
    if (key === "from") return t.messages.some((m) => m.from.email.toLowerCase() === value || (value === "me" && m.from.email === state.me.email));
    if (key === "subject") return t.subject.toLowerCase().includes(value);
    return `${t.subject} ${t.messages.map((m) => `${m.from.name} ${m.from.email} ${m.text}`).join(" ")}`.toLowerCase().includes(value);
  }));
}

function write(state: GmailState, op: Record<string, any>): unknown {
  const thread = state.threads.find((t) => t.id === op.id);
  const now = new Date().toISOString();
  switch (op.op) {
    case "archive": return thread && void (thread.labels = thread.labels.filter((l) => l !== "INBOX"));
    case "trash": return thread && void (thread.labels = [...thread.labels.filter((l) => l !== "INBOX"), "TRASH"]);
    case "toInbox": return thread && void (thread.labels = [...new Set([...thread.labels.filter((l) => l !== "TRASH"), "INBOX"])]);
    case "read": return thread && void (thread.unread = false);
    case "unread": return thread && void (thread.unread = true);
    case "star": return thread && void (thread.starred = true);
    case "unstar": return thread && void (thread.starred = false);
    case "label":
      if (!thread || !state.labels.includes(op.label)) return;
      thread.labels = op.on ? [...new Set([...thread.labels, op.label])] : thread.labels.filter((l) => l !== op.label);
      return;
    case "saveDraft": {
      const draft: GDraft = { id: op.draft || newId(), thread: op.thread || undefined, to: addresses(op.to), cc: addresses(op.cc), bcc: addresses(op.bcc), subject: String(op.subject ?? ""), text: String(op.text ?? ""), savedAt: now };
      const i = state.drafts.findIndex((d) => d.id === draft.id);
      if (i >= 0) state.drafts[i] = draft;
      else state.drafts.unshift(draft);
      return { draft: draft.id };
    }
    case "discardDraft": return void (state.drafts = state.drafts.filter((d) => d.id !== op.draft));
    case "send": {
      if (op.draft) state.drafts = state.drafts.filter((d) => d.id !== op.draft);
      const message: GMessage = { id: newId(), from: state.me, to: addresses(op.to).map(person), cc: addresses(op.cc).map(person), bcc: addresses(op.bcc).map(person), at: now, text: String(op.text ?? "") };
      const into = op.reply ? state.threads.find((t) => t.id === op.reply) : undefined;
      if (into) {
        into.messages.push(message);
        into.labels = [...new Set([...into.labels, "SENT"])];
      } else {
        state.threads.unshift({ id: message.id, subject: String(op.subject ?? ""), messages: [message], labels: ["SENT"], unread: false, starred: false });
      }
      return { sent: message.id };
    }
  }
  return undefined;
}

export function gmailShell(state: GmailState, switches: GmailSwitches): string {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  const settings = { ...switches, me: state.me, signature: state.signature ?? null, labels: state.labels, contacts: GMAIL_CONTACTS };
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Inbox - ${esc(state.me.email)} - Gmail</title>
<style>.vh:empty{display:none} [role=menu]{position:absolute;background:#fff;border:1px solid #ccc} .T-I{display:inline-block;padding:4px 8px;cursor:pointer;min-width:20px;min-height:20px} [role=checkbox],.T-KT{display:inline-block;width:20px;height:20px;border:1px solid #888;cursor:pointer}</style></head>
<body><header role="banner"><a href="https://accounts.google.com/SignOutOptions?hl=en" aria-label="Google Account: ${esc(state.me.name)} (${esc(state.me.email)})">${esc(state.me.name[0]!)}</a></header>
<nav class="aeN"><a href="#inbox">Inbox</a> <a href="#sent">Sent</a> <a href="#drafts">Drafts</a></nav>
<div class="nH" role="main"></div>
<div class="nH aeH" style="display:none"></div>
<div class="b8"><div class="vh" role="alert"></div></div>
<script id="gmail-settings" type="application/json">${JSON.stringify(settings).replace(/</g, "\\u003c")}</script>
<script src="/mail/gmail.js"></script></body></html>`;
}

export async function gmailApi(state: GmailState, switches: GmailSwitches, url: URL, req: http.IncomingMessage, body: () => Promise<string>, json: (status: number, value: unknown) => void, empty: () => void): Promise<boolean> {
  if (req.method !== "POST") return false;
  if (url.pathname === "/mail/u/0/logstreamz") return (await body(), empty(), true);
  const call = /^\/sync\/u\/0\/i\/(bv|fd|s)$/.exec(url.pathname)?.[1];
  if (!call) return false;
  let data: Record<string, any>;
  try {
    data = JSON.parse(await body());
  } catch {
    return (json(400, { error: "Not JSON." }), true);
  }
  if (call === "bv") {
    const page = Number.isInteger(data.page) && data.page > 0 ? data.page : 0;
    if (page === switches.mailBeforePage) arrive(state);
    if (switches.mailWhileLoadingPage !== null && data.again === true) arrive(state);
    const all = data.view === "drafts"
      ? state.drafts.map((d) => ({ id: d.id, subject: d.subject, snippet: d.text.slice(0, 80), at: d.savedAt, to: d.to }))
      : rowsOf(state, String(data.view ?? ""), String(data.q ?? ""));
    json(200, { rows: all.slice(page * switches.pageSize, (page + 1) * switches.pageSize), from: page * switches.pageSize, total: all.length });
  } else if (call === "fd") {
    const thread = state.threads.find((t) => t.id === data.id || t.messages.some((m) => m.id === data.id));
    if (thread) json(200, { thread });
    else json(404, { error: "No such conversation." });
  } else if (switches.writesFail) {
    json(500, { error: "Not saved." });
  } else {
    const ops = Array.isArray(data.ops) ? data.ops : [];
    state.writes.push(structuredClone(ops));
    // Saves of one new mail in one batch (one tried again, and the last) make one draft, as Gmail's compose keeps one.
    const made = new Map<unknown, string>();
    json(200, { results: ops.map((op: Record<string, any>) => {
      const one = op.op === "saveDraft" && !op.draft && made.has(op.compose) ? { ...op, draft: made.get(op.compose) } : op;
      const result = write(state, one) as { draft?: string } | undefined;
      if (op.op === "saveDraft" && result?.draft) made.set(op.compose, result.draft);
      return result ?? null;
    }) });
  }
  return true;
}

export function gmailClient(): void {
  type Person = { name: string; email: string };
  const settings = JSON.parse(document.getElementById("gmail-settings")!.textContent!) as {
    writeDelayMs: number; starDelayMs: number; autosaveMs: number; chatterMs: number; drawMs: number; mailWhileLoadingPage: number | null; undoSendMs: number; me: Person; signature: string | null; labels: string[]; contacts: Person[];
  };
  const main = document.querySelector("div[role='main']") as HTMLElement;
  // Where the toolbars of lists shown before stay, hidden, outside the main part, as live Gmail keeps them.
  const shown = document.querySelector("div.aeH") as HTMLElement;
  const toast = document.querySelector("div.vh") as HTMLElement;
  const h = (tag: string, attrs: Record<string, string> = {}, ...children: Array<Node | string>) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    el.append(...children);
    return el;
  };
  const post = (path: string, body: unknown) =>
    fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((res) => {
      if (!res.ok) throw new Error(String(res.status));
      return res.json();
    });
  const when = (iso: string) => new Date(iso).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "Europe/Amsterdam" });
  const domainOf = (email: string) => email.split("@")[1] ?? "";
  const nameOf = (email: string) => settings.contacts.find((c) => c.email === email)?.name;

  let queue: Array<{ op: Record<string, unknown>; done?: (result: any) => void }> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    timer = undefined;
    if (!queue.length) return;
    const batch = queue;
    queue = [];
    post("/sync/u/0/i/s", { ops: batch.map((b) => b.op) }).then(
      (answer: { results: unknown[] }) => batch.forEach((b, i) => b.done?.(answer.results[i])),
      () => ((queue = [...batch, ...queue]), schedule(1500)),
    );
  };
  const schedule = (ms: number) => {
    if (timer === undefined) timer = setTimeout(flush, ms);
  };
  const send = (op: Record<string, unknown>, ms = settings.writeDelayMs, done?: (result: any) => void) => (queue.push({ op, done }), schedule(ms));

  if (settings.chatterMs) setInterval(() => void fetch("/mail/u/0/logstreamz", { method: "POST", body: "{}" }).catch(() => {}), settings.chatterMs);

  const say = (text: string, links: Array<[id: string, label: string]> = [["link_undo", "Undo"]]) => {
    toast.replaceChildren(h("span", { class: "aT" }, h("span", { class: "bAq" }, text),
      h("span", { class: "bAo" }, ...links.flatMap(([id, label]) => ["\u00a0", h("span", { class: "ag a8k", id, role: "link", tabindex: "0" }, label)]))));
  };
  const click = (el: Element, fn: (e: Event) => void) => el.addEventListener("click", fn);

  type Row = { id: string; lastId: string; subject: string; snippet: string; at: string; unread: boolean; starred: boolean; count: number; labels: string[]; people: Person[]; to: Person[] };
  let rows: Row[] = [];
  let page = 0;
  let place = { from: 0, total: 0 };
  const button = (cls: string, act: string | null, label: string) => {
    const b = h("div", { class: `T-I J-J5-Ji ${cls}`, role: "button", tabindex: "0", "aria-label": label, "data-tooltip": label }, label);
    if (act) b.setAttribute("act", act);
    return b;
  };

  function list(view: string, q: string) {
    const asked = current, which = page;
    const again = which > 0 && which === settings.mailWhileLoadingPage;
    if (again) {
      post("/sync/u/0/i/bv", { view, q, page: which - 1, again: true }).then((answer: { rows: Row[]; from: number; total: number }) => {
        if (current !== asked || page !== which) return;
        rows = answer.rows;
        place = { from: answer.from, total: answer.total };
        drawList(view, () => list(view, q));
      });
    }
    (again ? new Promise((resolve) => setTimeout(resolve, 1000)) : Promise.resolve()).then(() => post("/sync/u/0/i/bv", { view, q, page: which })).then((answer: { rows: Row[]; from: number; total: number }) => setTimeout(() => {
      if (current !== asked || page !== which) return;
      rows = answer.rows;
      place = { from: answer.from, total: answer.total };
      drawList(view, () => list(view, q));
    }, settings.drawMs));
  }

  function pager(again: () => void) {
    const arrow = (cls: string, img: string, label: string, on: boolean, step: number) => {
      const b = h("div", { class: `T-I J-J5-Ji amD T-I-awG T-I-ax7 ${cls} L3`, role: "button", "aria-label": label, "data-tooltip": label, ...(on ? { tabindex: "0" } : { "aria-disabled": "true" }) },
        h("span", { class: "amF", "aria-hidden": "true" }, "\u00a0"), h("img", { class: `${img} T-I-J3`, alt: "" }));
      if (on) click(b, () => ((page += step), again()));
      return b;
    };
    const last = place.from + rows.length;
    return h("div", { class: "ar5 J-J5-Ji" }, h("span", { class: "Dj" }, rows.length ? `${place.from + 1}–${last} of ${place.total}` : ""),
      arrow("T-I-Js-IF", "amI", "Newer", page > 0, -1), arrow("T-I-Js-Gs", "amJ", "Older", last < place.total, 1));
  }

  function drawList(view: string, again: () => void) {
    const selected = () => [...main.querySelectorAll("tr.zA.x7")].map((tr) => rows.find((r) => r.id === tr.getAttribute("data-yc-id"))!);
    const bar = h("div", { gh: "mtb" });
    const acts: Array<[string, string | null, string, (rs: Row[]) => void]> = [
      ["lR", "7", "Archive", (rs) => (rs.forEach((r) => send({ op: "archive", id: r.id })), say(rs.length > 1 ? `${rs.length} conversations archived.` : "Conversation archived."), rs.forEach((r) => (r.labels = r.labels.filter((l) => l !== "Inbox"))))],
      ["nX", "10", "Delete", (rs) => (rs.forEach((r) => send({ op: "trash", id: r.id })), say("Conversation moved to Trash."), rs.forEach((r) => (r.labels = [...r.labels.filter((l) => l !== "Inbox"), "Trash"])))],
      ["m9", "1", "Mark as read", (rs) => (rs.forEach((r) => ((r.unread = false), send({ op: "read", id: r.id }))), say("Conversation marked as read."))],
      ["bvt", "2", "Mark as unread", (rs) => (rs.forEach((r) => ((r.unread = true), send({ op: "unread", id: r.id }))), say("Conversation marked as unread."))],
      ["aFj", "8", "Move to Inbox", (rs) => (rs.forEach((r) => send({ op: "toInbox", id: r.id })), say("Conversation moved to Inbox."), rs.forEach((r) => (r.labels = [...new Set([...r.labels.filter((l) => l !== "Trash"), "Inbox"])])))],
    ];
    for (const [cls, act, label, fn] of acts) {
      const b = button(cls, act, label);
      click(b, () => (fn(selected()), redraw()));
      bar.append(b);
    }
    const labelsButton = button("mw", null, "Labels");
    click(labelsButton, () => openLabels(labelsButton, selected));
    bar.append(labelsButton, button("nu", "20", "Refresh"), pager(again));
    const tbody = h("tbody");
    const table = h("div", { class: "ae4 UI", gh: "tl" }, h("div", { class: "Cp" }, h("table", { class: "F cf zt", role: "grid" }, tbody)));
    const draw = () => {
      const sel = new Set(selected().map((r) => r.id));
      tbody.replaceChildren(...rows.map((r) => rowOf(view, r, sel.has(r.id))));
      const any = sel.size > 0, someUnread = [...sel].some((id) => rows.find((r) => r.id === id)!.unread);
      for (const b of bar.querySelectorAll("[act]")) {
        const act = b.getAttribute("act");
        const shown = act === "20" || (any && (act === "1" ? someUnread : act === "2" ? !someUnread : act === "8" ? view === "search" : true));
        (b as HTMLElement).style.display = shown ? "" : "none";
      }
      (labelsButton as HTMLElement).style.display = any ? "" : "none";
    };
    const redraw = () => draw();
    (main as any).redraw = redraw;
    const before = main.querySelector("div[gh='tm']");
    if (before) shown.replaceChildren(before);
    main.replaceChildren(h("div", { gh: "tm" }, bar), table);
    if (!rows.length) table.append(h("div", {}, h("table", { class: "cf TB" }, h("tbody", {}, h("tr", { class: "TD" }, h("td", { class: "TC", colspan: "3" }, view === "search" ? "No messages matched your search." : ""))))));
    draw();
  }

  const peopleSpans = (people: Person[], unread: boolean) => {
    const box = h("span", { class: "bA4" });
    people.forEach((p, i) => {
      if (i) box.append(h("span", { class: "yP" }, ", "));
      box.append(h("span", { translate: "no", class: unread ? "zF" : "yP", email: p.email, name: p.name, "data-hovercard-id": p.email }, p.name));
    });
    return box;
  };

  function rowOf(view: string, r: Row, selected: boolean) {
    const draft = view === "drafts";
    const tr = h("tr", { class: `zA ${r.unread ? "zE" : "yO"}${selected ? " x7" : ""}`, role: "row", "data-yc-id": r.id });
    const check = h("div", { class: "oZ-jc T-Jo J-J5-Ji", role: "checkbox", "aria-checked": String(selected), tabindex: "-1" });
    click(check, () => (tr.classList.toggle("x7"), check.setAttribute("aria-checked", String(tr.classList.contains("x7"))), (main as any).redraw()));
    const star = h("span", { class: r.starred ? "T-KT xj" : "aXw T-KT", role: "button", "aria-label": r.starred ? "Starred" : "Not starred" });
    click(star, () => {
      r.starred = !r.starred;
      send({ op: r.starred ? "star" : "unstar", id: r.id }, settings.starDelayMs);
      (main as any).redraw();
    });
    const ids: Record<string, string> = draft
      ? { "data-legacy-thread-id": r.id, "data-legacy-standalone-draft-id": r.id }
      : { "data-thread-id": `#thread-f:${parseInt(r.id, 16)}`, "data-legacy-thread-id": r.id, "data-legacy-last-message-id": r.lastId };
    const subject = () => h("span", ids, r.subject || "(no subject)");
    const who = draft ? h("span", { class: "bA4" }, h("span", { class: "yP boq" }, "Draft"))
      : view === "sent" ? h("span", {}, "To: ", ...r.to.flatMap((p, i) => [...(i ? [", "] : []), h("span", { email: p.email, name: p.name, "data-hovercard-id": p.email }, p.name)]))
      : peopleSpans(r.people, r.unread);
    const count = r.count > 1 ? h("span", { class: "bx0" }, String(r.count)) : "";
    const chips = h("div", { class: "yi" }, ...r.labels.map((l) => h("div", { class: "ar as" }, h("div", { class: "at", title: l }, h("div", { class: "au" }, h("div", { class: "av" }, l))))));
    const link = h("div", { class: "xS", role: "link" }, h("div", { class: "xT" }, chips, h("div", { class: "y6" }, h("span", { class: "bog" }, subject())),
      h("span", { class: "y2" }, h("span", { class: "Zt" }, "\u00a0-\u00a0"), r.snippet)));
    click(link, () => (location.hash = draft ? `#drafts?compose=${r.id}` : `#inbox/${r.id}`));
    tr.append(
      h("td", { class: "PF xY" }),
      h("td", { class: "oZ-x3 xY aid" }, check),
      h("td", { class: "apU xY" }, star),
      h("td", { class: "yX xY", role: "gridcell" }, h("div", { class: "afn" }, who.cloneNode(true), ", ", subject(), `, ${r.snippet}`), h("div", { class: "yW" }, who, count)),
      h("td", { class: "xY a4W", role: "gridcell" }, link),
      h("td", { class: "xW xY", role: "gridcell" }, h("span", { title: when(r.at), "aria-label": when(r.at) }, h("span", {}, new Date(r.at).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "Europe/Amsterdam" })))),
    );
    return tr;
  }

  function openLabels(anchor: Element, selected: () => Row[]) {
    document.querySelector("div[role='menu']")?.remove();
    const rs = selected();
    const items = settings.labels.map((label) => {
      const on = rs.length > 0 && rs.every((r) => r.labels.includes(label));
      const item = h("div", { class: "J-LC", role: "menuitemcheckbox", "aria-checked": String(on), title: label, tabindex: "0" }, h("div", { class: "J-LC-Jz" }, label));
      click(item, () => {
        rs.forEach((r) => ((r.labels = on ? r.labels.filter((l) => l !== label) : [...r.labels, label]), send({ op: "label", id: r.id, label, on: !on })));
        say(on ? `Conversation removed from "${label}".` : `The conversation has been added to "${label}".`);
        menu.remove();
        (main as any).redraw();
      });
      return item;
    });
    const menu = h("div", { class: "J-M agd aYO", role: "menu" }, h("div", { class: "SK AX" }, h("div", { class: "J-M-Jz aiL" }, ...items)));
    anchor.after(menu);
  }

  function conversation(id: string) {
    post("/sync/u/0/i/fd", { id }).then((answer: { thread: { id: string; subject: string; unread: boolean; labels: string[]; messages: Array<{ id: string; from: Person; to: Person[]; at: string; text: string }> } }) => {
      if (current !== location.hash) return;
      const t = answer.thread;
      if (t.unread) send({ op: "read", id: t.id }, 0);
      const bar = h("div", { gh: "mtb" }, button("lS", "19", "Back"), button("lR", "7", "Archive"), button("nX", "10", "Delete"), button("bvt", "2", "Mark as unread"));
      click(bar.querySelector("[act='19']")!, () => history.back());
      click(bar.querySelector("[act='7']")!, () => (send({ op: "archive", id: t.id }), say("Conversation archived."), (location.hash = "#inbox")));
      click(bar.querySelector("[act='10']")!, () => (send({ op: "trash", id: t.id }), say("Conversation moved to Trash."), (location.hash = "#inbox")));
      click(bar.querySelector("[act='2']")!, () => (send({ op: "unread", id: t.id }), (location.hash = "#inbox")));
      const items = t.messages.map((m, i) => {
        const sender = () => h("span", { class: "gD", email: m.from.email, name: m.from.name, "data-hovercard-id": m.from.email }, h("span", {}, m.from.name));
        const time = h("span", { class: "g3", title: when(m.at) }, when(m.at));
        if (i < t.messages.length - 1) return h("div", { class: "kv", role: "listitem", "aria-expanded": "false" }, sender(), time);
        return h("div", { class: "h7", role: "listitem", "aria-expanded": "true" }, h("div", { class: "adn ads", "data-legacy-message-id": m.id },
          h("h3", { class: "iw" }, h("span", { class: "qu" }, sender(), " ", h("span", { class: "go" }, `<${m.from.email}>`))), time,
          h("div", { class: "a3s" }, m.text)));
      });
      const replyLink = h("span", { class: "ams bkH", role: "link", tabindex: "0" }, "Reply");
      const forwardLink = h("span", { class: "ams bkG", role: "link", tabindex: "0" }, "Forward");
      const links = h("div", { class: "amn" }, replyLink, " ", forwardLink);
      main.replaceChildren(bar, h("div", { class: "ha" }, h("h2", { class: "hP", "data-legacy-thread-id": t.id }, t.subject)), h("div", { role: "list" }, ...items), links);
      const other = [...t.messages].reverse().find((m) => m.from.email !== settings.me.email)?.from ?? t.messages.at(-1)!.to[0]!;
      click(replyLink, () => links.replaceWith(compose({ kind: "reply", thread: t.id, subject: `Re: ${t.subject}`, replyTo: other })));
      click(forwardLink, () => {
        const m = t.messages.at(-1)!;
        const quote = h("div", { class: "gmail_quote gmail_quote_container" }, h("div", { class: "gmail_attr" }, "---------- Forwarded message ---------", h("br"),
          `From: ${m.from.name} <${m.from.email}>`, h("br"), `Date: ${when(m.at)}`, h("br"), `Subject: ${t.subject}`), h("br"), h("div", {}, m.text));
        links.replaceWith(compose({ kind: "forward", thread: t.id, subject: `Fwd: ${t.subject}`, quote }));
      });
    });
  }

  type ComposeKind = { kind: "new" | "reply" | "forward"; thread?: string; subject?: string; replyTo?: Person; quote?: HTMLElement; draft?: string };
  let composes = 0;
  function compose(how: ComposeKind): HTMLElement {
    const composeId = ++composes;
    let draft = how.draft ?? "";
    const chips = new Map<string, string[]>();
    let autosave: ReturnType<typeof setTimeout> | undefined;
    const changed = () => {
      if (!settings.autosaveMs) return;
      clearTimeout(autosave);
      autosave = setTimeout(save, settings.autosaveMs);
    };
    const field = (name: string, label: string) => {
      chips.set(name, []);
      const box = h("div", { class: "afx", role: "listbox" });
      const entry = h("input", { class: "agP aFw", "peoplekit-id": "BbVjBd", role: "combobox", "aria-label": `${label} recipients`, autocomplete: "off" }) as HTMLInputElement;
      entry.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== "Tab") return;
        const parts = entry.value.split(",");
        const last = parts.pop()!.trim();
        if (!last) return;
        event.preventDefault();
        const email = /<([^>]+)>/.exec(last)?.[1] ?? last;
        chips.get(name)!.push(email);
        const shown = nameOf(email) ?? email;
        entry.before(h("div", { role: "option", class: "afV", "data-hovercard-id": email, "data-name": shown }, h("div", { class: "akl" }, shown)));
        entry.value = parts.join(",").trim();
        changed();
      });
      entry.addEventListener("input", changed);
      box.append(entry);
      return h("div", { name, class: "anm", "aria-label": label }, box);
    };
    const root = h("div", how.kind === "new" ? { role: "dialog", class: "nH Hd" } : { class: "M9" });
    const recipients = h("div", { class: "fX aiL" });
    if (how.kind === "reply") {
      chips.set("to", [how.replyTo!.email]);
      recipients.append(h("div", { class: "aoD hl" }, h("div", { class: "oL aDm" }, h("span", { class: "aDr", email: how.replyTo!.email }, `${how.replyTo!.name} (${domainOf(how.replyTo!.email)})`))));
    } else {
      recipients.append(field("to", "To"));
      if (how.kind === "new") {
        const cc = h("span", { class: "aB gQ pE", role: "link", tabindex: "1" }, "Cc");
        const bcc = h("span", { class: "aB gQ pB", role: "link", tabindex: "1" }, "Bcc");
        click(cc, () => cc.replaceWith(field("cc", "Cc")));
        click(bcc, () => bcc.replaceWith(field("bcc", "Bcc")));
        recipients.append(cc, " ", bcc);
      }
    }
    const subject = h("input", { name: "subjectbox", class: "aoT", "aria-label": "Subject", placeholder: "Subject" }) as HTMLInputElement;
    subject.value = how.subject ?? "";
    subject.addEventListener("input", changed);
    const body = h("div", { class: "Am aiL Al editable LW-avf", role: "textbox", contenteditable: "true", "aria-label": "Message Body", "aria-multiline": "true" });
    body.append(h("div", {}, h("br")));
    if (settings.signature) {
      const lines = settings.signature.split("\n").flatMap((l, i) => (i ? [h("br"), l] : [l]));
      body.append(h("div", {}, h("div", { dir: "ltr", class: "gmail_signature", "data-smartmail": "gmail_signature" }, "-- ", h("br"), ...lines)));
    }
    if (how.quote) body.append(h("br"), h("br"), how.quote);
    if (!settings.signature && !how.quote) body.replaceChildren();
    body.addEventListener("input", changed);
    const title = h("h2", { class: "a3E zu" }, h("div", { class: "aYF" }, h("span", {}, how.kind === "new" ? "New Message" : "")));
    const sendButton = h("div", { class: "T-I J-J5-Ji aoO v7 T-I-atl L3", role: "button", tabindex: "1", "aria-label": "Send ‪(Ctrl-Enter)‬", "data-tooltip": "Send ‪(Ctrl-Enter)‬" }, "Send");
    const close = h("button", { class: "Ha", "aria-label": "Save & close", "data-tooltip": "Save & close" }, "×");
    const discard = h("div", { class: "oh J-Z-I J-J5-Ji T-I-ax7 T-I", role: "button", "aria-label": "Discard draft", "data-tooltip": "Discard draft" });
    const what = () => ({ draft, thread: how.thread ?? "", to: chips.get("to") ?? [], cc: chips.get("cc") ?? [], bcc: chips.get("bcc") ?? [], subject: subject.value, text: body.innerText });
    function save(after?: () => void) {
      clearTimeout(autosave);
      send({ op: "saveDraft", compose: composeId, ...what() }, 0, (result: { draft: string }) => {
        draft = result.draft;
        title.querySelector("span")!.textContent = "Draft saved";
        if (how.kind === "new" && !location.hash.includes(`compose=${draft}`)) history.replaceState(null, "", location.hash.replace(/compose=[^&]*/, `compose=${draft}`));
        after?.();
      });
    }
    click(sendButton, () => {
      clearTimeout(autosave);
      queue = queue.filter((q) => q.op.compose !== composeId);
      const mail = { op: "send", ...what(), reply: how.kind === "reply" ? how.thread : "" };
      if (settings.undoSendMs) {
        say("Message sent", [["link_undo", "Undo"], ["link_vsm", "View message"]]);
        setTimeout(() => send(mail, 0), settings.undoSendMs);
      } else {
        say("Sending...", [["link_undo", "Cancel"]]);
        send(mail, 0, () => say("Message sent", [["link_undo", "Undo"], ["link_vsm", "View message"]]));
      }
      root.remove();
    });
    click(close, () => {
      save(() => {
        if (location.hash.startsWith("#drafts")) ((current = location.hash), drafts());
      });
      root.remove();
      if (how.kind === "new") history.replaceState(null, "", location.hash.replace(/[?&]compose=[^&]*/, "") || "#inbox");
    });
    click(discard, () => {
      clearTimeout(autosave);
      if (draft) send({ op: "discardDraft", draft }, 0);
      say("Draft discarded.");
      root.remove();
    });
    root.append(title, close, h("form", { class: "bAs" }, recipients, how.kind === "new" ? subject : h("div", { style: "display:none" }, subject), body), sendButton, discard);
    return root;
  }

  function drafts() {
    const asked = current, which = page;
    post("/sync/u/0/i/bv", { view: "drafts", page: which }).then((answer: { rows: Array<{ id: string; subject: string; snippet: string; at: string }>; from: number; total: number }) => setTimeout(() => {
      if (current !== asked || page !== which) return;
      rows = answer.rows.map((d) => ({ ...d, lastId: d.id, unread: false, starred: false, count: 1, labels: [], people: [], to: [] }));
      place = { from: answer.from, total: answer.total };
      drawList("drafts", drafts);
    }, settings.drawMs));
  }

  let current = "";
  function route() {
    current = location.hash;
    page = 0;
    document.querySelector("div[role='menu']")?.remove();
    const [path, query = ""] = location.hash.slice(1).split("?");
    const params = new URLSearchParams(query);
    const [view = "inbox", ...rest] = (path || "inbox").split("/");
    if (rest.length && view !== "search") conversation(rest[0]!);
    else if (view === "search") list("search", decodeURIComponent(rest.join("/")).replace(/\+/g, " "));
    else if (view === "drafts") drafts();
    else list(view, "");
    document.querySelector("div[role='dialog']")?.remove();
    const draft = params.get("compose");
    if (draft) document.body.append(compose({ kind: "new", draft: draft === "new" ? "" : draft }));
  }
  addEventListener("hashchange", route);
  route();
}
