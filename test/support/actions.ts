import path from "node:path";
import type { TestContext } from "node:test";
import type { ActionResult, ActionRun, RunAction } from "../../src/actions.ts";
import { createKey, EngineClient } from "../../src/client/client.ts";
import { signedInAccount } from "./accounts.ts";
import { testEngine, type TestEngine } from "./engine.ts";

export const WEBMAIL_PACKAGE = path.join(import.meta.dirname, "../../fixtures/catalogue/webmail");
export const MAIL = { to: "anna@mail.test", subject: "Vrijdag", body: "Zullen we om 10 uur afspreken?" };

interface StubAction {
  run: RunAction;
  calls: ActionRun[];
  answer: (run: ActionRun) => Promise<ActionResult>;
}

export function stubAction(): StubAction {
  const stub: StubAction = {
    calls: [],
    answer: async () => ({ outcome: "done", receipt: { id: "sent-1" }, receiptRef: "sent-1" }),
    run: async (_held, run) => (stub.calls.push(run), stub.answer(run)),
  };
  return stub;
}

export interface Setup {
  engine: TestEngine;
  device: EngineClient;
  account: { id: string; source: string; name: string };
  stub: StubAction;
  clock: { now: number };
}

export async function setup(t: TestContext): Promise<Setup> {
  const stub = stubAction();
  const clock = { now: Date.parse("2026-11-21T09:00:00.000Z") };
  const engine = await testEngine(t, { packages: [WEBMAIL_PACKAGE], runAction: stub.run, now: () => clock.now });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const account = signedInAccount(engine.dirs.home, { source: "webmail", name: "anna@mail.test", settings: { server: "http://192.0.2.1:8080" } });
  return { engine, device, account, stub, clock };
}

export async function nextEvent(t: TestContext, device: EngineClient, type: string): Promise<() => Promise<any>> {
  const stop = new AbortController();
  t.after(() => stop.abort());
  const stream = await device.events(stop.signal);
  return async () => {
    for (;;) {
      const { value, done } = await stream.next();
      if (done) throw new Error(`The stream ended before a "${type}" event.`);
      if (value.type === type) return value.data;
    }
  };
}
