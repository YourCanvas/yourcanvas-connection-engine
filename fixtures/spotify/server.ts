import http from "node:http";

export interface SpTrack {
  id: string;
  title: string;
  artists: string[];
  album: string;
  duration: string;
  explicit?: boolean;
}

export interface SpState {
  me: { username: string; name: string };
  artists: Record<string, string>;
  albums: Record<string, { name: string; artist: string; kind: "Album" | "Single"; tracks: string[] }>;
  tracks: Record<string, SpTrack>;
  playlists: Record<string, { name: string; owner: string; mine: boolean; tracks: string[] }>;
  shows: Record<string, { name: string; publisher: string }>;
  liked: string[];
  library: Array<{ uri: string; pinned?: boolean }>;
  feed: Array<{ kind: "album" | "episode"; id: string; days: number; title?: string; show?: string }>;
  queries: string[];
  writes: Array<{ op: "addToLibrary" | "removeFromLibrary"; track: string }>;
}

const A = { harbour: "u96iiKpEq8QFdrCPdudWLJ", nova: "lKY9vm9XFGTM4jgUOmPi3m", juniper: "gMPiKbYJ9dEDaivWuVLnro" };
const AL = { tide: "WudplQE4xjPNufJPfulQh5", glass: "imd0eZADtOjpKlXqYGcsQM", boats: "9rA4DaFFK5hjhtIJePOXKg" };
export const SP_TRACKS = {
  lantern: "WfLUGQYS3ENTx1YeNUZxqJ",
  salt: "pCzcdIk0eZxhVeWC4nsgUX",
  breakwater: "LmqImIjHi5G2NZTAYpVFWH",
  greenhouse: "jSp48pXDFJynv6dVVe2Qc7",
  nightBus: "K30xKkg1F3bSJDfQuZSBtf",
  boats: "f0mQ8LlBS68QAMXCICIIrv",
};
export const SP_PLAYLISTS = { cycling: "VTQi01eAiyHXEWvfDgUEOT", focus: "mOZai9F9wqTvJuK6IWkJUB" };
export const SP_ALBUMS = AL;
const SHOW = "B8L86EjFYBw4XA9T3EQWZt";
const EPISODE = "ooVOfPkiRCd5fuXLLzDSn5";

export function seedSpotify(): SpState {
  const T = SP_TRACKS;
  return {
    me: { username: "lantern_listener", name: "Mira" },
    artists: { [A.harbour]: "Harbour Lights", [A.nova]: "Nova Quay", [A.juniper]: "Juniper Marsh" },
    albums: {
      [AL.tide]: { name: "Low Tide Letters", artist: A.harbour, kind: "Album", tracks: [T.lantern, T.salt, T.breakwater] },
      [AL.glass]: { name: "Glasshouse", artist: A.nova, kind: "Album", tracks: [T.greenhouse, T.nightBus] },
      [AL.boats]: { name: "Paper Boats", artist: A.juniper, kind: "Single", tracks: [T.boats] },
    },
    tracks: {
      [T.lantern]: { id: T.lantern, title: "Lantern Weather", artists: [A.harbour], album: AL.tide, duration: "3:41" },
      [T.salt]: { id: T.salt, title: "Salt in the Radio", artists: [A.harbour], album: AL.tide, duration: "4:05" },
      [T.breakwater]: { id: T.breakwater, title: "Breakwater", artists: [A.harbour], album: AL.tide, duration: "2:58" },
      [T.greenhouse]: { id: T.greenhouse, title: "Greenhouse Effect", artists: [A.nova], album: AL.glass, duration: "3:20" },
      [T.nightBus]: { id: T.nightBus, title: "Night Bus Home", artists: [A.nova, A.juniper], album: AL.glass, duration: "3:12", explicit: true },
      [T.boats]: { id: T.boats, title: "Paper Boats", artists: [A.juniper], album: AL.boats, duration: "2:47" },
    },
    playlists: {
      [SP_PLAYLISTS.cycling]: { name: "Sunday Cycling", owner: "Mira", mine: true, tracks: [T.salt, T.nightBus, T.breakwater] },
      [SP_PLAYLISTS.focus]: { name: "Rainy Day Focus", owner: "Spotify", mine: false, tracks: [T.greenhouse, T.lantern] },
    },
    shows: { [SHOW]: { name: "The Allotment Hour", publisher: "Greenfinger Media" } },
    liked: [T.nightBus, T.lantern, T.greenhouse],
    library: [
      { uri: "collection:tracks", pinned: true },
      { uri: `playlist:${SP_PLAYLISTS.cycling}`, pinned: true },
      { uri: `playlist:${SP_PLAYLISTS.focus}` },
      { uri: `album:${AL.tide}` },
      { uri: `artist:${A.harbour}` },
      { uri: `show:${SHOW}` },
    ],
    feed: [
      { kind: "episode", id: EPISODE, days: 2, title: "Winter Beds and Broad Beans", show: SHOW },
      { kind: "album", id: AL.boats, days: 6 },
    ],
    queries: [],
    writes: [],
  };
}

const LISTED_READS = new Set([
  "profileAttributes", "accountAttributes", "libraryV3", "fetchLibraryTracks", "fetchPlaylist", "getAlbum", "searchTracks",
  "queryWhatsNewFeed", "getTrack", "areEntitiesInLibrary", "isCurated", "editablePlaylists",
]);

function answer(s: SpState, op: string, v: Record<string, any>): unknown {
  const track = (id: string) => {
    const t = s.tracks[id]!;
    const album = s.albums[t.album]!;
    return { ...t, artists: t.artists.map((a) => ({ id: a, name: s.artists[a] })), album: { id: t.album, name: album.name }, saved: curated(s, id) };
  };
  const idOf = (uri: string) => String(uri).split(":").pop()!;
  switch (op) {
    case "profileAttributes":
      return { data: { me: { profile: { username: s.me.username, name: s.me.name, avatar: null } } } };
    case "accountAttributes":
      return { data: { me: { account: { product: "PREMIUM", country: "NL" } } } };
    case "libraryV3":
      return { data: { me: { libraryV3: { items: s.library.map(({ uri, pinned }) => {
        const [kind, id] = uri.split(":") as [string, string];
        const [title, subtitle] = kind === "collection" ? ["Liked Songs", `Playlist • ${s.liked.length} songs`]
          : kind === "playlist" ? [s.playlists[id]!.name, `Playlist • ${s.playlists[id]!.owner}`]
            : kind === "album" ? [s.albums[id]!.name, `Album • ${s.artists[s.albums[id]!.artist]}`]
              : kind === "artist" ? [s.artists[id]!, "Artist"]
                : [s.shows[id]!.name, `Podcast • ${s.shows[id]!.publisher}`];
        return { uri: `spotify:${uri}`, title, subtitle, pinned: !!pinned };
      }) } } } };
    case "fetchLibraryTracks":
      return { data: { me: { library: { tracks: { items: s.liked.map(track) } } } } };
    case "fetchPlaylist": {
      const p = s.playlists[idOf(v.uri)];
      return p ? { data: { playlistV2: { name: p.name, owner: p.owner, items: p.tracks.map(track) } } } : { data: { playlistV2: { __typename: "NotFound" } } };
    }
    case "getAlbum": {
      const a = s.albums[idOf(v.uri)];
      return a ? { data: { albumUnion: { name: a.name, artist: s.artists[a.artist], items: a.tracks.map(track) } } } : { data: { albumUnion: { __typename: "NotFound" } } };
    }
    case "searchTracks": {
      const q = String(v.searchTerm).toLowerCase();
      const found = Object.keys(s.tracks).filter((id) => {
        const t = s.tracks[id]!;
        return t.title.toLowerCase().includes(q) || t.artists.some((a) => s.artists[a]!.toLowerCase().includes(q));
      });
      return { data: { searchV2: { tracksV2: { items: found.map(track) } } } };
    }
    case "queryWhatsNewFeed":
      return { data: { whatsNewFeedItems: { items: s.feed.map((f) => f.kind === "album"
        ? { kind: "album", id: f.id, title: s.albums[f.id]!.name, by: { href: `/artist/${s.albums[f.id]!.artist}`, name: s.artists[s.albums[f.id]!.artist] }, type: s.albums[f.id]!.kind, days: f.days }
        : { kind: "episode", id: f.id, title: f.title, by: { href: `/show/${f.show}`, name: s.shows[f.show!]!.name }, type: "Episode", days: f.days }) } } };
    case "getTrack": {
      const id = idOf(v.uri);
      return s.tracks[id] ? { data: { trackUnion: track(id) } } : { data: { trackUnion: { __typename: "NotFound" } } };
    }
    case "areEntitiesInLibrary":
      return { data: { lookup: (v.uris as string[]).map((u) => ({ isSaved: s.liked.includes(idOf(u)) })) } };
    case "isCurated":
      return { data: { lookup: (v.uris as string[]).map((u) => ({ isCurated: curated(s, idOf(u)) })) } };
    case "editablePlaylists": {
      const id = idOf(v.uri);
      return { data: { me: { editablePlaylists: { items: Object.entries(s.playlists).filter(([, p]) => p.mine).map(([pid, p]) => ({ id: pid, name: p.name, contains: p.tracks.includes(id) })) } } } };
    }
  }
  return null;
}

const curated = (s: SpState, id: string) => s.liked.includes(id) || Object.values(s.playlists).some((p) => p.mine && p.tracks.includes(id));

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const PIXEL = "data:image/gif;base64,R0lGODlhAQABAAAAACw=";

const SCRIPT = `
const PIXEL = ${JSON.stringify(PIXEL)};
const esc = ${esc.toString()};
const query = (operationName, variables = {}) => fetch("/pathfinder/v2/query", {
  method: "POST", headers: { "content-type": "application/json;charset=UTF-8", accept: "application/json" },
  body: JSON.stringify({ variables, operationName, extensions: { persistedQuery: { version: 1, sha256Hash: "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0" } } }),
}).then((r) => (r.ok ? r.json() : Promise.reject(new Error(operationName))));
const when = (days) => {
  const d = new Date(Date.now() - days * 864e5);
  return d.toLocaleDateString("en-US", d.getFullYear() === new Date().getFullYear() ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
};
const heart = (saved, title) => '<button type="button" aria-checked="' + saved + '" aria-label="' + (saved ? "Add to playlist" : "Save to Your Library") + '" data-encore-id="buttonTertiary" tabindex="-1"><span aria-hidden="true"><svg data-encore-id="icon" role="img" aria-hidden="true" viewBox="0 0 16 16"><path d="M1.69 2A4.582 4.582 0 0 1 8 2.023"></path></svg></span></button>';
function row(t, i, withAlbum) {
  const explicit = t.explicit ? '<span aria-label="Explicit" title="Explicit" role="img"><span aria-hidden="true">E</span></span>' : "";
  const artists = '<span>' + t.artists.map((a) => '<a draggable="true" dir="auto" href="/artist/' + a.id + '" tabindex="-1">' + esc(a.name) + "</a>").join(", ") + "</span>";
  return '<div role="row" aria-rowindex="' + (i + 2) + '" aria-selected="false"><div data-testid="tracklist-row" role="presentation" draggable="true">'
    + '<div role="gridcell" aria-colindex="1" tabindex="-1"><div><span data-encore-id="text">' + (i + 1) + "</span></div></div>"
    + '<div role="gridcell" aria-colindex="2" tabindex="-1"><img aria-hidden="false" draggable="false" loading="eager" src="' + PIXEL + '" alt="" width="40" height="40">'
    + '<div><a draggable="false" data-testid="internal-track-link" href="/track/' + t.id + '" tabindex="-1"><div data-encore-id="text" dir="auto">' + esc(t.title) + "</div></a>"
    + '<span data-encore-id="text">' + explicit + artists + "</span></div></div>"
    + (withAlbum ? '<div role="gridcell" aria-colindex="3" tabindex="-1"><span data-encore-id="text"><a draggable="true" href="/album/' + t.album.id + '" tabindex="-1">' + esc(t.album.name) + "</a></span></div>" : "")
    + '<div role="gridcell" aria-colindex="' + (withAlbum ? 4 : 3) + '" tabindex="-1">' + heart(t.saved, t.title) + '<div data-encore-id="text">' + t.duration + "</div>"
    + '<button type="button" aria-haspopup="menu" aria-label="More options for ' + esc(t.title) + '" data-testid="more-button" tabindex="-1" data-encore-id="buttonTertiary"></button></div>'
    + "</div></div>";
}
const grid = (testid, rows, withAlbum) => '<div role="grid" aria-rowcount="' + (rows.length + 1) + '" data-testid="' + testid + '">'
  + '<div role="presentation"><div role="row" aria-rowindex="1"><div role="columnheader">#</div><div role="columnheader">Title</div></div></div>'
  + '<div role="presentation">' + rows.map((t, i) => row(t, i, withAlbum)).join("") + "</div></div>";
const header = (title) => '<div data-testid="entity-header"><span data-testid="entityTitle"><h1 data-encore-id="text" dir="auto">' + esc(title) + "</h1></span></div>";
const nothing = (title, line) => '<section><svg data-encore-id="icon" role="img" aria-hidden="true" viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 0 20"></path></svg><h1 data-encore-id="text">' + esc(title) + '</h1><p data-encore-id="text">' + esc(line) + "</p></section>";
const main = (html) => (document.querySelector(".main-view-container main").innerHTML = html);

async function library() {
  const { data } = await query("libraryV3", { filters: [], order: null, textFilter: "", features: ["LIKED_SONGS", "YOUR_EPISODES"], limit: 50, offset: 0 });
  document.querySelector("nav [role=grid]").innerHTML = '<div role="presentation">' + data.me.libraryV3.items.map((it, i) => {
    const pin = it.pinned ? '<svg data-encore-id="icon" role="img" aria-hidden="false" aria-label="Pinned" viewBox="0 0 16 16"><path d="M8.822.797a2.72 2.72 0 0 1 3.847 0"></path></svg>' : "";
    return '<div role="row" aria-rowindex="' + (i + 1) + '" aria-selected="false"><div role="gridcell" aria-colindex="1" tabindex="-1">'
      + '<div data-encore-id="listRow" role="group" aria-labelledby="listrow-title-' + it.uri + " listrow-subtitle-" + it.uri + '"><div><img src="' + PIXEL + '" alt="" width="48" height="48"></div>'
      + '<div><p id="listrow-title-' + it.uri + '" data-encore-id="text" dir="auto"><span>' + esc(it.title) + "</span></p>"
      + '<div><p id="listrow-subtitle-' + it.uri + '" data-encore-id="text" dir="auto">' + pin + "<span>" + esc(it.subtitle) + "</span></p></div></div></div></div></div>";
  }).join("") + "</div>";
}

async function page() {
  const path = location.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  if (path[0] === "collection" && path[1] === "tracks") {
    const { data } = await query("fetchLibraryTracks", { offset: 0, limit: 50 });
    const items = data.me.library.tracks.items;
    return main('<section data-testid="playlist-page">' + (items.length ? header("Liked Songs") + grid("playlist-tracklist", items, true)
      : '<section><h1 data-encore-id="text">Songs you like will appear here</h1><p data-encore-id="text">Save songs by tapping the heart icon.</p><a href="/search">Find songs</a></section>') + "</section>");
  }
  if (path[0] === "playlist") {
    const { data } = await query("fetchPlaylist", { uri: "spotify:playlist:" + path[1], offset: 0, limit: 25 });
    if (!data.playlistV2.name) return main(nothing("Couldn't find that playlist", "Search for something else?"));
    return main('<section data-testid="playlist-page">' + header(data.playlistV2.name) + grid("playlist-tracklist", data.playlistV2.items, true) + "</section>");
  }
  if (path[0] === "album") {
    const { data } = await query("getAlbum", { uri: "spotify:album:" + path[1], locale: "", offset: 0, limit: 50 });
    if (!data.albumUnion.name) return main(nothing("Couldn't find that album", "Search for something else?"));
    return main('<section data-testid="album-page">' + header(data.albumUnion.name) + grid("track-list", data.albumUnion.items, false) + "</section>");
  }
  if (path[0] === "search" && path[2] === "tracks") {
    const { data } = await query("searchTracks", { searchTerm: path[1], offset: 0, limit: 100, numberOfTopResults: 20, includeAudiobooks: true });
    const items = data.searchV2.tracksV2.items;
    if (!items.length) return main(nothing('No results found for "' + path[1] + '"', "Please make sure your words are spelled correctly, or use fewer or different keywords."));
    return main('<div data-testid="infinite-scroll-list" role="presentation">' + grid("search-tracks", items, true) + "</div>");
  }
  if (path[0] === "content-feed") {
    const { data } = await query("queryWhatsNewFeed", { offset: 0, limit: 20, onlyUnPlayedItems: false, includedContentTypes: [] });
    const items = data.whatsNewFeedItems.items;
    if (!items.length) return main(nothing("We don't have any updates for you yet", "When there's news, like a new release from an artist you follow, we'll show it here."));
    return main('<section><h1 data-encore-id="text">What\\'s New</h1><div data-testid="infinite-scroll-list">' + items.map((it) => '<div role="listitem"><div>'
      + '<img src="' + PIXEL + '" alt="" width="112" height="112"><div><a href="/' + it.kind + "/" + it.id + '" draggable="true"><span data-encore-id="text">' + esc(it.title) + "</span></a>"
      + '<div><a href="' + it.by.href + '">' + esc(it.by.name) + "</a></div>"
      + '<div><span data-encore-id="text">' + it.type + '</span><span> • </span><span data-encore-id="text">' + when(it.days) + "</span></div></div></div></div>").join("") + "</div></section>");
  }
  if (path[0] === "track") return trackPage(path[1]);
  main('<section><h1 data-encore-id="text">Good evening</h1></section>');
}

async function trackPage(id) {
  const uri = "spotify:track:" + id;
  const [{ data }, curated] = await Promise.all([query("getTrack", { uri }), query("isCurated", { uris: [uri] })]);
  const t = data.trackUnion;
  if (!t.title) return main(nothing("Couldn't find that track", "Search for something else?"));
  main('<section data-testid="track-page">' + header(t.title).replace("</span></div>", '</span><div><a href="/artist/' + t.artists[0].id + '">' + esc(t.artists[0].name) + '</a> • <a href="/album/' + t.album.id + '">' + esc(t.album.name) + "</a> • " + t.duration + "</div></div>")
    + '<div data-testid="action-bar"><div data-testid="action-bar-row"><div data-testid="action-bar-row-actions">'
    + '<button type="button" data-testid="play-button" aria-label="Play" data-encore-id="buttonPrimary"></button>'
    + heart(curated.data.lookup[0].isCurated, t.title)
    + '<button type="button" aria-haspopup="menu" aria-label="More options for ' + esc(t.title) + '" data-testid="more-button" data-encore-id="buttonTertiary"></button>'
    + "</div></div></div></section>");
  const button = document.querySelector("[data-testid=action-bar-row-actions] > button[aria-checked]");
  const set = (on) => (button.setAttribute("aria-checked", String(on)), button.setAttribute("aria-label", on ? "Add to playlist" : "Save to Your Library"));
  button.addEventListener("click", async () => {
    if (button.getAttribute("aria-checked") === "false") {
      await query("addToLibrary", { libraryItemUris: [uri] });
      return set(true);
    }
    // A song saved anywhere: its heart opens the list of where it is saved.
    const [liked, own] = await Promise.all([query("areEntitiesInLibrary", { uris: [uri] }), query("editablePlaylists", { uri, offset: 0, limit: 50 })]);
    const entries = [{ name: "Liked Songs", img: "/liked-songs/liked-songs-64.png", on: liked.data.lookup[0].isSaved, liked: true }]
      .concat(own.data.me.editablePlaylists.items.map((p) => ({ name: p.name, img: "/mosaic/640/" + p.id, on: p.contains })));
    document.body.insertAdjacentHTML("beforeend", '<div id="context-menu" data-testid="context-menu"><form role="dialog" aria-label="Add to playlist"><ul role="menu">'
      + entries.map((e, i) => '<li role="presentation"><div role="menuitemcheckbox" aria-checked="' + e.on + '" tabindex="0" data-i="' + i + '"><img src="' + e.img + '" alt="" width="32" height="32"><span>' + esc(e.name) + "</span></div></li>").join("")
      + '</ul><div><button type="button" data-encore-id="buttonSecondary">Cancel</button><button type="submit" data-encore-id="buttonPrimary">Done</button></div></form></div>');
    const menu = document.getElementById("context-menu");
    menu.querySelectorAll("[role=menuitemcheckbox]").forEach((box) => box.addEventListener("click", () => box.setAttribute("aria-checked", String(box.getAttribute("aria-checked") !== "true"))));
    menu.querySelector("button[type=button]").addEventListener("click", () => menu.remove());
    menu.querySelector("form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const likedBox = menu.querySelector("[data-i='0']");
      if (entries[0].on && likedBox.getAttribute("aria-checked") === "false") await query("removeFromLibrary", { libraryItemUris: [uri] });
      menu.remove();
      const after = await query("isCurated", { uris: [uri] });
      set(after.data.lookup[0].isCurated);
    });
  });
}

(async () => {
  await fetch("/v1/clienttoken", { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ client_data: { client_version: "1.2.80.123.g0a1b2c3d", js_sdk_data: {} } }) }).then((r) => r.json());
  const [{ data }] = await Promise.all([query("profileAttributes"), query("accountAttributes")]);
  document.querySelector("[data-testid=top-bar]").innerHTML = '<button type="button" data-testid="user-widget-link" aria-label="' + esc(data.me.profile.name) + '" data-encore-id="buttonTertiary"><figure><div>' + esc(data.me.profile.name[0]) + "</div></figure></button>";
  await Promise.allSettled([library(), page()]);
})();
`;

function shell(): string {
  return `<!doctype html><html lang="en" dir="ltr"><head><meta charset="utf-8"><title>Spotify – Web Player</title>
<style>body{margin:0;font:14px sans-serif}#main{display:grid;grid-template-columns:320px 1fr;grid-template-rows:56px calc(100vh - 56px);height:100vh}
[data-testid=top-bar]{grid-column:1/3}nav [data-overlayscrollbars-viewport],.main-view-container [data-overlayscrollbars-viewport]{height:100%;overflow-y:auto}
[role=row]{min-height:56px}#context-menu{position:fixed;top:120px;left:420px;background:#fff;border:1px solid #ccc}</style></head>
<body><div id="main"><div data-testid="top-bar"></div>
<nav aria-label="Main"><div id="Desktop_LeftSidebar_Id"><div data-overlayscrollbars-viewport><div role="grid" aria-label="Your Library"></div></div></div></nav>
<div class="main-view-container"><div data-overlayscrollbars-viewport><main></main></div></div></div>
<script>${SCRIPT}</script></body></html>`;
}

const SIGNED_OUT = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Spotify – Web Player</title></head><body>
<div id="main"><div data-testid="top-bar"><button type="button" data-testid="signup-button">Sign up</button><button type="button" data-testid="login-button">Log in</button></div>
<main><section><h1>Create your first playlist</h1><p>It's easy, we'll help you.</p></section></main></div></body></html>`;

export interface SpotifySite {
  origin: string;
  state: SpState;
  reset(): void;
  close(): Promise<void>;
}

export async function startSpotify(options: { host?: string } = {}): Promise<SpotifySite> {
  let state = seedSpotify();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://spotify.test");
    const s = state;
    const signedIn = /(?:^|;\s*)sp_dc=([^;]+)/.exec(req.headers.cookie ?? "")?.[1] === s.me.username;
    const json = (status: number, body: unknown) => void (res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }), res.end(JSON.stringify(body)));
    if (req.method === "POST") {
      const text = await new Promise<string>((r) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => r(b)); });
      if (url.pathname === "/v1/clienttoken") return json(200, { response_type: "RESPONSE_GRANTED_TOKEN_RESPONSE", granted_token: { token: "test-client-token", expires_after_seconds: 1209600 } });
      if (url.pathname !== "/pathfinder/v2/query") return json(404, { error: "not found" });
      if (!signedIn) return json(401, { error: { status: 401, message: "No token provided" } });
      const body = JSON.parse(text) as { operationName: string; variables: Record<string, any> };
      const op = body.operationName;
      s.queries.push(op);
      if (op === "addToLibrary" || op === "removeFromLibrary") {
        for (const uri of body.variables.libraryItemUris as string[]) {
          const id = uri.split(":").pop()!;
          s.writes.push({ op, track: id });
          s.liked = op === "addToLibrary" ? [id, ...s.liked.filter((t) => t !== id)] : s.liked.filter((t) => t !== id);
        }
        return json(200, { data: { [op]: { __typename: "ok" } } });
      }
      const data = LISTED_READS.has(op) ? answer(s, op, body.variables ?? {}) : null;
      return data ? json(200, data) : json(400, { errors: [{ message: "PersistedQueryNotFound" }] });
    }
    if (req.method !== "GET") return void (res.writeHead(405), res.end());
    if (url.pathname.startsWith("/liked-songs/") || url.pathname.startsWith("/mosaic/")) {
      return void (res.writeHead(200, { "content-type": "image/gif" }), res.end(Buffer.from(PIXEL.split(",")[1]!, "base64")));
    }
    if (!/^\/(?:$|collection\/tracks$|playlist\/|album\/|track\/|search\/|content-feed$)/.test(url.pathname)) return void (res.writeHead(404), res.end());
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(signedIn ? shell() : SIGNED_OUT);
  });
  await new Promise<void>((resolve) => server.listen(0, options.host ?? "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    origin: `http://${options.host ?? "127.0.0.1"}:${port}`,
    get state() {
      return state;
    },
    reset: () => void (state = seedSpotify()),
    close: () => new Promise((r) => (server.closeAllConnections(), server.close(() => r()))),
  };
}
