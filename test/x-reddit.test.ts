import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadPackage } from "@yourcanvas/protocol/format";
import { createKey, EngineClient } from "../src/client/client.ts";
import { signedInAccount } from "./support/accounts.ts";
import { nextEvent, stubAction } from "./support/actions.ts";
import { testEngine, type TestEngine } from "./support/engine.ts";
import { gallerySource } from "./support/gallery.ts";
import { testHome } from "./support/home.ts";

const POST = { handle: "bakkerijdevries", id: "2129480388980642082", link: "https://x.com/bakkerijdevries/status/2129480388980642082" };

async function assistant(t: TestContext, engine: TestEngine, accounts: string[]) {
  const { token } = await (await engine.assistant()).json("POST", "/tokens", { kind: "run", accounts });
  const client = new Client({ name: "test assistant", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${engine.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    if (result.isError) throw new Error((result.content as Array<{ text: string }>)[0]!.text);
    return result.structuredContent as any;
  };
  return { call, actions: async (account: string) => ((await call("list_operations")).operations as Array<{ account: string; operation: string; effect: string }>)
    .filter((o) => o.account === account && o.effect === "action").map((o) => o.operation).sort() };
}

test("X's, Reddit's and WhatsApp's actions start on with Ask first, as Gmail's: offered to an assistant, each run waits for approval, a person may switch each off (owner, 9 December 2026)", async (t) => {
  const stub = stubAction();
  const engine = await testEngine(t, { packages: [gallerySource("x"), gallerySource("reddit"), gallerySource("whatsapp"), gallerySource("gmail")], runAction: stub.run });
  const device = new EngineClient(engine.url, createKey());
  await engine.add(device);
  const x = signedInAccount(engine.dirs.home, { source: "x", name: "annadewit" });
  const reddit = signedInAccount(engine.dirs.home, { source: "reddit", name: "anna_dewit" });
  const whatsapp = signedInAccount(engine.dirs.home, { source: "whatsapp", name: "Anna" });
  const gmail = signedInAccount(engine.dirs.home, { source: "gmail", name: "anna@gmail.test" });
  const listed = async () => await device.json("GET", "/operations") as Array<{ source: string; id: string; on: string[]; free: string[] }>;
  const of = async (source: string, id: string) => (await listed()).find((o) => o.source === source && o.id === id)!;
  for (const [source, id, account] of [["x", "bookmark.add", x], ["reddit", "item.save", reddit], ["whatsapp", "message.send", whatsapp], ["gmail", "mail.star", gmail]] as const) {
    const o = await of(source, id);
    assert.deepEqual([o.on, o.free], [[account.id], []], `${source} ${id}: on, Ask first`);
  }

  const mcp = await assistant(t, engine, [x.id, reddit.id, gmail.id]);
  assert.ok((await mcp.actions(x.id)).includes("bookmark.add"), "an assistant is offered X's actions");
  assert.ok((await mcp.actions(reddit.id)).includes("item.save"));
  assert.ok((await mcp.actions(gmail.id)).includes("mail.star"));

  const switched = await nextEvent(t, device, "read switched");
  assert.deepEqual(await device.json("PUT", `/accounts/${x.id}/operations/bookmark.remove`, { on: false }), { account: x.id, operation: "bookmark.remove", on: false, mode: "ask" });
  assert.deepEqual(await switched(), { account: x.id, operation: "bookmark.remove", on: false, mode: "ask" });
  assert.deepEqual(await mcp.actions(x.id), ["bookmark.add"], "per action");
  await assert.rejects(mcp.call("ask_action", { account: x.id, operation: "bookmark.remove", input: POST }), /action is switched off/);
  const tested = await device.json("POST", "/actions", { account: x.id, operation: "bookmark.remove", input: POST });
  assert.equal(tested.status, "pending", "the person's own Test works while the action is off");
  await device.json("POST", `/actions/${tested.id}/deny`);
  const asked = await mcp.call("ask_action", { account: x.id, operation: "bookmark.add", input: POST });
  assert.equal(asked.status, "pending");

  await device.json("PUT", `/accounts/${x.id}/operations/bookmark.add`, { on: false });
  const finished = await nextEvent(t, device, "run finished");
  await device.approveAction(asked.id);
  assert.equal((await finished()).outcome, "failed");
  const after = await device.json("GET", `/actions/${asked.id}`);
  assert.deepEqual([after.status, after.reason], ["failed", "action off"]);
  assert.equal(stub.calls.length, 0, "the runner never started");
  await assert.rejects(device.json("PUT", `/accounts/${reddit.id}/operations/item.save`, { on: "yes" }), /true or false/);
  await assert.rejects(device.json("PUT", `/accounts/${x.id}/actions`, { on: true }), /There is no PUT/);
});

test("X and Reddit set no pace for their actions: no limit a day and no wait between them", () => {
  for (const id of ["x", "reddit"]) {
    const pkg = loadPackage(gallerySource(id));
    assert.equal(pkg.source.pacing, undefined, id);
  }
});

const BEFORE: Record<string, string[]> = { x: ["home.list", "profile.posts"], reddit: ["feed.list", "post.comments", "search.list"] };
const NOW: Record<string, { reads: string[]; actions: string[] }> = {
  x: { reads: ["bookmarks.list", "following.list", "notifications.list", "post.thread", "search.list"], actions: ["bookmark.add", "bookmark.remove"] },
  reddit: { reads: ["inbox.list", "saved.list", "user.history"], actions: ["item.save", "item.unsave"] },
};

function before(t: TestContext, id: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `yce-${id}-before-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(gallerySource(id), dir, { recursive: true });
  for (const file of readdirSync(path.join(dir, "operations"))) if (!BEFORE[id]!.includes(file.replace(/\.json$/, ""))) rmSync(path.join(dir, "operations", file));
  const words = path.join(dir, "words.nl.json");
  const nl = JSON.parse(readFileSync(words, "utf8"));
  nl.operations = Object.fromEntries(Object.entries(nl.operations).filter(([op]) => BEFORE[id]!.includes(op)));
  writeFileSync(words, JSON.stringify(nl));
  return dir;
}

test("an installed X and Reddit of before are replaced by the ones with actions: accounts stay, each read keeps its switch, the new reads come on, the actions start on with Ask first", async (t) => {
  const old = { x: before(t, "x"), reddit: before(t, "reddit") };
  const dirs = testHome(t);
  const first = await testEngine(t, { dirs, packages: [old.x, old.reddit], catalogue: [old.x, old.reddit] });
  const device = new EngineClient(first.url, createKey());
  await first.add(device);
  const x = signedInAccount(dirs.home, { source: "x", name: "annadewit" });
  const reddit = signedInAccount(dirs.home, { source: "reddit", name: "anna_dewit" });
  await device.json("PUT", `/accounts/${x.id}/operations/profile.posts`, { on: false });
  await first.close();

  for (const id of ["x", "reddit"]) {
    rmSync(path.join(first.catalogue, id), { recursive: true, force: true });
    cpSync(gallerySource(id), path.join(first.catalogue, id), { recursive: true });
  }
  await first.publish();
  const engine = await testEngine(t, { dirs });
  const again = new EngineClient(engine.url, device.key);
  const accounts = await again.json("GET", "/accounts") as Array<{ id: string }>;
  assert.deepEqual(accounts.map((a) => a.id).sort(), [x.id, reddit.id].sort(), "both accounts stay");
  const listed = await again.json("GET", "/operations") as Array<{ id: string; source: string; effect: string; on?: string[]; free?: string[] }>;
  const accountOf: Record<string, string> = { x: x.id, reddit: reddit.id };
  for (const o of listed.filter((o) => o.effect === "action")) assert.deepEqual([o.on, o.free], [[accountOf[o.source]], []], `${o.source} ${o.id}: an action an update brings is on with Ask first`);
  const of = (source: string, id: string) => listed.find((o) => o.source === source && o.id === id)!;
  assert.deepEqual([of("x", "home.list").on, of("x", "profile.posts").on], [[x.id], []], "each read as the person left it");
  for (const id of BEFORE.reddit!) assert.deepEqual(of("reddit", id).on, [reddit.id], id);
  for (const [source, now] of Object.entries(NOW)) {
    for (const id of now.reads) assert.deepEqual(of(source, id).on, [accountOf[source]], `${source} ${id}, new from the gallery, is on for the accounts there were`);
    assert.deepEqual(listed.filter((o) => o.source === source && o.effect === "action").map((o) => o.id).sort(), now.actions, source);
  }
});

test("Reddit's saving names one target: a comment by its id and comment, with its text, or else a post by its id; a post on a comment's page is refused (review A2)", () => {
  const pkg = loadPackage(gallerySource("reddit"));
  for (const id of ["item.save", "item.unsave"]) {
    const fits = pkg.operations.find((o) => o.id === id)!.validateInput;
    const post = { id: "t3_1y2i2uj", post: "1y2i2uj", title: "Beste oliebollen van de stad?", author: "sanne_bakt" };
    const comment = { id: "t1_p6675v1", post: "1y2i2uj", comment: "p6675v1", title: post.title, author: "joris_fietst", text: "Bakkerij De Vries." };
    assert.deepEqual([fits(post), fits(comment)], [true, true], id);
    assert.equal(fits({ ...post, comment: "p6675v1", text: "Bakkerij De Vries." }), false, `${id}: a post with a comment's page`);
    assert.equal(fits({ ...comment, comment: undefined }), false, `${id}: a comment without its comment`);
    const { text: _, ...noText } = comment;
    assert.equal(fits(noText), false, `${id}: a comment without its text`);
    assert.equal(fits({ ...post, text: "Bakkerij De Vries." }), false, `${id}: a post with a text`);
  }
});
