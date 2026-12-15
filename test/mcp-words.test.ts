import assert from "node:assert/strict";
import { test } from "node:test";
import { REASON_CLASSES } from "@yourcanvas/protocol/codes";
import { DESCRIPTIONS } from "../src/mcp.ts";
import { STATUSES } from "../src/protocol/routes.ts";

test("get_action names every status an action can have, with what it means", () => {
  for (const status of STATUSES) assert.match(DESCRIPTIONS.get_action, new RegExp(`"${status}" \\(`), status);
});

test("run_read names every reason a read fails that only the person can fix, from the protocol's classes", () => {
  for (const [reason, cls] of Object.entries(REASON_CLASSES)) {
    if (cls === "the person's step") assert.ok(DESCRIPTIONS.run_read.includes(`"${reason}"`), reason);
  }
});
