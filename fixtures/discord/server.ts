import http from "node:http";
import type { Duplex } from "node:stream";
import { accept } from "../websocket.ts";

export interface DcMessage {
  id: string;
  author: string;
  text: string;
  ago: number;
  edited?: boolean;
  image?: boolean;
  reply?: string;
}

export interface DcChannel {
  id: string;
  name: string;
  type: "text" | "voice" | "category";
  unread?: boolean;
  messages: DcMessage[];
}

export interface DcState {
  me: { id: string; username: string; name: string };
  people: Record<string, { username: string; name: string }>;
  guilds: Array<{ id: string; name: string; unread?: boolean; folder?: string; channels: DcChannel[] }>;
  dms: Array<DcChannel & { with: string[] }>;
  writes: Array<{ channel: string; text: string }>;
  deletes: string[];
  keepsDeleted?: boolean;
  typing: number;
  slowmode: string[];
  refuses?: boolean;
  open: number;
}

export const DC = {
  me: "1101234567890123456",
  owls: "1187654321098765432", general: "1187654321098765501", screenshots: "1187654321098765502", lounge: "1187654321098765511",
  books: "1198765432109876543", welcome: "1198765432109876601", picks: "1198765432109876602",
  pixel: "1176543210987654321", showcase: "1176543210987654701",
  tomas: "1209876543210987654", hike: "1210987654321098765",
};

export function seedDiscord(): DcState {
  const kofi = "1112223334445556667", lena = "1112223334445556668", tomas = "1112223334445556669", ade = "1112223334445556670";
  return {
    me: { id: DC.me, username: "mira.codes", name: "Mira" },
    people: { [kofi]: { username: "kofi_plays", name: "Kofi" }, [lena]: { username: "lena.k", name: "Lena" }, [tomas]: { username: "tomas.reyes", name: "Tomas Reyes" }, [ade]: { username: "ade_walks", name: "Ade" } },
    guilds: [
      { id: DC.owls, name: "Night Owl Gamers", unread: true, channels: [
        { id: "1187654321098765500", name: "Text Channels", type: "category", messages: [] },
        { id: DC.general, name: "general", type: "text", unread: true, messages: [
          { id: "1301000000000000001", author: kofi, text: "Raid tonight at nine?", ago: 50 },
          { id: "1301000000000000002", author: lena, text: "I'm in, bringing snacks", ago: 40, edited: true },
          { id: "1301000000000000003", author: lena, text: "Starting from the north gate", ago: 39 },
          { id: "1301000000000000004", author: DC.me, text: "Count me in", ago: 20, reply: "1301000000000000001" },
          { id: "1301000000000000005", author: kofi, text: "", ago: 10, image: true },
        ] },
        { id: DC.screenshots, name: "screenshots", type: "text", messages: [{ id: "1301000000000000101", author: kofi, text: "Sunset over the castle", ago: 3000, image: true }] },
        { id: "1187654321098765510", name: "Voice Channels", type: "category", messages: [] },
        { id: DC.lounge, name: "Lounge", type: "voice", messages: [] },
      ] },
      { id: DC.books, name: "Riverside Book Club", channels: [
        { id: DC.welcome, name: "welcome", type: "text", messages: [{ id: "1302000000000000001", author: ade, text: "Welcome! This month we read a mystery.", ago: 7 * 24 * 60 }] },
        { id: DC.picks, name: "book-picks", type: "text", messages: [] },
      ] },
      { id: DC.pixel, name: "Pixel Workshop", folder: "Making things", channels: [
        { id: DC.showcase, name: "showcase", type: "text", messages: [{ id: "1303000000000000001", author: ade, text: "My first sprite sheet", ago: 600, image: true }] },
      ] },
    ],
    dms: [
      { id: DC.tomas, name: "Tomas Reyes", type: "text", with: [tomas], messages: [
        { id: "1304000000000000001", author: tomas, text: "Did you get the tickets?", ago: 15 },
        { id: "1304000000000000002", author: DC.me, text: "Yes, two for Friday", ago: 12 },
      ] },
      { id: DC.hike, name: "Weekend Hike", type: "text", with: [lena, ade], messages: [{ id: "1305000000000000001", author: ade, text: "Rain jackets, everyone", ago: 2 * 24 * 60 }] },
    ],
    writes: [],
    deletes: [],
    typing: 0,
    slowmode: [],
    open: 0,
  };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const SCRIPT = `
const esc = ${esc.toString()};
const PIXEL = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";
const two = (n) => String(n).padStart(2, "0");
const clock = (t) => { const d = new Date(t); return two(d.getHours()) + ":" + two(d.getMinutes()); };
const label = (t) => { const d = new Date(t), days = Math.round((new Date(new Date().toDateString()) - new Date(d.toDateString())) / 864e5);
  return days === 0 ? "Today at " + clock(t) : days === 1 ? "Yesterday at " + clock(t) : two(d.getMonth() + 1) + "/" + two(d.getDate()) + "/" + d.getFullYear() + " " + clock(t); };
const [, , serverId, channelId] = location.pathname.split("/").map(decodeURIComponent);
let ready, messages = [], lastTyping = 0, current;
const gateway = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/?encoding=json&v=9");
gateway.onmessage = (e) => { const m = JSON.parse(e.data); if (m.t === "READY") (ready = m.d, draw()); };
void fetch("/api/v9/users/@me", { headers: { authorization: "test-token" } }).then((r) => r.json()).catch(() => {});

function guildItem(g) {
  const pill = '<div class="pill__6a2b1 wrapper__cc5dd" aria-hidden="true">' + (g.unread ? '<span class="item__cc5dd" style="opacity: 1; height: 8px; transform: none;"></span>' : "") + "</div>";
  return '<div class="listItem__650eb">' + pill + '<div data-dnd-name="' + esc(g.name) + '" class="blobContainer__1d5b4"><div class="wrapper__6e9f8"><svg width="48" height="48" viewBox="0 0 48 48" class="svg__6e9f8" overflow="visible"><foreignObject x="0" y="0" width="48" height="48">'
    + '<div class="wrapper__6e9f8 acronym__6e9f8" role="treeitem" data-list-item-id="guildsnav___' + g.id + '" tabindex="-1" aria-label="' + (g.unread ? "unread, " : "") + esc(g.name) + '"><div class="childWrapper__6e9f8">' + esc(g.name.split(" ").map((w) => w[0]).join("")) + "</div></div></foreignObject></svg></div></div></div>";
}

function guildsNav() {
  const home = '<div class="listItem__650eb"><div class="pill__6a2b1 wrapper__cc5dd" aria-hidden="true"></div><div><div class="wrapper__6e9f8"><svg width="48" height="48" viewBox="0 0 48 48" class="svg__6e9f8" overflow="visible"><foreignObject x="0" y="0" width="48" height="48"><div class="wrapper__6e9f8" role="treeitem" data-list-item-id="guildsnav___home" tabindex="-1" aria-label="Direct Messages"></div></foreignObject></svg></div></div></div>';
  const loose = ready.guilds.filter((g) => !g.folder).map(guildItem).join("");
  const folders = [...new Set(ready.guilds.filter((g) => g.folder).map((g) => g.folder))].map((f, i) => '<div class="wrapper__bc7085"><div class="listItem__650eb"><div class="pill__6a2b1 wrapper__cc5dd" aria-hidden="true"></div>'
    + '<div class="folderButton__48112" role="treeitem" data-list-item-id="guildsnav___folder-' + (2611 + i) + '" aria-label="' + esc(f) + ', folder" aria-expanded="true"><svg width="48" height="48"></svg></div></div>'
    + '<ul role="group" id="folder-items-' + (2611 + i) + '">' + ready.guilds.filter((g) => g.folder === f).map(guildItem).join("") + "</ul></div>").join("");
  const add = '<div class="listItem__650eb"><div class="pill__6a2b1 wrapper__cc5dd" aria-hidden="true"></div><div class="circleIconButton__5bc7e" role="treeitem" data-list-item-id="guildsnav___create-join-button" aria-label="Add a Server"><svg width="24" height="24"></svg></div></div>'
    + '<div class="listItem__650eb"><div class="pill__6a2b1 wrapper__cc5dd" aria-hidden="true"></div><div class="circleIconButton__5bc7e" role="treeitem" data-list-item-id="guildsnav___guild-discover-button" aria-label="Discover"><svg width="24" height="24"></svg></div></div>';
  return '<nav class="wrapper__bd8a0 guilds__2b93a" aria-label="Servers sidebar"><ul role="tree" tabindex="0" data-list-id="guildsnav" class="tree__bd8a0"><div class="itemsContainer__7e2ee"><div class="scroller__ef3116 none__9a4a4 scrollerBase__eed6a" style="overflow: hidden scroll;">'
    + home + '<div class="listItem__650eb"><div class="guildSeparator__252b6"></div></div>' + loose + folders + add + "</div></div></ul></nav>";
}

function dmsNav() {
  const item = (d) => '<li role="listitem" class="channel__972a0 container__972a0' + (d.id === channelId ? " selected__972a0" : "") + '"><div class="interactive__972a0' + (d.id === channelId ? " selected__972a0" : "") + '">'
    + '<a class="link__972a0" href="/channels/@me/' + d.id + '" data-list-item-id="private-channels-uid_33___' + d.id + '" aria-label="' + esc(d.name) + (d.with.length > 1 ? " (group message)" : " (direct message)") + '">'
    + '<div class="layout__20a53"><div class="avatar__20a53"></div><div class="content__20a53"><div class="nameAndDecorators__20a53"><div class="name__20a53"><div class="overflow__82b15">' + esc(d.name) + "</div></div></div>"
    + '<div class="subText__20a53">' + (d.with.length > 1 ? d.with.length + 1 + " Members" : "Online") + "</div></div></div></a></div></li>";
  const list = ready.private_channels.length ? '<li role="listitem" class="channel__972a0 container__972a0"><div class="interactive__972a0"><a class="link__972a0" href="/channels/@me" data-list-item-id="private-channels-uid_33___friends"><div class="layout__20a53"><div class="content__20a53"><div class="nameAndDecorators__20a53"><div class="name__20a53">Friends</div></div></div></div></a></div></li>'
    + '<h2 class="privateChannelsHeaderContainer__99e7c"><span class="headerText__99e7c">Direct Messages</span></h2>' + ready.private_channels.map(item).join("")
    : '<svg class="empty__99e7c" width="184" height="428" viewBox="0 0 184 428"></svg>';
  return '<nav class="privateChannels__35e86" aria-label="Private channels"><div class="searchBar__35e86"><button type="button" class="searchBarComponent__35e86">Find or start a conversation</button></div>'
    + '<div class="scroller__99e7c thin__99e7c scrollerBase__99e7c" style="overflow: hidden scroll; height: 400px;"><ul role="list" aria-label="Direct Messages" class="content__99e7c">' + list + "</ul></div></nav>";
}

function channelsNav(g) {
  const item = (c) => {
    if (c.type === "category") return '<li class="containerDefault__29444"><div class="iconVisibility__29444 wrapper__29444 clickable__29444" role="button" data-list-item-id="channels___' + c.id + '" aria-expanded="true" tabindex="-1"><div class="mainContent__29444"><h3 class="container__29444"><div class="overflow__82b15">' + esc(c.name) + "</div></h3></div></div></li>";
    const mode = c.id === channelId ? " modeSelected__2ea32" : c.unread ? " modeUnread__2ea32" : "";
    const inner = '<div class="linkTop__2ea32"><div class="name__2ea32 overflow__82b15">' + esc(c.name) + "</div></div>";
    const link = c.type === "text" ? '<a role="link" href="/channels/' + g.id + "/" + c.id + '" data-list-item-id="channels___' + c.id + '" aria-label="' + (c.unread ? "unread, " : "") + esc(c.name) + ' (text channel)" class="link__2ea32">' + inner + "</a>"
      : '<div role="button" data-list-item-id="channels___' + c.id + '" aria-label="' + esc(c.name) + ' (voice channel)" class="link__2ea32" tabindex="-1">' + inner + "</div>";
    return '<li class="containerDefault__29444"><div class="iconVisibility__2ea32 wrapper__2ea32 type' + (c.type === "text" ? "Default" : "Voice") + "__2ea32" + mode + '"><div class="content__2ea32"><div class="link__2ea32">' + link + "</div></div></div></li>";
  };
  return '<nav class="container__ee69e" aria-label="' + esc(g.name) + ' (server)"><div class="header__f37cb"><h2 class="name__f37cb">' + esc(g.name) + "</h2></div>"
    + '<div class="scroller__629e4 thin__99e7c scrollerBase__99e7c" style="overflow: hidden scroll; height: 400px;"><ul aria-label="Channels" role="tree" class="content__629e4">'
    + '<li class="containerDefault__29444"><div class="wrapper__2ea32"><div role="button" data-list-item-id="channels___browse-channels" class="link__2ea32"><div class="name__2ea32">Browse Channels</div></div></div></li>'
    + g.channels.map(item).join("") + "</ul></div></nav>";
}

function panel() {
  return '<section class="panels__a4d4d" aria-label="User area"><div class="container__37e49"><div class="avatarWrapper__37e49" role="button" aria-label="Set Status"><div class="avatar__37e49"></div>'
    + '<div class="nameTag__37e49"><div class="panelTitleContainer__37e49"><div class="text-sm/normal__13533">' + esc(ready.user.global_name) + "</div></div>"
    + '<div class="panelSubtextContainer__37e49"><div class="hoverRoll__37e49"><div class="hovered__37e49">' + esc(ready.user.username) + '</div><div class="default__37e49">Online</div></div></div></div></div></div></section>';
}

function draw() {
  const guild = serverId === "@me" ? null : ready.guilds.find((g) => g.id === serverId);
  const channel = channelId && (guild ? guild.channels : ready.private_channels).find((c) => c.id === channelId && c.type === "text");
  document.getElementById("app-mount").innerHTML = '<div class="app__160d8"><div class="layers__960e4"><div class="layer__960e4 baseLayer__960e4"><div class="container__2637a">'
    + guildsNav() + '<div class="base__5e434"><div class="content__5e434"><div class="sidebar__5e434">' + (guild ? channelsNav(guild) : serverId === "@me" ? dmsNav() : "") + panel() + "</div>"
    + '<div class="page__5e434">' + (channel ? chatView(channel) : "") + "</div></div></div></div></div></div></div>";
  if (channel) open(channel);
}

function chatView(c) {
  const where = c.with ? "@" + c.name : "#" + c.name;
  return '<main class="chatContent__5dca8" aria-label="' + esc(c.name) + ' (channel)"><div class="messagesWrapper__36d07"><div class="scroller__36d07 managedReactiveScroller__eed6a auto__eed6a" style="height: 500px; overflow-y: scroll;"><div class="scrollerContent__36d07">'
    + '<ol class="scrollerInner__36d07" data-list-id="chat-messages" role="list" aria-orientation="vertical" tabindex="0" aria-label="Messages in ' + esc(c.name) + '"><span class="scrollerSpacer__36d07"></span></ol></div></div></div>'
    + '<form class="form__a7a7d"><div class="channelBottomBarArea__a7a7d"><div class="channelTextArea__74017"><div class="scrollableContainer__74017"><div class="inner__74017"><div class="textArea__74017">'
    + '<div aria-hidden="true" class="placeholder__1b31f slateTextArea__74017">Message ' + esc(where) + "</div>"
    + '<div class="markup__75297 editor__1b31f slateTextArea__74017" role="textbox" aria-multiline="true" spellcheck="true" aria-autocomplete="list" aria-label="Message ' + esc(where) + '" data-slate-editor="true" data-slate-node="value" contenteditable="true" style="position: relative; white-space: pre-wrap; overflow-wrap: break-word; min-height: 22px; min-width: 300px;"></div>'
    + '</div></div></div></div></div><div class="slowmode__a7a7d"></div></form></main>';
}

const EMPTY_LINE = '<div data-slate-node="element"><span data-slate-node="text"><span data-slate-leaf="true"><span data-slate-zero-width="n" data-slate-length="0">\\uFEFF<br></span></span></span></div>';
const typed = (box) => box.innerText.replace(/\\uFEFF/g, "").trim();

function open(c) {
  current = c;
  const box = document.querySelector("form [role=textbox]");
  box.innerHTML = EMPTY_LINE;
  box.addEventListener("input", () => {
    const text = typed(box);
    box.innerHTML = text ? '<div data-slate-node="element"><span data-slate-node="text"><span data-slate-leaf="true"><span data-slate-string="true">' + esc(text) + "</span></span></span></div>" : EMPTY_LINE;
    const range = document.createRange();
    range.selectNodeContents(box);
    range.collapse(false);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    if (text && Date.now() - lastTyping > 8000) (lastTyping = Date.now(), fetch("/api/v9/channels/" + c.id + "/typing", { method: "POST", headers: { authorization: "test-token" } }).then((r) => r.text()).catch(() => {}));
  });
  box.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.shiftKey) return;
    e.preventDefault();
    const text = typed(box);
    if (!text) return;
    if (ready.slowmode.includes(c.id)) return void (document.querySelector(".slowmode__a7a7d").textContent = "Slowmode is enabled.");
    const nonce = String((BigInt(Date.now()) - 1420070400000n) << 22n);
    const at = new Date().toISOString();
    messages.push({ id: nonce, author: ready.user, content: text, timestamp: at, sending: true });
    list(c);
    box.innerHTML = EMPTY_LINE;
    lastTyping = 0;
    fetch("/api/v9/channels/" + c.id + "/messages", { method: "POST", headers: { authorization: "test-token", "content-type": "application/json" }, body: JSON.stringify({ mobile_network_type: "unknown", content: text, nonce, tts: false, flags: 0 }) })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((m) => Object.assign(messages.find((x) => x.id === nonce), { ...m, sending: false }))
      .catch(() => Object.assign(messages.find((x) => x.id === nonce), { sending: false, failed: true }))
      .then(() => list(c));
  });
  fetch("/api/v9/channels/" + c.id + "/messages?limit=50", { headers: { authorization: "test-token" } }).then((r) => r.json()).then((got) => ((messages = got.reverse()), list(c)));
}

function li(c, m, prev) {
  const follow = prev && !prev.failed && prev.author.id === m.author.id && !m.referenced_message && Date.parse(m.timestamp) - Date.parse(prev.timestamp) < 7 * 60_000;
  const name = m.author.global_name || m.author.username;
  const time = (text) => '<time aria-label="' + label(m.timestamp) + '" id="message-timestamp-' + m.id + '" datetime="' + m.timestamp + '">' + text + "</time>";
  const reply = m.referenced_message ? '<div id="message-reply-context-' + m.id + '" class="repliedMessage__f9f2c" aria-hidden="true"><img class="replyAvatar__f9f2c" src="' + PIXEL + '" alt="">'
    + '<span class="username__f9f2c desaturateUserColors__41f68 clickable__f9f2c" role="button">@' + esc(m.referenced_message.author.global_name) + "</span>"
    + '<div class="repliedTextPreview__f9f2c clickable__f9f2c" role="button" tabindex="0"><div id="message-content-' + m.referenced_message.id + '" class="markup__75297 messageContent__f9f2c repliedTextContent__f9f2c">' + esc(m.referenced_message.content) + "</div></div></div>" : "";
  const head = follow ? '<span class="latin24CompactTimeStamp__f9f2c timestamp__f9f2c timestampVisibleOnHover__f9f2c alt__f9f2c">' + time(clock(m.timestamp)) + "</span>"
    : '<img class="avatar__f9f2c clickable__f9f2c" src="' + PIXEL + '" alt=" "><h3 class="header__f9f2c" aria-labelledby="message-username-' + m.id + " message-timestamp-" + m.id + '"><span id="message-username-' + m.id + '" class="headerText__f9f2c">'
      + '<span class="username__f9f2c desaturateUserColors__41f68 clickable__f9f2c" role="button" tabindex="0">' + esc(name) + '</span></span><span class="timestamp__f9f2c timestampInline__f9f2c">' + time('<i class="separator__f9f2c" aria-hidden="true"> — </i>' + label(m.timestamp)) + "</span></h3>";
  const edited = m.edited_timestamp ? '<span class="timestamp__f9f2c timestampInline__f9f2c"><time aria-label="Edited ' + label(m.edited_timestamp) + '" datetime="' + m.edited_timestamp + '"><span class="edited__f9f2c">(edited)</span></time></span>' : "";
  const state = m.sending ? " isSending__f9f2c" : m.failed ? " isFailed__f9f2c" : "";
  const accessories = (m.attachments || []).map(() => '<div class="visualMediaItemContainer__6c6c1"><div class="imageWrapper__af017 imageZoom__af017 clickable__af017"><img alt="Image" src="' + PIXEL + '"></div></div>').join("");
  return '<li id="chat-messages-' + c.id + "-" + m.id + '" class="messageListItem__5126c" aria-setsize="-1"><div class="message__5126c cozyMessage__5126c wrapper__f9f2c' + (follow ? "" : " groupStart__5126c") + '" role="article" data-list-item-id="chat-messages___chat-messages-' + c.id + "-" + m.id + '" tabindex="-1" aria-roledescription="Message">'
    + '<div class="contents__f9f2c">' + reply + head + '<div id="message-content-' + m.id + '" class="markup__75297 messageContent__f9f2c' + state + '">' + esc(m.content) + edited + "</div></div>"
    + '<div id="message-accessories-' + m.id + '" class="container__b7e0b">' + accessories + "</div></div></li>";
}

function list(c) {
  const ol = document.querySelector("ol[data-list-id=chat-messages]");
  if (!messages.length) return void (ol.innerHTML = '<div class="container__4e8d4 emptyChannel__4e8d4"><div class="emptyChannelIcon__4e8d4"></div><h3 class="header__4e8d4">Welcome to #' + esc(c.name) + '!</h3><div class="description__4e8d4">This is the start of the #' + esc(c.name) + " channel.</div></div>"
    + '<span class="scrollerSpacer__36d07"></span>');
  ol.innerHTML = messages.map((m, i) => li(c, m, messages[i - 1])).join("") + '<span class="scrollerSpacer__36d07"></span>';
}

const closeMenu = () => document.querySelector("#message")?.parentElement.remove();
document.addEventListener("click", (e) => { if (!e.target.closest("#message")) closeMenu(); });
document.addEventListener("contextmenu", (e) => {
  const row = e.target.closest("ol[data-list-id=chat-messages] > li[id^=chat-messages-]");
  if (!row) return;
  e.preventDefault();
  closeMenu();
  const m = messages.find((x) => x.id === row.id.split("-").pop());
  const own = m && m.author.id === ready.user.id;
  const layer = document.createElement("div");
  layer.className = "layerContainer__59d0d";
  layer.innerHTML = '<div class="menu_M3qk4j flexible_M3qk4j" role="menu" id="message" aria-label="Message Actions">'
    + '<div class="item_M3qk4j" role="menuitem" id="message-copy-text" tabindex="-1">Copy Text</div>'
    + (own ? '<div class="item_M3qk4j colorDanger_M3qk4j" role="menuitem" id="message-delete" tabindex="-1">Delete Message</div>' : "")
    + '<div class="item_M3qk4j" role="menuitem" id="message-report" tabindex="-1">Report Message</div></div>';
  document.body.append(layer);
  layer.querySelector("#message-delete")?.addEventListener("click", () => (closeMenu(), askDelete(m)));
});

function askDelete(m) {
  const layer = document.createElement("div");
  layer.className = "layerContainer__59d0d";
  layer.innerHTML = '<div class="root__49fc1" role="dialog" aria-modal="true" aria-labelledby="delete-title"><form><h1 id="delete-title">Delete Message</h1>'
    + "<div>Are you sure you want to delete this message?</div>"
    + '<div class="message__5126c"><div class="contents__f9f2c"><div id="message-content-' + m.id + '" class="markup__75297 messageContent__f9f2c">' + esc(m.content) + "</div></div></div>"
    + '<button type="button" class="cancel__49fc1">Cancel</button><button type="submit" class="colorRed__49fc1">Delete</button></form></div>';
  document.body.append(layer);
  layer.querySelector(".cancel__49fc1").addEventListener("click", () => layer.remove());
  layer.querySelector("form").addEventListener("submit", (e) => {
    e.preventDefault();
    fetch("/api/v9/channels/" + current.id + "/messages/" + m.id, { method: "DELETE", headers: { authorization: "test-token" } })
      .then((r) => { if (r.ok) messages = messages.filter((x) => x.id !== m.id); })
      .catch(() => {})
      .then(() => (layer.remove(), list(current)));
  });
}
`;

const page = () => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Discord</title>
<style>body{margin:0;font:14px sans-serif}.container__2637a{display:flex;height:100vh}.base__5e434{flex:1}.content__5e434{display:flex;height:100%}.sidebar__5e434{width:240px}.page__5e434{flex:1}
.listItem__650eb,[data-list-item-id]{min-height:32px;display:block}</style></head><body><div id="app-mount"></div><script>${SCRIPT}</script></body></html>`;

const SIGNED_OUT = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Discord</title></head><body><div id="app-mount"><form class="authBox__">
<h1>Welcome back!</h1><label>Email or Phone Number<input name="email" type="text" autocomplete="username"></label><label>Password<input name="password" type="password" autocomplete="current-password"></label>
<button type="submit">Log In</button></form></div></body></html>`;

export interface DiscordSite {
  origin: string;
  state: DcState;
  reset(): void;
  close(): Promise<void>;
}

export async function startDiscord(options: { host?: string } = {}): Promise<DiscordSite> {
  let state = seedDiscord();
  const signedIn = (req: http.IncomingMessage) => /(?:^|;\s*)dcsid=([^;]+)/.exec(req.headers.cookie ?? "")?.[1] === state.me.username;
  const user = (s: DcState, id: string) => (id === s.me.id ? { id, username: s.me.username, global_name: s.me.name } : { id, username: s.people[id]!.username, global_name: s.people[id]!.name });
  const channelOf = (s: DcState, id: string) => [...s.guilds.flatMap((g) => g.channels), ...s.dms].find((c) => c.id === id);
  const api = (s: DcState, m: DcMessage, c: DcChannel, now: number): Record<string, unknown> => {
    const replied = m.reply ? c.messages.find((r) => r.id === m.reply) : undefined;
    return {
      id: m.id, channel_id: c.id, author: user(s, m.author), content: m.text, timestamp: new Date(now - m.ago * 60_000).toISOString(),
      edited_timestamp: m.edited ? new Date(now - (m.ago - 1) * 60_000).toISOString() : null,
      attachments: m.image ? [{ id: `${m.id}9`, filename: "image.png", content_type: "image/png" }] : [],
      ...(replied ? { message_reference: { channel_id: c.id, message_id: replied.id }, referenced_message: api(s, replied, c, now) } : {}),
    };
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://discord.test");
    const s = state;
    const json = (status: number, body: unknown) => void (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(body)));
    if (url.pathname.startsWith("/api/v9/")) {
      if (!signedIn(req)) return json(401, { message: "401: Unauthorized", code: 0 });
      if (url.pathname === "/api/v9/users/@me" && req.method === "GET") return json(200, { ...user(s, s.me.id), discriminator: "0", locale: "en-GB" });
      const typing = /^\/api\/v9\/channels\/(\d+)\/typing$/.exec(url.pathname);
      if (typing && req.method === "POST") return void (s.typing++, res.writeHead(204), res.end());
      const del = /^\/api\/v9\/channels\/(\d+)\/messages\/(\d+)$/.exec(url.pathname);
      if (del && req.method === "DELETE") {
        const m = channelOf(s, del[1]!)?.messages.find((x) => x.id === del[2]);
        if (!m) return json(404, { message: "Unknown Message", code: 10008 });
        if (m.author !== s.me.id) return json(403, { message: "Missing Permissions", code: 50013 });
        s.deletes.push(m.id);
        if (!s.keepsDeleted) channelOf(s, del[1]!)!.messages.splice(channelOf(s, del[1]!)!.messages.indexOf(m), 1);
        return void (res.writeHead(204), res.end());
      }
      const route = /^\/api\/v9\/channels\/(\d+)\/messages$/.exec(url.pathname);
      const c = route && channelOf(s, route[1]!);
      if (!c) return json(404, { message: "Unknown Channel", code: 10003 });
      const now = Date.now();
      if (req.method === "GET") return json(200, c.messages.map((m) => api(s, m, c, now)).reverse());
      if (req.method !== "POST") return json(405, { message: "405: Method Not Allowed", code: 0 });
      const body = JSON.parse(await new Promise<string>((r) => { let b = ""; req.on("data", (x) => (b += x)); req.on("end", () => r(b)); })) as { content: string; nonce: string };
      s.writes.push({ channel: c.id, text: body.content });
      if (s.refuses) return json(500, { message: "500: Internal Server Error", code: 0 });
      const id = String(BigInt("1399000000000000000") + BigInt(s.writes.length));
      const m: DcMessage = { id, author: s.me.id, text: body.content, ago: 0 };
      c.messages.push(m);
      return json(200, { ...api(s, m, c, now), nonce: body.nonce });
    }
    if (req.method !== "GET") return void (res.writeHead(405), res.end());
    // As a router does, the page's address is read decoded: the engine asks for /channels/%40me/<id>.
    if (!/^\/channels\/(@me|\d+)(\/\d+)?$/.test(decodeURIComponent(url.pathname))) return void (res.writeHead(404), res.end());
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(signedIn(req) ? page() : SIGNED_OUT);
  });
  const sockets = new Set<Duplex>();
  server.on("upgrade", (req: http.IncomingMessage, socket: Duplex) => {
    if (new URL(req.url ?? "/", "http://x").pathname !== "/" || !signedIn(req)) return void socket.destroy();
    sockets.add(socket);
    const s = state;
    s.open++;
    const send = accept(req, socket, () => {}, () => (sockets.delete(socket), s.open--));
    const latest = (c: DcChannel) => Math.min(...c.messages.map((m) => m.ago), Infinity);
    send(JSON.stringify({ op: 10, d: { heartbeat_interval: 41250 } }));
    send(JSON.stringify({ op: 0, t: "READY", s: 1, d: {
      user: user(s, s.me.id),
      slowmode: s.slowmode,
      guilds: s.guilds.map((g) => ({ id: g.id, name: g.name, unread: !!g.unread, folder: g.folder ?? null, channels: g.channels.map(({ id, name, type, unread }) => ({ id, name, type, unread: !!unread })) })),
      private_channels: [...s.dms].sort((a, b) => latest(a) - latest(b)).map(({ id, name, with: people }) => ({ id, name, type: "text", with: people })),
    } }));
  });
  await new Promise<void>((resolve) => server.listen(0, options.host ?? "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    origin: `http://${options.host ?? "127.0.0.1"}:${port}`,
    get state() {
      return state;
    },
    reset: () => void (state = seedDiscord()),
    close: () => new Promise((r) => (sockets.forEach((x) => x.destroy()), server.closeAllConnections(), server.close(() => r()))),
  };
}
