import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

type Answer = { text: string; isError?: boolean; structured?: Record<string, unknown> };

export interface TestTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  answer?: (args: Record<string, unknown>, call: { elicit(message: string, schema: Record<string, unknown>): Promise<{ action: string; content?: Record<string, unknown> }> }) => Answer | Promise<Answer>;
}

export interface TestMcpServer {
  url: string;
  tools: TestTool[];
  key: string | undefined;
  calls: Array<{ tool: string; args: Record<string, unknown> }>;
  requests: http.IncomingHttpHeaders[];
  info: { name: string; title?: string; version: string };
  onList?: () => Promise<void>;
  onRequest?: (req: http.IncomingMessage, res: http.ServerResponse, body: unknown) => boolean | Promise<boolean>;
}

const TOOL_DEFAULTS = { inputSchema: { type: "object", properties: {} } };

export async function testMcpServer(t: TestContext, tools: TestTool[] = [], { path = "/mcp" } = {}): Promise<TestMcpServer> {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const state: Omit<TestMcpServer, "url"> = { tools, key: undefined, calls: [], requests: [], info: { name: "test-server", title: "Test Server", version: "1.0.0" } };

  const newServer = () => {
    const server = new Server(state.info, { capabilities: { tools: { listChanged: true } } });
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      await state.onList?.();
      return { tools: state.tools.map(({ answer: _, ...tool }) => ({ ...TOOL_DEFAULTS, ...tool })) };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const tool = state.tools.find((x) => x.name === request.params.name);
      const args = (request.params.arguments ?? {}) as Record<string, unknown>;
      state.calls.push({ tool: request.params.name, args });
      if (!tool) return { content: [{ type: "text", text: `No tool ${request.params.name}.` }], isError: true };
      const elicit = (message: string, schema: Record<string, unknown>) =>
        server.elicitInput({ mode: "form", message, requestedSchema: schema as never }, { relatedRequestId: extra.requestId });
      const answer = tool.answer ? await tool.answer(args, { elicit }) : { text: JSON.stringify(args) };
      return { content: [{ type: "text", text: answer.text }], ...(answer.structured ? { structuredContent: answer.structured } : {}), ...(answer.isError ? { isError: true } : {}) };
    });
    return server;
  };

  const httpServer = http.createServer(async (req, res) => {
    state.requests.push(req.headers);
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname !== path) return void res.writeHead(404).end();
    if (state.key !== undefined && req.headers.authorization !== `Bearer ${state.key}`) {
      return void res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "a key is needed" }));
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
    if (state.onRequest && await state.onRequest(req, res, body)) return;
    const id = req.headers["mcp-session-id"];
    let transport = typeof id === "string" ? sessions.get(id) : undefined;
    if (!transport) {
      if (typeof id === "string") return void res.writeHead(404).end();
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID(), onsessioninitialized: (sid) => void sessions.set(sid, transport!) });
      await newServer().connect(transport);
    }
    await transport.handleRequest(req, res, body);
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => {
    for (const s of sessions.values()) void s.close();
    httpServer.closeAllConnections();
    httpServer.close(() => resolve());
  }));
  const { port } = httpServer.address() as AddressInfo;
  return Object.assign(state, { url: `http://127.0.0.1:${port}${path}` });
}
