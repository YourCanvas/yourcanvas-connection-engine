import assert from "node:assert/strict";
import { test } from "node:test";
import { readFixture } from "../fixtures/open/standin.ts";
import { plainText } from "@yourcanvas/protocol/format/conversions";
import { NotAFeed, readFeed } from "../src/open/feed.ts";

const read = (xml: string, base = "https://news.example.test/feed.rss") => readFeed(Buffer.from(xml, "utf8"), base);

test("an RSS feed: its items newest first, as plain text, links as text", () => {
  const feed = read(readFixture("feed.rss"));
  assert.equal(feed.title, "Stadsnieuws Utrecht");
  assert.equal(feed.link, "https://news.example.test/");
  assert.deepEqual(feed.items, [
    {
      id: "https://news.example.test/2026/11/markt", title: "Markt verhuist tijdelijk naar het Vredenburg",
      link: "https://news.example.test/2026/11/markt", published: "2026-11-23T06:30:00.000Z",
      summary: "Vanaf zaterdag staat de markt drie weken op het Vredenburg & omgeving.",
      feed: "Stadsnieuws Utrecht", author: "Anne de Wit", image: "https://news.example.test/img/markt.jpg", comments: null,
    },
    {
      id: "nieuws-1041", title: "Nieuwe fietsenstalling bij het station open",
      link: "https://news.example.test/2026/11/fietsenstalling", published: "2026-11-22T15:05:00.000Z",
      summary: "Plek voor 4.000 fietsen.",
      feed: "Stadsnieuws Utrecht", author: "Redactie Stadsnieuws", image: "https://news.example.test/img/stalling.jpg", comments: 12,
    },
    {
      id: null, title: "Tom & Jerry in het Tivoli", link: null, published: "2026-11-21T19:00:00.000Z", summary: "Een avond vol tekenfilms – voor jong en oud.",
      feed: "Stadsnieuws Utrecht", author: null, image: null, comments: null,
    },
  ]);
});

test("an RSS feed whose atom:link comes before its link: the link is the page, never the feed's own address", () => {
  const feed = read(`<?xml version="1.0"?><rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel>
    <atom:link href="https://news.example.test/feed.rss" rel="self" type="application/rss+xml"/>
    <title>Stadsnieuws</title><link>https://news.example.test/</link>
    <item><atom:link href="https://news.example.test/2026/12/zelf.rss" rel="self"/><title>Met link</title><link>https://news.example.test/2026/12/markt</link></item>
    <item><title>Alleen atom</title><atom:link href="/2026/12/fiets" rel="alternate"/></item>
    <item><title>Alleen self</title><atom:link href="https://news.example.test/2026/12/self.rss" rel="self"/></item>
  </channel></rss>`);
  assert.equal(feed.link, "https://news.example.test/");
  assert.deepEqual(feed.items.map((i) => i.link), ["https://news.example.test/2026/12/markt", "https://news.example.test/2026/12/fiets", null]);
});

test("an RSS feed's author, picture and comment count: an address in <comments> is no count, an audio enclosure no picture", () => {
  const item = (inner: string) => read(`<rss xmlns:media="m" xmlns:slash="s" xmlns:dc="d"><channel><title>t</title><item><title>a</title>${inner}</item></channel></rss>`).items[0]!;
  assert.deepEqual([item("<author>Piet</author>").author, item("<dc:creator><![CDATA[<b>Piet</b> Jansen]]></dc:creator>").author], ["Piet", "Piet Jansen"]);
  assert.equal(item(`<media:content url="https://x.test/v.mp4" type="video/mp4"/><media:content url="https://x.test/p.png" type="image/png"/>`).image, "https://x.test/p.png");
  assert.equal(item(`<media:thumbnail url="javascript:alert(1)"/>`).image, null, "only an http or https address");
  assert.equal(item(`<slash:comments>1.2k</slash:comments>`).comments, null, "a count is digits only");
});

test("an Atom entry without an author has its feed's; an image enclosure link is its picture", () => {
  const feed = read(`<feed xmlns="http://www.w3.org/2005/Atom"><title>t</title><author><name>Sanne</name></author>
    <entry><title>a</title><link rel="enclosure" type="image/png" href="/a.png"/><link rel="enclosure" type="audio/mpeg" href="/a.mp3"/></entry>
    <entry><title>b</title><author><name>Piet</name></author><link rel="enclosure" type="audio/mpeg" href="/b.mp3"/></entry>
    <entry><title>c</title><dc:source xmlns:dc="http://purl.org/dc/elements/1.1/">https://elders.test/</dc:source><source><title>Elders</title><author><name>Joris</name></author></source></entry></feed>`, "https://blog.example.test/feed.atom");
  assert.deepEqual(feed.items.map((i) => [i.author, i.image]), [["Sanne", "https://blog.example.test/a.png"], ["Piet", null], ["Joris", null]],
    "an entry's own author, else its source's, else the feed's");
});

test("an Atom feed: html and xhtml become plain text, a relative link is made whole", () => {
  const feed = read(readFixture("feed.atom"), "https://blog.example.test/feed.atom");
  assert.equal(feed.title, "Weblog van Sanne");
  assert.equal(feed.link, "https://blog.example.test/");
  assert.deepEqual(feed.items.map((i) => [i.title, i.link, i.published, i.summary]), [
    ["Zuurdesem, week twee", "https://blog.example.test/2026/11/zuurdesem", "2026-11-23T08:15:00.000Z", "Het brood rijst eindelijk."],
    ["Moestuin in november", "https://blog.example.test/2026/11/moestuin", "2026-11-20T12:00:00.000Z", "Prei en boerenkool staan er goed bij."],
  ]);
  assert.deepEqual(feed.items.map((i) => [i.feed, i.author, i.image, i.comments]), [
    ["Weblog van Sanne", null, null, 0],
    ["Weblog van Sanne", "Sanne Bakker", "https://blog.example.test/foto/prei.webp", 3],
  ]);
});

test("a feed with an entity bomb is refused before anything is expanded", () => {
  const lol = Array.from({ length: 9 }, (_, i) => `<!ENTITY lol${i + 1} "${`&lol${i};`.repeat(10)}">`).join("\n");
  const bomb = `<?xml version="1.0"?>\n<!DOCTYPE rss [\n<!ENTITY lol0 "lol">\n${lol}\n]>\n<rss><channel><title>&lol9;</title></channel></rss>`;
  const started = Date.now();
  assert.throws(() => read(bomb), (e: Error) => e instanceof NotAFeed && /document type/.test(e.message));
  assert.ok(Date.now() - started < 100);
});

test("a feed with an external entity is refused, and nothing is fetched or read from a file", () => {
  for (const xxe of [
    `<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY x SYSTEM "file:///etc/passwd">]><rss><channel><title>&x;</title></channel></rss>`,
    `<?xml version="1.0"?><!DOCTYPE rss SYSTEM "https://evil.example.test/rss.dtd"><rss><channel><title>&x;</title></channel></rss>`,
    `<?xml version="1.0"?><!doctype rss PUBLIC "-//X//DTD//EN" "https://evil.example.test/x.dtd"><rss><channel><title>x</title></channel></rss>`,
  ]) {
    assert.throws(() => read(xxe), (e: Error) => e instanceof NotAFeed && /document type/.test(e.message));
  }
  assert.equal(read(`<rss><channel><title>a &x; b</title></channel></rss>`).title, "a &x; b");
});

test("markup in an item becomes plain text: no element, script, style or handler survives", () => {
  const rss = `<rss><channel><title>t</title><item><title>&lt;img src=x onerror=alert(1)&gt;Kop</title>
    <description>&lt;div&gt;&lt;a href="javascript:alert(1)"&gt;klik&lt;/a&gt;&lt;script&gt;steal()&lt;/script&gt;&lt;iframe src="https://x.test"&gt;&lt;/iframe&gt; hier&lt;/div&gt;</description></item></channel></rss>`;
  const [item] = read(rss).items;
  assert.equal(item!.title, "Kop");
  assert.equal(item!.summary, "klik hier");
  assert.equal(plainText("a<!-- <b>x</b> -->b <style>p{}</style>c&nbsp;&amp;&#233;&#x1F600;"), "a b c &é😀");
  assert.equal(plainText("1 < 2 and 3 > 2"), "1 < 2 and 3 > 2", "a lone < is text, not a tag");
});

test("what is not a feed the reader takes is refused in plain words", () => {
  for (const [xml, words] of [
    ["<html><body>hi</body></html>", /not an RSS or Atom feed/],
    ["<rss><channel><title>x</channel></rss>", /closes another element/],
    ["<rss><channel>", /does not end/],
    ["plain text", /text outside/],
    ["<rss/><rss/>", /second document element/],
  ] as const) {
    assert.throws(() => read(xml), (e: Error) => e instanceof NotAFeed && words.test(e.message), xml);
  }
  assert.throws(() => read(`${"<a>".repeat(70)}`), /nests deeper/);
});

test("a feed in another encoding is read in it", () => {
  const latin1 = Buffer.concat([Buffer.from('<?xml version="1.0" encoding="ISO-8859-1"?><rss><channel><title>Caf'), Buffer.from([0xe9]), Buffer.from("</title></channel></rss>")]);
  assert.equal(readFeed(latin1, "https://x.test/").title, "Café");
});

test("items without a time keep the feed's own order", () => {
  const feed = read(`<rss><channel><title>t</title><item><title>b</title></item><item><title>a</title><pubDate>Mon, 23 Nov 2026 07:30:00 GMT</pubDate></item></channel></rss>`);
  assert.deepEqual(feed.items.map((i) => i.title), ["b", "a"]);
});
