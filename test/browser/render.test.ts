import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { resolveView } from "@yourcanvas/protocol/widget/resolve";
import { RECIPES } from "@yourcanvas/protocol/widget/recipes";
import { createKey, EngineClient } from "../../src/client/client.ts";
import { render, renderPage } from "../../src/render/render.ts";
import { testEngine } from "../support/engine.ts";

const CHROMIUM = process.env.YCE_TEST_CHROMIUM ?? "/usr/bin/chromium";
const NOW = Date.parse("2026-12-05T07:40:00Z");
const px = (w: number, h: number) => ({ width: w * 200 + (w - 1) * 16, height: h * 186 + (h - 1) * 16 });
const UNITS: Record<string, [number, number]> = { small: [1, 1], wide: [2, 1], tall: [1, 2], square: [2, 2], large: [3, 3] };
const PROTOCOL = new URL("../../", import.meta.resolve("@yourcanvas/protocol/widget/recipes"));
const recipe = (name: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`examples/recipes/${name}.json`, PROTOCOL)), "utf8"));
const resolved = (view: unknown, steps: unknown) => resolveView(view as never, { result: { json: { steps } }, now: NOW, timeZone: "Europe/Amsterdam" }) as unknown as Record<string, unknown>;
const options_ = { lang: "en-GB", timeZone: "Europe/Amsterdam", now: NOW };

test("every recipe draws at its smallest size with nothing for the assistant to fix, in both looks", { timeout: 120_000 }, async () => {
  const drawings = Object.entries(RECIPES).map(([name, { smallest }]) => {
    const r = recipe(name);
    return { name, drawing: { view: resolved(r.view, r.sample), ...(r.label ? { label: r.label } : {}), ...(r.sub ? { sub: r.sub } : {}), ...(name === "note" ? { bare: true } : {}), ...px(...UNITS[smallest]!) } };
  });
  for (const look of ["glass", "paper"] as const) {
    for (let i = 0; i < drawings.length; i += 6) {
      const some = drawings.slice(i, i + 6);
      const { drawings: drawn } = await render({ look, ...options_, drawings: some.map((d) => d.drawing) }, CHROMIUM);
      some.forEach((d, j) => assert.deepEqual(drawn[j]!.findings, [], `${look} ${d.name}`));
    }
  }
});

test("the guide's three options on one read draw at their sizes with nothing to fix, on a computer and a phone, in both looks", { timeout: 60_000 }, async () => {
  const { options } = JSON.parse(readFileSync(fileURLToPath(new URL("examples/options/waiting.json", PROTOCOL)), "utf8"));
  const mail = (from: string, subject: string, receivedAt: string) => ({ id: "18c2f0a1b2", from, subject, receivedAt, picture: null, lastFromMe: false });
  const steps = { waiting: { items: [
    mail("Eva Lindqvist", "rollout plan", "2026-12-01T09:12:00Z"), mail("Daan Verhoef", "kick-off agenda", "2026-12-03T14:40:00Z"),
    mail("Lucía Moreno", "phase 2 scope", "2026-12-04T08:05:00Z"), mail("Claire Dubois", "audit report", "2026-12-04T16:30:00Z"),
  ] } };
  const phone = (w: number, h: number) => ({ width: Math.min(w, 2) * 173 + (Math.min(w, 2) - 1) * 12, height: h * 170 + (h - 1) * 12 });
  for (const look of ["glass", "paper"] as const) {
    const drawings = options.flatMap(({ tile }: any) => {
      const units = UNITS[tile.size]!;
      const drawing = { view: resolved(tile.view, steps), label: tile.label };
      return [{ ...drawing, ...px(...units) }, { ...drawing, ...phone(...units) }];
    });
    const { drawings: drawn } = await render({ look, ...options_, picture: true, drawings }, CHROMIUM);
    if (process.env.YCE_TEST_SHOTS) drawn.forEach((d, i) => writeFileSync(`${process.env.YCE_TEST_SHOTS}/option-${look}-${i}.png`, Buffer.from(d.picture!, "base64")));
    drawn.forEach((d, i) => assert.deepEqual(d.findings, [], `${look} option ${Math.floor(i / 2)} on a ${i % 2 ? "phone" : "computer"}`));
  }
});

test("a widget made badly says what the fit took away: titles cut short, a list with no room, room left empty; and its picture", { timeout: 60_000 }, async () => {
  const story = (title: string) => ({ title, who: "pgdude", points: 612 });
  const long = "Postgres 18 async I/O, measured on real workloads across three clouds and two kinds of disk";
  const stories = { stories: { items: [story(long), story(`${long}, part two`), story(`${long}, part three`)] } };
  const oneLine = { type: "repeat", items: { $from: "stories", path: "items" }, fill: true, divide: true, item: { type: "text", role: "title", lines: 1, value: { $item: "title" } } };
  const people = recipe("people");
  const { drawings } = await render({
    look: "glass", ...options_, picture: true,
    drawings: [
      { view: resolved(oneLine, stories), label: "HN", ...px(1, 2) },
      { view: resolved(people.view, people.sample), label: people.label, ...px(1, 1) },
      { view: resolved({ ...oneLine, item: { ...oneLine.item, lines: 2 } }, stories), label: "HN", ...px(3, 3) },
    ],
  }, CHROMIUM);
  assert.match(drawings[0]!.findings.join("\n"), /^3 title texts are cut to fit, the first after [1-8] words?: "Postgres[^"]*…" of "Postgres 18 async I\/O, measured on real workloads across three clouds and two kinds of disk"\.$/m);
  assert.ok(drawings[1]!.findings.includes("A list with 6 items draws none."), drawings[1]!.findings.join("; "));
  assert.match(drawings[2]!.findings.join("\n"), /^\d+% of the widget is empty below its last line\.$/m);
  for (const d of drawings) assert.equal(Buffer.from(d.picture!, "base64").subarray(1, 4).toString(), "PNG");
});

test("a drawing gives the words it shows, as a person reads them, in one line: its body's, not its header's", { timeout: 60_000 }, async () => {
  const items = [{ title: "Stand-up with Nordhaven", at: "09:00" }, { title: "Dentist, Biltstraat 12", at: "10:30" }];
  const view = { type: "col", children: [
    { type: "text", role: "kicker", parts: ["Today"] },
    { type: "repeat", items: { $from: "d", path: "items" }, item: { type: "row", children: [{ type: "text", role: "meta", value: { $item: "at" } }, { type: "text", role: "body", value: { $item: "title" } }] } },
    { type: "text", role: "meta", parts: ["Two today"] },
  ] };
  const { drawings } = await render({ look: "glass", ...options_, drawings: [{ view: resolved(view, { d: { items } }), label: "Your morning", ...px(2, 1) }] }, CHROMIUM);
  assert.equal(drawings[0]!.text, "TODAY · 09:00 · Stand-up with Nordhaven · 10:30 · Dentist, Biltstraat 12 · Two today");
});

test("a picture a narrow row drops is a finding by its slot; at a width with room it stays", { timeout: 60_000 }, async () => {
  const items = [0, 1, 2].map((i) => ({ title: `A post about the city ${i}`, pic: "a".repeat(64) }));
  const view = { type: "repeat", items: { $from: "p", path: "items" }, fill: true, item: { type: "row", children: [
    { type: "text", role: "title", lines: 2, grow: true, value: { $item: "title" } }, { type: "image", slot: "Picture", picture: { $item: "pic", as: "picture" }, fit: "square" }] } };
  const { drawings } = await render({ look: "glass", ...options_, drawings: [173, 416].map((width) => ({ view: resolved(view, { p: { items } }), label: "r/Utrecht", width, height: 186 })) }, CHROMIUM);
  assert.deepEqual(drawings.map((d) => d.findings), [["Left out at this size: Picture (image)."], []]);
});

async function counter(t: TestContext) {
  let hits = 0;
  const server = http.createServer((_req, res) => (hits++, res.end("x")));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits: () => hits };
}

test("the browser reaches nothing: a view's addresses load nothing, and the page's own requests anywhere else are refused", { timeout: 60_000 }, async (t) => {
  const server = await counter(t);
  const picture = { as: "picture", value: "a".repeat(64) };
  const view = {
    type: "col", children: [
      { type: "image", picture, fit: "wide" }, { type: "avatar", name: { as: "text", value: "Eva" }, picture, size: "md" },
      { type: "icon", site: { as: "text", value: `${server.url}/icon` } },
      { type: "text", role: "body", tap: { link: `${server.url}/link` }, parts: [{ value: { as: "text", value: `<img src="${server.url}/img">` } }] },
    ],
  };
  const { drawings } = await render({ look: "paper", ...options_, picture: true, drawings: [{ view, ...px(2, 2) }] }, CHROMIUM);
  assert.ok(drawings[0]!.picture);
  const { page, close } = await renderPage(CHROMIUM);
  t.after(close);
  const tried = await page.evaluate(async (url) => {
    const fetched = await fetch(url).then(() => "reached", () => "refused");
    const socket = await new Promise((done) => {
      const s = new WebSocket(url.replace("http", "ws"));
      s.onopen = () => done("reached");
      s.onerror = () => done("refused");
    });
    return [fetched, socket];
  }, `${server.url}/page`);
  assert.deepEqual(tried, ["refused", "refused"]);
  assert.equal(server.hits(), 0);
});

test("over the client protocol: the assistant engine draws, a person's device may not", { timeout: 60_000 }, async (t) => {
  const engine = await testEngine(t);
  const assistant = await engine.assistant();
  const body = { look: "glass", ...options_, drawings: [{ view: { type: "text", role: "title", parts: [{ text: "Hello" }] }, ...px(1, 1) }] };
  assert.deepEqual(await assistant.json("POST", "/render", body), { drawings: [{ findings: [], text: "Hello" }] });
  const laptop = new EngineClient(engine.url, createKey());
  await engine.add(laptop);
  await assert.rejects(laptop.json("POST", "/render", body), /Only an engine may do this/);
});
