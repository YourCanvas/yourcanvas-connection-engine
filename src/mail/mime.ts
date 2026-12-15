export function decodeCharset(bytes: Buffer, charset?: string): string {
  const name = (charset ?? "utf-8").trim().toLowerCase().replace(/^["']|["']$/g, "");
  try {
    return new TextDecoder(name === "us-ascii" ? "ascii" : name, { fatal: false }).decode(bytes);
  } catch {
    try {
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    } catch {
      return bytes.toString("latin1");
    }
  }
}

/** Decodes RFC 2045 quoted-printable bytes (optional Q-encoding for RFC 2047 where `_` is space). */
export function decodeQuotedPrintable(input: Buffer | string, qMode = false): Buffer {
  const raw = typeof input === "string" ? Buffer.from(input, "latin1") : input;
  const out: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const b = raw[i]!;
    if (qMode && b === 0x5f) {
      out.push(0x20);
      continue;
    }
    if (b === 0x3d) {
      // Soft line break =\r\n or =\n
      if (!qMode && raw[i + 1] === 0x0d && raw[i + 2] === 0x0a) { i += 2; continue; }
      if (!qMode && raw[i + 1] === 0x0a) { i += 1; continue; }
      const h1 = raw[i + 1];
      const h2 = raw[i + 2];
      if (h1 !== undefined && h2 !== undefined) {
        const hex = String.fromCharCode(h1, h2);
        if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
          out.push(parseInt(hex, 16));
          i += 2;
          continue;
        }
      }
    }
    out.push(b);
  }
  return Buffer.from(out);
}

/** Decodes RFC 2047 encoded words in header values (`=?charset?B|Q?text?=`). */
export function decodeHeaderWords(value: string): string {
  if (!value.includes("=?")) return value;
  // Adjacent encoded words separated only by linear whitespace are joined without the whitespace (RFC 2047 §6.2).
  const collapsed = value.replace(/\?=[ \t\r\n]+=\?/g, "?==?");
  return collapsed.replace(/=\?([^?\s]+)\?([bBqQ])\?([^?]*)\?=/g, (_whole, charset: string, enc: string, text: string) => {
    try {
      const bytes = enc.toUpperCase() === "B" ? Buffer.from(text, "base64") : decodeQuotedPrintable(text, true);
      return decodeCharset(bytes, charset);
    } catch {
      return text;
    }
  });
}

export function decodeBodyBytes(raw: Buffer, encoding?: string, charset?: string): string {
  const enc = (encoding ?? "7bit").trim().toLowerCase();
  let bytes: Buffer;
  if (enc === "base64") {
    bytes = Buffer.from(raw.toString("latin1").replace(/\s+/g, ""), "base64");
  } else if (enc === "quoted-printable") {
    bytes = decodeQuotedPrintable(raw, false);
  } else {
    bytes = raw;
  }
  return decodeCharset(bytes, charset);
}

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", copy: "©", euro: "€",
};

export function htmlToText(html: string, maxChars = 256 * 1024): string {
  const capped = html.length > maxChars * 2 ? html.slice(0, maxChars * 2) : html;
  const stripped = capped
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\s*(br|hr)\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|section|article)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|([a-zA-Z]+));/g, (m, dec, hex, name) => {
      if (name) return ENTITIES[name.toLowerCase()] ?? m;
      const cp = dec ? Number(dec) : parseInt(hex, 16);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    });
  return stripped
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim()
    .slice(0, maxChars);
}

export function toSnippet(text: string, max = 200): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, max);
}

export function encodeHeaderWords(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  const bytes = Buffer.from(value, "utf8");
  const chunks: string[] = [];
  let i = 0;
  while (i < bytes.length) {
    // Keep each encoded-word <= 75 chars (RFC 2047 §2): 42 raw UTF-8 bytes -> 56 base64 + 12 overhead = 68 chars.
    let end = Math.min(bytes.length, i + 42);
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    if (end === i) end = Math.min(bytes.length, i + 42);
    chunks.push(`=?UTF-8?B?${bytes.subarray(i, end).toString("base64")}?=`);
    i = end;
  }
  return chunks.join("\r\n ");
}

/** RFC 2045 quoted-printable encoder with canonical CRLF and <= 76 octet lines. */
export function encodeQuotedPrintable(text: string): string {
  const normalized = text.replace(/\r\n|\r|\n/g, "\r\n");
  const lines = normalized.split("\r\n");
  const encodedLines: string[] = [];
  for (const line of lines) {
    const bytes = Buffer.from(line, "utf8");
    let cur = "";
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]!;
      const atEnd = i === bytes.length - 1;
      const plain = ((b >= 33 && b <= 60) || (b >= 62 && b <= 126) || ((b === 32 || b === 9) && !atEnd));
      const piece = plain ? String.fromCharCode(b) : `=${b.toString(16).toUpperCase().padStart(2, "0")}`;
      if (cur.length + piece.length > 75) {
        encodedLines.push(`${cur}=`);
        cur = "";
      }
      cur += piece;
    }
    encodedLines.push(cur);
  }
  return encodedLines.join("\r\n");
}
