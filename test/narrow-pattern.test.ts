import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { FormatError, loadPackage } from "@yourcanvas/protocol/format";
import { reachesOf } from "../src/packages.ts";

const CDNSYNC = path.join(import.meta.dirname, "../fixtures/catalogue/cdnsync");

function edited(t: TestContext, edit: (source: any) => void): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "yce-cdnsync-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(CDNSYNC, dir, { recursive: true });
  const file = path.join(dir, "source.json");
  const source = JSON.parse(readFileSync(file, "utf8"));
  edit(source);
  writeFileSync(file, JSON.stringify(source));
  return dir;
}

const refusal = (t: TestContext, edit: (source: any) => void) => {
  try {
    loadPackage(edited(t, edit));
    return "accepted";
  } catch (error) {
    if (error instanceof FormatError) return error.rule;
    throw error;
  }
};

test("a narrow pattern in origins loads, and a person sees it as it is written", () => {
  const pkg = loadPackage(CDNSYNC);
  assert.deepEqual((pkg.source as { origins?: string[] }).origins, ["{settings.server}", "https://*.cdn.lab.test"]);
  assert.deepEqual(reachesOf(pkg), [{ setting: "server" }, { origin: "https://*.cdn.lab.test" }]);
});

test("a pattern where an operation goes, a request or a sign-in starts is refused; so is one wider than a site's own hosts", (t) => {
  assert.equal(refusal(t, (s) => s.operationOrigins.push("https://*.cdn.lab.test")), "schema");
  assert.equal(refusal(t, (s) => (s.requests = [{ method: "POST", origin: "https://*.cdn.lab.test", path: "/x" }])), "schema");
  assert.equal(refusal(t, (s) => (s.login.url = "https://*.cdn.lab.test/")), "login-url-on-origins");
  assert.equal(refusal(t, (s) => s.origins.push("https://*.net")), "schema");
  for (const wide of ["https://*.whatsapp.net", "https://*.foo.co.uk", "https://*.lab.test"]) {
    assert.equal(refusal(t, (s) => s.origins.push(wide)), "narrow-pattern", wide);
  }
});
