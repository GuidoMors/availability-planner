import { test } from "node:test";
import assert from "node:assert/strict";
import { groupScheduleSlots, weekParity } from "./group-schedule.ts";

const grid = (...slots) => Array.from({ length: 7 }, (_, day) =>
  Array.from({ length: 96 }, (_, slot) => day === 0 && slots.includes(slot))
);

test("group calendar identifies overlapping reservations and affected members", () => {
  const users = [
    { id: "a", username: "Alice", grid: grid(0, 1, 2, 3) },
    { id: "b", username: "Bob", grid: grid(0, 1, 2, 3) }
  ];
  const groups = [
    { id: "selected", name: "Current", color: "#111111", participantIds: ["a", "b"], grid: grid(2, 3) },
    { id: "other", name: "Other", color: "#222222", participantIds: ["a", "outsider"], grid: grid(1, 2, 3) },
    { id: "third", name: "Third", color: "#333333", participantIds: ["b"], grid: grid(3) }
  ];
  const slots = groupScheduleSlots(users, groups, "selected");
  assert.equal(slots.length, 672);
  assert.deepEqual(slots[0], { day: 0, slot: 0, status: "green", unavailable: [], cannot: [], groupOnly: false, scheduledGroups: [] });
  assert.deepEqual(slots[1], {
    day: 0, slot: 1, status: "yellow", unavailable: ["Alice"], cannot: ["Alice"], groupOnly: false,
    scheduledGroups: [{ id: "other", name: "Other", color: "#222222", players: ["Alice"] }]
  });
  assert.equal(slots[2].status, "yellow");
  assert.deepEqual(slots[2].unavailable, ["Alice"]);
  assert.deepEqual(slots[2].scheduledGroups.map(group => group.id), ["selected", "other"]);
  assert.equal(slots[3].status, "red");
  assert.deepEqual(slots[3].unavailable, ["Alice", "Bob"]);
  assert.deepEqual(slots[3].scheduledGroups.map(group => group.players), [["Alice", "Bob"], ["Alice"], ["Bob"]]);
});

test("selected-group assignments preserve normal availability unless another booking conflicts", () => {
  const users = [{ id: "a", username: "Alice", grid: grid() }];
  const groups = [{ id: "selected", name: "Current", color: "#111111", participantIds: ["a"], grid: grid(0) }];
  const slots = groupScheduleSlots(users, groups, "selected");
  assert.equal(slots[0].status, "green");
  assert.equal(slots[0].groupOnly, true);
  assert.deepEqual(slots[0].cannot, ["Alice"], "a planned session still says who cannot come");
  assert.deepEqual(slots[1].unavailable, ["Alice"]);
});

test("alternating conflicts match future and past weeks on the same parity", () => {
  const anchor = new Date("2026-12-07T00:00:00.000Z");
  assert.equal(weekParity("2026-12-21", anchor), 0);
  assert.equal(weekParity("2026-12-14", anchor), 1);
  assert.equal(weekParity("2026-11-30", anchor), 1);
  assert.equal(weekParity("2026-11-23", anchor), 0);
});
