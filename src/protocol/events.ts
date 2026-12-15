import type { ServerResponse } from "node:http";
import type { Session } from "../sessions.ts";
import type { SignIn } from "../sign-in.ts";
import type { TestAllView } from "../test-all.ts";

export interface Events {
  "sign-in state": SignIn;
  "session state": { account: string } & Session;
  "action pending": { id: string; account: string; operation: string };
  "action denied": { id: string; account: string; operation: string };
  "action asking": { id: string; account: string; operation: string };
  "run finished": { kind: "read" | "try-out" | "action"; action?: string; account: string; operation: string; outcome: string };
  "test all": TestAllView;
  "read switched": { account: string; operation: string; on: boolean; mode?: "ask" | "free" };
  "source added": { source: string };
  "source updated": { source: string };
  "source removed": { source: string; accounts: string[] };
  "source withdrawn": { source: string; reason: string };
  "catalogue changed": Record<string, never>;
  "account removed": { account: string; source: string };
  "mcp server changed": { account: string };
  "account changed": { account: string };
}

export class EventHub {
  #streams = new Set<{ device: string; res: ServerResponse }>();

  open(device: string, res: ServerResponse): void {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    res.write(": open\n\n");
    const stream = { device, res };
    this.#streams.add(stream);
    const ping = setInterval(() => res.write(": ping\n\n"), 30_000).unref();
    res.on("close", () => {
      clearInterval(ping);
      this.#streams.delete(stream);
    });
  }

  emit<K extends keyof Events>(type: K, data: Events[K]): void {
    const text = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const { res } of this.#streams) res.write(text);
  }

  close(device?: string): void {
    for (const s of this.#streams) if (device === undefined || s.device === device) s.res.end();
  }
}
