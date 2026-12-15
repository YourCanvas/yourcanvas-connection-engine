import { randomUUID } from "node:crypto";
import { displayStandingGrant, type StandingGrantFields } from "@yourcanvas/protocol/approval";
import { canonical } from "@yourcanvas/protocol/canonical";
import { Refusal } from "./errors.ts";
import type { Keys } from "./keys.ts";
import type { BrowserTarget, ImapTarget } from "./operations.ts";
type GrantTarget = BrowserTarget | ImapTarget;
import { engineSetting, type Store } from "./store.ts";

export const engineIdentity = (db: Store) => engineSetting(db, "id", randomUUID);

const utf8 = (text: string) => Buffer.from(text, "utf8");

function fieldsOf(db: Store, { account, pkg, operation }: GrantTarget, grantedAt: string): StandingGrantFields {
  return {
    kind: "standing", engine: engineIdentity(db), account: { id: account.id, source: pkg.source.id, name: account.name },
    operation: operation.id, digest: operation.digest, mode: "free", grantedAt,
  };
}

export const grantToSign = (db: Store, target: GrantTarget, now: number) => ({ fields: canonical(fieldsOf(db, target, new Date(now).toISOString())) });

function current(db: Store, target: GrantTarget, fields: string): boolean {
  const shown = displayStandingGrant(utf8(fields));
  return shown.ok && canonical(fieldsOf(db, target, shown.fields.grantedAt)) === fields;
}

export function checkGrant(db: Store, keys: Keys, by: string, target: GrantTarget, fields: unknown, signature: unknown, expiryMs: number, now: number): { fields: string; signature: string } {
  if (typeof fields !== "string" || typeof signature !== "string") throw new Refusal(400, "Without asking needs the grant's fields and your signature over them.");
  const refused = () => new Refusal(403, "The grant does not hold: its signature, or its fields are not this action's as it stands now, or they are too old. Look at the action again and grant it anew.", { code: "grant refused" });
  if (!keys.signedByPerson(by, utf8(fields), signature) || !current(db, target, fields)) throw refused();
  const at = Date.parse(JSON.parse(fields).grantedAt);
  if (!(at <= now && now - at <= expiryMs)) throw refused();
  return { fields, signature };
}

export interface KeptGrant {
  mode: "ask" | "free";
  grant_by: string | null;
  grant_fields: string | null;
  grant_sig: string | null;
}

export function grantHolder(db: Store, keys: Keys, target: GrantTarget, kept: KeptGrant | undefined): string | undefined {
  if (!kept || kept.mode !== "free" || !kept.grant_by || !kept.grant_fields || !kept.grant_sig) return undefined;
  if (!keys.signedByPerson(kept.grant_by, utf8(kept.grant_fields), kept.grant_sig)) return undefined;
  return current(db, target, kept.grant_fields) ? kept.grant_by : undefined;
}
