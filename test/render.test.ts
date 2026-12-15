import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { render, renderRequest } from "../src/render/render.ts";

const VIEW = { type: "text", role: "title", parts: [{ text: "Hello" }] };
const refused = (body: Record<string, unknown>) => {
  try {
    renderRequest(body);
  } catch (error: any) {
    return [error.status, error.message];
  }
  return "taken";
};

test("a render request: a look, one to six drawings of a resolved view at a size in pixels, its words' lengths, a language and a time zone", () => {
  const drawing = { view: VIEW, width: 416, height: 186, label: "Inbox" };
  assert.deepEqual(renderRequest({ look: "paper", lang: "nl-NL", timeZone: "Europe/Amsterdam", now: 1, picture: true, drawings: [drawing] }),
    { look: "paper", lang: "nl-NL", timeZone: "Europe/Amsterdam", now: 1, picture: true, drawings: [drawing] });
  assert.deepEqual(refused({ look: "dark", drawings: [drawing] }), [400, "look is one of glass, paper."]);
  assert.deepEqual(refused({ look: "glass", drawings: [] }), [400, "drawings is one to 6 drawings."]);
  assert.deepEqual(refused({ look: "glass", drawings: Array(7).fill(drawing) }), [400, "drawings is one to 6 drawings."]);
  assert.deepEqual(refused({ look: "glass", drawings: [{ ...drawing, view: "<b>x</b>" }] }), [400, "drawings[0] is { view, width, height, label?, sub?, foot?, bare? }, its view resolved."]);
  assert.deepEqual(refused({ look: "glass", drawings: [{ ...drawing, script: "x" }] }), [400, "drawings[0] is { view, width, height, label?, sub?, foot?, bare? }, its view resolved."]);
  assert.deepEqual(refused({ look: "glass", drawings: [{ ...drawing, label: "x".repeat(31) }] }), [400, "drawings[0]'s label and sub are at most 30 characters, its foot 80."]);
  assert.deepEqual(refused({ look: "glass", drawings: [{ ...drawing, width: 5000 }] }), [400, "drawings[0]'s width and height are whole pixels from 80 to 1440."]);
  assert.deepEqual(refused({ look: "glass", lang: "en_GB<", drawings: [drawing] }), [400, "lang is a language tag, such as en-GB."]);
  assert.deepEqual(refused({ look: "glass", timeZone: "Mars/Olympus", drawings: [drawing] }), [400, "timeZone is a time zone, such as Europe/Amsterdam."]);
  for (const timeZone of ["Asia/Kolkata", "Etc/UTC", "UTC"]) assert.equal(renderRequest({ look: "glass", timeZone, drawings: [drawing] }).timeZone, timeZone);
});

test("a request whose browser never answers is answered in time, and the next one does not wait for it", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "yce-render-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A stand-in browser that starts and never speaks, for far longer than both requests' clocks (Playwright waits for
  // it to end after its launch timed out, so it ends by itself).
  const silent = path.join(dir, "chromium");
  writeFileSync(silent, "#!/bin/sh\nexec sleep 3\n", { mode: 0o755 });
  const request = renderRequest({ look: "glass", drawings: [{ view: VIEW, width: 416, height: 186 }] });
  const TIMEOUT = 500;
  const timed = async (run: Promise<unknown>) => {
    const started = Date.now();
    const error = await run.then(() => undefined, (e: any) => e);
    return { error, ms: Date.now() - started };
  };
  const started = Date.now();
  const [first, second] = await Promise.all([timed(render(request, silent, TIMEOUT)), timed(render(request, silent, TIMEOUT))]);
  for (const { error } of [first, second]) assert.deepEqual([error?.status, error?.message], [503, "The engine could not draw the widget in time."]);
  assert.ok(first.ms < TIMEOUT + 400, `the first answered after ${first.ms} ms`);
  assert.ok(Date.now() - started < 2 * TIMEOUT + 800, `the second, queued behind it, answered after ${second.ms} ms`);
});
