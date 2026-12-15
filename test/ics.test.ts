import assert from "node:assert/strict";
import { test } from "node:test";
import { readFixture } from "../fixtures/open/standin.ts";
import { NotACalendar, readCalendar } from "../src/open/ics.ts";

const AMSTERDAM = { today: "2026-12-08", timeZone: "Europe/Amsterdam" };
const read = (text: string, window = AMSTERDAM) => readCalendar(Buffer.from(text, "utf8"), window);
const ics = (...events: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...events.map((e) => `BEGIN:VEVENT\n${e}\nEND:VEVENT`), "END:VCALENDAR"].join("\r\n");
const starts = (text: string, window = AMSTERDAM) => read(text, window).events.map((e) => e.start);
const OUTLOOK_UID = "040000008200E00074C5B7101A82E00800000000B0E6C9E4B85FDB010000000000000000100000005A1E1B0A3C7A4E4C9F7A2B6E1C0D3F21";

test("an Outlook.com export: Windows time zones by their VTIMEZONE, a weekly meeting with a day left out and one moved, an event in New York", () => {
  const { name, events } = read(readFixture("outlook.ics"));
  assert.equal(name, "Calendar");
  const today = events.filter((e) => e.start.startsWith("2026-12-08"));
  assert.deepEqual(today.map((e) => [e.title, e.start, e.end, e.allDay]), [
    ["Day off", "2026-12-08", "2026-12-08", true],
    ["Call with the New York office", "2026-12-08T16:00:00.000Z", "2026-12-08T16:30:00.000Z", false],
  ]);
  const call = today[1]!;
  assert.equal(call.organizer, "Marcus Bell");
  assert.equal(call.description, "Quarterly numbers with the New York office.\n\nAgenda follows.");
  assert.equal(call.recurring, false);

  const standUps = events.filter((e) => e.title.startsWith("Stand-up"));
  assert.deepEqual(standUps.map((e) => [e.title, e.start]), [
    ["Stand-up (later today)", "2026-12-11T09:30:00.000Z"],
    ...["14", "16", "18", "21", "23", "25", "28", "30"].map((d) => ["Stand-up", `2026-12-${d}T08:00:00.000Z`]),
  ], "Wednesday 9 December is left out, Friday 11 moved to 10:30, none after UNTIL");
  assert.equal(standUps[0]!.id, `${OUTLOOK_UID}/2026-12-11T08:00:00Z`, "a moved occurrence keeps the id of its original start");
  assert.equal(standUps[1]!.end, "2026-12-14T08:15:00.000Z");
  assert.ok(standUps.every((e) => e.recurring && e.location === "Microsoft Teams Meeting" && e.description === ""));

  assert.deepEqual(events.filter((e) => e.title === "Team drinks").map((e) => e.start), ["2026-12-25T16:00:00.000Z"], "the last Friday of the month");
  const lunch = events.find((e) => e.title.includes("Lunch"))!;
  assert.deepEqual([lunch.status, lunch.location], ["cancelled", "De Zagerij, Utrecht"]);
  assert.ok(!events.some((e) => e.title === "Kick-off"), "an event before today is not in the list");
  assert.deepEqual(events.map((e) => e.start), [...events.map((e) => e.start)].sort((a, b) => Date.parse(a) - Date.parse(b)), "soonest first");
});

test("a Google export: IANA time zones, an old weekly rule, a yearly birthday, a trip of several days, a floating time, a COUNT", () => {
  const { name, events } = read(readFixture("google.ics"));
  assert.equal(name, "Family");
  assert.ok(events.every((e) => e.calendar === "Family"));
  assert.deepEqual(events.filter((e) => e.title === "Yoga").map((e) => e.start),
    ["08", "15", "22", "29"].map((d) => `2026-12-${d}T18:00:00.000Z`).concat("2027-01-05T18:00:00.000Z"), "a weekly rule from 2020 jumps to the window");
  const dentist = events.find((e) => e.title === "Dentist")!;
  assert.deepEqual(dentist, {
    id: "3dentist@google.com", title: "Dentist", start: "2026-12-15T13:30:00.000Z", end: "2026-12-15T14:30:00.000Z", allDay: false, location: "",
    description: "Bring the card.\nFirst floor; ring twice.", status: "tentative", recurring: false, url: "https://meet.example.com/abc-defg-hij",
    organizer: "Anna de Vries", calendar: "Family",
  });
  assert.deepEqual(events.filter((e) => e.title === "Grandma's birthday").map((e) => [e.id, e.start, e.end]), [["bday-grandma@google.com/2027-01-01", "2027-01-01", "2027-01-01"]]);
  assert.deepEqual(events.filter((e) => e.title === "Ski trip").map((e) => [e.start, e.end]), [["2026-12-27", "2027-01-02"]], "the end of an all-day event is its last day");
  assert.equal(events.find((e) => e.title === "Brunch")!.start, "2026-12-20T09:00:00.000Z", "a time without a zone is the person's");
  assert.deepEqual(events.filter((e) => e.title === "Morning course").map((e) => e.start), ["2026-12-08T07:00:00.000Z", "2026-12-09T07:00:00.000Z"], "COUNT=3 from yesterday");
});

test("the window is today and the 30 days after, in the person's time zone, also for a trip that began before today", () => {
  const events = read(readFixture("google.ics"), { today: "2027-01-01", timeZone: "Europe/Amsterdam" }).events;
  assert.ok(events.some((e) => e.title === "Ski trip"), "a trip still on today");
  assert.equal(events.at(-1)!.start, "2027-01-26T18:00:00.000Z", "the last is on 31 January at the latest");
  const tokyo = starts(ics("UID:a\nDTSTART:20261207T160000Z\nDTEND:20261207T170000Z"), { today: "2026-12-08", timeZone: "Asia/Tokyo" });
  assert.deepEqual(tokyo, ["2026-12-07T16:00:00.000Z"], "01:00 on 8 December in Tokyo");
  assert.deepEqual(starts(ics("UID:a\nDTSTART:20261207T160000Z\nDTEND:20261207T170000Z")), [], "17:00 on 7 December in Amsterdam");
});

test("a weekly meeting keeps its wall time across a change to summer time, by IANA name and by the file's own VTIMEZONE", () => {
  const spring = { today: "2027-03-22", timeZone: "Europe/Amsterdam" };
  const iana = starts(ics("UID:a\nDTSTART;TZID=Europe/Amsterdam:20270104T090000\nDTEND;TZID=Europe/Amsterdam:20270104T100000\nRRULE:FREQ=WEEKLY;COUNT=20"), spring);
  assert.deepEqual(iana.slice(0, 3), ["2027-03-22T08:00:00.000Z", "2027-03-29T07:00:00.000Z", "2027-04-05T07:00:00.000Z"]);
  const outlook = readFixture("outlook.ics").replace(/BEGIN:VEVENT[\s\S]*END:VEVENT\r\n/, "BEGIN:VEVENT\r\nUID:b\r\nDTSTART;TZID=W. Europe Standard Time:20270104T090000\r\nRRULE:FREQ=WEEKLY;BYDAY=MO\r\nEND:VEVENT\r\n");
  assert.deepEqual(starts(outlook, spring).slice(0, 2), ["2027-03-22T08:00:00.000Z", "2027-03-29T07:00:00.000Z"]);
});

test("a VTIMEZONE rule that ends at its UNTIL keeps its last change", () => {
  const zone = ["BEGIN:VTIMEZONE", "TZID:Custom", "BEGIN:STANDARD", "DTSTART:20260405T030000", "TZOFFSETFROM:+1100", "TZOFFSETTO:+1000",
    "RRULE:FREQ=YEARLY;BYMONTH=4;BYDAY=1SU;UNTIL=20270403T160000Z", "END:STANDARD", "BEGIN:DAYLIGHT", "DTSTART:20261004T020000", "TZOFFSETFROM:+1000",
    "TZOFFSETTO:+1100", "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=1SU", "END:DAYLIGHT", "END:VTIMEZONE"].join("\r\n");
  const text = ics("UID:a\nDTSTART;TZID=Custom:20270405T090000").replace("VERSION:2.0", `VERSION:2.0\r\n${zone}`);
  assert.deepEqual(starts(text, { today: "2027-04-04", timeZone: "UTC" }), ["2027-04-04T23:00:00.000Z"], "the change at 03:00 on 4 April, 16:00 UTC the day before, still counts");
});

test("the rule's parts: INTERVAL, BYMONTHDAY from the end, BYSETPOS, YEARLY by month day, WKST", () => {
  const at = (rule: string, start = "20261201T120000Z") => starts(ics(`UID:r\nDTSTART:${start}\nRRULE:${rule}`));
  assert.deepEqual(at("FREQ=DAILY;INTERVAL=10"), ["2026-12-11T12:00:00.000Z", "2026-12-21T12:00:00.000Z", "2026-12-31T12:00:00.000Z"]);
  assert.deepEqual(at("FREQ=MONTHLY;BYMONTHDAY=-1"), ["2026-12-31T12:00:00.000Z"]);
  assert.deepEqual(at("FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1"), ["2026-12-31T12:00:00.000Z"], "the last working day");
  assert.deepEqual(at("FREQ=YEARLY;BYMONTHDAY=1", "20260101T120000Z"), ["2027-01-01T12:00:00.000Z"]);
  const firstThursdayOnTheFirst = (today: string) => starts(ics("UID:r\nDTSTART:20260101T120000Z\nRRULE:FREQ=YEARLY;BYDAY=1TH;BYMONTHDAY=1"), { today, timeZone: "UTC" });
  assert.deepEqual(firstThursdayOnTheFirst("2027-03-20"), [], "without BYMONTH the ordinal counts in the year: 1 April 2027 is a first Thursday of its month only");
  assert.deepEqual(firstThursdayOnTheFirst("2031-12-20"), ["2032-01-01T12:00:00.000Z"]);
  assert.deepEqual(at("FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,SU;WKST=SU", "20261208T120000Z").slice(0, 3), ["2026-12-08T12:00:00.000Z", "2026-12-20T12:00:00.000Z", "2026-12-22T12:00:00.000Z"]);
  assert.deepEqual(at("FREQ=DAILY;UNTIL=20261210"), ["2026-12-08T12:00:00.000Z", "2026-12-09T12:00:00.000Z", "2026-12-10T12:00:00.000Z"]);
  assert.deepEqual(at("FREQ=DAILY;COUNT=1", "20261208T120000Z"), ["2026-12-08T12:00:00.000Z"], "COUNT=1 is DTSTART alone");
  assert.deepEqual(starts(ics("UID:r\nDTSTART:20261208T120000Z\nRRULE:FREQ=DAILY;UNTIL=20261209T120000Z\nRDATE:20261215T120000Z")),
    ["2026-12-08T12:00:00.000Z", "2026-12-09T12:00:00.000Z", "2026-12-15T12:00:00.000Z"], "UNTIL bounds the rule, not an RDATE");
});

test("a rule it does not follow exactly gives its first occurrence only, never a wrong series", () => {
  assert.deepEqual(starts(ics("UID:a\nDTSTART:20261208T120000Z\nRRULE:FREQ=HOURLY")), ["2026-12-08T12:00:00.000Z"]);
  assert.deepEqual(starts(ics("UID:a\nDTSTART:20261208T120000Z\nRRULE:FREQ=YEARLY;BYWEEKNO=50")), ["2026-12-08T12:00:00.000Z"]);
});

test("an extra day (RDATE), an occurrence cancelled by its own copy, a moved one from outside the window into it, one with no master", () => {
  const { events } = read(ics(
    "UID:m\nSUMMARY:Club\nDTSTART;TZID=Europe/Amsterdam:20261209T200000\nDTEND;TZID=Europe/Amsterdam:20261209T210000\nRRULE:FREQ=WEEKLY;COUNT=2\nRDATE;TZID=Europe/Amsterdam:20261212T150000",
    "UID:m\nRECURRENCE-ID;TZID=Europe/Amsterdam:20261216T200000\nSUMMARY:Club\nSTATUS:CANCELLED\nDTSTART;TZID=Europe/Amsterdam:20261216T200000\nDTEND;TZID=Europe/Amsterdam:20261216T210000",
    "UID:old\nSUMMARY:Review\nDTSTART:20261101T090000Z\nRRULE:FREQ=MONTHLY;COUNT=1",
    "UID:old\nRECURRENCE-ID:20261101T090000Z\nSUMMARY:Review (moved)\nDTSTART:20261210T090000Z\nDURATION:PT45M",
    "UID:lonely\nRECURRENCE-ID:20261130T090000Z\nSUMMARY:Invited once\nDTSTART:20261214T090000Z",
  ));
  assert.deepEqual(events.map((e) => [e.title, e.start, e.end, e.status, e.id]), [
    ["Club", "2026-12-09T19:00:00.000Z", "2026-12-09T20:00:00.000Z", "confirmed", "m/2026-12-09T19:00:00Z"],
    ["Review (moved)", "2026-12-10T09:00:00.000Z", "2026-12-10T09:45:00.000Z", "confirmed", "old/2026-11-01T09:00:00Z"],
    ["Club", "2026-12-12T14:00:00.000Z", "2026-12-12T15:00:00.000Z", "confirmed", "m/2026-12-12T14:00:00Z"],
    ["Invited once", "2026-12-14T09:00:00.000Z", "2026-12-14T09:00:00.000Z", "confirmed", "lonely/2026-11-30T09:00:00Z"],
    ["Club", "2026-12-16T19:00:00.000Z", "2026-12-16T20:00:00.000Z", "cancelled", "m/2026-12-16T19:00:00Z"],
  ]);
});

test("what is not a calendar, and an unknown zone without its VTIMEZONE read in the person's", () => {
  for (const text of ["", "<html></html>", "BEGIN:VCARD\nEND:VCARD", "{\"events\":[]}"]) assert.throws(() => read(text), NotACalendar, JSON.stringify(text));
  assert.deepEqual(starts(ics("UID:a\nDTSTART;TZID=Somewhere Standard Time:20261208T090000")), ["2026-12-08T08:00:00.000Z"]);
  assert.deepEqual(read("BEGIN:VCALENDAR\nEND:VCALENDAR").events, []);
});
