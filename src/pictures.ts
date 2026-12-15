import { createHash } from "node:crypto";
import type { Field, Fields, OpenField, OpenFields } from "@yourcanvas/protocol/format/types";
import type { Store } from "./store.ts";

export const MAX_PICTURE_BYTES = 1024 * 1024;
export const MAX_CLIP_BYTES = 4 * 1024 * 1024;
export const KEEP_CLIPS = 60;
export const KEEP_CLIP_BYTES = 96 * 1024 * 1024;
export const MAX_PER_READ = 20;
export const PICTURES_IN_ROW = 4;
export const KEEP_PICTURES = 1000;
export const KEEP_BYTES = 48 * 1024 * 1024;
export const ADDRESS_FRESH_MS = 24 * 60 * 60_000;

export type PictureType = "image/png" | "image/jpeg" | "image/webp" | "image/gif" | ClipType;
export type ClipType = "video/mp4" | "video/webm";

export function pictureType(bytes: Uint8Array): PictureType | undefined {
  const starts = (...b: number[]) => b.every((x, i) => bytes[i] === x);
  const ascii = (at: number, text: string) => [...text].every((c, i) => bytes[at + i] === c.charCodeAt(0));
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return "image/gif";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  return undefined;
}

/** A clip's type by its bytes: video/mp4 (an ftyp box first) or video/webm (an EBML header that says webm). */
export function clipType(bytes: Uint8Array): ClipType | undefined {
  const ascii = (at: number, text: string) => [...text].every((c, i) => bytes[at + i] === c.charCodeAt(0));
  if (ascii(4, "ftyp")) return "video/mp4";
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3 && Buffer.from(bytes.subarray(0, 64)).includes("webm")) return "video/webm";
  return undefined;
}

const isClip = (type: PictureType) => type.startsWith("video/");

export const heldAddress = (address: unknown): address is string =>
  typeof address === "string" && (/^blob:https?:\/\//.test(address) || /^data:(image|video)\/[a-z0-9.+-]+;base64,/i.test(address));

export function dataBytes(address: string, most: number): Buffer | null {
  const at = address.indexOf(",");
  if (at < 0 || (address.length - at - 1) * 0.75 > most + 3) return null;
  const bytes = Buffer.from(address.slice(at + 1), "base64");
  return bytes.length > 0 && bytes.length <= most ? bytes : null;
}

export const pictureAddress = (address: unknown): address is string => {
  const url = typeof address === "string" ? URL.parse(address) : null;
  return !!url && (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
};

export class Pictures {
  readonly #db: Store;
  readonly #now: () => number;

  constructor(db: Store, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  keep(account: string, bytes: Uint8Array, usedAt = this.#now()): string | null {
    const type = pictureType(bytes) ?? clipType(bytes);
    if (!type || bytes.length === 0 || bytes.length > (isClip(type) ? MAX_CLIP_BYTES : MAX_PICTURE_BYTES)) return null;
    const id = createHash("sha256").update(bytes).digest("hex");
    const now = usedAt;
    const kept = this.#db.prepare(`insert into pictures (account, id, type, bytes, size, used_at)
      select ?, ?, ?, ?, ?, ? where exists (select 1 from accounts where id = ?)
      on conflict (account, id) do update set used_at = max(used_at, excluded.used_at)`).run(account, id, type, bytes, bytes.length, now, account);
    if (kept.changes === 0) return null;
    this.#trim(account, isClip(type));
    return id;
  }

  get(id: string): { type: PictureType; bytes: Uint8Array } | undefined {
    const row = this.#db.prepare("select type, bytes from pictures where id = ? limit 1").get(id) as { type: PictureType; bytes: Uint8Array } | undefined;
    return row && { type: row.type, bytes: row.bytes };
  }

  remembered(account: string, address: string): string | undefined {
    const row = this.#db.prepare(`select a.id from picture_addresses a join pictures p on p.account = a.account and p.id = a.id
      where a.account = ? and a.address = ? and a.taken_at > ?`).get(account, address, this.#now() - ADDRESS_FRESH_MS) as { id: string } | undefined;
    if (row) this.#db.prepare("update pictures set used_at = ? where account = ? and id = ?").run(this.#now(), account, row.id);
    return row?.id;
  }

  remember(account: string, address: string, id: string): void {
    this.#db.prepare(`insert into picture_addresses (account, address, id, taken_at)
      select ?, ?, ?, ? where exists (select 1 from accounts where id = ?)
      on conflict (account, address) do update set id = excluded.id, taken_at = excluded.taken_at`).run(account, address, id, this.#now(), account);
  }

  #trim(account: string, clips: boolean): void {
    const rows = this.#db.prepare(`select id, size from pictures where account = ? and (type like 'video/%') = ? order by used_at desc, id`).all(account, clips ? 1 : 0) as Array<{ id: string; size: number }>;
    const [most, mostBytes] = clips ? [KEEP_CLIPS, KEEP_CLIP_BYTES] : [KEEP_PICTURES, KEEP_BYTES];
    let count = 0;
    let bytes = 0;
    const gone = rows.filter((r) => ++count > most || (bytes += r.size) > mostBytes).map((r) => r.id);
    const drop = this.#db.prepare("delete from pictures where account = ? and id = ?");
    for (const id of gone) drop.run(account, id);
    if (gone.length) this.#db.prepare("delete from picture_addresses where account = ? and id not in (select id from pictures where account = ?)").run(account, account);
  }
}

export async function withPictures(
  output: Record<string, unknown>, fields: Fields | OpenFields, take: (address: string, order: number) => Promise<string | null>,
  o: { rows?: number; known?: (address: string) => string | undefined; held?: true } = {},
): Promise<Record<string, unknown>> {
  let left = Math.max(MAX_PER_READ, pictureSlots(fields, o.rows ?? 0));
  let order = 0;
  const one = async (value: unknown) => {
    if (!pictureAddress(value) && !(o.held && heldAddress(value))) return null;
    const known = o.known?.(value);
    if (known) return known;
    return left-- > 0 ? take(value, order++) : null;
  };
  const walk = async (values: Record<string, unknown>, of: Fields | OpenFields): Promise<Record<string, unknown>> => {
    const out = { ...values };
    for (const [name, given] of Object.entries(of)) {
      const field = [given].flat()[0] as Field | OpenField;
      if (field.each && Array.isArray(out[name])) {
        const rows = [];
        for (const row of out[name] as Array<Record<string, unknown>>) rows.push(await walk(row, field.each));
        out[name] = rows;
      } else if ([given].flat().some((f) => (f as Field).type === "picture") && out[name] !== null && out[name] !== undefined) {
        out[name] = await one(out[name]);
      }
    }
    return out;
  };
  return walk(output, fields);
}

function pictureSlots(fields: Fields | OpenFields, rows: number): number {
  let slots = 0;
  for (const given of Object.values(fields)) {
    const field = [given].flat()[0] as Field | OpenField;
    if (field.each) slots += rows * pictureSlots(field.each, PICTURES_IN_ROW);
    else if ([given].flat().some((f) => (f as Field).type === "picture")) slots++;
  }
  return slots;
}

export function hasPictures(fields: Fields | OpenFields): boolean {
  return Object.values(fields).some((given) => [given].flat().some((f) => (f as Field).type === "picture" || (!!f.each && hasPictures(f.each))));
}
