import http from "node:http";

export interface ScRow { key: string; clicks: number; impressions: number; position: number }
export interface ScProperty { days: ScRow[]; queries: ScRow[]; pages: ScRow[]; reasons: Array<{ reason: string; source: string; validation: string; pages: number }> }

export interface SearchConsoleState {
  me: string;
  properties: Record<string, ScProperty>;
  seen: string[];
}

/** The rows a table shows before the rest are hidden, as the report pages them. */
const SHOWN = 10;
const day = (n: number) => new Date(Date.UTC(2026, 11, 5 - n)).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

export function seedSearchConsole(): SearchConsoleState {
  const days = Array.from({ length: 90 }, (_, n) => {
    const weekend = [0, 6].includes(new Date(Date.UTC(2026, 11, 5 - n)).getUTCDay());
    const clicks = (weekend ? 6 : 14) + (n < 14 ? 6 : 0) + (n % 3);
    return { key: day(n), clicks, impressions: clicks * 40 + (n % 7) * 11, position: 9 + (n % 5) / 2 };
  });
  return {
    me: "anna.dewit@gmail.com",
    properties: {
      "https://www.bakkerijdevries.nl/": {
        days,
        queries: [
          { key: "oliebollen utrecht", clicks: 61, impressions: 840, position: 2.1 },
          { key: "bakkerij de vries", clicks: 44, impressions: 120, position: 1 },
          { key: "appelflappen bestellen", clicks: 18, impressions: 610, position: 5.4 },
          { key: "kerststol", clicks: 9, impressions: 1930, position: 11.8 },
          { key: "glutenvrij brood utrecht", clicks: 4, impressions: 310, position: 8.2 },
          { key: "bakker open zondag", clicks: 2, impressions: 905, position: 14.6 },
        ],
        pages: [
          { key: "https://www.bakkerijdevries.nl/oliebollen/", clicks: 70, impressions: 1210, position: 3.2 },
          { key: "https://www.bakkerijdevries.nl/", clicks: 48, impressions: 520, position: 1.4 },
          { key: "https://www.bakkerijdevries.nl/bestellen/", clicks: 21, impressions: 700, position: 6 },
          { key: "https://www.bakkerijdevries.nl/kerst/stol/", clicks: 9, impressions: 1880, position: 12.3 },
        ],
        reasons: [
          { reason: "Not found (404)", source: "Website", validation: "Not Started", pages: 41 },
          { reason: "Excluded by ‘noindex’ tag", source: "Website", validation: "Passed", pages: 12 },
          ...Array.from({ length: 8 }, (_, i) => ({ reason: `Page with redirect ${i + 1}`, source: "Website", validation: "Not Started", pages: 8 - i })),
          { reason: "Crawled - currently not indexed", source: "Google systems", validation: "Not Started", pages: 230 },
        ],
      },
      "sc-domain:nieuwewinkel.nl": { days: [], queries: [], pages: [], reasons: [] },
    },
    seen: [],
  };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const thousands = (n: number) => n.toLocaleString("en-US");
const one = (n: number) => (Math.round(n * 10) / 10).toFixed(1);

function shell(me: string, title: string, main: string, property: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title></head><body>
    <nav class="kFp3fc"><div class="rFrNMe"><input type="text" class="whsOnd zHQkBf" autocomplete="off" tabindex="-1" aria-label="${esc(property)}" value="${esc(property)}" role="combobox" aria-haspopup="true" data-initial-value="${esc(property)}"></div></nav>
    <header class="gb_"><a href="https://accounts.google.com/SignOutOptions?hl=en&amp;continue=https://search.google.com/search-console" aria-label="Google Account: Anna de Wit  &#10;(${esc(me)})" role="button"><img alt=""></a></header>
    <div role="main" class="J3Mhlc">${main}</div></body></html>`;
}

const SIGNED_OUT = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Google Search Console</title></head><body>
  <header><a href="https://accounts.google.com/ServiceLogin?service=sitemaps">Sign in</a></header><div role="main"><h1>Improve your performance on Google Search</h1><a href="https://accounts.google.com/ServiceLogin?service=sitemaps">Start now</a></div></body></html>`;

function cards(values: string[]): string {
  const names = ["Total clicks", "Total impressions", "Average CTR", "Average position"];
  return `<div class="vYTWbd">${values.map((v, i) => `<div role="checkbox" class="EiK7Vc"><span jsslot class="CwaK9"><span class="RveJvd snByac"><div class="yIS0Lc"><div class="V3oFR" title="${names[i]}"><span class="DPvwYc Stbprc" aria-hidden="true"><span data-guidedhelpid="toggle_${i}" class="hdXPuc"></span></span><span class="kKiCtc zMKVrd wuCBdd">${names[i]}</span></div><div class="nnLLaf vtZz6e" title="${v}">${v}</div></div></span></span></div>`).join("")}</div>`;
}

const LABELS: Record<string, [string, string]> = { query: ["QUERIES", "Top queries"], page: ["PAGES", "Top pages"], date: ["DAYS", "Date"] };

function performance(p: ScProperty, breakdown: string, numOfDays: number): string {
  const days = p.days.slice(0, numOfDays);
  const scale = numOfDays / 90;
  const rows: ScRow[] = breakdown === "date" ? days : (breakdown === "page" ? p.pages : p.queries).map((r) => ({ ...r, clicks: Math.round(r.clicks * scale * 3), impressions: Math.round(r.impressions * scale * 3) }));
  const clicks = days.reduce((s, r) => s + r.clicks, 0);
  const impressions = days.reduce((s, r) => s + r.impressions, 0);
  const position = days.length ? days.reduce((s, r) => s + r.position, 0) / days.length : 0;
  const [label, head] = LABELS[breakdown] ?? LABELS.query!;
  const th = (l: string, name: string, type: string) => `<th class="ZdiZXe" aria-sort="none" data-label="${l}" data-type="${type}" data-name="${name}"><span jsslot class="npD1Gc"><span>${name}</span></span></th>`;
  const td = (l: string, attr: string, value: string, shown: string) => `<td class="XgRaPc" data-label="${l}" ${attr}="${esc(value)}"><span jsslot class="zRhise"><span class="PkjLuf ">${esc(shown)}<div class="qUFtbf mEONWd"></div></span></span></td>`;
  const body = rows.map((r, i) => `<tr class="nJ0sOc" data-rowid="${i}" tabindex="0"${i >= SHOWN ? ` style="display:none"` : ""}>${
    td(label, "data-string-value", breakdown === "date" ? r.key.toLowerCase() : r.key, r.key)}${
    td("CLICKS", "data-numeric-value", String(r.clicks), thousands(r.clicks))}${
    td("IMPRESSIONS", "data-numeric-value", String(r.impressions), thousands(r.impressions))}${
    td("CTR", "data-numeric-value", one((r.clicks / r.impressions) * 100), `${one((r.clicks / r.impressions) * 100)}%`)}${
    td("POSITION", "data-numeric-value", one(r.position), one(r.position))}</tr>`).join("");
  const table = `<table class="i3WFpf"><thead class="QUcFSc"><tr class="BYcqmc">${th(label, head, breakdown === "date" ? "date" : "string")}${th("CLICKS", "Clicks", "number")}${th("IMPRESSIONS", "Impressions", "number")}${th("CTR", "CTR", "number")}${th("POSITION", "Position", "number")}</tr></thead>${rows.length ? `<tbody>${body}</tbody>` : ""}</table>${rows.length ? `<div class="pager">1-${Math.min(SHOWN, rows.length)} of ${rows.length}</div>` : `<div class="bg1Gn"><div>No data</div></div>`}`;
  return cards([thousands(clicks), thousands(impressions), `${impressions ? one((clicks / impressions) * 100) : "0.0"}%`, one(position)]) + `<div class="CtOYUe">${table}</div>`;
}

function indexing(p: ScProperty): string {
  const notIndexed = p.reasons.reduce((s, r) => s + r.pages, 0);
  const score = `<div class="scorecards"><div data-guidedhelpid="scorecard_0"><span>Not indexed</span><div>${thousands(notIndexed)}</div></div><div data-guidedhelpid="scorecard_1"><span>Indexed</span><div>832</div></div></div>`;
  const rows = p.reasons.map((r, i) => `<tr class="nJ0sOc" data-rowid="${i}"${i >= SHOWN ? ` style="display:none"` : ""}><td class="XgRaPc" data-string-value="${esc(r.reason.toLowerCase())}"><span jsslot class="zRhise"><span class="PkjLuf TRIQvb" title="${esc(r.reason)}">${esc(r.reason)}<div class="qUFtbf"></div></span></span></td><td class="XgRaPc" data-string-value="${esc(r.source.toLowerCase())}"><span jsslot class="zRhise"><span class="PkjLuf ">${esc(r.source)}</span></span></td><td class="XgRaPc" data-sort-value="3"><span jsslot class="zRhise"><span class="PkjLuf TRIQvb"><div class="OOHai"><span class="DPvwYc z1Fb5d" aria-hidden="true"></span>${esc(r.validation)}</div></span></span></td><td class="XgRaPc"><span class="PkjLuf qEpd2e "></span></td><td class="XgRaPc" data-numeric-value="${r.pages}"><span jsslot class="zRhise"><span class="PkjLuf ">${thousands(r.pages)}</span></span></td></tr>`).join("");
  const table = `<h2>Why pages aren’t indexed</h2><table class="i3WFpf"><thead><tr><th>Reason</th><th>Source</th><th>Validation</th><th>Trend</th><th>Pages</th></tr></thead>${rows ? `<tbody>${rows}</tbody>` : ""}</table>`;
  return score + table;
}

export interface SearchConsoleSite {
  origin: string;
  state: SearchConsoleState;
  reset(): void;
  close(): Promise<void>;
}

export async function startSearchConsole(options: { host?: string } = {}): Promise<SearchConsoleSite> {
  let state = seedSearchConsole();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://search.test");
    const send = (status: number, html: string) => void (res.writeHead(status, { "content-type": "text/html; charset=utf-8" }), res.end(html));
    if (req.method !== "GET" && req.method !== "HEAD") return void (res.writeHead(404), res.end());
    const s = state;
    s.seen.push(url.pathname + url.search);
    if (decodeURIComponent(/(?:^|;\s*)gsc=([^;]+)/.exec(req.headers.cookie ?? "")?.[1] ?? "") !== s.me) return send(200, SIGNED_OUT);
    const id = url.searchParams.get("resource_id") ?? Object.keys(s.properties)[0]!;
    const property = s.properties[id];
    if (url.pathname === "/search-console/performance/search-analytics" && property) {
      return send(200, shell(s.me, "Performance on Search results", performance(property, url.searchParams.get("breakdown") ?? "query", Number(url.searchParams.get("num_of_days") ?? "90")), id));
    }
    if (url.pathname === "/search-console/index" && property) return send(200, shell(s.me, "Page indexing", indexing(property), id));
    if (url.pathname === "/search-console" && property) return send(200, shell(s.me, "Overview", "<h1>Overview</h1>", id));
    return send(404, `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Not found</title></head><body><div role="main">Not found</div></body></html>`);
  });
  await new Promise<void>((resolve) => server.listen(0, options.host ?? "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    origin: `http://${options.host ?? "127.0.0.1"}:${port}`,
    get state() { return state; },
    reset: () => void (state = seedSearchConsole()),
    close: () => new Promise((r) => server.close(() => r())),
  };
}
