import http from "node:http";
import type { Duplex } from "node:stream";
import { accept } from "../websocket.ts";

export interface TgMessage {
  mid: number;
  from: string | null;
  text: string;
  ago: number;
  media?: "photo";
  album?: number[];
  reply?: number;
  reactions?: string;
  service?: boolean;
}

export interface TgChat {
  id: string;
  title: string;
  kind: "saved" | "user" | "group" | "channel";
  about: string;
  muted?: boolean;
  unread?: number;
  readOnly?: boolean;
  messages: TgMessage[];
}

export interface TgState {
  me: { id: string; name: string };
  people: Record<string, string>;
  chats: TgChat[];
  writes: Array<{ chat: string; text: string }>;
  deletes: Array<{ chat: string; mid: number }>;
  lost?: boolean;
  slow?: number;
  open: number;
  opened: string[];
}

export const TG = { me: "5102938475", tomas: "6203948571", allotment: "-4012345678", library: "-1987654321" };

export function seedTelegram(): TgState {
  return {
    me: { id: TG.me, name: "Elin Brandt" },
    people: { [TG.tomas]: "Tomas Reyes", "7012345678": "Joanna Pike", "7023456789": "Ravi Menon" },
    chats: [
      { id: TG.me, title: "Saved Messages", kind: "saved", about: "", messages: [
        { mid: 812, from: null, text: "Gate code for the allotment shed 4471", ago: 3 * 24 * 60 },
        { mid: 814, from: null, text: "The plot in May", ago: 2 * 24 * 60, media: "photo", album: [813, 814] },
        { mid: 815, from: null, text: "Seed potatoes and twine", ago: 26 * 60 },
      ] },
      { id: TG.tomas, title: "Tomas Reyes", kind: "user", about: "last seen recently", messages: [
        { mid: 2041, from: TG.tomas, text: "Are we still on for the market on Saturday?", ago: 95 },
        { mid: 2042, from: null, text: "Yes, ten o'clock at the fountain.", ago: 90 },
        { mid: 2043, from: TG.tomas, text: "Great, I'll bring the big bags", ago: 85, reactions: "👍 1" },
      ] },
      { id: TG.allotment, title: "Allotment Neighbours", kind: "group", about: "14 members", unread: 3, messages: [
        { mid: 3098, from: "7012345678", text: "The water tap by plot 12 is fixed.", ago: 300 },
        { mid: 3099, from: "7023456789", text: "Ravi Menon joined the group", ago: 200, service: true },
        { mid: 3100, from: "7023456789", text: "First pumpkins of the year", ago: 60, media: "photo" },
        { mid: 3101, from: "7012345678", text: "Lovely! Save me a slice of pie", ago: 30, reply: 3100 },
      ] },
      { id: TG.library, title: "Riverside Library News", kind: "channel", about: "1 204 subscribers", muted: true, unread: 12, readOnly: true, messages: [
        { mid: 154, from: TG.library, text: "The reading room is closed on Monday for repairs.", ago: 2 * 24 * 60 },
      ] },
    ],
    writes: [],
    deletes: [],
    open: 0,
    opened: [],
  };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const SCRIPT = `
const esc = ${esc.toString()};
const two = (n) => String(n).padStart(2, "0");
const clock = (t) => { const d = new Date(t); return two(d.getHours()) + ":" + two(d.getMinutes()); };
const full = (t) => new Date(t).toLocaleString("en-GB", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const listTime = (t) => { const d = new Date(t), days = Math.round((new Date(new Date().toDateString()) - new Date(d.toDateString())) / 864e5);
  return days === 0 ? clock(t) : days < 7 ? DAYS[d.getDay()] : d.toLocaleDateString("en-US", { month: "short", day: "numeric" }); };
const dayTitle = (t) => new Date(t).toDateString() === new Date().toDateString() ? "Today" : new Date(t).toLocaleDateString("en-US", { month: "long", day: "numeric" });
let me, dialogs = [], current = null, messages = [], searchTimer;
const socket = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/apiws");
socket.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.auth === false) return signIn();
  if (m.me) (me = m.me, dialogs = m.dialogs, shell(), route());
  if (m.history && m.history.peer === location.hash.slice(1)) chat(m.history);
  if (m.found) found(m.found);
  if (m.sent) sent(m.sent);
  if (m.deleted) deleted(m.deleted);
};

function signIn() {
  document.getElementById("auth-holder").innerHTML = '<div id="auth-pages" class="auth-pages"><div class="scrollable scrollable-y"><div class="tabs-container auth-pages__container"><div class="tabs-tab page-signQR active"><div class="container center-align"><div class="auth-image"><canvas width="10" height="10"></canvas></div><h4 class="text-center">Log in to Telegram by QR Code</h4></div></div></div></div></div>';
}

function chatRow(d, mid) {
  const last = d.last;
  const sender = d.kind === "group" && last.from ? '<span class="peer-title" dir="auto">' + esc(last.fromName.split(" ")[0]) + "</span>: " : "";
  return '<a class="row no-wrap row-with-padding row-clickable hover-effect rp chatlist-chat chatlist-chat-bigger row-big" href="#' + d.id + '" data-peer-id="' + d.id + '"' + (mid ? ' data-mid="' + mid + '"' : "") + ">"
    + '<div class="row-media row-media-bigger"><div class="avatar avatar-like avatar-54" data-peer-id="' + d.id + '"></div></div>'
    + '<div class="row-row row-title-row dialog-title"><div class="row-title no-wrap user-title" dir="auto"><span class="peer-title with-icons" dir="auto" data-peer-id="' + d.id + '"><span class="peer-title-inner" dir="auto">' + esc(d.title) + "</span>"
    + (d.muted ? '<span class="tgico dialog-muted-icon"></span>' : "") + "</span></div>"
    + '<div class="row-title row-title-right row-title-right-secondary dialog-title-details"><span class="message-status sending-status"></span><span class="message-time"><span class="i18n" dir="auto">' + listTime(last.at) + "</span></span></div></div>"
    + '<div class="row-row row-subtitle-row dialog-subtitle"><div class="row-subtitle no-wrap" dir="auto">' + sender + esc(last.text) + "</div>"
    + '<div class="dialog-subtitle-badge badge badge-22 dialog-subtitle-badge-unread' + (d.unread ? " is-visible" : "") + (d.muted ? " is-muted" : "") + '">' + (d.unread || "") + "</div></div></a>";
}

function shell() {
  document.getElementById("page-chats").innerHTML = '<div id="column-left" class="tabs-tab sidebar sidebar-left main-column"><div class="sidebar-slider tabs-container"><div class="tabs-tab sidebar-slider-item item-main active">'
    + '<div class="sidebar-header main-search-sidebar-header"><div class="sidebar-header__btn-container"><button class="btn-icon btn-menu-toggle rp sidebar-tools-button is-visible"><span class="tgico button-icon"></span></button></div>'
    + '<div class="input-search"><input type="text" class="input-field-input input-search-input" placeholder="Search" dir="auto" autocomplete="off"><span class="tgico input-search-icon"></span></div></div>'
    + '<div class="sidebar-content"><div class="transition-item active" id="chatlist-container"><div class="tabs-container" id="folders-container"><div class="tabs-tab chatlist-parts active"><div class="chatlist-top"><div class="scrollable scrollable-y"><ul class="chatlist" data-autonomous="0">'
    + [...dialogs].sort((a, b) => b.last.at - a.last.at).map((d) => chatRow(d)).join("") + "</ul></div></div></div></div></div><div id=\\"search-holder\\"></div></div></div></div></div>"
    + '<div id="column-center" class="main-column"><div class="chats-container tabs-container"></div></div>';
  document.getElementById("page-chats").style.display = "";
  document.querySelector(".sidebar-tools-button").addEventListener("click", menu);
  document.querySelector(".input-search input").addEventListener("input", (e) => {
    clearTimeout(searchTimer);
    const q = e.target.value.trim();
    if (!q) return void (document.getElementById("search-holder").innerHTML = "");
    searchTimer = setTimeout(() => socket.send(JSON.stringify({ search: q })), 300);
  });
}

function menu() {
  const holder = document.querySelector(".sidebar-header__btn-container");
  if (holder.querySelector(".btn-menu")) return;
  holder.insertAdjacentHTML("beforeend", '<div class="btn-menu bottom-right active was-open">'
    + '<div class="btn-menu-item rp-overflow"><div class="btn-menu-item-avatar active"><div class="avatar avatar-like avatar-24" data-peer-id="' + me.id + '"></div></div><span class="btn-menu-item-text">' + esc(me.name) + "</span></div>"
    + '<div class="btn-menu-item rp-overflow"><span class="tgico btn-menu-item-icon"></span><span class="btn-menu-item-text">Add Account</span></div><hr>'
    + ["Saved Messages", "My Stories", "Contacts", "Settings", "More"].map((t) => '<div class="btn-menu-item rp-overflow"><span class="tgico btn-menu-item-icon"></span><span class="btn-menu-item-text">' + t + "</span></div>").join("") + "</div>");
}

function found({ q, chats, hits }) {
  if (document.querySelector(".input-search input").value.trim() !== q) return;
  const holder = document.getElementById("search-holder");
  if (!chats.length && !hits.length) return void (holder.innerHTML = '<div id="search-container" class="transition-item active"><div class="_NoResults_1x9qe"><div class="_Title_1x9qe">No results</div><div>There were no results for "' + esc(q) + '".<br>Try a new search.</div></div></div>');
  const group = (cls, title, rows) => '<div class="search-group ' + cls + (rows.length ? "" : " hide") + '"><div class="search-group__name">' + title + '</div><ul class="chatlist">' + rows.join("") + "</ul></div>";
  holder.innerHTML = '<div id="search-container" class="transition-item active"><div class="search-super"><div class="search-super-tab-container">'
    + group("search-group-contacts", "Chats", chats.map((d) => '<a class="row no-wrap row-with-padding row-clickable hover-effect rp chatlist-chat" href="#' + d.id + '" data-peer-id="' + d.id + '"><div class="row-media"><div class="avatar" data-peer-id="' + d.id + '"></div></div>'
      + '<div class="row-row row-title-row"><div class="row-title"><span class="peer-title" dir="auto" data-peer-id="' + d.id + '">' + esc(d.title) + "</span></div></div>"
      + '<div class="row-row row-subtitle-row"><div class="row-subtitle no-wrap" dir="auto">' + esc(d.about) + "</div></div></a>"))
    + group("search-group-messages", "Messages", hits.map((h) => chatRow({ ...h.dialog, unread: 0, muted: false, last: h.message }, h.message.mid)))
    + "</div></div></div>";
}

function route() {
  const peer = location.hash.slice(1);
  const center = document.querySelector("#column-center .chats-container");
  if (!peer || !dialogs.some((d) => d.id === peer)) return void (center.innerHTML = "", (current = null));
  current = dialogs.find((d) => d.id === peer);
  messages = [];
  center.innerHTML = '<div class="chat tabs-tab active" data-type="chat"><div class="sidebar-header topbar"><div class="chat-info-container"><div class="chat-info"><div class="person"><div class="avatar" data-peer-id="' + peer + '"></div>'
    + '<div class="content"><div class="top"><div class="user-title"><span class="peer-title" dir="auto" data-peer-id="' + peer + '">' + esc(current.title) + "</span></div></div>"
    + '<div class="bottom"><div class="info">' + esc(current.about) + "</div></div></div></div></div></div></div>"
    + '<div class="bubbles has-groups has-sticky-dates"><div class="scrollable scrollable-y"><div class="bubbles-inner has-rights"></div></div></div>'
    + '<div class="chat-input"><div class="chat-input-container">' + (current.readOnly ? '<div class="chat-input-control"><button class="btn-primary btn-transparent chat-input-control-button">Mute</button></div>'
      : '<div class="rows-wrapper-wrapper"><div class="rows-wrapper chat-input-wrapper"><div class="new-message-wrapper"><div class="input-message-container"><div class="input-message-input is-empty scrollable scrollable-y no-scrollbar" contenteditable="true" dir="auto" data-placeholder="Message" data-peer-id="' + peer + '"></div></div></div></div></div>'
      + '<div class="btn-send-container"><button class="btn-icon rp btn-circle btn-send animated-button-icon record"><span class="tgico animated-button-icon-icon btn-send-icon-send"></span></button></div>') + "</div></div></div>";
  socket.send(JSON.stringify({ history: peer }));
  const box = center.querySelector(".input-message-input");
  if (!box) return;
  const button = center.querySelector(".btn-send");
  box.addEventListener("input", () => { const empty = !box.innerText.trim(); box.classList.toggle("is-empty", empty); button.classList.toggle("record", empty); button.classList.toggle("send", !empty); });
  button.addEventListener("click", () => {
    const text = box.innerText.trim();
    if (!text) return;
    const top = Math.max(0, ...messages.map((m) => Math.floor(m.mid)));
    const temp = String(top) + ".0001";
    messages.push({ mid: temp, from: null, text, at: Date.now(), sending: true });
    draw();
    box.innerHTML = "";
    box.dispatchEvent(new Event("input"));
    socket.send(JSON.stringify({ send: { peer: current.id, text, temp, randomId: String(Date.now()) } }));
  });
}

/** A right-click on a bubble opens its context menu, as Telegram Web K's does; Delete on it asks first in a popup. */
function contextMenu(e) {
  const b = e.target.closest(".bubble[data-mid]:not(.service)");
  if (!b) return;
  e.preventDefault();
  closeMenus();
  const mid = b.dataset.mid;
  document.body.insertAdjacentHTML("beforeend", '<div id="bubble-contextmenu" class="btn-menu contextmenu active was-open" style="position:fixed;top:' + e.clientY + "px;left:" + e.clientX + 'px">'
    + ["Reply", "Copy Text", "Pin", "Forward", "Select"].map((t) => '<div class="btn-menu-item rp-overflow"><span class="tgico btn-menu-item-icon"></span><span class="btn-menu-item-text">' + t + "</span></div>").join("")
    + '<div class="btn-menu-item rp-overflow danger"><span class="tgico btn-menu-item-icon"></span><span class="btn-menu-item-text">Delete</span></div></div>');
  document.querySelector("#bubble-contextmenu .danger").addEventListener("click", () => (closeMenus(), askDelete(mid)));
}

function closeMenus() {
  document.querySelectorAll("#bubble-contextmenu").forEach((m) => m.remove());
}

function askDelete(mid) {
  const other = current.kind === "user" ? '<div class="row popup-peer-checkbox-row"><div class="row-title">Also delete for ' + esc(current.title) + '</div><label class="checkbox-field"><input type="checkbox" class="checkbox-field-input"></label></div>' : "";
  document.body.insertAdjacentHTML("beforeend", '<div class="popup popup-peer popup-delete-chat active"><div class="popup-container z-depth-1"><div class="popup-header"><div class="popup-title">Delete message</div></div>'
    + '<p class="popup-description">Are you sure you want to delete this message?</p>' + other
    + '<div class="popup-buttons"><button class="popup-button btn danger rp">Delete</button><button class="popup-button btn primary rp">Cancel</button></div></div></div>');
  const popup = document.querySelector(".popup-delete-chat");
  popup.querySelector(".primary").addEventListener("click", () => popup.remove());
  popup.querySelector(".danger").addEventListener("click", () => {
    popup.remove();
    socket.send(JSON.stringify({ delete: { peer: current.id, mid: Number(mid) } }));
  });
}

function deleted({ peer, mid }) {
  if (!current || current.id !== peer) return;
  messages = messages.filter((m) => Number(m.mid) !== mid);
  draw();
}

function bubble(m, first) {
  if (m.service) return '<div class="bubble service" data-mid="' + m.mid + '"><div class="bubble-content"><div class="service-msg">' + esc(m.text) + "</div></div></div>";
  const out = m.from === null;
  const name = !out && first && current.kind === "group" ? '<div class="name floating-part" data-peer-id="' + m.from + '"><span class="peer-title" dir="auto" data-peer-id="' + m.from + '">' + esc(m.fromName) + "</span></div>" : "";
  const replied = m.reply && messages.find((r) => r.mid === m.reply);
  const reply = replied ? '<div class="reply quote-like"><div class="reply-content"><div class="reply-title"><span class="peer-title" dir="auto">' + esc(replied.fromName || me.name) + '</span></div><div class="reply-subtitle">' + esc(replied.text) + "</div></div></div>" : "";
  const photo = '<img class="media-photo" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="">';
  const media = m.album ? '<div class="attachment media-container album-container">' + m.album.map((mid) => '<div class="grouped-item album-item" data-mid="' + mid + '">' + photo + "</div>").join("") + "</div>"
    : m.media === "photo" ? '<div class="attachment media-container">' + photo + "</div>" : "";
  const reactions = m.reactions ? '<reactions-element class="reactions"><reaction-element class="reaction">' + esc(m.reactions) + "</reaction-element></reactions-element>" : "";
  const time = '<span class="time tgico"><span class="time-inner" title="' + esc(full(m.at)) + '"><span class="i18n">' + clock(m.at) + "</span>" + (out ? '<span class="tgico time-sending-status"></span>' : "") + "</span></span>";
  return '<div class="bubble ' + (out ? "is-out" : "is-in") + (m.sending ? " is-sending" : out ? " is-sent is-read" : "") + (name ? "" : " hide-name") + ' can-have-tail" data-mid="' + m.mid + '" data-peer-id="' + current.id + '" data-timestamp="' + Math.floor(m.at / 1000) + '">'
    + '<div class="bubble-content-wrapper"><div class="bubble-content">' + name + media + '<div class="message spoilers-container" dir="auto">' + reply + esc(m.text) + reactions + time + "</div></div></div></div>";
}

/** The bubbles in sections by day, and within a day in groups by sender, as Telegram Web K groups them. */
function draw() {
  const inner = document.querySelector(".bubbles-inner");
  if (!messages.length) return void (inner.innerHTML = '<div class="empty-bubble-placeholder empty-bubble-placeholder-default"><div class="empty-bubble-placeholder-title">No messages here yet...</div></div>');
  const days = [];
  for (const m of messages) {
    const title = dayTitle(m.at);
    if (days.at(-1)?.title !== title) days.push({ title, groups: [] });
    const groups = days.at(-1).groups;
    const key = m.service ? "service" + m.mid : String(m.from);
    if (groups.at(-1)?.key !== key) groups.push({ key, messages: [] });
    groups.at(-1).messages.push(m);
  }
  inner.innerHTML = days.map((d) => '<section class="bubbles-date-group"><div class="bubble service is-date is-sticky"><div class="bubble-content"><div class="service-msg">' + d.title + "</div></div></div>"
    + d.groups.map((g) => '<div class="bubbles-group">' + g.messages.map((m, i) => bubble(m, i === 0)).join("") + "</div>").join("") + "</section>").join("");
}

function chat({ messages: list }) {
  messages = list;
  draw();
}

function sent({ peer, temp, mid }) {
  if (!current || current.id !== peer) return;
  const m = messages.find((x) => x.mid === temp);
  if (!m) return;
  m.mid = mid;
  m.sending = false;
  draw();
}

addEventListener("hashchange", () => me && route());
addEventListener("contextmenu", contextMenu);
addEventListener("click", (e) => { if (!e.target.closest("#bubble-contextmenu")) closeMenus(); });
`;

function page(): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Telegram Web</title>
<style>body{margin:0;font:14px sans-serif}#page-chats{display:flex;height:100vh}#column-left{width:400px;display:flex;flex-direction:column}
#chatlist-container,#folders-container,.chatlist-parts,.chatlist-top{height:calc(100vh - 60px)}.chatlist-top .scrollable-y{height:100%;overflow-y:auto}
.chatlist-chat{display:block;height:72px}#column-center{flex:1}.bubbles .scrollable-y{height:calc(100vh - 140px);overflow-y:auto}
.input-message-input{min-height:24px;min-width:200px;border:1px solid #ccc}.btn-send{min-width:32px;min-height:32px}.btn-menu{position:absolute;top:50px;left:10px;background:#fff}</style></head>
<body><div id="auth-holder"></div><div id="page-chats" class="page-chats" style="display: none;"></div><script>${SCRIPT}</script></body></html>`;
}

export interface TelegramSite {
  origin: string;
  state: TgState;
  reset(): void;
  close(): Promise<void>;
}

export async function startTelegram(options: { host?: string } = {}): Promise<TelegramSite> {
  let state = seedTelegram();
  const signedIn = (req: http.IncomingMessage) => /(?:^|;\s*)tgsid=([^;]+)/.exec(req.headers.cookie ?? "")?.[1] === state.me.id;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method !== "GET") return void (res.writeHead(405), res.end());
    if (url.pathname === "/") return void (res.writeHead(302, { location: "/k/" }), res.end());
    if (url.pathname !== "/k/") return void (res.writeHead(404), res.end());
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(page());
  });
  const sockets = new Set<Duplex>();
  server.on("upgrade", (req: http.IncomingMessage, socket: Duplex) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    state.opened.push(path);
    if (path !== "/apiws") return void socket.destroy();
    sockets.add(socket);
    state.open++;
    const s = state;
    const now = Date.now();
    const at = (m: TgMessage) => ({ ...m, at: now - m.ago * 60_000, fromName: m.from === null ? null : s.people[m.from] ?? s.chats.find((c) => c.id === m.from)?.title ?? "" });
    const dialog = (c: TgChat) => ({ id: c.id, title: c.title, kind: c.kind, about: c.about, muted: !!c.muted, unread: c.unread ?? 0, readOnly: !!c.readOnly,
      last: c.messages.length ? at(c.messages.at(-1)!) : { mid: 0, from: null, text: "", ago: 0, at: now, fromName: null } });
    const send = accept(req, socket, (text, reply) => {
      const asked = JSON.parse(text) as { history?: string; search?: string; send?: { peer: string; text: string; temp: string }; delete?: { peer: string; mid: number } };
      if (asked.history) {
        const c = s.chats.find((x) => x.id === asked.history);
        return reply(JSON.stringify({ history: { peer: asked.history, messages: (c?.messages ?? []).map(at) } }));
      }
      if (asked.search) {
        const q = asked.search.toLowerCase();
        const chats = s.chats.filter((c) => c.title.toLowerCase().includes(q)).map(dialog);
        const hits = s.chats.flatMap((c) => c.messages.filter((m) => !m.service && m.text.toLowerCase().includes(q)).map((m) => ({ dialog: dialog(c), message: at(m) })))
          .sort((a, b) => b.message.at - a.message.at);
        return reply(JSON.stringify({ found: { q: asked.search, chats, hits } }));
      }
      if (asked.delete) {
        const { peer, mid } = asked.delete;
        s.deletes.push({ chat: peer, mid });
        const c = s.chats.find((x) => x.id === peer);
        if (!c) return;
        c.messages = c.messages.filter((m) => m.mid !== mid);
        return reply(JSON.stringify({ deleted: { peer, mid } }));
      }
      if (asked.send) {
        const { peer, text: body, temp } = asked.send;
        s.writes.push({ chat: peer, text: body });
        const c = s.chats.find((x) => x.id === peer);
        if (s.lost || !c) return;
        const mid = Math.max(0, ...c.messages.map((m) => m.mid)) + 1;
        c.messages.push({ mid, from: null, text: body, ago: 0 });
        setTimeout(() => reply(JSON.stringify({ sent: { peer, temp, mid: String(mid) } })), s.slow ?? 0);
      }
    }, () => (sockets.delete(socket), s.open--));
    send(JSON.stringify(signedIn(req) ? { me: s.me, dialogs: s.chats.map(dialog) } : { auth: false }));
  });
  await new Promise<void>((resolve) => server.listen(0, options.host ?? "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    origin: `http://${options.host ?? "127.0.0.1"}:${port}`,
    get state() {
      return state;
    },
    reset: () => void (state = seedTelegram()),
    close: () => new Promise((r) => (sockets.forEach((s) => s.destroy()), server.closeAllConnections(), server.close(() => r()))),
  };
}
