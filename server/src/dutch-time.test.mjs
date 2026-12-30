import { test } from "node:test";
import assert from "node:assert/strict";
import { dutchMoment, dutchWeekStart, sessionsOf } from "./dutch-time.ts";

const iso = at => new Date(at).toISOString();
const grid = (...ranges) => { const g = Array.from({ length: 7 }, () => Array(96).fill(false)); for (const [day, from, to] of ranges) g[day].fill(true, from * 4, to * 4); return g; };

test("clock times are Dutch, in winter and in summer", () => {
  assert.equal(iso(dutchMoment("2027-01-08", 20 * 60)), "2027-01-08T19:00:00.000Z");
  assert.equal(iso(dutchMoment("2027-07-02", 20 * 60)), "2027-07-02T18:00:00.000Z");
  assert.equal(iso(dutchMoment("2027-01-08", 24 * 60)), "2027-01-08T23:00:00.000Z");
  // the night the clock goes forward and the night it goes back
  assert.equal(iso(dutchMoment("2027-03-28", 60)), "2027-03-28T00:00:00.000Z");
  assert.equal(iso(dutchMoment("2027-03-28", 4 * 60)), "2027-03-28T02:00:00.000Z");
  assert.equal(iso(dutchMoment("2027-10-31", 60)), "2027-10-30T23:00:00.000Z");
  assert.equal(iso(dutchMoment("2027-10-31", 4 * 60)), "2027-10-31T03:00:00.000Z");
});
test("a new week starts at midnight in the Netherlands", () => {
  assert.equal(dutchWeekStart(Date.parse("2027-01-03T22:59:00Z")), "2026-12-28");
  assert.equal(dutchWeekStart(Date.parse("2027-01-03T23:01:00Z")), "2027-01-04");
});
test("a session past midnight is one session, also from Sunday into Monday", () => {
  const weeks = [{ weekStart: "2027-01-04", grid: grid([4, 20, 24], [5, 0, 1], [6, 22, 24]) }, { weekStart: "2027-01-11", grid: grid([0, 0, 2]) }];
  assert.deepEqual(sessionsOf(weeks).map(s => [iso(s.start), iso(s.end)]), [["2027-01-08T19:00:00.000Z", "2027-01-09T00:00:00.000Z"], ["2027-01-10T21:00:00.000Z", "2027-01-11T01:00:00.000Z"]]);
});
