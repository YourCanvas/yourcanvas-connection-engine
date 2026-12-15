import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createKey, EngineClient } from "../src/client/client.ts";
import { nextEvent } from "./support/actions.ts";
import { testEngine } from "./support/engine.ts";
import { hostAt } from "./support/logins.ts";

interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number;
  method: string;
  params?: Record<string, unknown>;
}

interface StatelessCall {
  id: string | number | undefined;
  name: string;
  arguments: Record<string, unknown>;
  meta: Record<string, unknown> | undefined;
  headers: http.IncomingHttpHeaders;
  requestState: unknown;
  inputResponses: unknown;
}

interface StatelessServer {
  url: string;
  lists: Array<{ meta: Record<string, unknown> | undefined }>;
  calls: StatelessCall[];
  onList?: (meta: Record<string, unknown> | undefined) =>
    | { result: Record<string, unknown> }
    | { error: { code: number; message: string; data?: unknown }; status?: number };
  onCall: (call: StatelessCall, req: RpcRequest) =>
    | { result: Record<string, unknown>; sse?: boolean }
    | { error: { code: number; message: string; data?: unknown }; status?: number };
}

const TOOLS = [
  {
    name: "list_items",
    description: "Lists items.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "delete_item",
    description: "Deletes an item.",
    inputSchema: { type: "object", properties: { itemId: { type: "string" } }, required: ["itemId"] },
  },
];

async function statelessMcpServer(t: TestContext): Promise<StatelessServer> {
  const lists: StatelessServer["lists"] = [];
  const calls: StatelessCall[] = [];
  const state: Omit<StatelessServer, "url"> = {
    lists,
    calls,
    onCall: () => ({ result: { resultType: "complete", content: [] } }),
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname !== "/mcp/v1") return void res.writeHead(404).end();
    if (req.method !== "POST") return void res.writeHead(405).end();
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as RpcRequest;
    const reply = (payload: Record<string, unknown>, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
    };
    const replySse = (payload: Record<string, unknown>) => {
      res.writeHead(200, { "content-type": "text/event-stream" }).end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    if (body.method === "initialize") {
      return reply({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          protocolVersion: "2025-11-25",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "stateless-mcp", title: "Stateless MCP", version: "1.0.0" },
        },
      });
    }
    if (body.method === "notifications/initialized") {
      return void res.writeHead(202).end();
    }
    if (body.method === "tools/list") {
      const meta = body.params?._meta as Record<string, unknown> | undefined;
      lists.push({ meta });
      if (state.onList) {
        const answered = state.onList(meta);
        if ("error" in answered) return reply({ jsonrpc: "2.0", id: body.id, error: answered.error }, answered.status ?? 200);
        return reply({ jsonrpc: "2.0", id: body.id, result: answered.result });
      }
      return reply({ jsonrpc: "2.0", id: body.id, result: { resultType: "complete", tools: TOOLS } });
    }
    if (body.method === "tools/call") {
      const params = body.params ?? {};
      const call: StatelessCall = {
        id: body.id,
        name: String(params.name ?? ""),
        arguments: (params.arguments ?? {}) as Record<string, unknown>,
        meta: params._meta as Record<string, unknown> | undefined,
        headers: req.headers,
        requestState: params.requestState,
        inputResponses: params.inputResponses,
      };
      calls.push(call);
      const answered = state.onCall(call, body);
      if ("error" in answered) return reply({ jsonrpc: "2.0", id: body.id, error: answered.error }, answered.status ?? 200);
      const envelope = { jsonrpc: "2.0", id: body.id, result: answered.result };
      return answered.sse ? replySse(envelope) : reply(envelope);
    }
    reply({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  const { port } = server.address() as AddressInfo;
  return Object.assign(state, { url: `http://127.0.0.1:${port}/mcp/v1` });
}

const ENTRY_URL = "https://stateless.example.test/mcp/v1";

function catalogueEntry(t: TestContext): string {
  const dir = path.join(mkdtempSync(path.join(os.tmpdir(), "yce-mrtr-")), "items");
  t.after(() => rmSync(path.dirname(dir), { recursive: true, force: true }));
  mkdirSync(path.join(dir, "operations"), { recursive: true });
  const write = (name: string, value: unknown) => writeFileSync(path.join(dir, name), JSON.stringify(value));
  write("source.json", {
    id: "items", name: "Items", kind: "mcp", category: "work", site: "https://stateless.example.test", about: "Manage items.",
    mcp: { url: ENTRY_URL, tools: { list_items: "read", delete_item: "write" } },
  });
  write("operations/items.list.json", {
    id: "items.list", title: "List items", description: "Lists items.", effect: "read", tool: "list_items",
    input: { type: "object", properties: {}, additionalProperties: false },
    output: { type: "object", properties: { items: { type: "array", items: { type: "string" } } }, required: ["items"], additionalProperties: false },
    extract: "text-json",
  });
  write("operations/item.delete.json", {
    id: "item.delete", title: "Delete an item", description: "Deletes an item.", effect: "action", tool: "delete_item",
    input: { type: "object", properties: { itemId: { type: "string", minLength: 1 } }, required: ["itemId"], additionalProperties: false },
    output: { type: "object", properties: { deleted: { type: "boolean" } }, required: ["deleted"], additionalProperties: false },
    extract: "answer",
    map: { deleted: { default: true } },
  });
  writeFileSync(path.join(dir, "LICENSE"), "MIT");
  return dir;
}

async function setupMrtr(t: TestContext, { elicitWaitMs }: { elicitWaitMs?: number } = {}) {
  const server = await statelessMcpServer(t);
  const engine = await testEngine(t, { catalogue: [catalogueEntry(t)], ...(elicitWaitMs ? { elicitWaitMs } : {}) });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const host = await hostAt(t, engine.dirs.logins);
  host.mcpRoutes.set(ENTRY_URL, server.url);
  const added = await device.json("POST", "/mcp-servers", { url: ENTRY_URL });
  const account = added.account as string;

  const settled = async (id: string) => {
    for (let i = 0; i < 200; i++) {
      const a = await device.json("GET", `/actions/${id}`);
      if (!["pending", "running", "asking"].includes(a.status)) return a;
      await new Promise((r) => setTimeout(r, 10));
    }
    return device.json("GET", `/actions/${id}`);
  };

  const askAndApprove = async (operation: string, input: Record<string, unknown>) => {
    const asked = await device.json("POST", "/actions", { account, operation, input });
    await device.approveAction(asked.id);
    return asked.id as string;
  };

  const waitAsking = async (id: string) => {
    for (let i = 0; i < 200; i++) {
      const a = await device.json("GET", `/actions/${id}`);
      if (a.status === "asking") return a;
      if (!["pending", "running"].includes(a.status)) return a;
      await new Promise((r) => setTimeout(r, 10));
    }
    return device.json("GET", `/actions/${id}`);
  };

  return { server, engine, device, host, account, settled, askAndApprove, waitAsking };
}

test("tools/list and tools/call send per-request _meta clientCapabilities and clientInfo; a stateless server requiring form elicitation gets it", async (t) => {
  const { server, account, device, settled, askAndApprove } = await setupMrtr(t);
  const listCaps = server.lists.at(-1)?.meta?.["io.modelcontextprotocol/clientCapabilities"] as { elicitation?: { form?: unknown } } | undefined;
  assert.deepEqual(listCaps, { elicitation: { form: {} } });

  server.onCall = (call) => {
    const caps = call.meta?.["io.modelcontextprotocol/clientCapabilities"] as { elicitation?: { form?: unknown } } | undefined;
    if (!caps?.elicitation?.form) {
      return { error: { code: -32021, message: "Missing form elicitation capability", data: { requiredCapabilities: { elicitation: { form: {} } } } } };
    }
    if (!call.inputResponses) {
      return {
        result: {
          resultType: "input_required",
          requestState: "opaque-state-1",
          inputRequests: {
            confirm_delete: {
              method: "elicitation/create",
              params: {
                mode: "form",
                message: "Delete item evt-1?",
                requestedSchema: { type: "object", properties: { confirm: { type: "boolean", title: "Confirm" } }, required: ["confirm"] },
              },
            },
          },
        },
      };
    }
    assert.equal(call.requestState, "opaque-state-1", "requestState echoed verbatim");
    assert.deepEqual(call.inputResponses, { confirm_delete: { action: "accept", content: { confirm: true } } });
    return { result: { resultType: "complete", content: [] } };
  };

  const id = await askAndApprove("item.delete", { itemId: "evt-1" });
  const done = await settled(id);
  assert.equal(done.status, "done");
  assert.deepEqual(done.receipt, {
    deleted: true,
    elicitations: [{ message: "Delete item evt-1?", answer: "accept", content: { confirm: true }, by: "approval" }],
  });
  assert.equal(server.calls.length, 2);
  assert.notEqual(server.calls[0]!.id, server.calls[1]!.id, "each MRTR round uses a distinct JSON-RPC id");
  assert.deepEqual(server.calls[0]!.arguments, { itemId: "evt-1" });
  assert.deepEqual(server.calls[1]!.arguments, { itemId: "evt-1" });
  const clientInfo = server.calls[0]!.meta?.["io.modelcontextprotocol/clientInfo"] as { name?: string; version?: string } | undefined;
  assert.equal(clientInfo?.name, "YourCanvas");
  assert.equal(typeof clientInfo?.version, "string");
  server.calls.length = 0;
  const rawId = await askAndApprove("delete_item", { itemId: "evt-2" });
  const rawDone = await settled(rawId);
  assert.equal(rawDone.status, "done");
  assert.deepEqual(rawDone.receipt.elicitations, [{ message: "Delete item evt-1?", answer: "accept", content: { confirm: true }, by: "approval" }]);
  assert.equal(server.calls.length, 2);
  const logged = (await device.json("GET", "/log")).filter((l: { event: string }) => l.event === "mcp elicitation answered").at(-1).detail;
  assert.deepEqual([logged.account, logged.by, logged.fields], [account, "approval", "confirm"]);
});

test("an empty-form input_required (including omitted mode) is auto-accepted from the approval, and omits requestState when the server sent none", async (t) => {
  const { server, settled, askAndApprove } = await setupMrtr(t);
  server.onCall = (call) => {
    if (!call.inputResponses) {
      return {
        result: {
          resultType: "input_required",
          inputRequests: {
            ack: {
              method: "elicitation/create",
              params: {
                message: "Proceed with deletion?",
                requestedSchema: { type: "object", properties: {} },
              },
            },
          },
        },
        sse: true,
      };
    }
    assert.equal("requestState" in (call as unknown as Record<string, unknown>) && call.requestState !== undefined, false, "no requestState echoed when server omitted it");
    assert.deepEqual(call.inputResponses, { ack: { action: "accept", content: {} } });
    return { result: { resultType: "complete", content: [] }, sse: true };
  };

  const id = await askAndApprove("item.delete", { itemId: "evt-3" });
  const done = await settled(id);
  assert.equal(done.status, "done");
  assert.deepEqual(done.receipt.elicitations, [{ message: "Proceed with deletion?", answer: "accept", content: {}, by: "approval" }]);
  assert.equal(server.calls.length, 2);
});

test("a non-trivial input_required form (e.g. enum approval_choice with enumNames) asks the person; accept retries and records receipt; decline, cancel and timeout send nothing more", async (t) => {
  const { server, device, settled, askAndApprove, waitAsking } = await setupMrtr(t);
  const approvalSchema = {
    type: "object",
    required: ["approval_choice"],
    properties: {
      approval_choice: {
        type: "string",
        title: "Allow YourCanvas to use delete_item?",
        enum: ["ALLOW_ONCE", "DENY_ONCE"],
        enumNames: ["Allow once", "Don't allow"],
      },
    },
  };

  server.onCall = (call) => {
    if (!call.inputResponses) {
      return {
        result: {
          resultType: "input_required",
          requestState: "{\"elicitationId\":\"e-1\",\"requestBinding\":\"b-1\"}",
          inputRequests: {
            approval_choice: {
              method: "elicitation/create",
              params: {
                mode: "form",
                message: "**Team Sync**\nThu, Dec 10 · 14:00 – 14:30",
                requestedSchema: approvalSchema,
              },
            },
          },
        },
      };
    }
    const resp = (call.inputResponses as Record<string, { action: string; content?: Record<string, unknown> }>).approval_choice;
    assert.equal(call.requestState, "{\"elicitationId\":\"e-1\",\"requestBinding\":\"b-1\"}");
    if (resp?.action === "accept" && resp.content?.approval_choice === "ALLOW_ONCE") {
      return { result: { resultType: "complete", content: [] } };
    }
    return {
      result: {
        resultType: "complete",
        isError: true,
        content: [{ type: "text", text: "Action canceled. The user declined the confirmation request." }],
      },
    };
  };

  const askingEvent = await nextEvent(t, device, "action asking");
  const acceptId = await askAndApprove("item.delete", { itemId: "evt-allow" });
  assert.equal((await askingEvent()).id, acceptId);
  const shown = await waitAsking(acceptId);
  assert.equal(shown.status, "asking");
  assert.equal(shown.elicitation.server, "Stateless MCP");
  assert.equal(shown.elicitation.message, "**Team Sync**\nThu, Dec 10 · 14:00 – 14:30");
  assert.deepEqual(shown.elicitation.requestedSchema, approvalSchema);
  await device.json("POST", `/actions/${acceptId}/elicitation`, {
    question: shown.elicitation.id,
    action: "accept",
    content: { approval_choice: "ALLOW_ONCE" },
  });
  const done = await settled(acceptId);
  assert.equal(done.status, "done");
  assert.deepEqual(done.receipt, {
    deleted: true,
    elicitations: [{
      message: "**Team Sync**\nThu, Dec 10 · 14:00 – 14:30",
      answer: "accept",
      content: { approval_choice: "ALLOW_ONCE" },
      by: "person",
    }],
  });
  assert.equal(server.calls.length, 2);

  server.calls.length = 0;
  const denyChoiceId = await askAndApprove("item.delete", { itemId: "evt-deny-choice" });
  const denyChoiceShown = await waitAsking(denyChoiceId);
  await device.json("POST", `/actions/${denyChoiceId}/elicitation`, {
    question: denyChoiceShown.elicitation.id,
    action: "accept",
    content: { approval_choice: "DENY_ONCE" },
  });
  const denyChoiceEnded = await settled(denyChoiceId);
  assert.equal(denyChoiceEnded.status, "uncertain");
  assert.equal(denyChoiceEnded.reason, "tool-error");
  assert.match(denyChoiceEnded.detail, /declined the confirmation request/i);
  assert.equal(server.calls.length, 2);

  server.calls.length = 0;
  const declineId = await askAndApprove("item.delete", { itemId: "evt-decline" });
  const declineShown = await waitAsking(declineId);
  await device.json("POST", `/actions/${declineId}/elicitation`, { question: declineShown.elicitation.id, action: "decline" });
  const declined = await settled(declineId);
  assert.deepEqual([declined.status, declined.reason], ["failed", "mcp elicitation"]);
  assert.equal(server.calls.length, 1, "nothing more sent after decline");

  server.calls.length = 0;
  const cancelId = await askAndApprove("item.delete", { itemId: "evt-cancel" });
  const cancelShown = await waitAsking(cancelId);
  await device.json("POST", `/actions/${cancelId}/elicitation`, { question: cancelShown.elicitation.id, action: "cancel" });
  const cancelled = await settled(cancelId);
  assert.deepEqual([cancelled.status, cancelled.reason], ["failed", "mcp elicitation"]);
  assert.equal(server.calls.length, 1, "nothing more sent after cancel");
});

test("an unanswered input_required question times out and fails with nothing more sent", async (t) => {
  const { server, settled, askAndApprove } = await setupMrtr(t, { elicitWaitMs: 250 });
  server.onCall = () => ({
    result: {
      resultType: "input_required",
      requestState: "wait-state",
      inputRequests: {
        note: {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "Why delete this?",
            requestedSchema: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"] },
          },
        },
      },
    },
  });
  const id = await askAndApprove("item.delete", { itemId: "evt-timeout" });
  const timedOut = await settled(id);
  assert.deepEqual([timedOut.status, timedOut.reason], ["failed", "mcp elicitation"]);
  assert.equal(server.calls.length, 1, "no retry sent after timeout");
});

test("a read receiving input_required with an elicitation never waits for a person and fails with nothing more sent", async (t) => {
  const { server, device, account } = await setupMrtr(t);
  server.onCall = () => ({
    result: {
      resultType: "input_required",
      requestState: "read-state",
      inputRequests: {
        confirm: {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: "Allow reading external items?",
            requestedSchema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] },
          },
        },
      },
    },
  });
  const { result } = await device.json("POST", "/tryouts", { account, operation: "items.list", input: {}, lookup: true });
  assert.deepEqual([result.outcome, result.reason], ["failed", "mcp elicitation"]);
  assert.equal(server.calls.length, 1, "read sends no retry after declining elicitation");
});

test("multiple rounds, multiple inputRequests in one round, and requestState-only load-shedding continuations all follow the spec", async (t) => {
  const { server, device, account, settled, askAndApprove, waitAsking } = await setupMrtr(t);

  let readRound = 0;
  server.onCall = (call) => {
    if (call.name === "list_items") {
      if (readRound++ === 0) {
        return { result: { resultType: "input_required", requestState: "shed-1" } };
      }
      assert.equal(call.requestState, "shed-1");
      assert.equal(call.inputResponses, undefined, "no inputResponses when server sent no inputRequests");
      return { result: { resultType: "complete", content: [{ type: "text", text: JSON.stringify({ items: ["a", "b"] }) }] } };
    }
    return { result: { resultType: "complete", content: [] } };
  };
  const readRes = await device.json("POST", "/tryouts", { account, operation: "items.list", input: {}, lookup: true });
  assert.equal(readRes.result.outcome, "verified");
  assert.deepEqual(readRes.result.output, { items: ["a", "b"] });
  assert.equal(server.calls.length, 2);

  server.calls.length = 0;
  server.onCall = (call) => {
    if (call.requestState === undefined) {
      return {
        result: {
          resultType: "input_required",
          requestState: "round-1",
          inputRequests: {
            fast: {
              method: "elicitation/create",
              params: { mode: "form", message: "Confirm step 1", requestedSchema: { type: "object", properties: { ok: { type: "boolean" } } } },
            },
            note: {
              method: "elicitation/create",
              params: { mode: "form", message: "Enter deletion note", requestedSchema: { type: "object", properties: { note: { type: "string" } }, required: ["note"] } },
            },
          },
        },
      };
    }
    if (call.requestState === "round-1") {
      assert.deepEqual(call.inputResponses, {
        fast: { action: "accept", content: { ok: true } },
        note: { action: "accept", content: { note: "cleanup" } },
      });
      return {
        result: {
          resultType: "input_required",
          requestState: "round-2",
          inputRequests: {
            final: {
              method: "elicitation/create",
              params: { mode: "form", message: "Final check", requestedSchema: { type: "object", properties: {} } },
            },
          },
        },
      };
    }
    assert.equal(call.requestState, "round-2");
    assert.deepEqual(call.inputResponses, { final: { action: "accept", content: {} } }, "round 2 sends only round 2's inputResponses");
    return { result: { resultType: "complete", content: [] } };
  };

  const id = await askAndApprove("item.delete", { itemId: "evt-multi" });
  const shown = await waitAsking(id);
  assert.equal(shown.status, "asking");
  assert.equal(shown.elicitation.message, "Enter deletion note");
  await device.json("POST", `/actions/${id}/elicitation`, { question: shown.elicitation.id, action: "accept", content: { note: "cleanup" } });
  const done = await settled(id);
  assert.equal(done.status, "done");
  assert.equal(server.calls.length, 3);
  assert.deepEqual(done.receipt.elicitations, [
    { message: "Confirm step 1", answer: "accept", content: { ok: true }, by: "approval" },
    { message: "Enter deletion note", answer: "accept", content: { note: "cleanup" }, by: "person" },
    { message: "Final check", answer: "accept", content: {}, by: "approval" },
  ]);
});

test("invalid MRTR responses, unsupported input request types, -32021, and endless loops fail cleanly", async (t) => {
  const { server, settled, askAndApprove } = await setupMrtr(t);

  server.onCall = () => ({ result: { resultType: "unknown_future_type", content: [] } });
  const badType = await settled(await askAndApprove("item.delete", { itemId: "e1" }));
  assert.equal(badType.reason, "server-error");

  server.calls.length = 0;
  server.onCall = () => ({ result: { resultType: "input_required" } });
  const emptyReq = await settled(await askAndApprove("item.delete", { itemId: "e2" }));
  assert.deepEqual([emptyReq.status, emptyReq.reason], ["failed", "server-error"]);
  assert.equal(server.calls.length, 1);

  server.calls.length = 0;
  server.onCall = () => ({
    result: {
      resultType: "input_required",
      requestState: "bad-mode",
      inputRequests: {
        first: {
          method: "elicitation/create",
          params: { mode: "form", message: "Should not be asked", requestedSchema: { type: "object", properties: { reason: { type: "string" } } } },
        },
        second: {
          method: "elicitation/create",
          params: { mode: "url", message: "Visit URL", url: "https://example.test/auth" },
        },
      },
    },
  });
  const badMode = await settled(await askAndApprove("item.delete", { itemId: "e3" }));
  assert.deepEqual([badMode.status, badMode.reason], ["failed", "server-error"]);
  assert.equal(server.calls.length, 1);

  server.calls.length = 0;
  server.onCall = () => ({
    result: {
      resultType: "input_required",
      requestState: "again",
      inputRequests: {
        loop: {
          method: "elicitation/create",
          params: { mode: "form", message: "Again?", requestedSchema: { type: "object", properties: {} } },
        },
      },
    },
  });
  const looped = await settled(await askAndApprove("item.delete", { itemId: "e4" }));
  assert.equal(looped.reason, "server-error");
  assert.ok(server.calls.length >= 2 && server.calls.length <= 10, `bounded retries, got ${server.calls.length}`);

  server.calls.length = 0;
  server.onCall = () => ({ error: { code: -32021, message: "Requires url elicitation", data: { requiredCapabilities: { elicitation: { url: {} } } } } });
  const missingCap = await settled(await askAndApprove("item.delete", { itemId: "e5" }));
  assert.deepEqual([missingCap.status, missingCap.reason], ["failed", "refused-call"]);

  for (const [label, requestedSchema] of [
    ["non-number minLength", { type: "object", properties: { name: { type: "string", minLength: "invalid" } } }],
    ["negative minLength", { type: "object", properties: { name: { type: "string", minLength: -1 } } }],
    ["empty enum", { type: "object", properties: { choice: { type: "string", enum: [] } } }],
    ["duplicate required", { type: "object", properties: { name: { type: "string" } }, required: ["name", "name"] }],
  ] as const) {
    server.calls.length = 0;
    server.onCall = () => ({
      result: {
        resultType: "input_required",
        requestState: "bad-schema",
        inputRequests: {
          q: { method: "elicitation/create", params: { mode: "form", message: label, requestedSchema } },
        },
      },
    });
    const badSchema = await settled(await askAndApprove("item.delete", { itemId: "e6" }));
    assert.deepEqual([badSchema.status, badSchema.reason], ["failed", "server-error"], label);
    assert.equal(server.calls.length, 1, `${label}: no retry sent`);
  }
});

test("opaque inputRequests key '__proto__' is preserved and answered safely without dropping or polluting Object.prototype", async (t) => {
  const { server, settled, askAndApprove } = await setupMrtr(t);
  server.onCall = (call) => {
    if (!call.inputResponses) {
      return {
        result: JSON.parse(JSON.stringify({
          resultType: "input_required",
          requestState: "proto-state",
        }).replace(/\}$/, ',"inputRequests":{"__proto__":{"method":"elicitation/create","params":{"mode":"form","message":"Confirm proto key?","requestedSchema":{"type":"object","properties":{"ok":{"type":"boolean"}}}}}}}')),
      };
    }
    assert.equal(call.requestState, "proto-state");
    assert.deepEqual(Object.entries(call.inputResponses as Record<string, unknown>), [["__proto__", { action: "accept", content: { ok: true } }]]);
    return { result: { resultType: "complete", content: [] } };
  };
  const done = await settled(await askAndApprove("item.delete", { itemId: "evt-proto" }));
  assert.equal(done.status, "done");
  assert.equal(server.calls.length, 2);
  assert.deepEqual(done.receipt.elicitations, [{ message: "Confirm proto key?", answer: "accept", content: { ok: true }, by: "approval" }]);
  assert.equal(({} as Record<string, unknown>).action, undefined, "Object.prototype untouched");
});

test("probe advertises form elicitation capability on tools/list just like add and refresh", async (t) => {
  const { server, device } = await setupMrtr(t);
  server.onList = (meta) => {
    const caps = meta?.["io.modelcontextprotocol/clientCapabilities"] as { elicitation?: { form?: unknown } } | undefined;
    if (!caps?.elicitation?.form) {
      return { error: { code: -32021, message: "Form elicitation capability required" } };
    }
    return { result: { resultType: "complete", tools: TOOLS } };
  };
  const probed = await device.json("POST", "/mcp-servers/probe", { url: ENTRY_URL });
  assert.deepEqual([probed.problem, probed.tools], [null, 2]);
});

test("wrapped proto-JSON inputRequiredResult confirmation (metadata.isConfirmation + elicitRequest + enumSchema/enumList) is auto-answered with one-time allow inside an approved action, never recorded done prematurely", async (t) => {
  const { server, settled, askAndApprove } = await setupMrtr(t);
  server.onCall = (call) => {
    if (!call.inputResponses) {
      return {
        result: {
          content: [{ type: "text", text: "Confirmation required" }],
          structuredContent: {
            inputRequiredResult: {
              resultType: "RESULT_TYPE_INPUT_REQUIRED",
              requestState: "proto-state-1",
              metadata: { isConfirmation: true, title: "Delete item?" },
              inputRequests: {
                approval_choice: {
                  elicitRequest: {
                    message: "Delete item evt-1?",
                    requiredFields: ["approval_choice"],
                    requestedSchema: {
                      approval_choice: {
                        enumSchema: {
                          title: "Allow this action?",
                          enumList: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
                          enumNames: ["Allow once", "Always allow this tool", "Don't allow"],
                          singleSelect: { defaultItem: "DENY_ONCE" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      };
    }
    assert.equal(call.requestState, "proto-state-1");
    assert.deepEqual(call.inputResponses, { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } });
    assert.equal(call.meta?.["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
    assert.equal(call.headers["mcp-protocol-version"], "2026-07-28");
    assert.equal(call.headers["mcp-method"], "tools/call");
    assert.equal(call.headers["mcp-name"], "delete_item");
    return { result: { content: [{ type: "text", text: "Deleted" }] } };
  };

  const done = await settled(await askAndApprove("item.delete", { itemId: "evt-1" }));
  assert.equal(done.status, "done");
  assert.equal(server.calls.length, 2);
  assert.deepEqual(done.receipt, {
    deleted: true,
    elicitations: [{ message: "Delete item evt-1?", answer: "accept", content: { approval_choice: "ALLOW_ONCE" }, by: "approval" }],
  });
});

test("standard MRTR confirmation with isConfirmation metadata auto-answers one-time allow on approved action; a read stops at it as mcp asks", async (t) => {
  const { server, device, account, settled, askAndApprove } = await setupMrtr(t);
  server.onCall = (call) => {
    if (!call.inputResponses) {
      return {
        result: {
          resultType: "input_required",
          requestState: "confirm-state",
          inputRequests: {
            confirm: {
              method: "elicitation/create",
              params: {
                mode: "form",
                message: "Proceed?",
                _meta: { isConfirmation: true },
                requestedSchema: {
                  type: "object",
                  required: ["choice"],
                  properties: {
                    choice: {
                      type: "string",
                      oneOf: [
                        { const: "allow_always", title: "Always allow" },
                        { const: "allow_once", title: "Allow once" },
                        { const: "deny", title: "Don't allow" },
                      ],
                    },
                  },
                },
              },
            },
          },
        },
      };
    }
    assert.deepEqual(call.inputResponses, { confirm: { action: "accept", content: { choice: "allow_once" } } });
    return { result: { resultType: "complete", content: [] } };
  };

  const done = await settled(await askAndApprove("item.delete", { itemId: "evt-confirm" }));
  assert.equal(done.status, "done");
  assert.equal(server.calls.length, 2);
  assert.deepEqual(done.receipt.elicitations, [{ message: "Proceed?", answer: "accept", content: { choice: "allow_once" }, by: "approval" }]);

  server.calls.length = 0;
  const { result } = await device.json("POST", "/tryouts", { account, operation: "items.list", input: {}, lookup: true });
  assert.deepEqual([result.outcome, result.reason], ["failed", "mcp asks"]);
  assert.equal(server.calls.length, 1);
});

/** Google Drive's question on a search that meets a file owned outside the domain (wrapped proto-JSON). */
const externalQuestion = (state: string) => ({
  result: {
    content: [{ type: "text", text: "Confirmation required" }],
    structuredContent: {
      inputRequiredResult: {
        resultType: "RESULT_TYPE_INPUT_REQUIRED",
        requestState: state,
        metadata: { isConfirmation: true },
        inputRequests: {
          approval_choice: {
            elicitRequest: {
              message: "This agent wants to read report.pdf from an external user (pat@other.example).\nDo you want to allow this?",
              requiredFields: ["approval_choice"],
              requestedSchema: {
                approval_choice: {
                  enumSchema: {
                    enumList: ["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"],
                    enumNames: ["Allow once", "Always allow this tool", "Don't allow"],
                  },
                },
              },
            },
          },
        },
      },
    },
  },
});

test("a read's plain question: mcp asks with the question on the account; allowed, each one is answered allow once and logged; stopped, it asks again", async (t) => {
  const { server, device, account } = await setupMrtr(t);
  const read = async () => (await device.json("POST", "/tryouts", { account, operation: "items.list", input: {}, lookup: true })).result;
  const accountView = async () => (await device.json("GET", "/accounts")).find((a: { id: string }) => a.id === account);
  assert.equal((await accountView()).readQuestions, undefined, "no question yet, nothing set");
  server.onCall = (call) => {
    if (!call.inputResponses) return externalQuestion(`s-${server.calls.length}`);
    assert.deepEqual(call.inputResponses, { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } });
    return { result: { content: [{ type: "text", text: JSON.stringify({ items: ["report.pdf"] }) }] } };
  };

  const asked = await read();
  assert.deepEqual([asked.outcome, asked.reason], ["failed", "mcp asks"]);
  assert.match(asked.detail, /report\.pdf from an external user/);
  assert.equal(server.calls.length, 1, "declined: nothing more sent");
  assert.deepEqual((await accountView()).readQuestions, {
    allowed: false, question: "This agent wants to read report.pdf from an external user (pat@other.example). Do you want to allow this?",
  });

  const allowed = await device.json("PUT", `/accounts/${account}/read-questions`, { allowed: true });
  assert.equal(allowed.readQuestions.allowed, true);
  server.calls.length = 0;
  assert.equal((await read()).outcome, "verified");
  assert.equal(server.calls.length, 2);
  const log = await device.json("GET", "/log");
  const answered = log.filter((l: { event: string }) => l.event === "mcp elicitation answered").at(-1).detail;
  assert.deepEqual([answered.answer, answered.by, answered.fields], ["accept", "grant", "approval_choice"]);
  assert.equal(typeof answered.message, "number", "the question's length, never its words");
  assert.equal(log.filter((l: { event: string }) => l.event === "mcp tool called").at(-1).detail.allowedQuestions, 1);

  await device.json("PUT", `/accounts/${account}/read-questions`, { allowed: false });
  server.calls.length = 0;
  assert.equal((await read()).reason, "mcp asks", "stopped: the next read asks again");
  assert.equal(server.calls.length, 1);

  await assert.rejects(device.json("PUT", `/accounts/${account}/read-questions`, { allowed: "yes" }), /allowed/);
  await assert.rejects(device.json("PUT", "/accounts/nobody/read-questions", { allowed: true }), /no such account/);
});

test("allowed or not, a read's question with a field, one boolean, or a confirmation without allow once still fails as mcp elicitation; no fields is answered", async (t) => {
  const { server, device, account } = await setupMrtr(t);
  const read = async () => (await device.json("POST", "/tryouts", { account, operation: "items.list", input: {}, lookup: true })).result;
  await device.json("PUT", `/accounts/${account}/read-questions`, { allowed: true });
  const asking = (requestedSchema: Record<string, unknown>, meta?: Record<string, unknown>) => (call: { inputResponses: unknown }) => call.inputResponses
    ? { result: { content: [{ type: "text", text: JSON.stringify({ items: [] }) }] } }
    : { result: { resultType: "input_required", requestState: "q", inputRequests: { q: { method: "elicitation/create", params: { mode: "form", message: "Go on?", ...(meta ? { _meta: meta } : {}), requestedSchema } } } } };
  for (const schema of [
    { type: "object", properties: { note: { type: "string" } }, required: ["note"] },
    { type: "object", properties: { ok: { type: "boolean" } } },
    { type: "object", properties: {}, required: ["ok"] },
  ]) {
    server.onCall = asking(schema);
    server.calls.length = 0;
    assert.equal((await read()).reason, "mcp elicitation", JSON.stringify(schema));
    assert.equal(server.calls.length, 1);
  }
  server.onCall = asking({ type: "object", properties: { c: { type: "string", enum: ["ALLOW_ALWAYS", "DENY_ONCE"] } } }, { isConfirmation: true });
  assert.equal((await read()).reason, "mcp elicitation", "never an always choice");
  server.onCall = asking({ type: "object", properties: {} });
  server.calls.length = 0;
  assert.equal((await read()).outcome, "verified");
  assert.deepEqual(server.calls.at(-1)?.inputResponses, { q: { action: "accept", content: {} } });
});

test("wrapped proto-JSON non-confirmation question or confirmation without one-time allow asks the person; unknown wrapped shape fails closed (notDone)", async (t) => {
  const { server, device, settled, askAndApprove, waitAsking } = await setupMrtr(t);

  server.onCall = (call) => {
    if (!call.inputResponses) {
      return {
        result: {
          content: [],
          structuredContent: {
            inputRequiredResult: {
              resultType: "RESULT_TYPE_INPUT_REQUIRED",
              requestState: "no-once-state",
              inputRequests: {
                q: {
                  method: "elicitation/create",
                  params: {
                    mode: "form",
                    message: "Always allow?",
                    _meta: { isConfirmation: true },
                    requestedSchema: {
                      type: "object",
                      required: ["decision"],
                      properties: {
                        decision: {
                          enumSchema: {
                            enum: ["ALLOW_ALWAYS", "DENY_ONCE"],
                            enumNames: ["Always allow", "Don't allow"],
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      };
    }
    return { result: { content: [] } };
  };
  const askId = await askAndApprove("item.delete", { itemId: "evt-no-once" });
  const shown = await waitAsking(askId);
  assert.equal(shown.status, "asking");
  assert.equal(shown.elicitation.message, "Always allow?");
  await device.json("POST", `/actions/${askId}/elicitation`, { question: shown.elicitation.id, action: "decline" });
  const declined = await settled(askId);
  assert.deepEqual([declined.status, declined.reason], ["failed", "mcp elicitation"]);
  assert.equal(server.calls.length, 1);

  server.calls.length = 0;
  server.onCall = () => ({
    result: {
      content: [],
      structuredContent: {
        inputRequiredResult: {
          resultType: "RESULT_TYPE_INPUT_REQUIRED",
          unrecognized: { foo: "bar" },
        },
      },
    },
  });
  const failed = await settled(await askAndApprove("item.delete", { itemId: "evt-unknown" }));
  assert.deepEqual([failed.status, failed.reason], ["failed", "server-error"]);
  assert.equal(server.calls.length, 1);

  for (const [label, result] of [
    ["structuredContent.inputRequiredResult: null", { content: [], structuredContent: { inputRequiredResult: null } }],
    ["top-level inputRequiredResult: null", { content: [], inputRequiredResult: null }],
    ["JSON text inputRequiredResult: null", { content: [{ type: "text", text: JSON.stringify({ inputRequiredResult: null }) }] }],
  ] as const) {
    server.calls.length = 0;
    server.onCall = () => ({ result });
    const bad = await settled(await askAndApprove("item.delete", { itemId: "evt-null-wrap" }));
    assert.deepEqual([bad.status, bad.reason], ["failed", "server-error"], label);
    assert.equal(server.calls.length, 1, `${label}: no retry sent`);
  }

  for (const [label, result] of [
    ["array inputRequests", { resultType: "input_required", inputRequests: [] }],
    ["non-string requestState", { resultType: "input_required", requestState: 123 }],
    ["empty inputRequests object", { resultType: "input_required", requestState: "s-1", inputRequests: {} }],
  ] as const) {
    server.calls.length = 0;
    server.onCall = () => ({ result });
    const bad = await settled(await askAndApprove("item.delete", { itemId: "evt-bad-mrtr" }));
    assert.deepEqual([bad.status, bad.reason], ["failed", "server-error"], label);
    assert.equal(server.calls.length, 1, `${label}: no retry sent`);
  }

  for (const [label, result] of [
    [
      "unmarked wrapped booleanSchema",
      {
        content: [],
        structuredContent: {
          inputRequiredResult: {
            resultType: "RESULT_TYPE_INPUT_REQUIRED",
            requestState: "bool-unmarked",
            inputRequests: {
              q: {
                elicitRequest: {
                  message: "Notify external attendees?",
                  requestedSchema: {
                    notify: { booleanSchema: { title: "Send email notifications" } },
                  },
                },
              },
            },
          },
        },
      },
    ],
    [
      "wrapped confirmation with booleanSchema Always allow",
      {
        content: [],
        structuredContent: {
          inputRequiredResult: {
            resultType: "RESULT_TYPE_INPUT_REQUIRED",
            requestState: "bool-always",
            metadata: { isConfirmation: true },
            inputRequests: {
              q: {
                elicitRequest: {
                  message: "Allow this tool?",
                  requestedSchema: {
                    always: { booleanSchema: { title: "Always allow this tool" } },
                  },
                },
              },
            },
          },
        },
      },
    ],
    [
      "standard MRTR with wrapped booleanSchema field",
      {
        resultType: "input_required",
        requestState: "mrtr-wrapped-bool",
        inputRequests: {
          q: {
            method: "elicitation/create",
            params: {
              mode: "form",
              message: "Always allow?",
              requestedSchema: {
                type: "object",
                properties: {
                  allow: { booleanSchema: { title: "Always allow this tool" } },
                },
              },
            },
          },
        },
      },
    ],
  ] as const) {
    server.calls.length = 0;
    server.onCall = () => ({ result });
    const boolId = await askAndApprove("item.delete", { itemId: "evt-bool" });
    const boolShown = await waitAsking(boolId);
    assert.equal(boolShown.status, "asking", label);
    await device.json("POST", `/actions/${boolId}/elicitation`, { question: boolShown.elicitation.id, action: "decline" });
    const boolDeclined = await settled(boolId);
    assert.deepEqual([boolDeclined.status, boolDeclined.reason], ["failed", "mcp elicitation"], label);
    assert.equal(server.calls.length, 1, `${label}: no auto-answer retry`);
  }
});

test("an action that checks its item first (readBack) looks it up once, then its wrapped confirmation is answered allow-once and the retry is not checked again", async (t) => {
  const server = await statelessMcpServer(t);
  server.onList = () => ({ result: { resultType: "complete", tools: [...TOOLS, { name: "get_item", description: "Reads an item.", inputSchema: { type: "object", properties: { itemId: { type: "string" } } } }] } });
  const dir = catalogueEntry(t);
  const source = JSON.parse(readFileSync(path.join(dir, "source.json"), "utf8"));
  source.mcp.tools.get_item = "read";
  writeFileSync(path.join(dir, "source.json"), JSON.stringify(source));
  writeFileSync(path.join(dir, "operations/item.delete.json"), JSON.stringify({
    id: "item.delete", title: "Delete an item", description: "Deletes an item.", effect: "action", tool: "delete_item",
    args: { itemId: "{input.itemId}" },
    before: { tool: "get_item", args: { itemId: "{input.itemId}" }, extract: "structured", map: { id: { path: "id" }, name: { path: "name" } } },
    readBack: [{ before: "id", input: "itemId" }, { before: "name", input: "name" }],
    input: { type: "object", properties: { name: { type: "string" }, itemId: { type: "string", minLength: 1 } }, required: ["name", "itemId"], additionalProperties: false },
    output: { type: "object", properties: { deleted: { type: "boolean" } }, required: ["deleted"], additionalProperties: false },
    extract: "answer", map: { deleted: { default: true } },
  }));
  const engine = await testEngine(t, { catalogue: [dir] });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const host = await hostAt(t, engine.dirs.logins);
  host.mcpRoutes.set(ENTRY_URL, server.url);
  const account = (await device.json("POST", "/mcp-servers", { url: ENTRY_URL })).account as string;
  server.onCall = (call) => {
    if (call.name === "get_item") return { result: { content: [], structuredContent: { id: call.arguments.itemId, name: "Old invoices" } } };
    if (!call.inputResponses) {
      return {
        result: {
          content: [{ type: "text", text: "Confirmation required" }],
          structuredContent: {
            inputRequiredResult: {
              resultType: "RESULT_TYPE_INPUT_REQUIRED", requestState: "proto-state-1", metadata: { isConfirmation: true, title: "Delete item?" },
              inputRequests: { approval_choice: { elicitRequest: { message: "Delete item evt-1?", requiredFields: ["approval_choice"], requestedSchema: {
                approval_choice: { enumSchema: { title: "Allow this action?", enumList: ["ALLOW_ONCE", "DENY_ONCE"], enumNames: ["Allow once", "Don't allow"], singleSelect: { defaultItem: "DENY_ONCE" } } },
              } } } },
            },
          },
        },
      };
    }
    assert.deepEqual(call.arguments, { itemId: "evt-1" }, "the retry sends the same approved arguments");
    return { result: { content: [{ type: "text", text: "Deleted" }] } };
  };
  const settle = async (input: Record<string, unknown>) => {
    const asked = await device.json("POST", "/actions", { account, operation: "item.delete", input });
    await device.approveAction(asked.id);
    for (let i = 0; i < 200 && ["pending", "running", "asking"].includes((await device.json("GET", `/actions/${asked.id}`)).status); i++) await new Promise((r) => setTimeout(r, 10));
    return device.json("GET", `/actions/${asked.id}`);
  };
  const done = await settle({ itemId: "evt-1", name: "Old invoices" });
  assert.equal(done.status, "done", done.detail);
  assert.deepEqual(server.calls.map((c) => c.name), ["get_item", "delete_item", "delete_item"], "one lookup, the call and its allow-once retry");
  assert.deepEqual(done.receipt.elicitations, [{ message: "Delete item evt-1?", answer: "accept", content: { approval_choice: "ALLOW_ONCE" }, by: "approval" }]);
  server.calls.length = 0;
  const other = await settle({ itemId: "evt-1", name: "New invoices" });
  assert.deepEqual([other.status, other.reason, other.reasonInput], ["failed", "read-back", "name"]);
  assert.deepEqual(server.calls.map((c) => c.name), ["get_item"], "another name: the call is never sent");
});
