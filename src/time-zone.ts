import { isTimeZone } from "@yourcanvas/protocol/format/templates";
import { Refusal } from "./errors.ts";

export function givenZone(zone: unknown): string | undefined {
  if (zone === undefined) return undefined;
  if (typeof zone !== "string" || zone.length > 60 || !isTimeZone(zone)) throw new Refusal(400, "timeZone is an IANA time zone, such as Europe/Amsterdam.");
  return zone;
}
