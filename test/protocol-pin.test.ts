import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const json = (p: string) => JSON.parse(readFileSync(path.join(root, p), "utf8"));

test("the installed @yourcanvas/protocol matches the public release archive pinned in package.json", () => {
  const pin: string = json("package.json").dependencies["@yourcanvas/protocol"];
  const installed: string = json("node_modules/@yourcanvas/protocol/package.json").version;
  assert.match(installed, /^\d+\.\d+\.\d+$/);
  assert.equal(pin, `https://github.com/YourCanvas/yourcanvas-protocol/releases/download/v${installed}/yourcanvas-protocol-${installed}.tgz`);
});
