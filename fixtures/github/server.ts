import http from "node:http";

export interface GhPull { repo: string; number: number; title: string; author: string; opened: string; draft?: boolean; checks?: string; comments?: number; reviewer?: string; team?: string }
export interface GhIssue { repo: string; number: number; title: string; author: string; updated: string; labels: string[]; comments?: number; assignee: string; closed?: boolean }
export interface GhNote { id: string; repo: string; sub: string; title: string; at: string; unread: boolean; href: string; kind: "ci-failed" | "ci-ok" | "alert" | "release" | "mention" }

export interface GitHubState {
  me: string;
  pulls: GhPull[];
  issues: GhIssue[];
  notes: GhNote[];
  seen: string[];
  writes: Array<{ op: "done" | "close"; id: string }>;
}

export const PAGE = 3;

export function seedGitHub(): GitHubState {
  return {
    me: "annadewit",
    pulls: [
      { repo: "bakkerij/webshop", number: 498, title: "Webhooks voor bestellingen", author: "emrekaya", opened: "2026-12-03T09:12:00Z", checks: "2/2 checks passing", comments: 3, reviewer: "annadewit" },
      { repo: "bakkerij/webshop", number: 503, title: "Facturen via sqlc", author: "kubanowak", opened: "2026-12-05T14:30:00Z", checks: "1/3 checks passing", reviewer: "annadewit" },
      { repo: "bakkerij/api", number: 507, title: "Rate limits per klant", author: "meilin", opened: "2026-12-06T08:05:00Z", reviewer: "annadewit" },
      { repo: "bakkerij/api", number: 511, title: "Flaky test in de kassa", author: "ravipatel", opened: "2026-12-06T16:40:00Z", draft: true, reviewer: "annadewit" },
      { repo: "bakkerij/app", number: 640, title: "React Native 0.82", author: "joris030", opened: "2026-12-04T10:00:00Z", team: "bakkerij/mobiel" },
    ],
    issues: [
      { repo: "bakkerij/webshop", number: 1176, title: "Btw op verzendkosten klopt niet", author: "thijsdb", updated: "2026-12-07T11:20:00Z", labels: ["bug", "prio:hoog"], comments: 4, assignee: "annadewit" },
      { repo: "bakkerij/api", number: 2290, title: "Bestellingen naar UUID's", author: "annadewit", updated: "2026-12-06T09:00:00Z", labels: [], assignee: "annadewit" },
      { repo: "bakkerij/webshop", number: 1179, title: "Schermlezer leest totaal niet voor", author: "amaowusu", updated: "2026-12-05T15:45:00Z", labels: ["bug", "prio:laag"], comments: 1, assignee: "lin" },
    ],
    notes: [
      { id: "NT_ci_3", repo: "bakkerij/webshop", sub: "ci #812", title: "ci workflow run failed for main branch", at: "2026-12-07T02:14:00Z", unread: true, href: "https://github.com/bakkerij/webshop/actions/runs/47839998491", kind: "ci-failed" },
      { id: "NT_rel_2", repo: "jackc/pgx", sub: "v5.8.0", title: "v5.8.0", at: "2026-12-06T21:00:00Z", unread: true, href: "https://github.com/jackc/pgx/releases/tag/v5.8.0", kind: "release" },
      { id: "NT_ci_2", repo: "bakkerij/api", sub: "deploy #77", title: "deploy workflow run succeeded for main branch", at: "2026-12-06T18:00:00Z", unread: false, href: "https://github.com/bakkerij/api/actions/runs/47839998400", kind: "ci-ok" },
      { id: "NT_dep_1", repo: "bakkerij/webshop", sub: "", title: "Your repository has a dependency with a high severity vulnerability: axios", at: "2026-12-06T12:00:00Z", unread: true, href: "https://github.com/bakkerij/webshop/security/dependabot/14", kind: "alert" },
      { id: "NT_ci_1", repo: "bakkerij/api", sub: "ci #2301", title: "ci workflow run failed for release/3.13 branch", at: "2026-12-05T23:40:00Z", unread: false, href: "https://github.com/bakkerij/api/actions/runs/47839998300", kind: "ci-failed" },
      { id: "NT_men_1", repo: "bakkerij/api", sub: "#2290", title: "Bestellingen naar UUID's", at: "2026-12-05T10:00:00Z", unread: true, href: "https://github.com/bakkerij/api/issues/2290", kind: "mention" },
      { id: "NT_ci_0", repo: "bakkerij/app", sub: "e2e #91", title: "e2e workflow run failed for dark-mode branch", at: "2026-12-04T08:30:00Z", unread: false, href: "https://github.com/bakkerij/app/actions/runs/47839998200", kind: "ci-failed" },
      { id: "NT_ci_x", repo: "bakkerij/app", sub: "ci #90", title: "ci workflow run failed for v2.0 branch", at: "2026-12-03T08:30:00Z", unread: false, href: "https://github.com/bakkerij/app/actions/runs/47839998100", kind: "ci-failed" },
      { id: "NT_rel_1", repo: "sqlc-dev/sqlc", sub: "v1.30.1", title: "v1.30.1", at: "2026-12-02T09:00:00Z", unread: false, href: "https://github.com/sqlc-dev/sqlc/releases/tag/v1.30.1", kind: "release" },
    ],
    seen: [],
    writes: [],
  };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const day = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const svg = (cls: string, label?: string) => `<svg ${label ? `aria-label="${label}" role="img"` : `aria-hidden="true"`} height="16" viewBox="0 0 16 16" width="16" class="${cls}"><path d="M0 0h16v16H0z"></path></svg>`;

/** GitHub's own rules for a notification's actions: hidden, shown while its row is hovered or holds the focus. */
const STYLE = `.d-none{display:none!important}.d-flex{display:flex}@media (min-width:768px){.d-md-none{display:none!important}.d-md-flex{display:flex!important}.d-md-inline{display:inline!important}}
.list-style-none{list-style:none!important}.position-absolute{position:absolute!important}.top-0{top:0!important}.bottom-0{bottom:0!important}.right-0{right:0!important}.position-relative{position:relative!important}
.notifications-list-item:hover .notification-list-item-actions,.notifications-list-item:focus-within .notification-list-item-actions{display:flex!important}
.notifications-list-item:hover .notification-list-item-actions-responsive,.notifications-list-item:focus-within .notification-list-item-actions-responsive{display:none!important}`;

const SCRIPT = `
document.addEventListener("submit", async (e) => {
  const form = e.target.closest(".js-notification-action form");
  if (!form) return;
  e.preventDefault();
  const res = await fetch(form.action, { method: "POST", body: new URLSearchParams(new FormData(form)) });
  // From a notification's bar, GitHub goes back to the inbox; in the inbox, the row goes.
  if (res.ok && form.dataset.redirectToInboxOnSubmit) location.href = "/notifications";
  else if (res.ok && form.dataset.update) form.closest("li.notifications-list-item").remove();
});
document.addEventListener("click", async (e) => {
  const button = e.target.closest("[data-testid=markdown-editor-footer] [data-component=ButtonGroup] > :first-child > button");
  if (!button || button.textContent.trim() !== "Close issue") return;
  const issue = document.querySelector("[data-issue]").dataset.issue;
  const res = await fetch("/_graphql", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: "closeIssue", variables: { issue } }) });
  if (!res.ok) return;
  for (const label of document.querySelectorAll("span[data-testid=header-state]")) { label.dataset.status = "closed"; label.querySelector("span").textContent = "Closed"; }
  button.querySelector("[data-component=text]").textContent = "Reopen issue";
});`;

function shell(me: string, title: string, main: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="user-login" content="${esc(me)}"><title>${esc(title)}</title><style>${STYLE}</style></head><body class="logged-in">
    <header class="AppHeader"><a href="/">GitHub</a><a href="/notifications">Notifications</a><img class="avatar circle" alt="@${esc(me)}"></header>
    <main>${main}</main><script>${SCRIPT}</script></body></html>`;
}

const SIGNED_OUT = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="user-login" content=""><title>Sign in to GitHub</title></head><body class="logged-out">
  <main><form action="/session" method="post"><label for="login_field">Username or email address</label><input type="text" name="login" id="login_field"><input type="password" name="password"><a href="/password_reset">Forgot password?</a></form></main></body></html>`;

/** The list view's empty list: a Blankslate, in an item of the list on the pull requests page, beside it on the issues page. */
const blank = (what: string) => `<div class="" role="status"><div class="prc-Blankslate-Container-Vr9Ce"><div class="prc-Blankslate-Blankslate-Eihy3" data-component="Blankslate" data-size="medium">
  <h2 class="Blankslate-Heading" data-component="Blankslate.Heading">No ${what} matched your search</h2><p data-component="Blankslate.Description">Try a different search query.</p></div></div></div>`;

function listView(items: string[], empty: string, base: string, q: string, page: number, total: number, issues = false): string {
  const next = page * PAGE < total
    ? `<nav aria-label="Pagination" class="prc-Pagination-Pagination"><a class="prc-Pagination-Page" data-component="Pagination.NextPage" rel="next" href="${base}?q=${encodeURIComponent(q)}&amp;page=${page + 1}" aria-label="Next Page">Next</a></nav>`
    : `<nav aria-label="Pagination" class="prc-Pagination-Pagination"><span aria-disabled="true">Next</span></nav>`;
  // The pull requests page's list is the ul itself; the issues page's is a div around it.
  const list = issues
    ? `<div class="ul__5IxUHb" tabindex="-1" data-listview-component="items-list" data-density="default" aria-busy="false">${items.length ? `<ul role="list">${items.join("")}</ul>` : blank(empty)}</div>`
    : `<ul class="ul__5IxUHb" role="list" data-listview-component="items-list" data-density="default" aria-busy="false">${items.length ? items.join("") : `<li tabindex="0">${blank(empty)}</li>`}</ul>`;
  return `<react-app app-name="repo" data-ssr="true"><div class="container__Gh">${issues ? states(base, q, total) : ""}${list}${next}</div></react-app>`;
}

function states(base: string, q: string, open: number): string {
  const tab = (name: string, count: number, current: boolean) => `<li><a class="container__OP-V2v${current ? " selected__fg2bAE" : ""} prc-Text-Text-9mHv3" data-component="Text"${current ? ` aria-current="true"` : ""} href="${base}?q=${encodeURIComponent(q)}"><div class="title__rNyZbX">${name}</div><span aria-hidden="true" data-variant="secondary" data-component="CounterLabel" class="count__t8HWhO prc-CounterLabel-CounterLabel-X-kRU">${count.toLocaleString("en-US")}</span><span class="prc-VisuallyHidden-VisuallyHidden-Q0qSB">&nbsp;(${count.toLocaleString("en-US")})</span></a></li>`;
  return `<ul class="stateFilters__hwDIsq" aria-label="Filter issues by state">${tab("Open", open, true)}${tab("Closed", 0, false)}</ul>`;
}

function pullRow(p: GhPull, i: number): string {
  const link = `https://github.com/${p.repo}/pull/${p.number}`;
  const checks = p.checks ? `<span class="inlineChecksBadge__d-XZCQ"><span aria-hidden="true">·</span><button data-component="Button" type="button" data-testid="checks-status-badge-button" aria-label="${p.checks}" tabindex="-1">${svg("octicon octicon-check")}<span>${p.checks.split(" ")[0]}</span></button></span>` : "";
  const comments = p.comments ? `<div class="container__1MF1B1"><div class="metadata__lB1fsH">${svg("octicon octicon-comment", `${p.comments} comments`)} ${p.comments}</div></div>` : `<div class="container__1MF1B1"></div>`;
  return `<li id="list-view-node-${i}" class="listItem__X41oTe" tabindex="0" aria-label="${esc(p.title)}. More information available below.">
    <div class="container__mDVuhO" data-listview-item-title-container="true"><h4 class="heading__fzQskI"><a class="titleLink__-u2mid" href="${link}" data-hovercard-type="pull_request" data-testid="listitem-title-link" tabindex="-1"><span><span class="prc-Text-Text-9mHv3" data-component="Text">${esc(p.title)}</span></span></a></h4><span class="trailingBadgesContainer__4AEjpg"></span></div>
    <div class="container__Woawlr"><div class="leadingElement__ZOiMmy"><span>${svg(`octicon ${p.draft ? "octicon-git-pull-request-draft" : "octicon-git-pull-request"}`, p.draft ? "Draft pull request" : "Open pull request")}</span></div></div>
    <div class="container__VGL_Vt"><div class="inner__Rm1Enx"><div class="container__W45oI6 description__mZjLFE"><span><button type="button" class="filterLink__OXCGsP" data-testid="repo-filter-link" aria-label="Filter by repository ${p.repo}" tabindex="-1">${p.repo}</button><span>#${p.number}</span></span><span data-testid="timestamp-container"><span aria-hidden="true">·</span><button type="button" data-testid="author-filter-link" aria-label="Filter by author ${p.author}" tabindex="-1">${p.author}</button><span> opened </span><relative-time data-component="RelativeTime" datetime="${p.opened.replace("Z", ".000Z")}" title="${day(p.opened)}">${day(p.opened)}</relative-time></span>${checks}</div></div></div>
    ${comments}</li>`;
}

function issueRow(x: GhIssue, i: number): string {
  const link = `https://github.com/${x.repo}/issues/${x.number}`;
  const labels = x.labels.map((l) => `<button type="button" class="filterLink__ywNfwR" aria-label="Filter by label ${l}" data-telemetry-action="dashboard.lists.filter_label" tabindex="-1"><span class="prc-Token-IssueLabel-2IazM"><span class="prc-Token-TokenTextContainer-cOUaD"><span class="prc-Text-Text-9mHv3" data-component="Text">${l}</span></span></span></button>`).join("");
  return `<li id="list-view-node-${i}" class="listItem__X41oTe" tabindex="0" aria-label="${esc(x.title)}. More information available below.">
    <div class="container__mDVuhO" data-listview-item-title-container="true"><h4 class="heading__fzQskI"><a class="inlineCodeTitle__kWY7pC" href="${link}" data-testid="issue-listitem-title-link" tabindex="-1"><span><span class="prc-Text-Text-9mHv3" data-component="Text">${esc(x.title)}</span></span></a></h4><span class="trailingBadgesContainer__4AEjpg">${labels}</span></div>
    <div class="container__Woawlr"><div class="leadingElement__ZOiMmy">${svg("octicon octicon-issue-opened", "Open issue")}</div></div>
    <div class="container__VGL_Vt"><div class="inner__Rm1Enx"><div class="container__W45oI6"><span>${x.repo}#${x.number}</span><span> · <span>by </span><button type="button" class="authorLink__jEE_DC" data-testid="author-filter-link" data-hovercard-url="/users/${x.author}/hovercard" data-hovercard-type="user" tabindex="-1"><span class="prc-VisuallyHidden-VisuallyHidden-Q0qSB">Filter by author </span>${x.author}</button> <span>opened</span> <relative-time data-testid="issue-activity-timestamp" datetime="2026-11-30T09:00:00.000Z">on Nov 30</relative-time></span><span data-testid="updated-at"> · Updated <relative-time data-component="RelativeTime" datetime="${x.updated.replace("Z", ".000Z")}" title="${day(x.updated)}">on ${day(x.updated)}</relative-time></span></div></div></div>
    <div class="container__1MF1B1 metadataContainer__NZBoVo">${x.comments ? `<div class="metadata__lB1fsH secondary__A3WMMH metadataCell__b4mKQc">${svg("octicon octicon-comment", `${x.comments} comments`)} ${x.comments}</div>` : ""}<div class="metadata__lB1fsH alignRight__Yldhd0"></div></div></li>`;
}

const ICON: Record<GhNote["kind"], string> = {
  "ci-failed": "octicon octicon-x color-fg-danger", "ci-ok": "octicon octicon-check color-fg-success", alert: "octicon octicon-alert color-fg-severe",
  release: "octicon octicon-tag color-fg-muted", mention: "octicon octicon-issue-opened color-fg-open",
};

/** A row's actions, each a form that posts the row's id: Done and Unsubscribe, as GitHub draws them twice (wide and narrow). */
function noteActions(n: GhNote, cls: string, wide: boolean): string {
  const action = (li: string, path: string, label: string, slug: string) => `<li class="js-notification-action ${li} mr-2"><span class="d-flex"><form data-status="archived" data-update="true" data-turbo="false" action="${path}" accept-charset="UTF-8" method="post"><input type="hidden" name="authenticity_token" value="t0k3n"><input type="hidden" name="notification_ids[]" value="${n.id}"><button type="submit" aria-label="${label}" id="action-${n.id}-${slug}" class="btn px-2"${wide ? ` aria-describedby="tooltip-${slug}-${n.id}"` : ""}><span class="text-center d-inline-block" style="width:16px">${svg("octicon")}</span></button></form></span></li>`;
  return `<ul class="${cls} d-flex list-style-none mr-2 flex-items-center">${action("notification-action-mark-archived", "/notifications/beta/archive", "Done", "done")}${action("notification-action-unsubscribe", "/notifications/beta/unsubscribe", "Unsubscribe", "unsubscribe")}</ul>`;
}

function noteRow(n: GhNote): string {
  const time = `<relative-time datetime="${n.at}" class="no-wrap" title="${day(n.at)}">${day(n.at)}</relative-time>`;
  return `<li class="notifications-list-item p-0 position-relative js-notifications-list-item js-navigation-item${n.unread ? " notification-unread" : " notification-read"}" data-notification-id="${n.id}">
    <div class="d-flex flex-column flex-md-row"><div class="d-flex flex-row flex-md-1"><div class="d-flex flex-column"><div class="notification-list-item-unread-indicator circle"></div><label class="p-2"><input class="float-left js-notification-bulk-action-check-item" type="checkbox" name="notification_ids[]" value="${n.id}" data-check-all-item=""></label></div>
    <a class="d-flex flex-items-center no-underline py-2 js-navigation-open notification-list-item-link" href="${n.href}?notification_referrer_id=${n.id}">
      <div class="d-flex flex-column"><div class="flex-shrink-0">${svg(ICON[n.kind])}</div></div>
      <div class="d-flex flex-column flex-auto"><div class="d-flex"><p class="m-0 f6 flex-auto"> ${n.repo} ${n.sub ? `<span class="text-normal color-fg-muted"> – ${n.sub} </span>` : ""}</p><p class="note m-0 d-md-none">${time}</p></div>
      <p class="m-0 text-normal markdown-title"> ${esc(n.title)} </p></div></a></div>
    <div class="d-flex flex-row"><p class="note m-0 d-md-block d-none">${time}</p><div class="AvatarStack"><a class="avatar avatar-user" href="/bakkerij"><img alt="@bakkerij" class="from-avatar avatar-user"></a></div></div></div>
    ${noteActions(n, "notification-list-item-actions d-none position-absolute top-0 bottom-0 right-0", true)}${noteActions(n, "notification-list-item-actions-responsive d-md-none mt-2 mb-2", false)}</li>`;
}

/**
 * The bar GitHub puts at the top of a page opened from a notification (`?notification_referrer_id=`), as it draws it:
 * the notification's actions twice, narrow (posting to the inbox's own address) and wide (`?shelf_bar=true`).
 */
function shelf(n: GhNote): string {
  const form = (path: string, label: string, slug: string) => `<li class="js-notification-action mr-2"><span class="d-flex"><form data-status="archived" data-update="true" data-redirect-to-inbox-on-submit="true" data-turbo="false" action="${path}" accept-charset="UTF-8" method="post"><input type="hidden" name="authenticity_token" value="t0k3n"><input type="hidden" name="notification_ids[]" value="${n.id}"><button type="submit" aria-label="${label}" id="action-${n.id}-${slug}" class="btn btn-sm">${svg("octicon")}</button></form></span></li>`;
  return `<div class="notifications-v2 notification-shelf js-notification-shelf js-notification-top-shelf position-sticky top-0 flash flash-full mt-0 border-top-0" id="notification-shelf" data-turbo-permanent="">
    <div class="d-flex flex-justify-between notification-read" data-notification-id="${n.id}" data-notification-status="read">
      <a href="/notifications" class="js-notifications-back-to-inbox btn btn-sm mr-2">← <span class="d-md-none">Notifications</span><span class="d-none d-md-inline">Back to notifications</span></a>
      <ul class="d-flex flex-items-center list-style-none d-md-none">${form("/notifications/beta/archive", "Done", "done")}${form("/notifications/beta/unsubscribe", "Unsubscribe", "unsubscribe")}</ul>
      <ul class="d-none d-md-flex flex-items-center list-style-none">${form("/notifications/beta/archive?shelf_bar=true", "Done", "done")}${form("/notifications/beta/unsubscribe?shelf_bar=true", "Unsubscribe", "unsubscribe")}</ul>
    </div></div>`;
}

/** An issue's page as the issue viewer draws it: its title, its state twice (the header and the sticky header), the comment box's footer. */
function issuePage(x: GhIssue): string {
  const state = x.closed
    ? `<span data-testid="header-state" class="prc-StateLabel-StateLabel-Iawzp" data-component="StateLabel" data-size="medium" data-status="closed">${svg("octicon octicon-issue-closed")}<span>Closed</span></span>`
    : `<span data-testid="header-state" class="prc-StateLabel-StateLabel-Iawzp" data-component="StateLabel" data-size="medium" data-status="issueOpened">${svg("octicon octicon-issue-opened")}<span>Open</span></span>`;
  const meta = (where: string) => `<div data-testid="issue-metadata-${where}"><div><div><div><button type="button">${state}</button></div></div></div></div>`;
  const button = (text: string) => `<button data-component="Button" type="button" class="prc-Button-ButtonBase-9n-Xk" data-loading="false" data-size="medium" data-variant="default"><span data-component="buttonContent" data-align="center" class="prc-Button-ButtonContent-Iohp5"><span data-component="leadingVisual">${svg("octicon")}</span><span data-component="text" class="prc-Button-Label-FWkx3">${text}</span></span></button>`;
  return `<react-app app-name="issues-react"><div data-testid="issue-viewer-issue-container" data-issue="${esc(`${x.repo}#${x.number}`)}">
    <div data-testid="issue-header"><div class="prc-PageHeader-PageHeader-YLwBQ"><div class="prc-PageHeader-TitleArea-2n2J0"><h1 class="prc-PageHeader-Title-p0Mgh"><bdi class="markdown-title" data-testid="issue-title">${esc(x.title)}</bdi><span class="issueNumberText__ZPJKLj">&nbsp;#${x.number}</span></h1></div></div></div>
    ${meta("fixed")}${meta("sticky")}
    <div data-testid="issue-body"><p>Opened by ${esc(x.author)}</p></div>
    <div class="footer__9gRDKx" data-testid="markdown-editor-footer"><div class="childrenStyling__k3JZmY"><div class="IssueActionsButtonGroup__Q-3TAl prc-ButtonGroup-ButtonGroup-vFUrY" data-component="ButtonGroup"><div class="prc-ButtonGroup-Item-PqvDl">${button(x.closed ? "Reopen issue" : "Close issue")}</div><div class="prc-ButtonGroup-Item-PqvDl"><button data-component="IconButton" type="button" aria-haspopup="true" aria-expanded="false" aria-label="More options">${svg("octicon")}</button></div></div><button aria-disabled="true" data-component="Button" type="button" data-variant="primary"><span data-component="buttonContent"><span data-component="text">Comment</span></span></button></div></div>
  </div></react-app>`;
}

const QUERY: Record<string, GhNote["kind"][]> = {
  "reason:ci-activity": ["ci-failed", "ci-ok"],
  "is:repository-vulnerability-alert": ["alert"],
  "is:release": ["release"],
};

function notifications(s: GitHubState, query: string, after: number): string {
  const words = query.split(/\s+/).filter(Boolean);
  const repo = words.find((w) => w.startsWith("repo:"))?.slice(5);
  const kinds = words.filter((w) => !w.startsWith("repo:")).join(" ");
  const found = s.notes.filter((n) => (QUERY[kinds] ?? Object.keys(ICON)).includes(n.kind) && (repo === undefined || n.repo === repo));
  const page = found.slice(after, after + PAGE);
  const pager = `<nav class="paginate-container"><div class="BtnGroup"><button aria-label="Previous" type="button" disabled="disabled" class="btn BtnGroup-item">Prev</button>${after + PAGE < found.length ? `<a class="btn BtnGroup-item" aria-label="Next" href="/notifications?after=${after + PAGE}&amp;query=${encodeURIComponent(query)}">Next</a>` : `<button aria-label="Next" type="button" disabled="disabled" class="btn BtnGroup-item">Next</button>`}</div></nav>`;
  const list = page.length
    ? `<div class="js-notifications-list"><div class="Box"><ul class="list-style-none">${page.map(noteRow).join("")}</ul></div>${pager}</div>`
    : `<div class="js-notifications-list js-notifications-blankslate" data-url="/notifications/beta/notifications_exist"><div class="blankslate-container"><div class="blankslate"><h2 class="blankslate-heading">No results</h2><p class="blankslate-description">No notifications matched your query.</p></div></div></div>`;
  return `<div class="application-main"><h1>Notifications</h1><input type="text" name="query" value="${esc(query)}">${list}</div>`;
}

export interface GitHubSite {
  origin: string;
  state: GitHubState;
  reset(): void;
  close(): Promise<void>;
}

export async function startGitHub(options: { host?: string } = {}): Promise<GitHubSite> {
  let state = seedGitHub();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://github.test");
    const send = (status: number, html: string) => void (res.writeHead(status, { "content-type": "text/html; charset=utf-8" }), res.end(html));
    const s = state;
    const signedIn = /(?:^|;\s*)gh_session=([^;]+)/.exec(req.headers.cookie ?? "")?.[1] === s.me;
    if (req.method === "POST") {
      const body = await new Promise<string>((r) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => r(b)); });
      if (!signedIn) return void (res.writeHead(403), res.end());
      if (url.pathname === "/notifications/beta/archive") {
        const ids = new URLSearchParams(body).getAll("notification_ids[]");
        for (const id of ids) s.writes.push({ op: "done", id });
        s.notes = s.notes.filter((n) => !ids.includes(n.id));
        return void (res.writeHead(200, { "content-type": "application/json" }), res.end("{}"));
      }
      if (url.pathname === "/_graphql") {
        const { query, variables } = JSON.parse(body) as { query: string; variables: { issue: string } };
        const issue = s.issues.find((x) => `${x.repo}#${x.number}` === variables.issue);
        if (query !== "closeIssue" || !issue) return void (res.writeHead(422), res.end());
        s.writes.push({ op: "close", id: variables.issue });
        issue.closed = true;
        return void (res.writeHead(200, { "content-type": "application/json" }), res.end("{}"));
      }
      return void (res.writeHead(404), res.end());
    }
    if (req.method !== "GET" && req.method !== "HEAD") return void (res.writeHead(404), res.end());
    s.seen.push(url.pathname + url.search);
    if (!signedIn) return send(200, SIGNED_OUT);
    const q = url.searchParams.get("q") ?? "";
    const page = Number(url.searchParams.get("page") ?? "1");
    const words = q.split(/\s+/);
    if (url.pathname === "/pulls/search") {
      const found = s.pulls.filter((p) => words.includes("review-requested:@me") ? p.reviewer === s.me
        : words.some((w) => w.startsWith("team-review-requested:") && p.team === w.split(":")[1]))
        .sort((a, b) => (words.includes("sort:created-asc") ? a.opened.localeCompare(b.opened) : b.opened.localeCompare(a.opened)));
      return send(200, shell(s.me, "Pull requests", listView(found.slice((page - 1) * PAGE, page * PAGE).map(pullRow), "pull requests", "/pulls/search", q, page, found.length)));
    }
    if (url.pathname === "/issues/search") {
      const found = s.issues.filter((x) => !x.closed).filter((x) => words.includes("assignee:@me") ? x.assignee === s.me
        : words.filter((w) => w.startsWith("label:")).every((w) => x.labels.includes(w.slice(6))))
        .sort((a, b) => b.updated.localeCompare(a.updated));
      return send(200, shell(s.me, "Issues", listView(found.slice((page - 1) * PAGE, page * PAGE).map(issueRow), "results", "/issues/search", q, page, found.length, true)));
    }
    const issue = /^\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(url.pathname);
    const found = issue && s.issues.find((x) => x.repo === issue[1] && x.number === Number(issue[2]));
    if (found) return send(200, shell(s.me, `${found.title} · Issue #${found.number} · ${found.repo}`, issuePage(found)));
    // A page opened from a notification: its bar on top, and the notification read, as GitHub does.
    if (url.pathname === "/issues/assigned") {
      const note = s.notes.find((n) => n.id === url.searchParams.get("notification_referrer_id"));
      if (note) note.unread = false;
      return send(200, shell(s.me, "Assigned to me · Issues", `${note ? shelf(note) : ""}<h1>Assigned to me</h1>`));
    }
    if (url.pathname === "/notifications") return send(200, shell(s.me, "Notifications", notifications(s, url.searchParams.get("query") ?? "", Number(url.searchParams.get("after") ?? "0"))));
    return send(404, shell(s.me, "Page not found", "<h1>404</h1>"));
  });
  await new Promise<void>((resolve) => server.listen(0, options.host ?? "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    origin: `http://${options.host ?? "127.0.0.1"}:${port}`,
    get state() { return state; },
    reset: () => void (state = seedGitHub()),
    close: () => new Promise((r) => server.close(() => r())),
  };
}
