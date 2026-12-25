import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { createKey, EngineClient } from "../src/client/client.ts";
import { loadPackage } from "@yourcanvas/protocol/format";
import { testEngine } from "./support/engine.ts";
import { foldersIn, GALLERY_SOURCES, gallerySource, isServerFolder } from "./support/gallery.ts";

const feeds = gallerySource("feeds");

const DUTCH = {
  name: "Nieuwsfeeds",
  settings: { feed: { description: "Het adres van de feed." } },
  operations: { "items.list": { title: "Het nieuwste", sends: "De engine vraagt de feed op bij de site zelf." } },
};

function copy(t: TestContext, from: string, files: Record<string, unknown>): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "yce-words-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(from, dir, { recursive: true });
  for (const [name, value] of Object.entries(files)) {
    if (value === undefined) rmSync(path.join(dir, name));
    else writeFileSync(path.join(dir, name), typeof value === "string" ? value : JSON.stringify(value, null, 2));
  }
  return dir;
}

async function device(t: TestContext, packages: string[]) {
  const engine = await testEngine(t, { packages });
  const client = new EngineClient(engine.url, createKey());
  await engine.add(client);
  return client;
}

test("the listings in Dutch give the Dutch words; without a language they are English, as before", async (t) => {
  const client = await device(t, [copy(t, feeds, { "words.nl.json": DUTCH })]);
  const english = JSON.parse(readFileSync(path.join(feeds, "operations/items.list.json"), "utf8"));

  const [pkg] = await client.json("GET", "/packages?language=nl");
  assert.equal(pkg.name, "Nieuwsfeeds");
  assert.equal(pkg.settings.properties.feed.description, "Het adres van de feed.");
  assert.equal(pkg.settings.properties.feed.format, "address", "only the texts change");
  const [op] = await client.json("GET", "/operations?language=nl");
  assert.equal(op.title, "Het nieuwste");
  assert.equal(op.sends, "De engine vraagt de feed op bij de site zelf.");
  assert.equal(op.language, "nl");
  assert.equal(op.description, english.description, "the description is the model's, and English");
  assert.deepEqual(op.input, english.input, "so are the fields'");

  const [plain] = await client.json("GET", "/packages");
  assert.equal(plain.name, "Feeds");
  assert.equal(plain.settings.properties.feed.description, "The feed's address (RSS or Atom), as its site gives it.");
  const [plainOp] = await client.json("GET", "/operations");
  assert.equal(plainOp.title, english.title);
  assert.equal(plainOp.sends, english.sends);
  assert.equal("language" in plainOp, false);
});

test("a longer tag falls back to its shorter forms, then to English; a brand's name stays its own", async (t) => {
  const { name: _, ...brand } = DUTCH;
  const client = await device(t, [copy(t, feeds, {
    "words.nl.json": brand,
    "words.pt.json": { name: "Feeds em português", operations: { "items.list": { title: "Os mais novos", sends: "O motor pede o feed ao site." } } },
    "words.pt-BR.json": { name: "Feeds no Brasil" },
    "words.nl-BE.json": { name: "Feeds in België", settings: { feed: { title: "Feedadres" } } },
    "source.json": (() => {
      const source = JSON.parse(readFileSync(path.join(feeds, "source.json"), "utf8"));
      source.settings.properties.feed.title = "Feed address";
      return source;
    })(),
  })]);
  const listed = async (language: string) => ({
    pkg: (await client.json("GET", `/packages?language=${language}`))[0],
    op: (await client.json("GET", `/operations?language=${language}`))[0],
  });

  const belgian = await listed("nl-BE");
  assert.equal(belgian.pkg.name, "Feeds in België");
  assert.deepEqual([belgian.pkg.settings.properties.feed.title, belgian.pkg.settings.properties.feed.description],
    ["Feedadres", "Het adres van de feed."], "each text from the first language that has it");
  assert.equal(belgian.op.title, "Het nieuwste");
  assert.equal(belgian.op.language, "nl");
  assert.equal((await listed("NL-nl")).op.language, "nl", "a tag in any case");

  const brazil = await listed("pt-BR");
  assert.equal(brazil.pkg.name, "Feeds no Brasil");
  assert.equal(brazil.op.title, "Os mais novos", "the operation from pt, which pt-BR leaves out");
  assert.equal(brazil.op.language, "pt");

  const german = await listed("de");
  assert.equal(german.pkg.name, "Feeds");
  assert.equal(german.op.title, "The newest items");
  assert.equal(german.op.language, "en");
});

test("a language the engine cannot read is refused in plain words", async (t) => {
  const client = await device(t, [feeds]);
  for (const bad of ["", "dutch-language-please-x", "nl_NL", "n"]) {
    await assert.rejects(client.json("GET", `/operations?language=${encodeURIComponent(bad)}`), /language must be a language tag/, bad);
  }
});

test("a words file changes no operation's digest, in the test sources too", (t) => {
  const digests = (dir: string) => Object.fromEntries(loadPackage(dir).operations.map((o) => [o.id, o.digest]));
  const before = digests(feeds);
  assert.deepEqual(digests(copy(t, feeds, { "words.nl.json": DUTCH })), before, "adding one");
  assert.deepEqual(digests(copy(t, feeds, { "words.nl.json": { ...DUTCH, name: "Anders" } })), before, "changing one");
  for (const dir of foldersIn(GALLERY_SOURCES).filter((d) => !isServerFolder(d))) {
    const id = path.basename(dir);
    const words = Object.fromEntries(readdirSync(dir).filter((f) => f.startsWith("words.")).map((f) => [f, undefined]));
    assert.deepEqual(digests(copy(t, dir, words)), digests(dir), id);
  }
});

test("a connection called after its source is listed by the source's name in the language asked; one with a name of its own keeps it", async (t) => {
  const client = await device(t, [copy(t, feeds, { "words.nl.json": DUTCH })]);
  const plain = await client.json("POST", "/accounts", { source: "feeds", settings: { feed: "https://news.example.test/feed.xml" } });
  const named = await client.json("POST", "/accounts", { source: "feeds", name: "NOS", settings: { feed: "https://nos.example.test/feed.xml" } });
  assert.equal(plain.name, "Feeds", "stored as the source's own name");
  const names = async (q: string) => Object.fromEntries((await client.json("GET", `/accounts${q}`)).map((a: { id: string; name: string }) => [a.id, a.name]));
  assert.deepEqual(await names("?language=nl"), { [plain.id]: "Nieuwsfeeds", [named.id]: "NOS" });
  assert.deepEqual(await names(""), { [plain.id]: "Feeds", [named.id]: "NOS" }, "English without a language, as the assistant engine reads it");
  await assert.rejects(client.json("GET", "/accounts?language=n"), /language must be a language tag/);
});
