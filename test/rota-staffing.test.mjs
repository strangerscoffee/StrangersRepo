import assert from "node:assert/strict";
import test from "node:test";
import { coverBands, dailyRest, REST_MINS, shiftEndTimestamp, shortCoverBands } from "../public/rota/staffing.js";

test("London rest before the clock change on each transition Sunday uses the old offset", () => {
  assert.equal(dailyRest("13:45", "2027-03-28", "00:45"), REST_MINS);
  assert.equal(dailyRest("14:00", "2027-10-31", "00:30"), 630);
});

test("London rest across the transition hour uses the offsets at the actual shift boundaries", () => {
  assert.equal(dailyRest("15:00", "2027-03-28", "03:00"), REST_MINS);
  assert.equal(dailyRest("16:00", "2027-10-31", "02:00"), REST_MINS);
  assert.equal(dailyRest("14:30", "2027-10-31", "01:30"), REST_MINS);
  assert.equal(dailyRest("01:30", "2027-11-01", "01:00"), 1410);
});

test("pickup finish uses London time and the later fall-back instant", () => {
  const end = (day, time) => new Date(shiftEndTimestamp({ day, end: time }) * 1000).toISOString();
  assert.equal(end("2027-01-15", "11:00"), "2027-01-15T11:00:00.000Z");
  assert.equal(end("2027-07-15", "11:00"), "2027-07-15T10:00:00.000Z");
  assert.equal(end("2027-10-31", "01:30"), "2027-10-31T01:30:00.000Z");
});

test("simultaneous cover uses unique people, exact leave boundaries and genuine worked bounds", () => {
  const day = "2027-01-11";
  const shift = (userId, start, end, extra) => ({ day, userId, start, end, ...extra });
  const off = (userId, fromTime, toTime, extra) => ({ userId, from: day, to: day, fromTime, toTime, status: "approved", ...extra });
  const full = (person, extra) => shift(person, "08:00", "16:00", extra);
  const shifts = [
    shift("alex", "08:00", "12:00", { breakMins: 30 }),
    shift("alex", "08:00", "09:00"),
    shift("beth", "12:00", "16:00"),
    full(null),
    full("holiday"),
    full("sick", { actualStart: "08:00", actualEnd: "09:25" }),
    full("no-show", { actualStart: "08:00", actualEnd: "08:00" }),
  ];
  const timeOff = [off("holiday"), off("sick", null, null, { kind: "sick" }), off("beth", "12:00", "13:15"),
    off("beth", "15:00", "16:00", { status: "requested" })];
  const bands = coverBands(shifts, "08:00", "16:00", { timeOff });
  assert.deepEqual(bands.map(({ from, until, people }) => [from, until, people]), [
    ["08:00", "09:25", 2], ["09:25", "12:00", 1], ["12:00", "13:15", 0], ["13:15", "16:00", 1],
  ]);
  assert.deepEqual(shortCoverBands(bands, 2), [{ from: "09:25", until: "16:00", people: 0 }]);
  assert.deepEqual(coverBands(shifts.slice(0, 3), "08:00", "16:00"), [
    { from: "08:00", until: "16:00", people: 1, alreadyHere: false },
  ]);
});
