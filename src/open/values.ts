import { fill, type Scope } from "@yourcanvas/protocol/format/templates";
import { LIST_CEILING } from "@yourcanvas/protocol/format/pick";
import { limitDefault } from "@yourcanvas/protocol/format/rules";
import type { JsonSchema } from "@yourcanvas/protocol/format/types";

export function listLimit(op: { limit?: number | string; input: JsonSchema }, scope: Scope): number {
  const given = typeof op.limit === "string" ? fill(op.limit, scope) : op.limit;
  const value = given === undefined || given === null ? limitDefault(op) : given;
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? Math.min(value, LIST_CEILING) : LIST_CEILING;
}
