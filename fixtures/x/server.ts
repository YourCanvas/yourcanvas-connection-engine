import http from "node:http";

export interface XPost {
  id: string;
  handle: string;
  ago: number;
  text: string;
  replyTo?: string;
  quote?: string;
  edited?: boolean;
}

export interface XState {
  me: { handle: string; name: string };
  people: Record<string, string>;
  follows: string[];
  posts: XPost[];
  bookmarks: string[];
  notifications: Array<{ href: string; summary: string; post?: string; ago: number }>;
  writes: Array<{ op: "BookmarkAdd" | "BookmarkDelete"; id: string }>;
}

const CUT = 120;

export function seedX(): XState {
  return {
    me: { handle: "annadewit", name: "Anna de Wit" },
    people: { bakkerijdevries: "Bakkerij De Vries", fietsclub030: "Fietsclub Utrecht", historyutrecht: "History Utrecht", annadewit: "Anna de Wit" },
    follows: ["bakkerijdevries", "fietsclub030"],
    posts: [
      { id: "2129480388980642082", handle: "bakkerijdevries", ago: 50, text: "Vanaf morgen weer verse oliebollen.\nOp zaterdag ook met krenten." },
      { id: "2129480388980642090", handle: "fietsclub030", ago: 55, text: "De rit van zondag gaat door. We vertrekken om 9 uur bij de molen en rijden via Maarssen terug, ongeveer zestig kilometer in een rustig tempo, met koffie halverwege bij de pannenkoekenboerderij." },
      { id: "2129480388980642095", handle: "historyutrecht", ago: 30, text: "De Weerdsluis is vanaf maandag drie weken dicht voor onderhoud.", edited: true },
      { id: "2129480388980642101", handle: "fietsclub030", ago: 20, text: "Wie fietst er mee?", replyTo: "2129480388980642082" },
      { id: "2129480388980642102", handle: "annadewit", ago: 10, text: "Twee zakken voor mij graag!", replyTo: "2129480388980642082" },
      { id: "2129480388980642110", handle: "bakkerijdevries", ago: 15, text: "Dit gaan we zaterdag proeven.", quote: "2129480388980642095" },
    ],
    bookmarks: ["2129480388980642095"],
    notifications: [
      { href: "/bakkerijdevries/status/2129480388980642082", summary: "Recente post van Bakkerij De Vries", post: "2129480388980642082", ago: 50 },
      { href: "/notifications/device_follow", summary: "Nieuwe meldingen voor posts van Fietsclub Utrecht", ago: 240 },
    ],
    writes: [],
  };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const age = (minutes: number) => (minutes < 60 ? `${minutes} min` : `${Math.round(minutes / 60)} u`);

function textBlock(text: string, whole: boolean): string {
  if (whole || text.length <= CUT) return `<div class="x-text" dir="auto" lang="nl"><span>${esc(text)}</span></div>`;
  return `<div class="x-text" dir="auto" lang="nl"><span>${esc(text.slice(0, CUT))}</span> <button lang="nl" type="button">Meer weergeven</button></div>`;
}

function author(s: XState, handle: string, current = false): string {
  const here = current ? ` aria-current="page"` : "";
  return `<div class="x-middot-group"><div><div><a class="x-link" href="/${handle}"${here}><div class="x-avatar"><img draggable="false" alt="@${handle}" src="https://pbs.twimg.com/profile_images/1/${handle}_normal.jpg"></div></a></div>
    <div><span><a class="x-link" href="/${handle}"${here}><div dir="auto"><span>${esc(s.people[handle] ?? handle)}</span></div></a></span>
    <span><a class="x-link" href="/${handle}"${here}><span dir="ltr">@${handle}</span></a></span></div></div>`;
}

function counts(s: XState, p: XPost): string {
  const replies = s.posts.filter((r) => r.replyTo === p.id).length;
  const on = s.bookmarks.includes(p.id);
  return `<div><div role="group">
    <div data-engagement-action="reply"><button aria-label="${replies} Antwoorden. Antwoord" class="x-engagement-button" type="button"></button></div>
    <div data-engagement-action="retweet"><button aria-label="2 reposts. Repost" aria-pressed="false" class="x-engagement-button" type="button"></button></div>
    <div data-engagement-action="like"><button aria-label="14 Likes. Like" aria-pressed="false" class="x-engagement-button" type="button"></button></div>
    <div><div><span data-engagement-action="bookmark"><button aria-label="${on ? "Toegevoegd aan bladwijzers" : "Bladwijzer"}" aria-pressed="${on}" class="x-engagement-button" type="button"></button></span></div>
    <button data-engagement-action="share" type="button" aria-label="Delen" class="x-engagement-button"></button></div></div></div>`;
}

function quoted(s: XState, id: string): string {
  const q = s.posts.find((p) => p.id === id)!;
  return `<div role="link" data-slot="embedded-tweet-frame" data-href="/${q.handle}/status/${q.id}" tabindex="0"><a aria-hidden="true" href="/${q.handle}/status/${q.id}" tabindex="-1"></a><article>
    ${author(s, q.handle)}<span><a class="x-link" data-base-ui-tooltip-trigger="" href="/${q.handle}/status/${q.id}">${age(q.ago)}</a></span></div>${textBlock(q.text, false)}</article></div>`;
}

function row(s: XState, p: XPost, i: number): string {
  return `<li data-index="${i}"><div role="article" data-href="/${p.handle}/status/${p.id}" tabindex="0" data-navigation-stop=""><a aria-hidden="true" href="/${p.handle}/status/${p.id}" tabindex="-1"></a>
    <article role="none"><div><div><div data-post-avatar="true"><div></div></div></div><div><div><div>${author(s, p.handle)}
    <span><a class="x-link" data-base-ui-tooltip-trigger="" href="/${p.handle}/status/${p.id}">${age(p.ago)}</a></span></div></div>
    ${textBlock(p.text, false)}</div>${p.quote ? `<div>${quoted(s, p.quote)}</div>` : ""}${counts(s, p)}</div></div></article></div></li>`;
}

function focal(s: XState, p: XPost): string {
  return `<li data-index="0"><div><div tabindex="-1" data-navigation-stop=""><article><div><div><div data-post-avatar="true"><div></div></div></div>
    ${author(s, p.handle, true)}<div><span><button aria-label="Meer" type="button" class="x-button"></button></span></div></div>
    ${textBlock(p.text, true)}${p.quote ? `<div>${quoted(s, p.quote)}</div>` : ""}
    <div><span>${p.edited
      ? `<a class="x-link" aria-label="Dit is de nieuwste versie van deze post. Laatst bewerkt: 8:37 · 6 dec 2026" data-base-ui-tooltip-trigger="" href="/${p.handle}/status/${p.id}/history">Laatst bewerkt <time>8:37 · 6 dec 2026</time></a>`
      : `<a class="x-link" data-base-ui-tooltip-trigger="" href="/${p.handle}/status/${p.id}" aria-current="page">8:37 · 6 dec 2026</a>`}</span></div>
    ${counts(s, p)}
    <form><textarea aria-label="Je antwoord posten" placeholder="Je antwoord posten"></textarea><button type="button" disabled>Beantwoorden</button></form>
    </div></article></div></div></li>`;
}

const SCRIPT = `
// As live X on 10 December 2026: the page asks who is signed in once it loads.
void fetch("/graphql/HcYiSYyoBzhBjXZILa031w/viewerQuery?variables=%7B%7D", { credentials: "include" }).then((r) => r.json()).catch(() => {});
document.addEventListener("click", async (e) => {
  const button = e.target.closest("[data-engagement-action='bookmark'] button");
  if (!button) return;
  // The post's own status link: never that of a post it quotes, which is an article of its own inside it.
  const article = button.closest("article");
  const link = [...article.querySelectorAll("a[data-base-ui-tooltip-trigger][href*='/status/']")].find((a) => a.closest("article") === article);
  const id = link.getAttribute("href").split("/status/")[1].split("/")[0];
  const on = button.getAttribute("aria-pressed") === "true";
  const res = await fetch("/i/api/graphql/q1/" + (on ? "BookmarkDelete" : "BookmarkAdd"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ variables: { tweet_id: id } }) });
  if (!res.ok) return;
  button.setAttribute("aria-pressed", String(!on));
  button.setAttribute("aria-label", on ? "Bladwijzer" : "Toegevoegd aan bladwijzers");
});`;

function shell(s: XState, title: string, body: string, canonical?: string): string {
  return `<!doctype html><html lang="nl"><head><meta charset="utf-8"><title>${esc(title)} / X</title>${canonical ? `<link rel="canonical" href="${esc(canonical)}">` : ""}<style>.x-text { white-space: pre-wrap; }</style></head><body>
    <nav aria-label="Primair"><a href="/home">Startpagina</a><a href="/explore">Zoeken en verkennen</a><a href="/notifications">Meldingen</a><a href="/i/chat">Chatten</a><a href="/compose/articles">Artikelen</a><a href="/${s.me.handle}">Profiel</a></nav>
    <button type="button" aria-label="Accountmenu" aria-haspopup="menu" aria-expanded="false" data-slot="xds-menu-trigger"><span><span>${esc(s.me.name)}</span><span>@${s.me.handle}</span></span></button>
    <main><section><h2>Tijdlijn</h2><div><ul>${body}</ul></div></section></main><script>${SCRIPT}</script></body></html>`;
}

const EMPTY = (s: XState, title: string, line: string) => shell(s, title, "").replace(`<div><ul></ul></div>`, `<div><div><h2>Er is hier nog niets te zien.</h2><p>${line}</p></div></div>`);
const SIGNED_OUT = `<!doctype html><html lang="nl"><head><meta charset="utf-8"><title>X</title></head><body><main><a href="/login" data-testid="loginButton">Inloggen</a></main></body></html>`;
const NOTHING = (q: string) => `<!doctype html><html lang="nl"><head><meta charset="utf-8"><title>Zoeken / X</title></head><body>
  <nav aria-label="Primair"><a href="/home">Startpagina</a><a href="/annadewit">Profiel</a></nav>
  <main><section><h2>Zoeken in tijdlijn</h2><div><div><h2>Geen resultaten voor "${esc(q)}"</h2><p>Zoek naar iets anders of bekijk je <a class="x-link" href="/settings/search">zoekinstellingen</a>.</p></div></div></section></main></body></html>`;

export interface XSite {
  origin: string;
  state: XState;
  reset(): void;
  close(): Promise<void>;
}

export async function startX(options: { host?: string } = {}): Promise<XSite> {
  let state = seedX();
  const newest = (posts: XPost[]) => [...posts].sort((a, b) => a.ago - b.ago);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x.test");
    const send = (status: number, html: string) => void (res.writeHead(status, { "content-type": "text/html; charset=utf-8" }), res.end(html));
    const signedIn = /(?:^|;\s*)xsid=([^;]+)/.exec(req.headers.cookie ?? "")?.[1] === state.me.handle;
    if (req.method === "POST") {
      const op = /^\/i\/api\/graphql\/[^/]+\/(BookmarkAdd|BookmarkDelete)$/.exec(url.pathname)?.[1] as XState["writes"][number]["op"] | undefined;
      if (!signedIn || !op) return void (res.writeHead(404), res.end());
      const body = JSON.parse(await new Promise<string>((r) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => r(b)); }));
      const id = String(body.variables.tweet_id);
      state.writes.push({ op, id });
      state.bookmarks = [...(op === "BookmarkAdd" ? [id] : []), ...state.bookmarks.filter((b) => b !== id)];
      return void (res.writeHead(200, { "content-type": "application/json" }), res.end("{}"));
    }
    const viewer = /^\/graphql\/[^/]+\/viewerQuery$/.test(url.pathname);
    if (viewer && !signedIn) return void (res.writeHead(401, { "content-type": "application/json" }), res.end("{}"));
    if (viewer) {
      const result = { __typename: "User", core: { name: state.me.name, screen_name: state.me.handle }, rest_id: "1" };
      return void (res.writeHead(200, { "content-type": "application/json", "cache-control": "no-cache, no-store" }), res.end(JSON.stringify({ data: { viewer: { user_results: { result } } } })));
    }
    if (!signedIn) return send(200, SIGNED_OUT);
    const s = state;
    const list = (title: string, posts: XPost[]) => send(200, shell(s, title, posts.map((p, i) => row(s, p, i)).join("")));
    if (url.pathname === "/home") return list("Startpagina", newest(s.posts.filter((p) => !p.replyTo)));
    if (url.pathname === "/search") {
      const q = url.searchParams.get("q") ?? "";
      const found = q === "filter:follows -filter:replies"
        ? s.posts.filter((p) => s.follows.includes(p.handle) && !p.replyTo)
        : s.posts.filter((p) => q.split(/\s+/).every((w) => p.text.toLowerCase().includes(w.toLowerCase())));
      if (!found.length) return send(200, NOTHING(q));
      return list("Zoeken", url.searchParams.get("f") === "live" ? newest(found) : found);
    }
    if (url.pathname === "/i/bookmarks") return void (res.writeHead(302, { location: "/i/history" }), res.end());
    if (url.pathname === "/i/history") {
      if (!s.bookmarks.length) return send(200, EMPTY(s, "Geschiedenis", "Bewaar posts voor later."));
      return list("Geschiedenis", s.bookmarks.map((id) => s.posts.find((p) => p.id === id)!));
    }
    if (url.pathname === "/notifications") {
      if (!s.notifications.length) return send(200, EMPTY(s, "Meldingen", "Als iemand je vermeldt, zie je dat hier."));
      return send(200, shell(s, "Meldingen", s.notifications.map((n, i) => {
        const p = n.post ? s.posts.find((x) => x.id === n.post) : undefined;
        const who = p?.handle ?? "fietsclub030";
        return `<li data-index="${i}"><div role="link" data-href="${n.href}" tabindex="0" data-navigation-stop=""><a aria-hidden="true" href="${n.href}" tabindex="-1"></a>
          <div><div><div></div><div><div><div><div><a class="x-link" href="/${who}"><div class="x-avatar"><img draggable="false" alt="@${who}" src="https://pbs.twimg.com/profile_images/1/${who}_normal.jpg"></div></a></div></div>
          <div dir="auto"><span>${esc(n.summary)}</span><span aria-hidden="true">·</span><span><span dir="auto" id="t${i}">${age(n.ago)}</span></span></div>
          ${p ? textBlock(p.text, false) : ""}</div><div><button aria-label="Meer" type="button" class="x-button"></button></div></div></div></div></div></li>`;
      }).join("")));
    }
    const status = /^\/([A-Za-z0-9_]+)\/status\/([0-9]+)$/.exec(url.pathname);
    if (status) {
      const p = s.posts.find((x) => x.id === status[2]);
      if (!p) return send(404, shell(s, "Niet gevonden", ""));
      if (p.handle !== status[1]) return void (res.writeHead(302, { location: `/${p.handle}/status/${p.id}` }), res.end());
      const replies = s.posts.filter((r) => r.replyTo === p.id).sort((a, b) => b.ago - a.ago);
      const parent = p.replyTo ? s.posts.find((x) => x.id === p.replyTo) : undefined;
      const above = parent ? row(s, parent, 0) : "";
      return send(200, shell(s, `${s.people[p.handle]} op X`, above + focal(s, p) + replies.map((r, i) => row(s, r, i + 1)).join(""), `http://${req.headers.host}/${p.handle}/status/${p.id}`));
    }
    const profile = /^\/([A-Za-z0-9_]+)$/.exec(url.pathname);
    if (profile && s.people[profile[1]!]) return list(s.people[profile[1]!]!, newest(s.posts.filter((p) => p.handle === profile[1])));
    return send(404, shell(s, "Niet gevonden", ""));
  });
  await new Promise<void>((resolve) => server.listen(0, options.host ?? "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    origin: `http://${options.host ?? "127.0.0.1"}:${port}`,
    get state() { return state; },
    reset: () => void (state = seedX()),
    close: () => new Promise((r) => server.close(() => r())),
  };
}
