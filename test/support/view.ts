import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import type { TestContext } from "node:test";
import type { Browser, Page } from "playwright-core";
import { createKey, EngineClient } from "../../src/client/client.ts";
import { testEngine, type TestEngineOptions } from "./engine.ts";

class RecordingClient extends EngineClient {
  traffic: string[] = [];
  override async call(method: string, pathWithQuery: string, body?: unknown, init: RequestInit = {}): Promise<Response> {
    this.traffic.push(`${method} ${pathWithQuery} ${body === undefined ? "" : JSON.stringify(body)}`);
    const res = await super.call(method, pathWithQuery, body, init);
    if (pathWithQuery === "/events") return res;
    this.traffic.push(await res.clone().text());
    return res;
  }
}

export async function viewSetup(t: TestContext, person: Browser, options: TestEngineOptions) {
  const engine = await testEngine(t, options);
  const client = new RecordingClient(engine.url, createKey());
  await engine.add(client);
  const events: string[] = [];
  const stop = new AbortController();
  t.after(() => stop.abort());
  void (async () => {
    for await (const e of await client.events(stop.signal)) events.push(JSON.stringify(e));
  })().catch(() => {});
  const context = await person.newContext({ viewport: { width: 1400, height: 1060 } });
  t.after(() => context.close());
  return { engine, client, events, context };
}

type ViewSetup = Awaited<ReturnType<typeof viewSetup>>;

const PAGE = `<!doctype html><meta charset="utf-8"><style>html, body { height: 100%; margin: 0; } #window { height: 100%; display: flex; flex-direction: column; } #view { flex: 1; min-height: 0; }</style>
<div id="window"><div id="bar"><span class="note"></span>
  <button type="button" id="fill-username">Fill username</button><button type="button" id="fill-password">Fill password</button>
  <button type="button" id="done">I am signed in</button></div><div id="view"></div></div>
<script type="module">
  import { openView } from "/view/view.js";
  const socket = new URLSearchParams(location.search).get("socket");
  const note = document.querySelector(".note");
  window.clipboardEvents = 0;
  window.changes = [];
  window.view = openView(document.getElementById("view"), {
    socket,
    paste: (text) => window.ycePaste(text),
    pasteWithin: document.getElementById("window"),
    onChange: (c) => {
      window.changes.push(c.state ?? c.problem);
      note.textContent = c.problem === "nothing to paste" ? "Nothing to paste: copy some text first." : c.state ?? c.problem;
    },
  });
  const act = (run) => async () => { try { await run(); } finally { window.view.focus(); } };
  document.getElementById("fill-username").onclick = act(() => window.yceFill("username"));
  document.getElementById("fill-password").onclick = act(() => window.yceFill("password"));
  document.getElementById("done").onclick = act(async () => window.view.say(await window.yceDone()));
  window.view.rfb.addEventListener("clipboard", () => window.clipboardEvents++);
</script>`;

export interface View {
  page: Page;
  frames: Buffer[];
  signIn: string;
  press(label: string): Promise<void>;
  drawn(since?: Set<number>): Promise<Set<number>>;
}

export async function signInThroughView(env: ViewSetup, to: { id: string } | { source: string; settings: Record<string, unknown> }): Promise<View> {
  const { client, engine, context } = env;
  const account = "id" in to ? to : { id: "" };
  const signIn = await client.json("POST", "id" in to ? `/accounts/${to.id}/sign-in` : "/sign-ins", "id" in to ? undefined : to);
  assert.equal(signIn.state, "open");
  const link = await client.json("POST", `/sign-ins/${signIn.id}/view`);
  const page = await context.newPage();
  const frames: Buffer[] = [];
  const consoleLines: string[] = [];
  page.on("console", (m) => consoleLines.push(m.text()));
  page.on("pageerror", (e) => consoleLines.push(e.message));
  page.on("websocket", (ws) => {
    ws.on("framesent", (f) => frames.push(Buffer.from(f.payload)));
    ws.on("framereceived", (f) => frames.push(Buffer.from(f.payload)));
  });
  const answered: string[] = [];
  await page.exposeFunction("yceFill", async (field: string) => {
    try {
      await client.json("POST", `/sign-ins/${signIn.id}/fill`, { field, account: account.id });
    } finally {
      answered.push("fill");
    }
  });
  await page.exposeFunction("ycePaste", async (text: string) => {
    try {
      await client.json("POST", `/sign-ins/${signIn.id}/paste`, { text });
    } finally {
      answered.push("paste");
    }
  });
  await page.exposeFunction("yceDone", async () => {
    try {
      const ended = await client.json("POST", `/sign-ins/${signIn.id}/done`);
      return ended.state === "signed in" ? "Signed in. You can close this page." : ended.reason;
    } finally {
      answered.push("done");
    }
  });
  // Not page.route: with it, Playwright held the page's WebSocket back unanswered.
  await page.goto(`${engine.url}/view/view.js?socket=${encodeURIComponent(link.socket)}`);
  await page.setContent(PAGE);
  const hash = () => page.evaluate(() => {
    const c = document.querySelector("#view canvas") as HTMLCanvasElement | null;
    if (!c || !c.width) return 0;
    const d = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
    let h = 0;
    let varied = false;
    for (let i = 0; i < d.length; i += 4 * 7) {
      h = (h * 31 + d[i]! + d[i + 1]! * 3 + d[i + 2]! * 7) | 0;
      if (d[i] !== d[0]) varied = true;
    }
    return varied ? h : 0;
  });
  const view: View = {
    page, frames, signIn: signIn.id,
    async press(label) {
      const before = answered.length;
      await page.getByRole("button", { name: label }).click();
      for (let i = 0; i < 600 && answered.length === before; i++) await sleep(100);
      assert.ok(answered.length > before, `${label} answered`);
    },
    async drawn(since) {
      const recent: number[] = [];
      let changed = since === undefined;
      for (let i = 0; i < 120; i++) {
        const h = await hash();
        if (h !== 0 && !since?.has(h)) changed = true;
        recent.push(h);
        if (recent.length > 8) recent.shift();
        const seen = new Set(recent);
        if (changed && recent.length === 8 && !seen.has(0) && seen.size <= 2 && ![...seen].some((x) => since?.has(x))) return seen;
        await sleep(250);
      }
      const note = await page.locator(".note, .said").allTextContents().catch(() => []);
      throw new Error(`The view's screen did not settle. The view says: ${note.join(" / ")}. Frames: ${frames.length}. Console: ${consoleLines.slice(-30).join(" / ")}`);
    },
  };
  await view.drawn();
  return view;
}

export async function onPage(client: EngineClient, signIn: string, host: string) {
  for (let i = 0; i < 80; i++) {
    const s = await client.json("GET", `/sign-ins/${signIn}`);
    if (s.page?.host === host) return s.page;
    await sleep(250);
  }
  throw new Error(`The sign-in never said it shows ${host}.`);
}

export async function focusFirstField(view: View) {
  await view.page.locator("#view canvas").click();
  await sleep(300);
  await view.page.keyboard.press("Tab");
  await sleep(300);
}
