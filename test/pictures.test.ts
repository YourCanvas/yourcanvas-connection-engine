import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { clipType, dataBytes, heldAddress, KEEP_CLIP_BYTES, KEEP_CLIPS, KEEP_PICTURES, MAX_CLIP_BYTES, MAX_PER_READ, MAX_PICTURE_BYTES, pictureType, Pictures, withPictures } from "../src/pictures.ts";
import { openStore, STEPS } from "../src/store.ts";
import { testHome } from "./support/home.ts";
import { PNG } from "./support/pictures.ts";

const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1]);
const GIF = new TextEncoder().encode("GIF89a\x01\x00");
const WEBP = new TextEncoder().encode("RIFF\x10\x00\x00\x00WEBPVP8 ");
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>');
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function store(t: Parameters<typeof testHome>[0]) {
  const db = openStore(testHome(t).home);
  t.after(() => db.close());
  db.exec(`insert into accounts (id, source, name, settings, added_at, added_by) values ('a1', 'reddit', 'anna', '{}', '2026-12-01T10:00:00Z', 'laptop'), ('a2', 'reddit', 'bram', '{}', '2026-12-01T10:00:00Z', 'laptop')`);
  return db;
}

test("a picture's type is known from its bytes: PNG, JPEG, WebP or GIF, never SVG or anything else", () => {
  assert.deepEqual([PNG(), JPEG, GIF, WEBP, SVG, new Uint8Array()].map(pictureType), ["image/png", "image/jpeg", "image/gif", "image/webp", undefined, undefined]);
});

test("a picture is kept per account by the SHA-256 of its bytes; what is no picture, or too large, is null", (t) => {
  const db = store(t);
  const pictures = new Pictures(db);
  assert.equal(pictures.keep("a1", PNG()), sha(PNG()));
  assert.equal(pictures.keep("a2", PNG()), sha(PNG()), "the same bytes, the same id");
  assert.deepEqual(pictures.get(sha(PNG())), { type: "image/png", bytes: PNG() });
  assert.equal(pictures.keep("a1", SVG), null);
  const large = new Uint8Array(MAX_PICTURE_BYTES + 1);
  large.set(PNG());
  assert.equal(pictures.keep("a1", large), null);
  assert.equal(pictures.get("0".repeat(64)), undefined);
  db.exec("delete from accounts where id = 'a1'");
  assert.equal((db.prepare("select count(*) as n from pictures where account = 'a1'").get() as { n: number }).n, 0);
  assert.ok(pictures.get(sha(PNG())));
});

test("a picture taken after its account was removed is not kept, nor its address", (t) => {
  const db = store(t);
  const pictures = new Pictures(db);
  db.exec("delete from accounts where id = 'a1'");
  assert.equal(pictures.keep("a1", PNG()), null);
  pictures.remember("a1", "https://upload.example.test/a.png", sha(PNG()));
  assert.equal((db.prepare("select count(*) as n from pictures").get() as { n: number }).n, 0);
  assert.equal((db.prepare("select count(*) as n from picture_addresses").get() as { n: number }).n, 0);
});

test("an account keeps at most so many pictures: the one a read gave longest ago goes first", (t) => {
  const db = store(t);
  let now = 1_000;
  const pictures = new Pictures(db, () => now++);
  const first = pictures.keep("a1", PNG(0))!;
  const second = pictures.keep("a1", PNG(1))!;
  for (let i = 2; i < KEEP_PICTURES; i++) db.prepare("insert into pictures values ('a1', ?, 'image/png', x'00', 1, ?)").run(`filler-${i}`, now++);
  pictures.keep("a1", PNG(0));
  pictures.keep("a1", PNG(2));
  assert.ok(pictures.get(first), "given again, kept");
  assert.equal(pictures.get(second), undefined, "the oldest went");
  assert.equal((db.prepare("select count(*) as n from pictures where account = 'a1'").get() as { n: number }).n, KEEP_PICTURES);
});

test("a full store keeps a read's top rows' pictures over its bottom rows', however long each took", (t) => {
  const db = store(t);
  let now = 5_000;
  const pictures = new Pictures(db, () => now);
  for (let i = 0; i < KEEP_PICTURES - 1; i++) db.prepare("insert into pictures values ('a1', ?, 'image/png', x'00', 1, ?)").run(`filler-${i}`, 6_000);
  const at = now;
  const top = pictures.keep("a1", PNG(0), at - 0)!;
  now += 2_000;
  const bottom = pictures.keep("a1", PNG(1), at - 1)!;
  assert.ok(pictures.get(top), "the top row's picture stays");
  assert.equal(pictures.get(bottom), undefined, "the bottom row's goes first");
});

test("an open source's address gives the id it gave for a day, while the picture is kept", (t) => {
  const db = store(t);
  let now = 0;
  const pictures = new Pictures(db, () => now);
  const id = pictures.keep("a1", PNG())!;
  pictures.remember("a1", "https://upload.example.test/a.png", id);
  now = 23 * 60 * 60_000;
  assert.equal(pictures.remembered("a1", "https://upload.example.test/a.png"), id);
  assert.equal(pictures.remembered("a2", "https://upload.example.test/a.png"), undefined, "another account's");
  now = 25 * 60 * 60_000;
  assert.equal(pictures.remembered("a1", "https://upload.example.test/a.png"), undefined);
});

test("a store of version 10 is brought up to 11 with the pictures' tables, its accounts kept", (t) => {
  const { home } = testHome(t);
  const old = openStore(home, []);
  old.exec(`insert into accounts values ('a1', 'reddit', 'anna', '{}', '2026-12-01T10:00:00Z', 'laptop')`);
  old.close();
  const db = openStore(home, STEPS.slice(0, 1));
  t.after(() => db.close());
  assert.equal((db.prepare("pragma user_version").get() as { user_version: number }).user_version, 11);
  assert.equal((db.prepare("select count(*) as n from accounts").get() as { n: number }).n, 1);
  assert.equal(new Pictures(db).keep("a1", PNG()), sha(PNG()));
});

test("a read's output: each picture's address becomes what take gives, rows in order, at most so many; other fields stay", async () => {
  const fields = { items: { css: "li", each: { title: { css: "a" }, thumbnail: { css: "img", get: "@src", type: "picture", default: null } } }, top: { page: "img.top", get: "@src", type: "picture", default: null } } as const;
  const rows = Array.from({ length: MAX_PER_READ + 2 }, (_, i) => ({ title: `post ${i}`, thumbnail: i === 1 ? null : `https://thumbs.example.test/${i}.jpg` }));
  const asked: string[] = [];
  const out = await withPictures({ items: rows, top: "https://thumbs.example.test/top.png" }, fields as any, async (address) => (asked.push(address), `id-of-${address.split("/").pop()}`));
  const items = out.items as Array<Record<string, unknown>>;
  assert.equal(items[0]!.thumbnail, "id-of-0.jpg");
  assert.equal(items[1]!.thumbnail, null, "no picture stays null");
  assert.equal(items[0]!.title, "post 0");
  assert.equal(asked.length, MAX_PER_READ);
  assert.equal(items.at(-1)!.thumbnail, null, "past the most a read takes");
  assert.equal(out.top, null, "past the most a read takes");
  const paged = Array.from({ length: 60 }, (_, i) => ({ title: `post ${i}`, thumbnail: `https://thumbs.example.test/${i}.jpg` }));
  const all = await withPictures({ items: paged, top: null }, fields as any, async (address, order) => `${order}-${address.split("/").pop()}`, { rows: 60 });
  assert.deepEqual((all.items as Array<Record<string, unknown>>).map((r) => r.thumbnail), paged.map((_, i) => `${i}-${i}.jpg`), "a paged list takes one picture for each row it may hold, in order");
  const known = await withPictures({ items: paged, top: null }, fields as any, async () => "taken", { known: (a) => (a.endsWith("/0.jpg") || a.endsWith("/1.jpg") ? "had" : undefined) });
  assert.deepEqual((known.items as Array<Record<string, unknown>>).slice(0, MAX_PER_READ + 3).map((r) => r.thumbnail), ["had", "had", ...Array(MAX_PER_READ).fill("taken"), null], "a known picture does not count");
  const plain = await withPictures({ items: [], top: "data:image/png;base64,iVBORw0K" }, fields as any, async () => "taken");
  assert.equal(plain.top, null, "only an http or https address is asked");
  const held = await withPictures({ items: [{ title: "x", thumbnail: "blob:https://chat.example.test/1f2e" }], top: "data:image/png;base64,iVBORw0K" }, fields as any, async (a) => a.slice(0, 5), { held: true });
  assert.deepEqual([(held.items as Array<Record<string, unknown>>)[0]!.thumbnail, held.top], ["blob:", "data:"], "a browser read also takes what its page holds");
});

const MP4 = (size = 32) => Object.assign(new Uint8Array(size), { 4: 0x66, 5: 0x74, 6: 0x79, 7: 0x70 });
const WEBM = Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, ...new TextEncoder().encode("webm")]);

test("a clip is MP4 or WebM by its bytes, kept up to 4 MB, with a budget of its own beside the pictures'", (t) => {
  assert.deepEqual([MP4(), WEBM, PNG(), Object.assign(new Uint8Array(32), { 0: 0x1a, 1: 0x45, 2: 0xdf, 3: 0xa3 })].map(clipType), ["video/mp4", "video/webm", undefined, undefined], "a Matroska file that is no WebM is no clip");
  const db = store(t);
  let now = 1_000;
  const pictures = new Pictures(db, () => now++);
  const clip = pictures.keep("a1", MP4(MAX_CLIP_BYTES))!;
  assert.equal(pictures.get(clip)?.type, "video/mp4");
  assert.equal(pictures.keep("a1", MP4(MAX_CLIP_BYTES + 1)), null, "a longer one shows its still only");
  assert.equal(pictures.get(pictures.keep("a1", WEBM)!)?.type, "video/webm");
  const picture = pictures.keep("a1", PNG(0))!;
  for (let i = 0; i < KEEP_CLIPS; i++) pictures.keep("a1", MP4(64 + i));
  assert.ok(pictures.get(picture), "clips never push out a picture");
  assert.equal(pictures.get(clip), undefined, "the oldest clip went");
  assert.equal((db.prepare("select count(*) as n from pictures where account = 'a1' and type like 'video/%'").get() as { n: number }).n, KEEP_CLIPS);
  assert.ok(KEEP_CLIP_BYTES >= 20 * MAX_CLIP_BYTES);
});

test("a held address is a blob: one of the page, or a picture or a clip as data:; a data: address gives its bytes up to a most", () => {
  assert.deepEqual(["blob:https://web.whatsapp.com/9c1d", "data:image/webp;base64,UklG", "data:video/mp4;base64,AAAA", "data:text/html;base64,PGI+", "blob:null/1", "https://x.test/a.png", 7].map(heldAddress), [true, true, true, false, false, false, false]);
  assert.deepEqual(dataBytes(`data:image/png;base64,${Buffer.from(PNG()).toString("base64")}`, MAX_PICTURE_BYTES), Buffer.from(PNG()));
  assert.equal(dataBytes(`data:image/png;base64,${Buffer.alloc(100).toString("base64")}`, 50), null);
  assert.equal(dataBytes("data:image/png;base64,", 50), null);
});
