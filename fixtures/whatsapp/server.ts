import http from "node:http";
import type { Duplex } from "node:stream";
import { accept } from "../websocket.ts";

export interface WaMessage {
  id: string;
  from: string | null;
  text: string;
  ago: number;
  media?: "image" | "sticker";
  quote?: string;
}

export interface WaChat {
  name: string;
  group?: boolean;
  muted?: boolean;
  pinned?: boolean;
  unread?: number;
  messages: WaMessage[];
}

export interface WaState {
  me: { name: string; phone: string; business?: boolean; unstored?: boolean };
  chats: WaChat[];
  writes: Array<{ chat: string; text: string }>;
  socketPath: string;
  lost?: boolean;
  slow?: number;
  planned: number;
  open: number;
  opened: string[];
}

export function seedWhatsApp(): WaState {
  return {
    me: { name: "Anna de Wit", phone: "+31 6 12345678" },
    chats: [
      { name: "Bakkerij De Vries", pinned: true, messages: [
        { id: "3A11AA0000000000A001", from: "Bakkerij De Vries", text: "Uw bestelling staat klaar.", ago: 300 },
        { id: "3A11AA0000000000A002", from: null, text: "Dank je, ik kom om vier uur.", ago: 290 },
      ] },
      { name: "Fietsclub Utrecht 🚲", group: true, muted: true, unread: 3, messages: [
        { id: "3A22BB0000000000B001", from: "Joost", text: "Zondag om 9 uur bij de molen 🙂", ago: 120 },
        { id: "3A22BB0000000000B002", from: "+31 6 98765432", text: "", ago: 100, media: "image" },
        { id: "3A22BB0000000000B003", from: "Sanne", text: "Ik neem koffie mee", ago: 60, quote: "Zondag om 9 uur bij de molen" },
        { id: "3A22BB0000000000B004", from: "Joost", text: "", ago: 30, media: "sticker" },
      ] },
      { name: "Mila", unread: 1, messages: [{ id: "3A33CC0000000000C001", from: "Mila", text: "Morgen lunch?", ago: 20 }] },
      { name: "Gemeente Utrecht", messages: [{ id: "3A44DD0000000000D001", from: "Gemeente Utrecht", text: "De Weerdsluis is vanaf maandag dicht.", ago: 2 * 24 * 60 }] },
      { name: "Mila", messages: [{ id: "3A55EE0000000000E001", from: "Mila", text: "Een andere Mila", ago: 4 * 24 * 60 }] },
    ],
    writes: [],
    socketPath: "/ws/chat",
    open: 0,
    opened: [],
    planned: 0,
  };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function page(state: WaState): string {
  const now = Date.now();
  const data = {
    me: state.me,
    socketPath: state.socketPath,
    slow: state.slow,
    chats: state.chats.map((c) => ({ ...c, messages: c.messages.map((m) => ({ ...m, at: now - m.ago * 60_000 })) })),
  };
  return `<!doctype html><html lang="nl"><head><meta charset="utf-8"><title>WhatsApp</title>
<style>body{font:14px sans-serif;margin:0}#app{display:flex;height:100vh}#side{width:400px;display:flex;flex-direction:column}
#pane-side{flex:1;overflow-y:auto}#pane-side [role=row]{height:72px}#main{flex:1;display:flex;flex-direction:column}
#main footer{display:flex}[contenteditable]{min-width:200px;min-height:20px;border:1px solid #ccc}button{min-height:24px}</style></head>
<body><div id="app"><div id="loading">WhatsApp laden…</div></div>
<script>
const DATA = ${JSON.stringify(data).replace(/</g, "\\u003c")};
const esc = ${esc.toString()};
const EMOJI = /(\\p{Extended_Pictographic})/u;
const rich = (s) => esc(s).split(EMOJI).map((part, i) => i % 2 ? '<img alt="' + part + '" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">' : part).join("");
const two = (n) => String(n).padStart(2, "0");
const clock = (t) => { const d = new Date(t); return two(d.getHours()) + ":" + two(d.getMinutes()); };
const day = (t) => { const d = new Date(t); return two(d.getDate()) + "-" + two(d.getMonth() + 1) + "-" + d.getFullYear(); };
const DAYS = ["zondag", "maandag", "dinsdag", "woensdag", "donderdag", "vrijdag", "zaterdag"];
const listTime = (t) => { const d = new Date(t), today = new Date(); const days = Math.round((new Date(today.toDateString()) - new Date(d.toDateString())) / 864e5);
  return days === 0 ? clock(t) : days === 1 ? "Gisteren" : days < 7 ? DAYS[d.getDay()] : day(t); };
let socket;
let current = null;
const app = document.getElementById("app");
const ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + DATA.socketPath);
ws.onopen = () => (socket = ws, shell());
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.sent) setTimeout(() => sent(m.sent), DATA.slow ?? 0); };

function shell() {
  // As live: the linked device's id, its number and device, kept for the next load.
  if (!DATA.me.unstored) localStorage.setItem("last-wid-md", JSON.stringify(DATA.me.phone.replace(/\\D/g, "") + ":12@c.us"));
  app.innerHTML = '<header><div data-testid="navbar-footer-section"><div><span><button type="button" aria-label="Media" data-navbar-item="true"><svg><title>ic-filter</title></svg></button></span>'
    + '<span><button type="button" aria-label="Jij" data-navbar-item="true"><img alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></button></span></div></div></header>'
    + '<div id="side"><div data-testid="chat-list-search-container"><input type="text" role="textbox" aria-label="Zoeken of een nieuwe chat starten" data-tab="3"></div>'
    + '<div id="pane-side"><div role="grid" aria-label="Chatlijst"></div></div></div><div id="drawer"></div><div id="main-holder"></div>';
  document.querySelector("#side input").addEventListener("input", (e) => list(e.target.value));
  document.querySelector("[data-testid=navbar-footer-section] span:last-child button").addEventListener("click", DATA.me.business ? businessProfile : meTab);
  list("");
}

function chatRow(c, i) {
  const last = c.messages[c.messages.length - 1];
  const sender = last.from && c.group ? '<div><div><span dir="auto">' + rich(last.from) + '</span></div></div><span>: </span>' : "";
  const mine = last.from === null ? '<div><span aria-hidden="true"><svg><title>wds-ic-read</title></svg></span></div>' : "";
  const media = last.media ? '<div data-testid="chat-msg-symbol"><span aria-hidden="true"><svg><title>ic-image</title></svg></span></div>' : "";
  const text = last.media === "image" ? "Foto" : last.media === "sticker" ? "Sticker" : last.text;
  return '<div role="row" data-testid="list-item-' + i + '"><div role="gridcell" tabindex="0"><div tabindex="-1" aria-selected="false"><div data-testid="cell-frame-container" data-chat="' + c.index + '">'
    + '<div role="gridcell" aria-colindex="2"><div data-testid="cell-frame-title"><div><span title="' + esc(c.name) + '" dir="auto">' + rich(c.name) + '</span></div></div>'
    + '<div data-testid="cell-frame-primary-detail"><span data-testid="chat-list-timestamp"><span>' + listTime(last.at) + '</span></span></div></div>'
    + '<div data-testid="cell-frame-secondary"><div><span title="' + esc(text) + '" data-testid="last-msg-status">' + sender + mine + media + '<span dir="auto">' + rich(text) + '</span></span></div>'
    + '<div role="gridcell" aria-colindex="1"><span>' + (c.muted ? '<div data-testid="mute-notifications-refreshed" aria-label="Gedempte chat"><span aria-hidden="true"><svg><title>ic-notifications-off</title></svg></span></div>' : "")
    + (c.pinned ? '<div aria-label="Angeheftet"><span aria-hidden="true"><svg viewBox="0 0 24 24" width="20" height="20"><title>ic-push-pin</title><path d="M16 5v7l1.7 1.7a1 1 0 0 1 .3.7"></path></svg></span></div>' : "")
    + (c.unread ? '<div aria-hidden="true"><span data-testid="icon-unread-count" aria-label="' + c.unread + ' ongelezen berichten"><span>' + c.unread + '</span></span></div>' : "")
    + '</span></div></div></div></div></div></div>';
}

function messageRow(c, m, i) {
  return '<div role="row" data-testid="list-item-' + i + '"><div role="gridcell" tabindex="0"><div tabindex="-1"><div data-testid="chatlist-message-' + m.id + '" data-chat="' + c.index + '">'
    + '<div role="gridcell" aria-colindex="2"><div data-testid="cell-frame-title"><span title="' + esc(c.name) + '" dir="auto">' + rich(c.name) + '</span></div>'
    + '<div data-testid="cell-frame-primary-detail"><span>' + listTime(m.at) + '</span></div></div>'
    + '<div data-testid="cell-frame-secondary"><div><span title="' + esc(m.text) + '" data-testid="last-msg-status">' + (m.from && c.group ? '<div><div><span dir="auto">' + rich(m.from) + '</span></div></div><span>: </span>' : "")
    + '<span dir="ltr">' + rich(m.text) + '</span></span></div></div></div></div></div></div>';
}

function list(query) {
  const grid = document.querySelector("#pane-side");
  const chats = DATA.chats.map((c, index) => ({ ...c, index }));
  if (!query) {
    const order = [...chats].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.messages.at(-1).at - a.messages.at(-1).at);
    grid.innerHTML = '<div role="grid" aria-label="Chatlijst" aria-rowcount="' + order.length + '">' + order.map(chatRow).join("") + "</div>";
  } else {
    setTimeout(() => {
      const q = query.toLowerCase();
      const named = chats.filter((c) => c.name.toLowerCase().includes(q));
      const found = chats.flatMap((c) => c.messages.filter((m) => m.text.toLowerCase().includes(q)).map((m) => [c, m])).sort((a, b) => b[1].at - a[1].at);
      if (!named.length && !found.length) {
        grid.innerHTML = '<span aria-live="polite">Geen chats, contacten of berichten gevonden</span><div data-testid="search-no-chats-or-contacts-container"><h2><span>Geen chats, contacten of berichten gevonden</span></h2></div>';
        return;
      }
      let i = 0;
      const head = (title) => '<div role="row" data-testid="list-item-' + i++ + '"><div><div><div><h2><span>' + title + '</span></h2></div></div></div></div>';
      grid.innerHTML = '<div role="grid" aria-label="Zoekresultaten." aria-rowcount="0">'
        + (named.length ? head("Chats") + named.map((c) => chatRow(c, i++)).join("") : "")
        + (found.length ? head("Berichten") + found.map(([c, m]) => messageRow(c, m, i++)).join("") : "") + "</div>";
    }, 150);
  }
}

document.addEventListener("click", (e) => {
  const cell = e.target.closest && e.target.closest("[data-chat]");
  if (cell && cell.closest("#pane-side")) open(DATA.chats[Number(cell.dataset.chat)]);
});

function bubble(c, m) {
  const me = m.from === null;
  const author = !me && c.group ? '<div role=""><span data-testid="author" role="button">' + rich(m.from) + '</span></div>' : "";
  const pre = '[' + clock(m.at) + ', ' + day(m.at) + '] ' + (me ? DATA.me.name : m.from) + ': ';
  const quote = m.quote ? '<div data-testid="quoted-message"><div role="button" aria-label="Geciteerd bericht"><div role="button"><span data-testid="selectable-text">' + rich(m.quote) + '</span></div></div></div>' : "";
  const status = me ? '<div><span aria-hidden="false" aria-label=" Gelezen "><svg><title>wds-ic-read</title></svg></span></div>' : "";
  const meta = '<div><div data-testid="msg-meta"><span dir="auto"><span>' + clock(m.at) + '</span></span>' + status + '</div></div>';
  let body;
  if (m.media === "image") body = '<div data-testid="image-thumb"><img alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></div>';
  else if (m.media === "sticker") body = '<div data-testid="sticker_like_msg_author_wrapper">' + author + '</div><div><span data-testid="sticker-container"><button type="button"><img alt="Sticker met een duim"></button></span></div>';
  else body = author + '<div data-pre-plain-text="' + esc(pre) + '"><div>' + quote + '<span data-testid="selectable-text"><span>' + rich(m.text) + '</span></span><span><span aria-hidden="true"><span>' + clock(m.at) + '</span></span></span></div></div>';
  return '<div><div><div role="row"><div data-id="' + m.id + '" data-testid="conv-msg-' + m.id + '"><div data-virtualized="false"><div data-testid="msg-container">'
    + '<span data-testid="tail-' + (me ? "out" : "in") + '" data-icon="tail-' + (me ? "out" : "in") + '"></span>' + body + meta + '</div></div></div></div></div></div>';
}

function open(c) {
  current = c;
  document.getElementById("main-holder").innerHTML = '<div id="main"><header data-testid="conversation-header"><div data-testid="conversation-info-header"><span data-testid="conversation-info-header-chat-title" dir="auto">' + rich(c.name) + '</span></div></header>'
    + '<div data-testid="conversation-panel-messages"><div class="list"><div>' + day(Date.now()) + '</div>' + c.messages.map((m) => bubble(c, m)).join("") + '<div></div></div></div>'
    + '<footer><div contenteditable="true" data-testid="conversation-compose-box-input" role="textbox" data-lexical-editor="true"><p><br></p></div><div class="actions"></div></footer></div>';
  const box = document.querySelector("#main footer [contenteditable]");
  box.addEventListener("input", () => { const text = box.innerText.trim(); box.innerHTML = text ? '<p dir="ltr"><span data-lexical-text="true">' + esc(text) + '</span></p>' : '<p><br></p>'; buttons(); });
  buttons();
}

function buttons() {
  const box = document.querySelector("#main footer [contenteditable]");
  const full = !!box.querySelector("[data-lexical-text]");
  const holder = document.querySelector("#main footer .actions");
  // As live: with text in the box a button to plan the message comes first, with the same data-tab as Send.
  holder.innerHTML = full ? '<div><span><button type="button" data-tab="11" aria-label="Chatbericht plannen" class="plan"><svg><title>ic-schedule</title><path d="M13 11.6V8c0-.28-.1-.52-.3-.71"></path></svg></button></span></div>'
      + '<div><div><span><div><button type="button" data-tab="11" aria-label="Verzenden" class="send"><svg><title>ic-send-filled</title><path d="M4.4 19.43a.99.99 0 0 1-.95.1"></path></svg></button></div></span></div></div>'
    : '<div><div><span><div><button type="button" data-tab="11" aria-label="Spraakbericht" class="send"><svg><title>ic-mic</title><path d="M12 14c1.66 0 3-1.34 3-3V5"></path></svg></button></div></span></div></div>';
  holder.querySelector(".plan")?.addEventListener("click", () => socket.send(JSON.stringify({ plan: true })));
  holder.querySelector(".send").addEventListener("click", () => {
    if (!full) return;
    socket.send(JSON.stringify({ chat: current.name, text: box.innerText.trim() }));
    box.innerHTML = '<p><br></p>';
    buttons();
  });
}

function sent({ id, text }) {
  const m = { id, from: null, text, at: Date.now() };
  current.messages.push(m);
  document.querySelector("#main .list > div:last-child").insertAdjacentHTML("beforebegin", bubble(current, m));
  const box = document.querySelector("#main footer [contenteditable]");
  box.innerHTML = '<p><br></p>';
  buttons();
}

function businessProfile() {
  document.getElementById("drawer").innerHTML = '<div data-testid="drawer-left"><div data-testid="business-profile"><span>' + esc(DATA.me.name) + '</span></div></div>';
}

function meTab() {
  document.getElementById("drawer").innerHTML = '<div data-testid="me-tab-drawer"><button type="button" data-testid="li-profile" role="option"><div data-testid="cell-frame-container"><span>Profiel</span><span>Naam, profielfoto, info</span></div></button></div>';
  document.querySelector("[data-testid=li-profile]").addEventListener("click", () => {
    document.getElementById("drawer").innerHTML = '<div data-testid="drawer-left"><div data-testid="profile-drawer"><div data-testid="pushname-section"><span>' + esc(DATA.me.name) + '</span></div>'
      + '<div data-testid="container"><div><div><span aria-hidden="true"><svg><title>ic-call</title></svg></span></div><div><div><span>' + esc(DATA.me.phone) + '</span></div></div></div></div></div></div>';
  });
}
</script></body></html>`;
}

const SIGNED_OUT = `<!doctype html><html lang="nl"><head><meta charset="utf-8"><title>WhatsApp</title></head><body>
<div data-testid="link-device-qr-code"><canvas aria-label="Scan this QR code to link a device" role="img" width="10" height="10"></canvas></div></body></html>`;

export interface WaSite {
  origin: string;
  state: WaState;
  reset(): void;
  close(): Promise<void>;
}

export async function startWhatsApp(options: { host?: string } = {}): Promise<WaSite> {
  let state = seedWhatsApp();
  const signedIn = (req: http.IncomingMessage) => /(?:^|;\s*)wasid=([^;]+)/.exec(req.headers.cookie ?? "")?.[1] === encodeURIComponent(state.me.phone);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method !== "GET" || url.pathname !== "/") return void (res.writeHead(404), res.end());
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(signedIn(req) ? page(state) : SIGNED_OUT);
  });
  const sockets = new Set<Duplex>();
  server.on("upgrade", (req: http.IncomingMessage, socket: Duplex) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    state.opened.push(path);
    if (!signedIn(req) || (path !== "/ws/chat" && path !== state.socketPath)) return void socket.destroy();
    sockets.add(socket);
    state.open++;
    const here = state;
    accept(req, socket, (text, send) => {
      const asked = JSON.parse(text) as { chat: string; text: string; plan?: true };
      if (asked.plan) return void here.planned++;
      const { chat, text: body } = asked;
      here.writes.push({ chat, text: body });
      const id = `3EB0${String(here.writes.length).padStart(16, "0")}`;
      if (here.lost) return;
      here.chats.find((c) => c.name === chat)?.messages.push({ id, from: null, text: body, ago: 0 });
      send(JSON.stringify({ sent: { id, text: body } }));
    }, () => (sockets.delete(socket), here.open--));
  });
  await new Promise<void>((resolve) => server.listen(0, options.host ?? "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    origin: `http://${options.host ?? "127.0.0.1"}:${port}`,
    get state() {
      return state;
    },
    reset: () => void (state = seedWhatsApp()),
    close: () => new Promise((r) => (sockets.forEach((s) => s.destroy()), server.closeAllConnections(), server.close(() => r()))),
  };
}
