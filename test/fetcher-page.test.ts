import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { body, startStandIn, type StandIn } from "../fixtures/open/standin.ts";
import { feedLinkIn, fetchOpen, type FetchRequest } from "../src/open/fetcher.ts";

const SITE = "https://video.example.test";
const LINK = `<link rel="alternate" type="application/rss+xml" title="RSS" href="https://video.example.test/feeds/videos.xml?channel_id=UC1&amp;x=2">`;
const BIG = `<!doctype html><html><head><title>A channel</title></head><body>${"<div>filler</div>".repeat(64 * 1024)}${LINK}${"<p>more</p>".repeat(140 * 1024)}</body></html>`;
let standIn: StandIn;
let sentOfBig = 0;

before(async () => {
  standIn = await startStandIn(["video.example.test", "other.example.test"], {
    "/@channel": (_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache, no-store", "set-cookie": "a=1" });
      const at = BIG.indexOf(LINK) + 20;
      let i = 0;
      const parts = [BIG.slice(0, at), ...Array.from({ length: Math.ceil((BIG.length - at) / 65536) }, (_, n) => BIG.slice(at + n * 65536, at + (n + 1) * 65536))];
      const next = () => {
        if (i === parts.length || res.destroyed) return void res.end();
        sentOfBig += parts[i]!.length;
        if (res.write(parts[i++]!)) setImmediate(next);
        else res.once("drain", next);
      };
      res.on("close", () => (i = parts.length));
      next();
    },
    "/@none": body(`<html><head><link rel="stylesheet" href="/a.css"><link rel="alternate" hreflang="nl" href="/nl"></head></html>`, "text/html"),
    "/@huge": body(`<html>${"<p>x</p>".repeat(400 * 1024)}</html>`, "text/html"),
  });
});
after(() => standIn.close());

const page = (pathname: string): FetchRequest => ({ url: `${SITE}${pathname}`, origins: [SITE], body: "page" });

test("a page gives the address of the feed it names, read only until that link, and none of the page's headers", async () => {
  const answer = await fetchOpen(page("/@channel"), standIn.options());
  assert.ok(answer.ok && answer.status === 200, JSON.stringify(answer));
  assert.deepEqual(answer.doc, { feed: "https://video.example.test/feeds/videos.xml?channel_id=UC1&x=2" });
  assert.deepEqual(answer.headers, {}, "the page's no-store is about the page, not the feed it names");
  assert.match(String(standIn.seen.at(-1)!.headers.accept), /^text\/html/);
  assert.ok(sentOfBig < BIG.length, "the rest of the page is never read");
});

test("a page that names no feed, also in its first 2 MB of a larger page, is not data", async () => {
  for (const pathname of ["/@none", "/@huge"]) {
    const answer = await fetchOpen(page(pathname), standIn.options());
    assert.ok(!answer.ok);
    assert.equal(answer.reason, "not-data", pathname);
  }
});

test("the feed link: rel holds alternate, the type is RSS or Atom, attributes in any order and quoting, made whole against the page", () => {
  const base = "https://blog.example.test/posts/";
  assert.equal(feedLinkIn(`<LINK HREF='/feed.atom' TYPE="application/atom+xml" REL="alternate home">`, base), "https://blog.example.test/feed.atom");
  assert.equal(feedLinkIn(`<link type=application/rss+xml rel=alternate href=rss.xml>`, base), "https://blog.example.test/posts/rss.xml");
  assert.equal(feedLinkIn(`<link rel="alternate" type="text/html" href="/a"><link rel="alternate" type="application/rss+xml" href="/b?x=1&#38;y=2">`, base), "https://blog.example.test/b?x=1&y=2");
  assert.equal(feedLinkIn(`<link rel="stylesheet" type="application/rss+xml" href="/c">`, base), undefined);
  assert.equal(feedLinkIn(`<a rel="alternate" type="application/rss+xml" href="/d">`, base), undefined);
  assert.equal(feedLinkIn(`<link rel="alternate" type="application/rss+xml" href=""><link rel="alternate" type="application/atom+xml" href="/e">`, base), "https://blog.example.test/e", "an empty href names no feed");
});
