import http from "node:http";

export interface RThing {
  id: string;
  author: string;
  subreddit: string;
  title: string;
  post?: string;
  parent?: string;
  text: string;
  score: number;
  at: string;
}

export interface RInbox {
  id: string;
  type: "comment" | "message";
  subject: string;
  author: string;
  subreddit: string;
  post?: string;
  title: string;
  text: string;
  at: string;
  unread: boolean;
}

export interface RedditState {
  me: string;
  things: RThing[];
  saved: string[];
  inbox: RInbox[];
  writes: Array<{ op: "save" | "unsave"; id: string }>;
}

export function seedReddit(): RedditState {
  return {
    me: "anna_dewit",
    things: [
      { id: "t3_1y2i2uj", author: "sanne_bakt", subreddit: "Utrecht", title: "Beste oliebollen van de stad?", text: "", score: 57, at: "2026-12-05T10:00:00+00:00" },
      { id: "t1_p6675v1", author: "joris_fietst", subreddit: "Utrecht", title: "Beste oliebollen van de stad?", post: "1y2i2uj", text: "Bakkerij De Vries, zonder twijfel.", score: 12, at: "2026-12-05T11:00:00+00:00" },
      { id: "t1_p6675v2", author: "anna_dewit", subreddit: "Utrecht", title: "Beste oliebollen van de stad?", post: "1y2i2uj", text: "Eens, en de appelflappen ook.", score: 4, at: "2026-12-05T12:00:00+00:00" },
      { id: "t1_p6675v3", author: "lotte_j", subreddit: "Utrecht", title: "Beste oliebollen van de stad?", post: "1y2i2uj", parent: "p6675v1", text: "Daar haal ik ze ook.", score: 3, at: "2026-12-05T13:00:00+00:00" },
      { id: "t3_1y2i2uk", author: "anna_dewit", subreddit: "fietsen", title: "Fietsenmaker gezocht in Zuilen", text: "", score: 8, at: "2026-12-04T09:00:00+00:00" },
    ],
    saved: ["t1_p6675v1"],
    inbox: [
      { id: "t1_p6675v1", type: "comment", subject: "reactie plaatsen", author: "joris_fietst", subreddit: "Utrecht", post: "1y2i2uj", title: "Beste oliebollen van de stad?", text: "Bakkerij De Vries, zonder twijfel.", at: "2026-12-05T11:00:00+00:00", unread: true },
      { id: "t4_2abcde", type: "message", subject: "Fietsbel gevonden", author: "lotte_j", subreddit: "", title: "", text: "Is deze van jou?", at: "2026-11-30T08:00:00+00:00", unread: false },
    ],
    writes: [],
  };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function permalink(t: RThing): string {
  const post = t.post ?? t.id.slice(3);
  return `/r/${t.subreddit}/comments/${post}/x/${t.id.startsWith("t1_") ? `${t.id.slice(3)}/` : ""}`;
}

function thing(s: RedditState, t: RThing, inList: boolean, replies = ""): string {
  const saved = s.saved.includes(t.id);
  const kind = t.id.startsWith("t3_") ? "link" : "comment";
  const save = `<li class="${kind}-${saved ? "unsave" : "save"}-button save-button"><a href="#">${saved ? "verwijderen" : "opslaan"}</a></li>`;
  const tagline = `<p class="tagline"><a href="/user/${t.author}" class="author">${t.author}</a> <span class="score unvoted" title="${t.score}">${t.score} punten</span>
    <time title="" datetime="${t.at}" class="live-timestamp">1 dag geleden</time></p>`;
  if (kind === "link") {
    return `<div class=" thing id-${t.id} odd ${saved ? "saved " : ""}link self" id="thing_${t.id}" data-fullname="${t.id}" data-type="link" data-author="${t.author}" data-subreddit="${t.subreddit}"
      data-url="${permalink(t)}" data-permalink="${permalink(t)}" data-score="${t.score}" data-comments-count="2"><p class="parent"></p>
      <div class="entry unvoted"><div class="top-matter"><p class="title"><a class="title may-blank" href="${permalink(t)}">${esc(t.title)}</a></p>
      <p class="tagline"><time title="" datetime="${t.at}" class="live-timestamp">1 dag geleden</time> geleden gepost door <a href="/user/${t.author}" class="author">${t.author}</a> in <a href="/r/${t.subreddit}/" class="subreddit">r/${t.subreddit}</a></p>
      <ul class="flat-list buttons"><li class="first"><a href="${permalink(t)}" class="bylink comments">2 reacties</a></li>${save}
      <li><form class="toggle del-button" action="#" method="get"><span class="option main active"><a href="#" class="togglebutton" data-event-action="delete">verwijderen</a></span></form></li></ul></div></div>
      <div class="child"></div><div class="clearleft"></div></div>`;
  }
  const parent = inList ? `<p class="parent"><a href="${permalink(t)}" class="title">${esc(t.title)}</a> van <a class="author">${t.author}</a> in <a class="subreddit">${t.subreddit}</a></p>` : `<p class="parent"><a name="${t.id.slice(3)}"></a></p>`;
  return `<div class=" thing id-${t.id} noncollapsed odd ${saved ? "saved " : ""}comment" id="thing_${t.id}" data-fullname="${t.id}" data-type="comment" data-author="${t.author}" data-subreddit="${t.subreddit}" data-permalink="${permalink(t)}">
    ${parent}<div class="entry unvoted">${tagline}<form class="usertext"><div class="usertext-body md-container"><div class="md"><p>${esc(t.text)}</p></div></div></form>
    <ul class="flat-list buttons"><li class="first"><a href="${permalink(t)}" class="bylink">permalink</a></li>${save}<li><a href="javascript:void(0)" data-event-action="reply">reageren</a></li></ul></div>
    <div class="child">${replies && `<div class="sitetable listing">${replies}</div>`}</div><div class="clearleft"></div></div>`;
}

function tree(s: RedditState, c: RThing): string {
  return thing(s, c, false, s.things.filter((r) => r.parent === c.id.slice(3)).map((r) => tree(s, r)).join(""));
}

function inboxRow(m: RInbox): string {
  const context = m.post ? `<li><a href="/r/${m.subreddit}/comments/${m.post}/x/${m.id.slice(3)}/?context=3" data-event-action="context" class="bylink">context</a></li>` : "";
  const subject = m.post ? `<span class="subject-text">${esc(m.subject)}</span><a href="/r/${m.subreddit}/comments/${m.post}/x/" class="title">${esc(m.title)}</a>` : esc(m.subject);
  return `<div class=" thing id-${m.id} noncollapsed ${m.unread ? "new " : ""}${m.type === "comment" ? "was-comment " : ""}recipient odd message" id="thing_${m.id}" data-fullname="${m.id}" data-type="${m.type}"
    data-author="${m.author}"${m.subreddit ? ` data-subreddit="${m.subreddit}"` : ""}><p class="parent"></p><p class="subject">${subject}</p>
    <div class="entry"><p class="tagline"><span class="head">van <span class="sender"><a class="author">${m.author}</a></span> verzonden op <time datetime="${m.at}">1 dag geleden</time></span></p>
    <div class="md-container"><div class="md"><p>${esc(m.text)}</p></div></div><ul class="flat-list buttons">${context}<li><a href="javascript:void(0)" data-event-action="reply">reageren</a></li></ul></div>
    <div class="child"></div><div class="clearleft"></div></div>`;
}

const SCRIPT = `
document.addEventListener("click", async (e) => {
  const link = e.target.closest("li.save-button > a");
  if (!link) return;
  e.preventDefault();
  const thing = link.closest(".thing");
  const saved = thing.classList.contains("saved");
  const res = await fetch(saved ? "/api/unsave" : "/api/save", { method: "POST", body: new URLSearchParams({ id: thing.dataset.fullname }) });
  if (!res.ok) return;
  thing.classList.toggle("saved", !saved);
  link.textContent = saved ? "opslaan" : "verwijderen";
});`;

function page(s: RedditState, title: string, body: string): string {
  return `<!doctype html><html lang="nl"><head><meta charset="utf-8"><title>${esc(title)}</title></head><body>
    <div id="header"><span class="user"><a href="/user/${s.me}/">${s.me}</a></span></div>
    <div class="side"></div><div class="content" role="main">${body}</div><script>${SCRIPT}</script></body></html>`;
}

const SIGNED_OUT = `<!doctype html><html lang="nl"><head><meta charset="utf-8"><title>reddit</title></head><body>
  <div id="header"><span class="user">Wil je meedoen? <a href="/login" class="login-required">Log in</a></span></div></body></html>`;
const NOTHING = `<div id="siteTable" class="sitetable"><p id="noresults" class="error">er lijkt hier niets te zijn</p></div>`;

export interface RedditSite {
  origin: string;
  state: RedditState;
  reset(): void;
  close(): Promise<void>;
}

export async function startReddit(options: { host?: string } = {}): Promise<RedditSite> {
  let state = seedReddit();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://reddit.test");
    const send = (html: string, status = 200) => void (res.writeHead(status, { "content-type": "text/html; charset=utf-8" }), res.end(html));
    const s = state;
    const signedIn = /(?:^|;\s*)reddit_session=([^;]+)/.exec(req.headers.cookie ?? "")?.[1] === s.me;
    if (req.method === "POST") {
      const op = /^\/api\/(save|unsave)$/.exec(url.pathname)?.[1] as "save" | "unsave" | undefined;
      if (!signedIn || !op) return void (res.writeHead(403), res.end());
      const id = new URLSearchParams(await new Promise<string>((r) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => r(b)); })).get("id")!;
      s.writes.push({ op, id });
      s.saved = [...(op === "save" ? [id] : []), ...s.saved.filter((x) => x !== id)];
      return void (res.writeHead(200, { "content-type": "application/json" }), res.end("{}"));
    }
    if (!signedIn) return send(SIGNED_OUT);
    const table = (rows: string[]) => (rows.length ? `<div id="siteTable" class="sitetable">${rows.join("")}</div>` : NOTHING);
    if (url.pathname === "/message/inbox/") {
      const html = page(s, "berichten: inbox", table(s.inbox.map(inboxRow)));
      if (url.searchParams.get("mark") !== "false") for (const m of s.inbox) m.unread = false;
      return send(html);
    }
    const me = /^\/user\/me\/(saved\/)?$/.exec(url.pathname);
    if (me) return void (res.writeHead(302, { location: `/user/${s.me}/${me[1] ?? ""}` }), res.end());
    if (url.pathname === `/user/${s.me}/saved/`) return send(page(s, `opgeslagen door ${s.me}`, table(s.saved.map((id) => thing(s, s.things.find((t) => t.id === id)!, true)))));
    if (url.pathname === `/user/${s.me}/`) return send(page(s, `overzicht voor ${s.me}`, table(s.things.filter((t) => t.author === s.me).map((t) => thing(s, t, true)))));
    const comments = /^\/comments\/([a-z0-9]+)\/(?:[^/]+\/([a-z0-9]+)\/)?$/.exec(url.pathname);
    if (comments) {
      const post = s.things.find((t) => t.id === `t3_${comments[1]}`);
      if (!post) return send(page(s, "niet gevonden", NOTHING), 404);
      const top = s.things.filter((t) => t.post === comments[1] && (comments[2] ? t.id === `t1_${comments[2]}` : !t.parent));
      return send(page(s, post.title, `<div id="siteTable" class="sitetable linklisting">${thing(s, post, false)}</div>
        <div class="commentarea"><div class="sitetable nestedlisting">${top.map((c) => tree(s, c)).join("")}</div></div>`));
    }
    return send(page(s, "niet gevonden", NOTHING), 404);
  });
  await new Promise<void>((resolve) => server.listen(0, options.host ?? "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    origin: `http://${options.host ?? "127.0.0.1"}:${port}`,
    get state() { return state; },
    reset: () => void (state = seedReddit()),
    close: () => new Promise((r) => server.close(() => r())),
  };
}
