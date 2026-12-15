import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { glob } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");

test("the engine is AGPL-3.0-or-later, the GNU text alone, with both permissions, a notice and the DCO", () => {
  assert.match(read("LICENSE"), /^\s+GNU AFFERO GENERAL PUBLIC LICENSE\s+Version 3/);
  assert.match(read("LICENSE"), /<https:\/\/www\.gnu\.org\/licenses\/>\.\n$/);
  assert.equal(JSON.parse(read("package.json")).license, "AGPL-3.0-or-later");
  assert.match(read("LICENSE-APP-STORE"), /^Additional permission under GNU AGPL version 3 section 7: application store/);
  assert.match(read("LICENSE-EXTENSIONS"), /^Additional permission under GNU AGPL version 3 section 7: extensions/);
  assert.match(read("NOTICE"), /^YourCanvas .+\nCopyright \(C\) 2026 The YourCanvas authors\n/);
  assert.match(read("NOTICE"), /either\s+version\s+3\s+of\s+the\s+License,\s+or\s+\(at\s+your\s+option\)\s+any\s+later\s+version/);
  assert.match(read("DCO"), /^Developer Certificate of Origin\nVersion 1\.1\n/);
});

test("every package folder is MIT", async () => {
  for await (const source of glob("**/source.json", { cwd: root, exclude: (p) => p === "node_modules" })) {
    const licence = path.join(root, path.dirname(source), "LICENSE");
    assert.ok(existsSync(licence), `${path.dirname(source)} has no LICENSE`);
    assert.match(readFileSync(licence, "utf8"), /^MIT License/, `${path.dirname(source)} is not MIT`);
  }
});
