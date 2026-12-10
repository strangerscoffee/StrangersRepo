import assert from "node:assert/strict";
import test from "node:test";
import { dailyRest, REST_MINS } from "../public/rota/staffing.js";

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
