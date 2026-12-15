export type FolderScope = "inbox" | "sent" | "drafts" | "archive" | "trash" | "anywhere";

export type SearchNode =
  | { kind: "and"; items: SearchNode[] }
  | { kind: "or"; items: SearchNode[] }
  | { kind: "not"; item: SearchNode }
  | { kind: "text"; value: string }
  | { kind: "header"; field: "FROM" | "TO" | "SUBJECT"; value: string }
  | { kind: "days"; op: "SINCE" | "BEFORE"; days: number }
  | { kind: "flag"; key: "UNSEEN" | "SEEN" | "FLAGGED" }
  | { kind: "scope"; scope: FolderScope };

type Token =
  | { kind: "lparen" }
  | { kind: "rparen" }
  | { kind: "or" }
  | { kind: "minus" }
  | { kind: "word"; value: string; quoted: boolean };

const MAX_TOKENS = 256;
const MAX_DEPTH = 16;

function tokenize(query: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < query.length && tokens.length < MAX_TOKENS) {
    while (i < query.length && /\s/.test(query[i]!)) i++;
    if (i >= query.length) break;
    const ch = query[i]!;
    if (ch === "(") { tokens.push({ kind: "lparen" }); i++; continue; }
    if (ch === ")") { tokens.push({ kind: "rparen" }); i++; continue; }
    if (ch === "-" && i + 1 < query.length && !/\s/.test(query[i + 1]!)) {
      tokens.push({ kind: "minus" });
      i++;
      continue;
    }
    if (ch === '"') {
      i++;
      let out = "";
      while (i < query.length && query[i] !== '"') {
        if (query[i] === "\\" && i + 1 < query.length) { i++; out += query[i]!; }
        else out += query[i]!;
        i++;
      }
      if (i < query.length && query[i] === '"') i++;
      tokens.push({ kind: "word", value: out, quoted: true });
      continue;
    }
    let word = "";
    while (i < query.length && !/[\s()"]/.test(query[i]!)) {
      word += query[i]!;
      i++;
    }
    if (word === "OR") tokens.push({ kind: "or" });
    else if (word) tokens.push({ kind: "word", value: word, quoted: false });
  }
  return tokens;
}

type FieldContext = "FROM" | "TO" | "SUBJECT" | undefined;

export function parseSearchQuery(query: string): SearchNode {
  const tokens = tokenize(query);
  let pos = 0;
  let depth = 0;

  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  function parseOr(field: FieldContext): SearchNode {
    const items: SearchNode[] = [parseAnd(field)];
    while (peek()?.kind === "or") {
      next();
      if (!peek() || peek()?.kind === "rparen") break;
      items.push(parseAnd(field));
    }
    return items.length === 1 ? items[0]! : { kind: "or", items };
  }

  function parseAnd(field: FieldContext): SearchNode {
    const items: SearchNode[] = [];
    while (peek() && peek()!.kind !== "rparen" && peek()!.kind !== "or") {
      items.push(parseAtom(field));
    }
    if (!items.length) return { kind: "text", value: "" };
    return items.length === 1 ? items[0]! : { kind: "and", items };
  }

  function parseAtom(field: FieldContext): SearchNode {
    if (depth > MAX_DEPTH) throw new Error("The search query is nested too deeply.");
    const tok = peek();
    if (!tok) return { kind: "text", value: "" };
    if (tok.kind === "minus") {
      next();
      depth++;
      const inner = parseAtom(field);
      depth--;
      return { kind: "not", item: inner };
    }
    if (tok.kind === "lparen") {
      next();
      depth++;
      const inner = parseOr(field);
      depth--;
      if (peek()?.kind === "rparen") next();
      return inner;
    }
    if (tok.kind === "word") {
      next();
      if (tok.quoted) {
        return field ? { kind: "header", field, value: tok.value } : { kind: "text", value: tok.value };
      }
      const lower = tok.value.toLowerCase();
      const fieldMatch = /^(from|to|subject):(.*)$/i.exec(tok.value);
      if (fieldMatch) {
        const f = fieldMatch[1]!.toUpperCase() as "FROM" | "TO" | "SUBJECT";
        const rest = fieldMatch[2]!;
        if (rest === "" && peek()?.kind === "lparen") {
          return parseAtom(f);
        }
        if (rest === "" && peek()?.kind === "word") {
          const val = next() as { kind: "word"; value: string };
          return { kind: "header", field: f, value: val.value };
        }
        return { kind: "header", field: f, value: rest };
      }
      const newer = /^newer_than:(\d+)d$/i.exec(lower);
      if (newer) return { kind: "days", op: "SINCE", days: Math.min(3650, Math.max(0, Number(newer[1]))) };
      const older = /^older_than:(\d+)d$/i.exec(lower);
      if (older) return { kind: "days", op: "BEFORE", days: Math.min(3650, Math.max(0, Number(older[1]))) };
      if (lower === "is:unread") return { kind: "flag", key: "UNSEEN" };
      if (lower === "is:read") return { kind: "flag", key: "SEEN" };
      if (lower === "is:starred" || lower === "is:flagged") return { kind: "flag", key: "FLAGGED" };
      const inMatch = /^in:(inbox|sent|drafts|archive|trash|anywhere)$/i.exec(lower);
      if (inMatch) return { kind: "scope", scope: inMatch[1]!.toLowerCase() as FolderScope };
      return field ? { kind: "header", field, value: tok.value } : { kind: "text", value: tok.value };
    }
    next();
    return { kind: "text", value: "" };
  }

  return parseOr(undefined);
}

export interface MailboxSearchPlan {
  scopes: FolderScope[];
  predicate: SearchNode | null;
}

function collectScopes(node: SearchNode, out: Set<FolderScope>): void {
  if (node.kind === "scope") { out.add(node.scope); return; }
  if (node.kind === "not") { collectScopes(node.item, out); return; }
  if (node.kind === "and" || node.kind === "or") for (const item of node.items) collectScopes(item, out);
}

function specializeForScope(node: SearchNode, scope: Exclude<FolderScope, "anywhere">): SearchNode | true | false {
  if (node.kind === "scope") {
    return node.scope === "anywhere" || node.scope === scope;
  }
  if (node.kind === "not") {
    const inner = specializeForScope(node.item, scope);
    if (inner === true) return false;
    if (inner === false) return true;
    return { kind: "not", item: inner };
  }
  if (node.kind === "and") {
    const kept: SearchNode[] = [];
    for (const item of node.items) {
      const s = specializeForScope(item, scope);
      if (s === false) return false;
      if (s !== true) kept.push(s);
    }
    if (!kept.length) return true;
    return kept.length === 1 ? kept[0]! : { kind: "and", items: kept };
  }
  if (node.kind === "or") {
    const kept: SearchNode[] = [];
    for (const item of node.items) {
      const s = specializeForScope(item, scope);
      if (s === true) return true;
      if (s !== false) kept.push(s);
    }
    if (!kept.length) return false;
    return kept.length === 1 ? kept[0]! : { kind: "or", items: kept };
  }
  if (node.kind === "text" && !node.value) return true;
  return node;
}

export interface CompiledMailboxQuery {
  scope: Exclude<FolderScope, "anywhere"> | "all";
  predicate: SearchNode | null;
}

export function planMailboxSearch(root: SearchNode, hasAllMail: boolean): CompiledMailboxQuery[] {
  const mentioned = new Set<FolderScope>();
  collectScopes(root, mentioned);

  if (mentioned.size === 1 && mentioned.has("anywhere") && hasAllMail) {
    const pred = specializeForScope(root, "inbox");
    if (pred !== false) return [{ scope: "all", predicate: pred === true ? null : pred }];
  }

  const explicit = [...mentioned].filter((s): s is Exclude<FolderScope, "anywhere"> => s !== "anywhere");
  const candidateScopes: Array<Exclude<FolderScope, "anywhere">> = mentioned.has("anywhere")
    ? ["inbox", "sent", "archive", ...explicit]
    : [...explicit, "inbox"];

  const uniqueScopes = [...new Set(candidateScopes)];
  const plans: CompiledMailboxQuery[] = [];
  for (const scope of uniqueScopes) {
    const spec = specializeForScope(root, scope);
    if (spec === false) continue;
    plans.push({ scope, predicate: spec === true ? null : spec });
  }
  return plans;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** Formats `now - days` as IMAP RFC 3501 `dd-Mon-yyyy` in the given IANA time zone. */
export function imapDateDaysAgo(days: number, nowMs: number, timeZone: string): string {
  const target = new Date(nowMs - days * 86_400_000);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, day: "2-digit", month: "numeric", year: "numeric" }).formatToParts(target);
  const day = parts.find((p) => p.type === "day")?.value ?? "01";
  const month = Number(parts.find((p) => p.type === "month")?.value ?? "1");
  const year = parts.find((p) => p.type === "year")?.value ?? "2026";
  return `${day}-${MONTHS[Math.max(0, Math.min(11, month - 1))]}-${year}`;
}

export type ImapSearchAtom = { kind: "raw"; text: string } | { kind: "string"; value: string };

export function compileImapSearch(node: SearchNode | null, nowMs: number, timeZone: string): { atoms: ImapSearchAtom[]; hasNonAscii: boolean } {
  const atoms: ImapSearchAtom[] = [];
  let hasNonAscii = false;

  const pushStr = (v: string) => {
    if (/[^\x00-\x7f]/.test(v)) hasNonAscii = true;
    atoms.push({ kind: "string", value: v });
  };

  function emit(n: SearchNode): void {
    switch (n.kind) {
      case "text":
        if (!n.value) { atoms.push({ kind: "raw", text: "ALL" }); return; }
        atoms.push({ kind: "raw", text: "TEXT" });
        pushStr(n.value);
        return;
      case "header":
        atoms.push({ kind: "raw", text: n.field });
        pushStr(n.value);
        return;
      case "days":
        atoms.push({ kind: "raw", text: `${n.op} ${imapDateDaysAgo(n.days, nowMs, timeZone)}` });
        return;
      case "flag":
        atoms.push({ kind: "raw", text: n.key });
        return;
      case "scope":
        atoms.push({ kind: "raw", text: "ALL" });
        return;
      case "not":
        atoms.push({ kind: "raw", text: "NOT" });
        if (n.item.kind === "and") {
          atoms.push({ kind: "raw", text: "(" });
          emit(n.item);
          atoms.push({ kind: "raw", text: ")" });
        } else {
          emit(n.item);
        }
        return;
      case "and":
        for (const item of n.items) emit(item);
        return;
      case "or": {
        // IMAP OR is strictly binary prefix: OR <k1> <k2>, right-nested for >2 branches.
        const emitBranch = (b: SearchNode) => {
          if (b.kind === "and" && b.items.length > 1) {
            atoms.push({ kind: "raw", text: "(" });
            emit(b);
            atoms.push({ kind: "raw", text: ")" });
          } else {
            emit(b);
          }
        };
        for (let i = 0; i < n.items.length - 1; i++) {
          atoms.push({ kind: "raw", text: "OR" });
          emitBranch(n.items[i]!);
        }
        emitBranch(n.items.at(-1)!);
        return;
      }
    }
  }

  if (!node) atoms.push({ kind: "raw", text: "ALL" });
  else emit(node);
  return { atoms, hasNonAscii };
}
