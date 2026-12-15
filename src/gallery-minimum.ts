import { readFileSync } from "node:fs";
import type { LoadedMcp } from "@yourcanvas/protocol/format";

/** Per gallery MCP entry: the tools it judges not a read, its typed actions, and those of them that send out. */
export type GalleryMinimum = Record<string, { write: string[]; actions: string[]; sendsOut: string[] }>;

const MINIMUM: GalleryMinimum = JSON.parse(readFileSync(new URL("./gallery-minimum.json", import.meta.url), "utf8"));

/**
 * The entry as the catalogue gives it, but never with a read the gallery this engine was built with no longer vouches
 * for: such a tool is judged a write and such a typed read is an action, also in an older catalogue kept offline. A
 * catalogue can narrow what this minimum allows, never widen it.
 */
export function atLeastMinimum(server: LoadedMcp): LoadedMcp {
  const least = MINIMUM[server.source.id];
  if (!least) return server;
  const write = new Set(least.write);
  const actions = new Set(least.actions);
  const sendsOut = new Set(least.sendsOut);
  const judged = server.source.mcp.tools;
  const tools = judged && Object.fromEntries(Object.entries(judged).map(([name, was]) => [name, write.has(name) ? "write" as const : was]));
  const operations = server.operations.map((o) => (o.manifest.effect === "read" && actions.has(o.id)
    ? { ...o, manifest: { ...o.manifest, effect: "action" as const, ...(sendsOut.has(o.id) ? { sendsOut: true as const } : {}) } }
    : o));
  return { ...server, source: { ...server.source, mcp: { ...server.source.mcp, ...(tools ? { tools } : {}) } }, operations };
}
