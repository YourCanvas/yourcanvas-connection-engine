
export interface Calendar {
  name: string | null;
  events: CalendarEvent[];
}

export interface CalendarEvent {
  id: string;
  title: string;
  start: string;
  end: string;
  allDay: boolean;
  location: string;
  description: string;
  status: "confirmed" | "tentative" | "cancelled";
  recurring: boolean;
  url: string | null;
  organizer: string | null;
  calendar: string | null;
}

export interface Window {
  today: string;
  timeZone: string;
}

export class NotACalendar extends Error {}

export const WINDOW_DAYS = 31;
const MAX_EVENTS = 20_000;
const MAX_PERIODS = 100_000;
const MAX_ROWS = 2000;
const MAX_DEPTH = 8;
const MAX_TITLE = 500;
const MAX_DESCRIPTION = 2000;
const DAY_MS = 86_400_000;

interface Prop {
  name: string;
  params: Record<string, string>;
  value: string;
}

interface Component {
  name: string;
  props: Prop[];
  children: Component[];
}

function parse(text: string): Component {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "").split("\n");
  const root: Component = { name: "", props: [], children: [] };
  const stack: Component[] = [root];
  let events = 0;
  let started = false;
  for (const line of lines) {
    if (!line.trim()) continue;
    const prop = propOf(line);
    if (!started) {
      if (prop?.name !== "BEGIN" || prop.value.trim().toUpperCase() !== "VCALENDAR") throw new NotACalendar("The answer is not an iCalendar file.");
      started = true;
    }
    if (!prop) continue;
    const top = stack.at(-1)!;
    if (prop.name === "BEGIN") {
      const name = prop.value.trim().toUpperCase();
      if (stack.length > MAX_DEPTH) throw new NotACalendar(`The calendar nests deeper than ${MAX_DEPTH} parts.`);
      if (name === "VEVENT" && ++events > MAX_EVENTS) break;
      const child: Component = { name, props: [], children: [] };
      top.children.push(child);
      stack.push(child);
    } else if (prop.name === "END") {
      if (stack.length > 1) stack.pop();
    } else top.props.push(prop);
  }
  const calendar = root.children.find((c) => c.name === "VCALENDAR");
  if (!calendar) throw new NotACalendar("The answer is not an iCalendar file.");
  return calendar;
}

function propOf(line: string): Prop | undefined {
  let i = 0;
  let quoted = false;
  const parts: string[] = [];
  let part = "";
  for (; i < line.length; i++) {
    const c = line[i]!;
    if (c === '"') quoted = !quoted;
    if (!quoted && (c === ";" || c === ":")) {
      parts.push(part);
      part = "";
      if (c === ":") break;
      continue;
    }
    part += c;
  }
  if (i >= line.length) return undefined;
  const [name = "", ...rest] = parts;
  const params: Record<string, string> = {};
  for (const p of rest) {
    const eq = p.indexOf("=");
    if (eq > 0) params[p.slice(0, eq).trim().toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, "");
  }
  return { name: name.trim().toUpperCase(), params, value: line.slice(i + 1) };
}

const unescapeText = (v: string) => v.replace(/\\([nN,;\\])/g, (_, c: string) => (c === "n" || c === "N" ? "\n" : c));
const one = (c: Component, name: string) => c.props.find((p) => p.name === name);
const all = (c: Component, name: string) => c.props.filter((p) => p.name === name);
const textOf = (c: Component, name: string, most: number) => {
  const p = one(c, name);
  return p ? unescapeText(p.value).replace(/[ \t]+\n/g, "\n").trim().slice(0, most) : "";
};

interface Wall {
  day: number;
  secs: number;
}

interface When extends Wall {
  date: boolean;
  utc: boolean;
  tzid?: string;
}

const civil = (day: number) => {
  const d = new Date(day * DAY_MS);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
};
const dayOf = (y: number, m: number, d: number) => Math.round(Date.UTC(y, m - 1, d) / DAY_MS);
const weekday = (day: number) => (((day + 3) % 7) + 7) % 7;
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const isoDay = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);

function whenOf(value: string, params: Record<string, string>): When | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(value.trim());
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (mo < 1 || mo > 12 || d < 1 || d > daysIn(y, mo)) return undefined;
  const day = dayOf(y, mo, d);
  if (m[4] === undefined || params.VALUE?.toUpperCase() === "DATE") return { day, secs: 0, date: true, utc: false };
  const secs = Number(m[4]) * 3600 + Number(m[5]) * 60 + Math.min(59, Number(m[6]));
  if (secs >= 86_400) return undefined;
  return { day, secs, date: false, utc: m[7] === "Z", ...(m[7] || !params.TZID ? {} : { tzid: params.TZID }) };
}

const whensOf = (props: Prop[]) => props.flatMap((p) => p.value.split(",").map((v) => whenOf(v, p.params)).filter((w): w is When => !!w));

interface Zone {
  toUtc(day: number, secs: number): number;
  wallOf(ms: number): Wall;
}

const UTC: Zone = { toUtc: (day, secs) => day * DAY_MS + secs * 1000, wallOf: (ms) => ({ day: Math.floor(ms / DAY_MS), secs: Math.floor((ms - Math.floor(ms / DAY_MS) * DAY_MS) / 1000) }) };

function ianaZone(name: string): Zone | undefined {
  try {
    new Intl.DateTimeFormat("en", { timeZone: name });
  } catch {
    return undefined;
  }
  return {
    toUtc(day, secs) {
      const { y, m, d } = civil(day);
      return Temporal.PlainDateTime.from({ year: y, month: m, day: d, hour: Math.floor(secs / 3600), minute: Math.floor(secs / 60) % 60, second: secs % 60 })
        .toZonedDateTime(name, { disambiguation: "compatible" }).epochMilliseconds;
    },
    wallOf(ms) {
      const z = Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(name);
      return { day: dayOf(z.year, z.month, z.day), secs: z.hour * 3600 + z.minute * 60 + z.second };
    },
  };
}

const offsetOf = (v: string | undefined) => {
  const m = /^([+-])(\d{2})(\d{2})(\d{2})?$/.exec(v?.trim() ?? "");
  return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] ?? 0)) : undefined;
};

interface Observance {
  start: When;
  from: number;
  to: number;
  rule?: Rule;
  rdates: When[];
}

/** A zone by the file's own VTIMEZONE, for a TZID that is no IANA name (Outlook's `W. Europe Standard Time`). */
function ownZone(vtimezone: Component): Zone | undefined {
  const observances: Observance[] = [];
  for (const c of vtimezone.children) {
    if (c.name !== "STANDARD" && c.name !== "DAYLIGHT") continue;
    const dtstart = one(c, "DTSTART");
    const start = dtstart && whenOf(dtstart.value, {});
    const from = offsetOf(one(c, "TZOFFSETFROM")?.value);
    const to = offsetOf(one(c, "TZOFFSETTO")?.value);
    if (!start || from === undefined || to === undefined) continue;
    const rrule = one(c, "RRULE");
    const rule = rrule ? ruleOf(rrule.value) : undefined;
    observances.push({ start, from, to, ...(rule ? { rule } : {}), rdates: whensOf(all(c, "RDATE")) });
  }
  if (!observances.length) return undefined;
  const onsets = new Map<number, Array<{ at: number; to: number }>>();
  const onsetsOf = (year: number) => {
    let list = onsets.get(year);
    if (list) return list;
    const first = dayOf(year - 1, 1, 1);
    const last = dayOf(year, 12, 31);
    list = [];
    for (const o of observances) {
      const until = o.rule?.until;
      const walls = (o.rule ? [...expand(o.rule, o.start, first, last)] : [o.start])
        .filter((w) => !until || (until.date ? w.day <= until.day : (w.day * 86_400 + w.secs - o.from) * 1000 <= until.day * DAY_MS + until.secs * 1000));
      for (const w of [...walls, ...o.rdates]) if (w.day <= last) list.push({ at: (w.day * 86_400 + w.secs - o.from) * 1000, to: o.to });
    }
    list.sort((a, b) => a.at - b.at);
    onsets.set(year, list);
    return list;
  };
  const earliest = observances.reduce((a, b) => (a.start.day <= b.start.day ? a : b));
  const offsetAt = (ms: number) => {
    const list = onsetsOf(new Date(ms).getUTCFullYear());
    let to = earliest.from;
    for (const o of list) if (o.at <= ms) to = o.to;
    return to * 1000;
  };
  return {
    toUtc(day, secs) {
      const local = day * DAY_MS + secs * 1000;
      return local - offsetAt(local - offsetAt(local));
    },
    wallOf: (ms) => UTC.wallOf(ms + offsetAt(ms)),
  };
}

interface Rule {
  freq: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
  interval: number;
  count?: number;
  until?: When;
  byday?: Array<{ n: number; wd: number }>;
  bymonthday?: number[];
  bymonth?: number[];
  bysetpos?: number[];
  wkst: number;
}

const WEEKDAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
const SUPPORTED = new Set(["FREQ", "INTERVAL", "COUNT", "UNTIL", "BYDAY", "BYMONTHDAY", "BYMONTH", "BYSETPOS", "WKST"]);

function ruleOf(value: string): Rule | undefined {
  const parts = new Map(value.split(";").filter(Boolean).map((p) => {
    const eq = p.indexOf("=");
    return [p.slice(0, eq).trim().toUpperCase(), p.slice(eq + 1).trim().toUpperCase()] as const;
  }));
  if ([...parts.keys()].some((k) => !SUPPORTED.has(k))) return undefined;
  const freq = parts.get("FREQ");
  if (freq !== "DAILY" && freq !== "WEEKLY" && freq !== "MONTHLY" && freq !== "YEARLY") return undefined;
  const ints = (key: string, lo: number, hi: number) => {
    const given = parts.get(key);
    if (given === undefined) return undefined;
    const list = given.split(",").map(Number);
    return list.every((n) => Number.isInteger(n) && n !== 0 && Math.abs(n) >= lo && Math.abs(n) <= hi) ? list : null;
  };
  const interval = parts.has("INTERVAL") ? Number(parts.get("INTERVAL")) : 1;
  const count = parts.has("COUNT") ? Number(parts.get("COUNT")) : undefined;
  if (!Number.isInteger(interval) || interval < 1 || (count !== undefined && (!Number.isInteger(count) || count < 1))) return undefined;
  const until = parts.has("UNTIL") ? whenOf(parts.get("UNTIL")!, {}) : undefined;
  if (parts.has("UNTIL") && !until) return undefined;
  const bymonthday = ints("BYMONTHDAY", 1, 31);
  const bymonth = ints("BYMONTH", 1, 12);
  const bysetpos = ints("BYSETPOS", 1, 366);
  if (bymonthday === null || bymonth === null || bysetpos === null || bymonth?.some((n) => n < 0)) return undefined;
  let byday: Rule["byday"];
  if (parts.has("BYDAY")) {
    byday = [];
    for (const d of parts.get("BYDAY")!.split(",")) {
      const m = /^([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)$/.exec(d);
      if (!m) return undefined;
      const n = m[1] ? Number(m[1]) : 0;
      if (n !== 0 && (freq === "DAILY" || freq === "WEEKLY" || Math.abs(n) > 53)) return undefined;
      byday.push({ n, wd: WEEKDAYS.indexOf(m[2]!) });
    }
  }
  const wkst = parts.has("WKST") ? WEEKDAYS.indexOf(parts.get("WKST")!) : 0;
  if (wkst < 0) return undefined;
  return { freq, interval, wkst, ...(count ? { count } : {}), ...(until ? { until } : {}), ...(byday ? { byday } : {}), ...(bymonthday ? { bymonthday } : {}), ...(bymonth ? { bymonth } : {}), ...(bysetpos ? { bysetpos } : {}) };
}

function monthDays(rule: Rule, y: number, m: number, startDate: number): number[] {
  const n = daysIn(y, m);
  const first = dayOf(y, m, 1);
  const fromMonthDay = rule.bymonthday?.map((v) => (v > 0 ? v : n + 1 + v)).filter((v) => v >= 1 && v <= n).map((v) => first + v - 1);
  let fromWeekday: number[] | undefined;
  if (rule.byday) {
    fromWeekday = [];
    for (const { n: ord, wd } of rule.byday) {
      const days = Array.from({ length: n }, (_, i) => first + i).filter((d) => weekday(d) === wd);
      if (ord === 0) fromWeekday.push(...days);
      else {
        const d = ord > 0 ? days[ord - 1] : days[days.length + ord];
        if (d !== undefined) fromWeekday.push(d);
      }
    }
  }
  if (fromMonthDay && fromWeekday) return fromMonthDay.filter((d) => fromWeekday!.includes(d));
  return fromMonthDay ?? fromWeekday ?? (startDate <= n ? [first + startDate - 1] : []);
}

/** Without BYMONTH a BYDAY's ordinal counts within the year (RFC 5545 3.3.10), also where BYMONTHDAY limits it. */
function yearDays(rule: Rule, y: number, start: { m: number; d: number }): number[] {
  if (rule.byday && !rule.bymonth) {
    const first = dayOf(y, 1, 1);
    const n = dayOf(y + 1, 1, 1) - first;
    const out: number[] = [];
    for (const { n: ord, wd } of rule.byday) {
      const days = Array.from({ length: n }, (_, i) => first + i).filter((d) => weekday(d) === wd);
      if (ord === 0) out.push(...days);
      else {
        const d = ord > 0 ? days[ord - 1] : days[days.length + ord];
        if (d !== undefined) out.push(d);
      }
    }
    if (!rule.bymonthday) return out;
    const fromMonthDay = new Set(Array.from({ length: 12 }, (_, i) => monthDays({ ...rule, byday: undefined }, y, i + 1, start.d)).flat());
    return out.filter((d) => fromMonthDay.has(d));
  }
  const months = rule.bymonth ?? (rule.bymonthday ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] : [start.m]);
  const own = rule.byday || rule.bymonthday ? rule : { ...rule, bymonthday: [start.d] };
  return months.flatMap((m) => monthDays(own, y, m, start.d));
}

function* expand(rule: Rule, start: Wall, from: number, last: number): Generator<Wall> {
  const s = civil(start.day);
  const inMonths = (d: number) => !rule.bymonth || rule.bymonth.includes(civil(d).m);
  const weekStart = start.day - ((weekday(start.day) - rule.wkst + 7) % 7);
  const skip = rule.count ? 0 : Math.max(0, (() => {
    switch (rule.freq) {
      case "DAILY": return Math.floor((from - start.day) / rule.interval) - 1;
      case "WEEKLY": return Math.floor((from - weekStart) / (7 * rule.interval)) - 1;
      case "MONTHLY": { const f = civil(from); return Math.floor(((f.y - s.y) * 12 + f.m - s.m) / rule.interval) - 1; }
      case "YEARLY": return Math.floor((civil(from).y - s.y) / rule.interval) - 1;
    }
  })());
  let made = 0;
  if (skip === 0) {
    yield start;
    if (rule.count && ++made >= rule.count) return;
  }
  for (let k = skip; k < skip + MAX_PERIODS; k++) {
    let days: number[];
    let periodStart: number;
    switch (rule.freq) {
      case "DAILY":
        periodStart = start.day + k * rule.interval;
        days = [periodStart].filter((d) => inMonths(d)
          && (!rule.bymonthday || monthDays({ ...rule, byday: undefined }, civil(d).y, civil(d).m, s.d).includes(d))
          && (!rule.byday || rule.byday.some((b) => b.wd === weekday(d))));
        break;
      case "WEEKLY":
        periodStart = weekStart + 7 * k * rule.interval;
        days = (rule.byday ? rule.byday.map((b) => b.wd) : [weekday(start.day)])
          .map((wd) => periodStart + ((wd - rule.wkst + 7) % 7)).filter(inMonths);
        break;
      case "MONTHLY": {
        const index = s.m - 1 + k * rule.interval;
        const y = s.y + Math.floor(index / 12);
        const m = (index % 12) + 1;
        periodStart = dayOf(y, m, 1);
        days = inMonths(periodStart) ? monthDays(rule, y, m, s.d) : [];
        break;
      }
      case "YEARLY": {
        const y = s.y + k * rule.interval;
        periodStart = dayOf(y, 1, 1);
        days = yearDays(rule, y, s);
        break;
      }
    }
    if (periodStart > last) return;
    days = [...new Set(days)].sort((a, b) => a - b);
    if (rule.bysetpos) days = rule.bysetpos.map((p) => (p > 0 ? days[p - 1] : days[days.length + p])).filter((d): d is number => d !== undefined).sort((a, b) => a - b);
    for (const day of days) {
      if (day <= start.day) continue;
      if (day > last) return;
      yield { day, secs: start.secs };
      if (rule.count && ++made >= rule.count) return;
    }
  }
}

function durationMs(value: string): number | undefined {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value.trim());
  if (!m || value.trim().endsWith("T") || value.trim() === "P") return undefined;
  const [w, d, h, mi, s] = [m[2], m[3], m[4], m[5], m[6]].map((v) => Number(v ?? 0));
  return (m[1] === "-" ? -1 : 1) * ((((w! * 7 + d!) * 24 + h!) * 60 + mi!) * 60 + s!) * 1000;
}

const STATUSES = { CONFIRMED: "confirmed", TENTATIVE: "tentative", CANCELLED: "cancelled" } as const;

function urlOf(c: Component): string | null {
  const v = one(c, "URL")?.value.trim();
  const url = v ? URL.parse(v) : null;
  return url && (url.protocol === "https:" || url.protocol === "http:") ? url.href : null;
}

function organizerOf(c: Component): string | null {
  const p = one(c, "ORGANIZER");
  if (!p) return null;
  const name = p.params.CN?.trim();
  if (name) return name.slice(0, MAX_TITLE);
  const address = p.value.trim().replace(/^mailto:/i, "");
  return address ? address.slice(0, MAX_TITLE) : null;
}

export function readCalendar(bytes: Uint8Array, window: Window): Calendar {
  const text = new TextDecoder("utf-8").decode(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes);
  const vcalendar = parse(text);
  const name = textOf(vcalendar, "X-WR-CALNAME", MAX_TITLE) || null;
  const here = ianaZone(window.timeZone) ?? UTC;
  // A time without a zone is the person's (RFC 5545 3.3.5); the calendar's own zone only places a TZID it cannot.
  const calendarZone = ianaZone(one(vcalendar, "X-WR-TIMEZONE")?.value.trim() ?? "") ?? here;
  const own = new Map(vcalendar.children.filter((c) => c.name === "VTIMEZONE").map((c) => [one(c, "TZID")?.value.trim() ?? "", c]));
  const zones = new Map<string, Zone>();
  const zoneOf = (w: When): Zone => {
    if (w.utc) return UTC;
    if (!w.tzid) return here;
    const known = zones.get(w.tzid);
    if (known) return known;
    const vtz = own.get(w.tzid);
    const zone = ianaZone(w.tzid) ?? ianaZone(w.tzid.split("/").slice(-2).join("/")) ?? (vtz && ownZone(vtz)) ?? calendarZone;
    zones.set(w.tzid, zone);
    return zone;
  };
  const msOf = (w: When) => zoneOf(w).toUtc(w.day, w.secs);
  const keyOf = (w: When) => (w.date ? `D${w.day}` : `T${msOf(w)}`);

  const today = /^\d{4}-\d{2}-\d{2}$/.test(window.today) ? dayOf(Number(window.today.slice(0, 4)), Number(window.today.slice(5, 7)), Number(window.today.slice(8, 10))) : here.wallOf(Date.now()).day;
  const lastDay = today + WINDOW_DAYS - 1;
  const from = here.toUtc(today, 0);
  const to = here.toUtc(today + WINDOW_DAYS, 0);

  const vevents = vcalendar.children.filter((c) => c.name === "VEVENT");
  const overrides = new Map<string, Map<string, Component>>();
  const masters: Component[] = [];
  for (const e of vevents) {
    const uid = one(e, "UID")?.value.trim();
    const rid = one(e, "RECURRENCE-ID");
    const at = rid && whenOf(rid.value, rid.params);
    if (uid && at) {
      if (!overrides.has(uid)) overrides.set(uid, new Map());
      overrides.get(uid)!.set(keyOf(at), e);
    } else masters.push(e);
  }

  const rows: Array<CalendarEvent & { at: number }> = [];
  const row = (e: Component, start: When, length: number, id: string, recurring: boolean) => {
    let startText: string, endText: string, at: number;
    if (start.date) {
      const lastOf = start.day + Math.max(1, Math.round(length / DAY_MS)) - 1;
      if (lastOf < today || start.day > lastDay) return;
      [startText, endText, at] = [isoDay(start.day), isoDay(lastOf), here.toUtc(start.day, 0)];
    } else {
      const begin = msOf(start);
      const end = begin + Math.max(0, length);
      if (begin >= to || (end <= from && begin < from)) return;
      [startText, endText, at] = [iso(begin), iso(end), begin];
    }
    const status = STATUSES[one(e, "STATUS")?.value.trim().toUpperCase() as keyof typeof STATUSES] ?? "confirmed";
    rows.push({
      id, title: textOf(e, "SUMMARY", MAX_TITLE), start: startText, end: endText, allDay: start.date,
      location: textOf(e, "LOCATION", MAX_TITLE), description: textOf(e, "DESCRIPTION", MAX_DESCRIPTION), status, recurring,
      url: urlOf(e), organizer: organizerOf(e), calendar: name, at,
    });
  };
  const lengthOf = (e: Component, start: When) => {
    const dtend = one(e, "DTEND");
    const end = dtend && whenOf(dtend.value, dtend.params);
    if (end && end.date === start.date) return start.date ? (end.day - start.day) * DAY_MS : msOf(end) - msOf(start);
    const duration = one(e, "DURATION");
    const ms = duration ? durationMs(duration.value) : undefined;
    if (ms !== undefined && ms >= 0) return ms;
    return start.date ? DAY_MS : 0;
  };
  const occurrenceId = (uid: string, original: When) => `${uid}/${original.date ? isoDay(original.day) : iso(msOf(original)).replace(".000Z", "Z")}`;

  for (const e of masters) {
    const dtstart = one(e, "DTSTART");
    const start = dtstart && whenOf(dtstart.value, dtstart.params);
    if (!start) continue;
    const uid = one(e, "UID")?.value.trim() || `${keyOf(start)}:${textOf(e, "SUMMARY", 100)}`;
    const length = lengthOf(e, start);
    const rrule = one(e, "RRULE");
    const rule = rrule ? ruleOf(rrule.value) : undefined;
    const rdates = whensOf(all(e, "RDATE")).map((w) => ({ ...w, date: start.date, ...(w.utc || w.tzid ? {} : start.tzid ? { tzid: start.tzid } : {}) }));
    const moved = overrides.get(uid);
    overrides.delete(uid);
    const recurring = !!rrule || rdates.length > 0 || !!moved;
    if (!recurring) {
      row(e, start, length, uid, false);
      continue;
    }
    const excluded = new Set(whensOf(all(e, "EXDATE")).map((w) => (start.date || w.date ? `D${w.day}` : keyOf({ ...w, ...(w.utc || w.tzid ? {} : start.tzid ? { tzid: start.tzid } : {}) }))));
    const zone = zoneOf(start);
    const lengthDays = Math.ceil(Math.max(0, length) / DAY_MS) + 2;
    const until = rule?.until;
    // UNTIL bounds the rule only, not the RDATEs beside it.
    const walls = (rule ? [...expand(rule, start, today - lengthDays, lastDay + 2)] : [start])
      .filter((w) => !until || (until.date || start.date ? w.day <= until.day : zone.toUtc(w.day, w.secs) <= msOf(until)));
    const seen = new Set<string>();
    for (const wall of [...walls, ...rdates]) {
      const original: When = { ...start, ...wall };
      const key = keyOf(original);
      if (seen.has(key)) continue;
      seen.add(key);
      if (excluded.has(key) || (!original.date && excluded.has(`D${zone.wallOf(msOf(original)).day}`))) continue;
      const override = moved?.get(key);
      moved?.delete(key);
      if (override) {
        const os = one(override, "DTSTART");
        const ostart = (os && whenOf(os.value, os.params)) ?? original;
        row(override, ostart, one(override, "DTEND") || one(override, "DURATION") ? lengthOf(override, ostart) : length, occurrenceId(uid, original), true);
      } else row(e, original, length, occurrenceId(uid, original), true);
    }
    for (const [key, override] of moved ?? []) if (!excluded.has(key)) standalone(override, uid);
  }
  for (const [uid, list] of overrides) for (const override of list.values()) standalone(override, uid);

  function standalone(e: Component, uid: string) {
    const os = one(e, "DTSTART");
    const start = os && whenOf(os.value, os.params);
    const rid = one(e, "RECURRENCE-ID")!;
    const original = whenOf(rid.value, rid.params)!;
    if (start) row(e, start, lengthOf(e, start), occurrenceId(uid, original), true);
  }

  rows.sort((a, b) => a.at - b.at || Number(b.allDay) - Number(a.allDay) || a.title.localeCompare(b.title));
  return { name, events: rows.slice(0, MAX_ROWS).map(({ at: _, ...event }) => event) };
}

const iso = (ms: number) => new Date(ms).toISOString();
