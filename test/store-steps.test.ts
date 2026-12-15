import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { SCHEMA_VERSION, STEPS } from "../src/store.ts";

const STEP_DIGESTS = [
  "24a7c13acbb2f958e24a2555c93d423092758b9477d9b61d6b97cba45d873c80",
  "e75b7ef4119a7f13e5f2573ed49adc4b7aa432a83d903895927bdda677014af0",
  "61582d4c54579af64acb264dcf1be208b24945f9761edd96493344d8b393a17e",
  "298f597bdd701903aaa209767f768727815a5b2336e2fd2c439fb70ac065c6b8",
  "46db90e3d2fb3129a134a865a06e7fe0f81dd58554e89143a91b99c42bf86e36",
  "9b7e76baa4608eb4ef2cb305bdb05a1495de63183b03e39aaf51b5f670e55778",
  "dc036e163beef1030443520b89653219a0d86d87c363d5209cb6a4af35f2afd9",
  "ccb895ca241f74626ed55976a3efcdf1095b64e9d3c59f4edc96f7009693505b",
  "5f9be432b93eb8cabf5e85714904b7d41d5a95ab57a54841d535fb8699e2509a",
  "64c5c5c98c6598848caccff4dd304d0c14655ad135f1e68242a1d17ec640255a",
  "bc7789a357d90e4331a71f3ac4830648e345e6fa953d1cad78c61747b1ec0bc9",
  "61b429c50328387425b6b19daad262c92bd90d2cca33b424f153378a0efea0a1",
  "462fd0465a22a278a411f39cce8ddffdd843c23ff6e4c6f4b7b8a0cb49ae6bf8",
  "ddd9f740b62d28ce04569e20ecceb449285ff03bb7f903eb46da311b919b3120",
  "ea013ffd25ffb5f9c250c0fe61385325501e6730cd0a8415eccdb64fb48dbcaa",
  "49920166ea24ba8503a1891985a661b59f5f96e0557d67fe2a2945729aa7f99f",
  "3d970a35429d28a34b1e0465d8bb6fbef3af12a3a8e3909652d7dec6ad76815b",
  "778d9f5a185675818c34b69449ae63c079084f05d4d59f0fc5dd4a6133f1eed1",
  "b00530b98115ca506db94097b7a737bdbea0b01327fd78d723918460d48b8918",
];

const BASELINE = SCHEMA_VERSION - STEPS.length;
const digest = (step: (typeof STEPS)[number]) => createHash("sha256").update(typeof step === "string" ? step : step.toString()).digest("hex");

test("every store step is as its digest says: a released step is never edited, a new one adds its digest", () => {
  STEPS.forEach((step, i) => assert.equal(digest(step), STEP_DIGESTS[i],
    `step ${BASELINE + i + 1} differs from its digest in test/store-steps.test.ts: a released step is never edited; add a new step at the end instead`));
  assert.equal(STEPS.length, STEP_DIGESTS.length, "every step in STEPS has its digest here, and a step is never removed");
});

test("every store step has a test named \"a store of version N-1 is brought up to N\"", () => {
  const root = path.resolve(import.meta.dirname);
  const titles = readdirSync(root).filter((f) => f.endsWith(".test.ts")).map((f) => readFileSync(path.join(root, f), "utf8")).join("\n");
  const tested = new Set([...titles.matchAll(/a store of version (\d+) is brought up to (\d+)/g)].map((m) => `${m[1]}>${m[2]}`));
  for (let to = BASELINE + 1; to <= SCHEMA_VERSION; to++) {
    assert.ok(tested.has(`${to - 1}>${to}`), `step ${to} has no test titled "a store of version ${to - 1} is brought up to ${to}: …"`);
  }
});
