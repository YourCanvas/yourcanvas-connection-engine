import { fitFindings, renderWidget } from "/render.js";

const FONTS = ['300 40px "Bricolage Grotesque"', '400 19px "Bricolage Grotesque"', '400 14px "Instrument Sans"', '650 14px "Instrument Sans"'];
const EMPTY = 0.4;
const FEW_WORDS = 5;
const PART_KEPT = 0.6;
const SHRUNK = 0.7;

/** @param {ParentNode} root @param {string} selector */
const all = (root, selector) => /** @type {HTMLElement[]} */ ([...root.querySelectorAll(selector)]);
/** @param {Element} e */
const visible = (e) => e.getClientRects().length > 0 && !e.closest("[hidden]");
/** @param {string} text */
const quote = (text, most = 60) => JSON.stringify(text.length > most ? `${text.slice(0, most - 1)}…` : text);
/** @param {number} n @param {string} one @param {string} many */
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
/** @param {Element} t */
const ROLE = (t) => ["display", "figure", "head", "title", "body", "meta", "kicker"].find((r) => t.classList.contains(`yc-r-${r}`)) ?? "text";

/** @param {HTMLElement} w */
function findings(w) {
  const found = [];
  /** @param {string} text */
  const count = (text) => text.replace(/…$/, "").trim().split(/\s+/).filter(Boolean).length;
  /** @param {HTMLElement} t */
  const short = (t) => count(t.textContent) < FEW_WORDS || count(t.textContent) < PART_KEPT * count(t.dataset.whole ?? "");
  /** @param {Element} t */
  const quiet = (t) => ["meta", "kicker"].includes(ROLE(t));
  const cut = [...all(w, "[data-whole]")].filter((t) => visible(t) && t.textContent !== t.dataset.whole && short(t) && !quiet(t));
  const byRole = new Map();
  for (const t of cut) byRole.set(ROLE(t), [...(byRole.get(ROLE(t)) ?? []), t]);
  for (const [role, texts] of byRole) {
    const [first] = texts;
    const kept = count(first.textContent);
    found.push(`${texts.length === 1 ? `A ${role} text is` : `${texts.length} ${role} texts are`} cut to fit, the first after ${plural(kept, "word", "words")}: ${quote(first.textContent)} of ${quote(first.dataset.whole, 120)}.`);
  }
  const gone = new Set();
  for (const b of all(w, "[data-b][hidden]")) {
    if (b.parentElement?.closest("[hidden]") || b.classList.contains("yc-list") || b.dataset.priority === "low" || b.dataset.fit === "compact") continue;
    gone.add(b.dataset.slot ? `${b.dataset.slot} (${b.dataset.b})` : `a ${b.dataset.b}`);
  }
  for (const th of all(w, ".yc-th [data-col][hidden]:not([data-priority=low])")) gone.add(`the table's column ${quote(th.textContent ?? "")}`);
  if (gone.size) found.push(`Left out at this size: ${[...gone].join(", ")}.`);
  const sub = /** @type {HTMLElement | null} */ (w.querySelector(":scope > .yc-w-hd > .yc-sb"));
  if (sub?.hidden) found.push(`The sub ${quote(sub.textContent ?? "")} is left out at this width.`);
  const counted = [...all(w, "[data-count]")].some((c) => visible(c) && c.textContent.trim() !== "");
  for (const l of all(w, ".yc-list")) {
    const total = Number(l.dataset.total);
    const shown = l.hidden ? 0 : Number(l.dataset.shown ?? total);
    if (!(total > shown)) continue;
    const more = l.querySelector(":scope > .yc-more");
    if (shown > 0 && !(more && visible(more)) && !counted) found.push(`A list shows ${shown} of its ${total} items and says nothing of the rest.`);
  }
  for (const t of all(w, ".yc-r-figure, .yc-r-display")) {
    if (!visible(t) || !t.style.fontSize) continue;
    const drawn = parseFloat(t.style.fontSize);
    t.style.fontSize = "";
    const own = parseFloat(getComputedStyle(t).fontSize);
    t.style.fontSize = `${drawn}px`;
    if (drawn < own * SHRUNK) found.push(`The ${ROLE(t)} ${quote(t.textContent ?? "")} is drawn at ${Math.round((drawn / own) * 100)}% of its size to fit its width.`);
  }
  const card = w.getBoundingClientRect();
  const past = [...all(w, "*")].find((e) => {
    if (!visible(e)) return false;
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && (r.right > card.right + 1 || r.bottom > card.bottom + 1 || r.left < card.left - 1 || r.top < card.top - 1);
  });
  if (past) found.push(`Something runs past the widget's edge at this size${past.dataset?.slot ? `: ${past.dataset.slot}` : past.dataset?.b ? `: a ${past.dataset.b}` : ""}.`);
  if (w.classList.contains("yc-bare")) return found;
  const body = /** @type {HTMLElement} */ (w.querySelector(":scope > .yc-w-bd") ?? w);
  const leaves = [...all(body, "*")].filter((e) => visible(e) && (e instanceof SVGElement ? e.tagName === "svg" : ![...e.children].some(visible)));
  const end = Math.max(...leaves.map((e) => e.getBoundingClientRect().bottom), body.getBoundingClientRect().top);
  const empty = (body.getBoundingClientRect().bottom - end) / w.getBoundingClientRect().height;
  if (empty > EMPTY) found.push(`${Math.round(empty * 100)}% of the widget is empty below its last line.`);
  return found;
}

/** @param {HTMLElement} w */
const wordsOf = (w) => [...all(w, ":scope > .yc-w-bd, :scope > .yc-w-ft")].flatMap((p) => p.innerText.split("\n"))
  .map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).join(" · ");

/** @param {Omit<import("./render.ts").Drawing, "view"> & { view: Parameters<typeof renderWidget>[0] }} drawing @param {import("/render.js").ViewOptions} options */
const draw = async (drawing, options) => {
  await Promise.all(FONTS.map((f) => document.fonts.load(f)));
  await document.fonts.ready;
  const cell = /** @type {HTMLElement} */ (document.getElementById("cell"));
  cell.style.width = `${drawing.width}px`;
  cell.style.height = `${drawing.height}px`;
  const w = renderWidget(drawing.view, cell, { label: drawing.label, sub: drawing.sub, foot: drawing.foot, bare: drawing.bare }, options);
  return { findings: [...fitFindings(w).map((f) => `${f[0].toUpperCase()}${f.slice(1)}.`), ...findings(w)], text: wordsOf(w) };
};
Object.assign(window, { draw });
