import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { listAccounts } from "./accounts.ts";
import { scopeOf } from "./tokens.ts";
import { REASON_CLASSES } from "@yourcanvas/protocol/codes";
import type { Actions, ActionStatus } from "./actions.ts";
import { Refusal } from "./errors.ts";
import { isMcpAccount, usableTools } from "./mcp-servers.ts";
import { findAnyTarget, isMcp, isOn, packageOf, readFor, type AnyTarget, type RunParts } from "./operations.ts";
import { bindToken, endSession, tokenFor, tokenWho, type Holder } from "./tokens.ts";
import { VERSION } from "./version.ts";
import { isHeld } from "./versions.ts";

const INSTRUCTIONS = `This server reaches the person's sources: websites they are signed in to (through their own browser, or the site's own server), their mail, and open sites.
Each is a source with one or more accounts. Each thing you can do on an account is an operation, with a JSON Schema for its input.
Find operations and account ids with list_operations.
A read runs at once with run_read. It is listed only while the person has it switched on for that account; if a read you expect is missing, ask the person to switch it on under Sources.
An action (it sends, posts, buys) is asked for with ask_action. It waits for the person's approval, which only they can give, on their own device; you cannot approve it. Only an action the person has put on "Without asking" for that account runs at once: ask_action then answers status "running".
When an action is waiting, tell the person what you asked for and for which account, then check back with get_action. When it is running, check back with get_action for how it ended.
An account of the source "mcp:<id>" is one of the person's MCP servers, from another provider: its operations are its tools, in the provider's own words. A tool the person lets run without asking is a read; any other is an action.`;

const STATUS_WORDS: Record<ActionStatus, string> = {
  pending: "waiting for the person",
  denied: "the person said no",
  expired: "nobody approved it in time",
  running: "it runs now",
  asking: "it runs, and the site's server waits on the person's answer to a question the app shows them; check back later",
  done: "receipt holds the website's confirmation",
  failed: "certainly not done; reason and detail say why",
  uncertain: "it may or may not have happened",
};

const THE_PERSONS = Object.entries(REASON_CLASSES).filter(([, cls]) => cls === "the person's step").map(([reason]) => JSON.stringify(reason));

export const DESCRIPTIONS = {
  list_operations: `The accounts this token may use, and per account the operations you can call: the reads and actions the person has switched on for that account (effect "read", for run_read; effect "action", for ask_action), each with its input schema.`,
  run_read: `Run a read on one account. account and operation come from list_operations; input must match the operation's input schema.
The result has an outcome:
- "verified": output holds what was read; end, on a list, says whether the page showed nothing more. A person's list read that stopped before its end gives a cursor: the same read with a larger limit and that cursor goes on where it stopped, instead of from the top.
- "failed": reason says why and detail names the step. ${THE_PERSONS.join(", ")} mean the person has to act, such as sign in again or pass a check on the website: tell them, and do not retry until they say it is done; a message from the app that they signed in counts too.`,
  ask_action: `Ask for an action on one account. It waits for the person's approval, which only they can give, on their own device; you cannot.
Asking without a key for the same account, operation and input while an earlier one is still open returns that earlier action instead of making a new one. Once it has ended (done, failed, uncertain, denied or expired), asking again makes a new action.
Returns the action's id, its status and expiresAt:
- "pending": waiting for the person. After expiresAt it is gone and has to be asked again. Tell the person what is waiting, then check back with get_action.
- "running": it runs now, either because the person put this action on Without asking for this account or because an earlier open ask was already approved. Check back with get_action for how it ended, and tell the person what you did.
- "asking": an earlier open ask is running and its server waits on the person's answer to a question the app shows them. Check back with get_action.
When creating a new action, first true makes it wait for the person even on Without asking.`,
  get_action: `The state of an action you asked for, by its id. status is one of:
${Object.entries(STATUS_WORDS).map(([status, words]) => `"${status}" (${words})`).join(", ")}.
An uncertain action is the person's to settle and is never retried by itself: tell them, and do not ask for it again unless they say so.`,
};

const reply = (data: object) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  structuredContent: data as Record<string, unknown>,
});

interface McpParts extends RunParts {
  actions: Actions;
  now: () => number;
  log: (line: string) => void;
}

export class Mcp {
  readonly #p: McpParts;
  readonly #sessions = new Map<string, { transport: StreamableHTTPServerTransport; token: string }>();

  constructor(parts: McpParts) {
    this.#p = parts;
  }

  async handle(req: IncomingMessage, res: ServerResponse, bytes: Buffer): Promise<void> {
    const { db, now } = this.#p;
    const auth = req.headers.authorization;
    const secret = typeof auth === "string" && /^Bearer (\S+)$/.exec(auth)?.[1];
    if (!secret) throw new Refusal(401, "MCP needs a run token as a bearer in the Authorization header.");
    const holder = tokenFor(db, secret, now());
    let body: unknown;
    if (bytes.length > 0) {
      try {
        body = JSON.parse(bytes.toString("utf8"));
      } catch {
        throw new Refusal(400, "The request body is not valid JSON.");
      }
    }
    const header = req.headers["mcp-session-id"];
    const sessionId = typeof header === "string" ? header : undefined;
    if (sessionId) {
      const open = this.#sessions.get(sessionId);
      if (holder.session !== sessionId || (open && open.token !== holder.id)) {
        throw new Refusal(401, "This token is bound to another MCP session.");
      }
      if (!open) throw new Refusal(404, "This MCP session is not open (the engine may have restarted). The token was bound to it: ask the person for a new one.");
      return open.transport.handleRequest(req, res, body);
    }
    if (req.method !== "POST" || !isInitializeRequest(body)) throw new Refusal(400, "Start an MCP session with initialize.");
    if (holder.session !== null) throw new Refusal(401, "This token is bound to another MCP session.");
    const id = randomUUID();
    if (!bindToken(db, holder.id, id)) throw new Refusal(401, "This token is bound to another MCP session.");
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => id,
      onsessionclosed: (closed) => endSession(db, closed, now()),
    });
    transport.onclose = () => this.#sessions.delete(id);
    this.#sessions.set(id, { transport, token: holder.id });
    await this.#server({ ...holder, session: id }).connect(transport);
    await transport.handleRequest(req, res, body);
  }

  async end(token: string): Promise<void> {
    await Promise.all([...this.#sessions.values()].filter((s) => s.token === token).map((s) => s.transport.close()));
  }

  async close(): Promise<void> {
    await Promise.all([...this.#sessions.values()].map((s) => s.transport.close()));
  }

  #server(holder: Holder): McpServer {
    const { db, packages, actions } = this.#p;
    const who = tokenWho(holder.id);
    const server = new McpServer({ name: "YourCanvas connection engine", title: "Your Canvas connection engine", version: VERSION }, { instructions: INSTRUCTIONS });
    const readOnly = { readOnlyHint: true, openWorldHint: false };
    const target = (account: string, operation: string): AnyTarget => {
      if (!holder.accounts.includes(account)) throw new Refusal(403, "This token is not for this account.");
      return findAnyTarget(db, packages, account, operation, undefined, this.#p.mcpServers);
    };
    const scope = scopeOf(holder);
    const tool = <A>(fn: (args: A, signal?: AbortSignal) => object | Promise<object>) => async (args: A, extra?: { signal: AbortSignal }) => {
      try {
        return reply(await fn(args, extra?.signal));
      } catch (error) {
        if (error instanceof Refusal) {
          return {
            isError: true as const,
            content: [{ type: "text" as const, text: error.message }],
            ...(error.coded ? { structuredContent: error.coded as Record<string, unknown> } : {}),
          };
        }
        this.#p.log(`internal error in an MCP tool: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
        throw new Error("Something went wrong inside the engine.");
      }
    };
    const call = { account: z.string().describe("An account id, from list_operations."), operation: z.string().describe("An operation id, from list_operations.") };
    const input = z.record(z.string(), z.unknown()).optional().describe("The input, matching the operation's input schema.");

    server.registerTool("list_operations", { description: DESCRIPTIONS.list_operations, annotations: readOnly }, tool(() => {
      const accounts = listAccounts(db).filter((a) => holder.accounts.includes(a.id));
      const operations = accounts.flatMap((account) => {
        if (isMcpAccount(account)) {
          const typed = (this.#p.mcpServers?.typedOperations() ?? []).filter((o) => o.on.includes(account.id)).map((o) => ({
            account: account.id, operation: o.id, effect: o.effect, title: o.title, description: o.description, input: o.input,
          }));
          return [...typed, ...usableTools(db, account.id).map((t) => ({
            account: account.id, operation: t.name, effect: t.mode === "free" ? "read" : "action",
            title: t.words.title ?? t.words.name, description: t.words.description ?? "", input: t.words.inputSchema,
          }))];
        }
        const pkg = packageOf(packages, account);
        return (pkg?.operations ?? [])
          .filter((operation) => isOn(db, { account, operation }) && !isHeld(db, { account, pkg: pkg!, operation }))
          .map((o) => ({ account: account.id, operation: o.id, effect: o.manifest.effect, title: o.manifest.title, description: o.manifest.description, input: o.manifest.input }));
      });
      return { accounts: accounts.map(({ id, source, name }) => ({ id, source, name })), operations };
    }));

    server.registerTool("run_read", {
      description: DESCRIPTIONS.run_read, inputSchema: { ...call, input, cursor: z.string().max(100).optional().describe("Optional. The cursor of this read's last result: it goes on where that one stopped.") }, annotations: { readOnlyHint: true, openWorldHint: true },
    }, tool(async (args: { account: string; operation: string; input?: Record<string, unknown>; cursor?: string }, signal) => {
      const t = target(args.account, args.operation);
      if (t.operation.manifest.effect !== "read") throw new Refusal(400, "This operation is an action: use ask_action.");
      if (!isMcp(t) && !isOn(db, t)) throw new Refusal(403, "This read is switched off for this account. Switch it on under Sources.");
      return readFor(this.#p, who, t, args.input ?? {}, "read", false, { person: holder.person, signal, timeZone: holder.timeZone, ...(args.cursor === undefined ? {} : { cursor: args.cursor }) });
    }));

    server.registerTool("ask_action", {
      description: DESCRIPTIONS.ask_action, inputSchema: { ...call, input, key: z.string().min(1).max(200).optional().describe("Optional. The same key with the same action gives back the action it made, even after it finished, so it is not asked twice."), first: z.boolean().optional().describe("Optional. When creating a new action, ask the person first even when they put this action on Without asking.") }, annotations: { readOnlyHint: false, openWorldHint: true },
    }, tool(async (args: { account: string; operation: string; input?: Record<string, unknown>; key?: string; first?: boolean }) => {
      const asked = await actions.askNamed(who, target(args.account, args.operation), args.input ?? {}, args.key === undefined ? undefined : { key: args.key, by: holder.issuedBy }, scope, args.first);
      return actions.getFor(who, asked.id, holder, scope);
    }));

    server.registerTool("get_action", {
      description: DESCRIPTIONS.get_action, inputSchema: { id: z.string().describe("The action's id, from ask_action.") }, annotations: readOnly,
    }, tool((args: { id: string }) => actions.getFor(who, args.id, holder, scope)));

    return server;
  }
}
