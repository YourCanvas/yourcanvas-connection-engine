import { readFileSync } from "node:fs";
import { addAccount, asListed, getAccount, listAccounts, readQuestionsOf, setPacing, setReadQuestions, type Account } from "../accounts.ts";
import { approvalExpiry, setApprovalExpiry, type Actions } from "../actions.ts";
import type { LoadedPackage } from "@yourcanvas/protocol/format";
import { ASKED_LANGUAGE } from "@yourcanvas/protocol/format/words";
import { grantToSign } from "../grants.ts";
import { findAnyTarget, findTarget, isBrowser, isImap, isOn, isViaMcp, listOperations, lookUp, packageOf, switchOperation, testRead, type BrowserTarget, type ImapTarget } from "../operations.ts";
import { warmRead } from "../runner/read.ts";
import { accountNameIn } from "../packages.ts";
import { MailBridgeError } from "../mail/bridge.ts";
import type { MailRunner } from "../mail/runner.ts";
import type { Mcp } from "../mcp.ts";
import type { OpenReads } from "../open/reads.ts";
import type { Profiles } from "../runner/profiles.ts";
import type { SignIns } from "../sign-in.ts";
import type { TestAll } from "../test-all.ts";
import { testReadFor } from "../test-read.ts";
import type { Sources } from "../sources.ts";
import { issueToken, listTokens, revokeToken } from "../tokens.ts";
import { readLog, type Store } from "../store.ts";
import { Pictures } from "../pictures.ts";
import { render, renderRequest } from "../render/render.ts";
import { withSession } from "../sessions.ts";
import { bareUrl, isMcpAccount, type McpServers } from "../mcp-servers.ts";
import { sendViewFile } from "../view/files.ts";
import type { Views } from "../view/views.ts";
import type { EventHub } from "./events.ts";
import { Refusal } from "../errors.ts";
import type { Keys } from "../keys.ts";
import { STREAM, type Route } from "./http.ts";
import { givenZone } from "../time-zone.ts";
import { refuseHeld, switchVersion, versionOf } from "../versions.ts";
import { VERSION } from "../version.ts";

interface Parts {
  db: Store;
  keys: Keys;
  events: EventHub;
  packages: LoadedPackage[];
  sources: Sources;
  signIns: SignIns;
  views: Views;
  novncDir: string;
  profiles: Profiles;
  open: OpenReads;
  mail?: MailRunner;
  actions: Actions;
  mcp: Mcp;
  mcpServers: McpServers;
  testAll: TestAll;
  now: () => number;
  startedAt: string;
}

function count(query: URLSearchParams, name: string, max: number): number | undefined {
  const text = query.get(name);
  if (text === null) return undefined;
  if (!/^\d{1,15}$/.test(text) || Number(text) > max) throw new Refusal(400, `${name} must be a whole number of at most ${max}.`);
  return Number(text);
}

export const STATUSES = ["pending", "denied", "expired", "running", "asking", "done", "failed", "uncertain"];

function listed(query: URLSearchParams): { status?: string[]; since?: number } {
  const status = query.get("status");
  const since = query.get("since");
  const statuses = status === null ? undefined : status.split(",");
  if (statuses && !statuses.every((s) => STATUSES.includes(s))) throw new Refusal(400, `status is one or more of ${STATUSES.join(", ")}, comma-separated.`);
  const at = since === null ? undefined : Date.parse(since);
  if (at !== undefined && Number.isNaN(at)) throw new Refusal(400, "since must be a time, such as 2026-12-03T09:00:00Z.");
  return { ...(statuses ? { status: statuses } : {}), ...(at !== undefined ? { since: at } : {}) };
}

function language(query: URLSearchParams): string | undefined {
  const tag = query.get("language");
  if (tag === null) return undefined;
  if (!ASKED_LANGUAGE.test(tag)) throw new Refusal(400, "language must be a language tag, such as nl or pt-BR.");
  return tag;
}

export const openapi = JSON.parse(readFileSync(new URL(import.meta.resolve("@yourcanvas/protocol/contracts/openapi.json")), "utf8"));
openapi.info.version = VERSION;

/** What an engine reads of a setting: every address in it without its query, fragment, user or password. */
const withoutUrlSecrets = (value: unknown): unknown =>
  typeof value === "string" ? bareUrl(value)
    : Array.isArray(value) ? value.map(withoutUrlSecrets)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutUrlSecrets(v)]))
    : value;

const withoutSecrets = (server: ReturnType<McpServers["list"]>[number]) => {
  const url = URL.parse(server.url);
  return { ...server, url: url ? `${url.origin}${url.pathname}` : "" };
};

function anAction(target: ReturnType<typeof findTarget>): BrowserTarget | ImapTarget {
  if ((!isBrowser(target) && !isImap(target)) || target.operation.manifest.effect !== "action") throw new Refusal(400, "Only an action of an account has Without asking.");
  return target;
}

export function routes({ db, keys, events, packages, sources, profiles, open, mail, actions, mcp, mcpServers, testAll, now, startedAt, signIns, views, novncDir }: Parts): Route[] {
  const view = (account: Account) => {
    const pkg = sources.packageOf(account.source);
    const entry = mcpServers.entryOf(account);
    const version = versionOf(db, account.id, account.kind === "open" ? undefined : pkg);
    const readQuestions = readQuestionsOf(db, account.id);
    return {
      ...withSession(db, packages, asListed(account, pkg), pkg?.kind), ...(entry?.operations.length ? { entry: entry.source.id } : {}), ...(version ? { version } : {}),
      ...(readQuestions ? { readQuestions } : {}),
    };
  };
  return [
    { method: "GET", path: "/openapi.json", signed: false, handle: () => openapi },
    { method: "GET", path: "/health", signed: false, handle: () => ({ version: VERSION, startedAt, store: db.isOpen ? "open" : "closed" }) },

    {
      method: "PUT", path: "/host/devices", signed: true, host: true, arrayBody: true,
      handle: ({ body }) => {
        const { received, gone } = keys.take(body);
        for (const device of gone) {
          events.close(device);
          views.closeDevice(device);
        }
        return { received };
      },
    },

    {
      method: "GET", path: "/catalogue", signed: true, forEngine: true,
      handle: ({ query, role }) => (role === "engine" ? sources.read() : sources.list(language(query))),
    },
    { method: "GET", path: "/packages", signed: true, handle: ({ query }) => sources.listAdded(language(query)) },
    { method: "POST", path: "/packages", signed: true, status: 201, handle: ({ device, body, query }) => sources.add(device!, body.source, language(query)) },
    {
      method: "POST", path: "/packages/shared", signed: true, forEngine: true,
      handle: ({ body, query, role }) => {
        if (role === "engine" && body.address !== undefined) throw new Refusal(400, "An engine gives a shared source's file, never its address.");
        return sources.look(body, language(query));
      },
    },
    { method: "POST", path: "/packages/import", signed: true, status: 201, handle: ({ device, body, query }) => sources.importShared(device!, body.file, language(query)) },
    {
      method: "DELETE", path: "/packages/{id}", signed: true,
      handle: async ({ device, params }) => {
        const removed = await sources.remove(device!, params.id);
        for (const a of removed.accounts) mcpServers.forget(a);
        return removed;
      },
    },
    {
      method: "GET", path: "/accounts", signed: true, forEngine: true,
      handle: ({ query, role }) => {
        const asked = language(query);
        return listAccounts(db).map((a) => {
          const listed = view({ ...a, name: accountNameIn(packageOf(packages, a), a.name, asked) });
          return role === "engine" ? { ...listed, settings: withoutUrlSecrets(listed.settings) } : listed;
        });
      },
    },
    {
      method: "POST", path: "/accounts", signed: true, status: 201,
      handle: ({ device, body }) => view(addAccount(db, device!, packages, { source: body.source, name: body.name, settings: body.settings, version: body.version })),
    },
    {
      method: "POST", path: "/accounts/{id}/verify", signed: true,
      handle: async ({ params }) => {
        const account = params.id ? getAccount(db, params.id) : undefined;
        if (!account) throw new Refusal(404, "There is no account with this id.", { code: "no such account" });
        const pkg = packageOf(packages, account);
        if (pkg?.kind !== "imap") throw new Refusal(400, "Only an IMAP mail account can be verified this way.");
        if (!mail) throw new Refusal(503, "The host mail bridge is not available.");
        try {
          await mail.verify(account);
        } catch (error) {
          if (error instanceof MailBridgeError) {
            const status = error.reason === "mail auth failed" || error.reason === "mail needs sign-in" ? 401 : 502;
            throw new Refusal(status, error.message);
          }
          throw new Refusal(502, error instanceof Error ? error.message : "Could not verify the mail server.");
        }
        return view(getAccount(db, account.id)!);
      },
    },
    {
      method: "DELETE", path: "/accounts/{id}", signed: true,
      handle: async ({ device, params }) => {
        const removed = await sources.removeAccount(device!, params.id);
        mcpServers.forget(removed.account);
        return removed;
      },
    },
    {
      method: "PUT", path: "/accounts/{id}/version", signed: true,
      handle: ({ device, params, body }) => view(switchVersion({ db, packages, events, testAll }, device!, params.id, body.version)),
    },
    {
      method: "PUT", path: "/accounts/{id}/read-questions", signed: true,
      handle: ({ device, params, body }) => {
        const account = getAccount(db, params.id!);
        const readsMcp = !!account && (isMcpAccount(account) || versionOf(db, account.id, sources.packageOf(account.source)) === "mcp");
        const set = view(setReadQuestions(db, device!, params.id!, body, readsMcp));
        events.emit("account changed", { account: set.id });
        return set;
      },
    },
    {
      method: "PUT", path: "/accounts/{id}/pacing", signed: true,
      handle: ({ device, params, body }) => view(setPacing(db, device!, packages, params.id, body)),
    },

    { method: "POST", path: "/sign-ins", signed: true, status: 201, handle: ({ device, body }) => signIns.add(device!, { source: body.source, settings: body.settings }) },
    { method: "POST", path: "/accounts/{id}/sign-in", signed: true, status: 201, handle: ({ device, params }) => signIns.start(device!, params.id) },
    { method: "GET", path: "/sign-ins/{id}", signed: true, handle: ({ params }) => signIns.get(params.id) },
    { method: "POST", path: "/sign-ins/{id}/fill", signed: true, handle: ({ device, params, body }) => signIns.fill(device!, params.id, body.field, body.account) },
    { method: "POST", path: "/sign-ins/{id}/paste", signed: true, handle: ({ device, params, body }) => signIns.paste(device!, params.id, body.text) },
    { method: "POST", path: "/sign-ins/{id}/done", signed: true, handle: ({ device, params }) => signIns.done(device!, params.id) },
    { method: "DELETE", path: "/sign-ins/{id}", signed: true, handle: ({ device, params }) => signIns.cancel(device!, params.id) },
    {
      method: "POST", path: "/sign-ins/{id}/view", signed: true,
      handle: ({ device, params }) => {
        const { profile, about } = signIns.viewOf(params.id);
        return views.link(device!, profile, about, params.id);
      },
    },
    { method: "GET", path: "/view/{file+}", signed: false, handle: async ({ params, res }) => (await sendViewFile(res, params.file, novncDir), STREAM) },

    { method: "GET", path: "/operations", signed: true, forEngine: true, handle: ({ query }) => listOperations(db, packages, keys, language(query), mcpServers) },
    {
      method: "PUT", path: "/accounts/{id}/operations/{operation}", signed: true,
      handle: ({ device, params, body }) => switchOperation({ db, events, keys }, device!, findTarget(db, packages, params.id, params.operation), body, { expiryMs: approvalExpiry(db), now: now() }),
    },
    {
      method: "GET", path: "/accounts/{id}/operations/{operation}/grant", signed: true,
      handle: ({ params }) => {
        const target = anAction(findTarget(db, packages, params.id, params.operation));
        refuseHeld(db, target);
        return grantToSign(db, target, now());
      },
    },
    {
      method: "POST", path: "/tryouts", signed: true,
      handle: ({ device, body }) => (body.lookup === true ? lookUp : testRead)({ db, packages, profiles, events, open, mail, mcpServers }, device!, findAnyTarget(db, packages, body.account, body.operation, undefined, mcpServers), body.input ?? {}, { person: true, timeZone: givenZone(body.timeZone) }),
    },
    { method: "POST", path: "/accounts/{id}/test-all", signed: true, status: 202, handle: ({ device, params }) => testAll.start(device!, params.id) },
    { method: "GET", path: "/accounts/{id}/test-all", signed: true, handle: ({ params }) => testAll.get(params.id) },
    {
      method: "POST", path: "/test-reads", signed: true, forEngine: true, engineOnly: true,
      handle: ({ device, body }) => testReadFor({ db, packages, profiles, events, open, mail, mcpServers, filesOf: (id) => sources.filesOf(id) }, device!, body),
    },
    { method: "DELETE", path: "/accounts/{id}/test-all", signed: true, handle: ({ params }) => testAll.stop(params.id) },

    {
      method: "POST", path: "/actions", signed: true, status: 201,
      handle: ({ device, body }) => actions.askNamed(device!, findAnyTarget(db, packages, body.account, body.operation, undefined, mcpServers), body.input),
    },
    { method: "GET", path: "/actions", signed: true, forEngine: true, handle: ({ query }) => actions.list(listed(query)) },
    { method: "GET", path: "/actions/{id}", signed: true, forEngine: true, handle: ({ params }) => actions.get(params.id) },
    { method: "POST", path: "/actions/{id}/approve", signed: true, handle: ({ device, params, body }) => actions.approve(device!, params.id, body) },
    { method: "POST", path: "/actions/{id}/deny", signed: true, handle: ({ device, params }) => actions.deny(device!, params.id) },
    { method: "POST", path: "/actions/{id}/elicitation", signed: true, handle: ({ device, params, body }) => actions.answerQuestion(device!, params.id, body) },
    { method: "POST", path: "/actions/{id}/done", signed: true, handle: ({ device, params }) => actions.markDone(device!, params.id) },
    { method: "POST", path: "/actions/{id}/again", signed: true, status: 201, handle: ({ device, params }) => actions.askAgain(device!, params.id) },
    { method: "GET", path: "/settings", signed: true, handle: () => ({ approvalExpiryMs: approvalExpiry(db) }) },
    { method: "PUT", path: "/settings", signed: true, handle: ({ device, body }) => setApprovalExpiry(db, device!, body.approvalExpiryMs) },

    { method: "GET", path: "/mcp-servers", signed: true, forEngine: true, handle: ({ role }) => (role === "engine" ? mcpServers.list().map(withoutSecrets) : mcpServers.list()) },
    { method: "POST", path: "/mcp-servers", signed: true, status: 201, handle: ({ device, body }) => mcpServers.add(device!, { url: body.url, name: body.name }) },
    { method: "POST", path: "/mcp-servers/probe", signed: true, handle: ({ body }) => mcpServers.probe(body.url) },
    { method: "GET", path: "/mcp-servers/{id}", signed: true, handle: ({ params }) => mcpServers.get(params.id!) },
    { method: "POST", path: "/mcp-servers/{id}/refresh", signed: true, handle: ({ device, params }) => mcpServers.refresh(device!, params.id!) },
    {
      method: "PUT", path: "/mcp-servers/{id}/tools/{tool}", signed: true,
      handle: ({ device, params, body }) => mcpServers.switchTool(device!, params.id!, params.tool!, { on: body.on, mode: body.mode, digest: body.digest }),
    },
    {
      method: "PUT", path: "/mcp-servers/{id}/context", signed: true,
      handle: ({ device, params, body }) => mcpServers.chooseContext(device!, params.id!, body.choice),
    },

    {
      method: "POST", path: "/tokens", signed: true, forEngine: true, engineOnly: true, status: 201,
      handle: ({ device, body }) => {
        return issueToken(db, device!, body, now());
      },
    },
    {
      method: "POST", path: "/accounts/{id}/operations/{operation}/warm", signed: true, forEngine: true, engineOnly: true, status: 202,
      handle: ({ params, body }) => {
        const target = findTarget(db, packages, params.id, params.operation);
        const input = body.input ?? {};
        if (!input || typeof input !== "object" || Array.isArray(input)) throw new Refusal(400, "The input must be an object.");
        if (isBrowser(target) && !isViaMcp(db, target) && target.operation.manifest.effect === "read" && isOn(db, target)) {
          void warmRead({ db, profiles }, { ...target, input: input as Record<string, unknown> }).catch(() => {});
        }
        return {};
      },
    },
    { method: "GET", path: "/tokens", signed: true, forEngine: true, handle: () => listTokens(db, now()) },
    {
      method: "DELETE", path: "/tokens/{id}", signed: true, forEngine: true,
      handle: async ({ device, params }) => {
        const revoked = revokeToken(db, device!, params.id, now());
        await mcp.end(revoked.id);
        return revoked;
      },
    },

    { method: "POST", path: "/render", signed: true, forEngine: true, engineOnly: true, handle: ({ body }) => render(renderRequest(body)) },

    {
      method: "GET", path: "/log", signed: true,
      handle: ({ query }) => readLog(db, { after: count(query, "after", Number.MAX_SAFE_INTEGER), limit: count(query, "limit", 1000) }),
    },

    {
      method: "GET", path: "/pictures/{id}", signed: true,
      handle: ({ params, res }) => {
        const picture = /^[0-9a-f]{64}$/.test(params.id!) ? new Pictures(db).get(params.id!) : undefined;
        if (!picture) throw new Refusal(404, "There is no such picture.");
        res.writeHead(200, {
          "content-type": picture.type, "content-length": String(picture.bytes.length), etag: `"${params.id}"`,
          "cache-control": "private, max-age=31536000, immutable", "x-content-type-options": "nosniff",
        });
        res.end(picture.bytes);
        return STREAM;
      },
    },

    { method: "GET", path: "/events", signed: true, forEngine: true, handle: ({ device, res }) => (events.open(device!, res), STREAM) },
  ];
}
