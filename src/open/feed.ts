import { plainText } from "@yourcanvas/protocol/format/conversions";

export interface Feed {
  title: string;
  link: string | null;
  items: FeedItem[];
}

interface FeedItem {
  id: string | null;
  title: string;
  link: string | null;
  published: string | null;
  summary: string;
  feed: string;
  author: string | null;
  image: string | null;
  comments: number | null;
}

export class NotAFeed extends Error {}

const MAX_ELEMENTS = 100_000;
const MAX_DEPTH = 64;
const MAX_ITEMS = 200;
const MAX_TITLE = 500;
const MAX_SUMMARY = 2000;

interface Element {
  name: string;
  attrs: Record<string, string>;
  children: Array<Element | string>;
}

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function xmlText(text: string): string {
  return text.replace(/&(#[0-9]{1,7}|#x[0-9a-fA-F]{1,6}|[A-Za-z]+);/g, (whole, ref: string) => {
    if (ref[0] !== "#") return XML_ENTITIES[ref] ?? whole;
    return codePoint(ref[1] === "x" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10)) ?? whole;
  });
}

const codePoint = (n: number) => (n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : undefined);

const localName = (qualified: string) => qualified.slice(qualified.indexOf(":") + 1);

function decode(bytes: Uint8Array): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder("utf-8").decode(bytes.subarray(3));
  if ((bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0xff && bytes[1] === 0xfe)) return new TextDecoder(bytes[0] === 0xfe ? "utf-16be" : "utf-16le").decode(bytes);
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 200));
  const label = /^\s*<\?xml[^>]*\bencoding\s*=\s*["']([A-Za-z0-9._-]+)["']/.exec(head)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    throw new NotAFeed(`The feed is written in an encoding the engine does not read (${label}).`);
  }
}

const TAG = /<([A-Za-z_][\w.:-]*)((?:\s+[A-Za-z_][\w.:-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y;

function parseXml(text: string): Element {
  const root: Element = { name: "", attrs: {}, children: [] };
  const stack: Array<{ el: Element; qualified: string }> = [{ el: root, qualified: "" }];
  let count = 0;
  let i = 0;
  const bad = (what: string): never => {
    throw new NotAFeed(`The feed is not well-formed XML: ${what}.`);
  };
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    const top = stack.at(-1)!.el;
    if (lt === -1 || lt > i) {
      const raw = text.slice(i, lt === -1 ? text.length : lt);
      if (stack.length > 1) top.children.push(xmlText(raw));
      else if (raw.trim()) bad("text outside the document's element");
      if (lt === -1) break;
      i = lt;
      continue;
    }
    if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      if (end === -1) bad("a comment that does not end");
      i = end + 3;
    } else if (text.startsWith("<![CDATA[", i)) {
      const end = text.indexOf("]]>", i + 9);
      if (end === -1) bad("a CDATA section that does not end");
      if (stack.length === 1) bad("CDATA outside the document's element");
      top.children.push(text.slice(i + 9, end));
      i = end + 3;
    } else if (text.startsWith("<!", i)) {
      if (/^<!DOCTYPE/i.test(text.slice(i, i + 9))) throw new NotAFeed("The feed declares a document type, which the engine does not read: it could define entities or point at other files.");
      bad("a declaration the reader does not take");
    } else if (text.startsWith("<?", i)) {
      const end = text.indexOf("?>", i + 2);
      if (end === -1) bad("a processing instruction that does not end");
      i = end + 2;
    } else if (text.startsWith("</", i)) {
      const end = text.indexOf(">", i);
      if (end === -1) bad("a closing tag that does not end");
      const name = text.slice(i + 2, end).trim();
      const open = stack.pop()!;
      if (stack.length === 0 || open.qualified !== name) bad(`</${name.slice(0, 40)}> closes another element`);
      i = end + 1;
    } else {
      TAG.lastIndex = i;
      const tag = TAG.exec(text);
      if (!tag) bad("a tag the reader cannot read");
      if (stack.length === 1 && root.children.length) bad("a second document element");
      if (++count > MAX_ELEMENTS) throw new NotAFeed(`The feed has more than ${MAX_ELEMENTS} elements.`);
      const attrs: Record<string, string> = {};
      for (const a of tag![2]!.matchAll(/([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[localName(a[1]!)] = xmlText(a[2] ?? a[3] ?? "");
      const el: Element = { name: localName(tag![1]!), attrs, children: [] };
      top.children.push(el);
      if (!tag![3]) {
        if (stack.length > MAX_DEPTH) throw new NotAFeed(`The feed nests deeper than ${MAX_DEPTH} elements.`);
        stack.push({ el, qualified: tag![1]! });
      }
      i += tag![0].length;
    }
  }
  if (stack.length !== 1) bad(`<${stack.at(-1)!.qualified.slice(0, 40)}> does not end`);
  const doc = root.children.find((c): c is Element => typeof c !== "string");
  if (!doc) bad("there is no element");
  return doc!;
}

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

const child = (el: Element, ...names: string[]) => {
  for (const name of names) {
    const found = el.children.find((c): c is Element => typeof c !== "string" && c.name === name);
    if (found) return found;
  }
  return undefined;
};
const childrenNamed = (el: Element, name: string) => el.children.filter((c): c is Element => typeof c !== "string" && c.name === name);

const allText = (el: Element): string => el.children.map((c) => (typeof c === "string" ? c : ` ${allText(c)} `)).join("");

/** Atom says how a text is written (text, html, xhtml); RSS texts may hold markup. */
function textOf(el: Element | undefined, atom = false): string {
  if (!el) return "";
  const type = atom ? (el.attrs.type ?? "text") : "html";
  if (type === "xhtml" || el.children.some((c) => typeof c !== "string")) return plainText(allText(el).replace(/</g, "&lt;"));
  const text = allText(el);
  return type === "text" ? text.replace(/\s+/g, " ").trim() : plainText(text);
}

function linkOf(value: string | undefined, base: string): string | null {
  const text = value?.trim();
  if (!text) return null;
  const url = URL.parse(text, base);
  return url && (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password ? url.href : null;
}

function timeOf(el: Element | undefined): string | null {
  const text = el && allText(el).trim();
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function countOf(text: string | undefined): number | null {
  const t = text?.trim();
  return t && /^[0-9]{1,9}$/.test(t) ? Number(t) : null;
}

/** RSS's author is often "mail (Name)". */
function authorOf(item: Element, inherited: string | null = null): string | null {
  const atom = child(item, "author");
  const named = atom && child(atom, "name");
  const text = named ? textOf(named, true) : textOf(child(item, "creator") ?? atom);
  const name = /^\S+@\S+\s+\((.+)\)$/.exec(text)?.[1] ?? text;
  return cut(name.trim(), MAX_TITLE) || inherited;
}

const isImage = (el: Element) => el.attrs.medium === "image" || (el.attrs.type ?? "").startsWith("image/");

function imageOf(item: Element, base: string): string | null {
  const media = [item, ...childrenNamed(item, "group")];
  const thumbnail = media.flatMap((el) => childrenNamed(el, "thumbnail")).find((t) => t.attrs.url);
  const content = media.flatMap((el) => childrenNamed(el, "content")).find((c) => c.attrs.url && isImage(c));
  const enclosure = childrenNamed(item, "enclosure").find((e) => e.attrs.url && isImage(e));
  const link = childrenNamed(item, "link").find((l) => l.attrs.rel === "enclosure" && l.attrs.href && isImage(l));
  return linkOf((thumbnail ?? content ?? enclosure)?.attrs.url ?? link?.attrs.href, base);
}

/** RSS's own comments element is an address, not a count. */
function commentsOf(item: Element): number | null {
  for (const el of [...childrenNamed(item, "comments"), ...childrenNamed(item, "total")]) {
    const n = countOf(allText(el));
    if (n !== null) return n;
  }
  return countOf(childrenNamed(item, "link").find((l) => l.attrs.rel === "replies")?.attrs.count);
}

function rssItem(item: Element, base: string, feed: string): FeedItem {
  return {
    id: allText(child(item, "guid") ?? { name: "", attrs: {}, children: [] }).trim() || null,
    title: cut(textOf(child(item, "title")), MAX_TITLE),
    link: rssLink(item, base),
    published: timeOf(child(item, "pubDate", "date", "published", "updated")),
    summary: cut(textOf(child(item, "description", "encoded", "summary")), MAX_SUMMARY),
    feed,
    author: authorOf(item),
    image: imageOf(item, base),
    comments: commentsOf(item),
  };
}

const atomLink = (el: Element, base: string) =>
  linkOf(childrenNamed(el, "link").find((l) => (l.attrs.rel ?? "alternate") === "alternate")?.attrs.href, base);

/** RSS's link is a text; an `atom:link` beside it (often `rel="self"`, the feed's own address) is only used when it has none. */
const rssLink = (el: Element, base: string) =>
  linkOf(childrenNamed(el, "link").map((l) => allText(l).trim()).find(Boolean), base) ?? atomLink(el, base);

function sourceAuthor(entry: Element): string | null {
  // Dublin Core's source (`dc:source`) is a text, never one with an author.
  const source = childrenNamed(entry, "source").find((s) => child(s, "author"));
  return source ? authorOf(source) : null;
}

function atomEntry(entry: Element, base: string, feed: string, feedAuthor: string | null): FeedItem {
  return {
    id: allText(child(entry, "id") ?? { name: "", attrs: {}, children: [] }).trim() || null,
    title: cut(textOf(child(entry, "title"), true), MAX_TITLE),
    link: atomLink(entry, base),
    published: timeOf(child(entry, "published", "updated")),
    summary: cut(textOf(child(entry, "summary", "content"), true), MAX_SUMMARY),
    feed,
    author: authorOf(entry, sourceAuthor(entry) ?? feedAuthor),
    image: imageOf(entry, base),
    comments: commentsOf(entry),
  };
}

function newestFirst(items: FeedItem[]): FeedItem[] {
  const dated = items.every((i) => i.published !== null);
  const sorted = dated ? [...items].sort((a, b) => Date.parse(b.published!) - Date.parse(a.published!)) : items;
  return sorted.slice(0, MAX_ITEMS);
}

export function readFeed(bytes: Uint8Array, base: string): Feed {
  const doc = parseXml(decode(bytes));
  if (doc.name === "feed") {
    const title = cut(textOf(child(doc, "title"), true), MAX_TITLE);
    const author = child(doc, "author") ? authorOf(doc) : null;
    return { title, link: atomLink(doc, base), items: newestFirst(childrenNamed(doc, "entry").map((e) => atomEntry(e, base, title, author))) };
  }
  const channel = doc.name === "rss" || doc.name === "RDF" ? child(doc, "channel") : undefined;
  if (!channel) throw new NotAFeed("The answer is XML, but not an RSS or Atom feed.");
  // RSS 2.0 keeps its items in the channel, RSS 1.0 beside it.
  const items = [...childrenNamed(channel, "item"), ...(doc.name === "RDF" ? childrenNamed(doc, "item") : [])];
  const title = cut(textOf(child(channel, "title")), MAX_TITLE);
  return {
    title,
    link: rssLink(channel, base),
    items: newestFirst(items.map((i) => rssItem(i, base, title))),
  };
}
