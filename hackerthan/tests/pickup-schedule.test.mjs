import assert from "node:assert/strict";
import test from "node:test";
import { buildUpcomingPickupSlots } from "../js/pickup-schedule.mjs";

test("generates five-minute morning and ten-minute lunch windows before eating buffers", () => {
  const now = new Date(2027, 0, 4, 9, 0);
  const slots = buildUpcomingPickupSlots({ now, days: 1 });
  const morning = slots.filter(slot => slot.breakName === "Morning break");
  const lunch = slots.filter(slot => slot.breakName === "Lunch break");

  assert.equal(morning.length, 2);
  assert.equal(morning[0].startsAt.getHours(), 11);
  assert.equal(morning[0].startsAt.getMinutes(), 30);
  assert.equal(morning[0].endsAt.getHours(), 11);
  assert.equal(morning[0].endsAt.getMinutes(), 35);
  assert.equal(morning[1].endsAt.getMinutes(), 40);
  assert.equal(lunch.length, 3);
  assert.equal(lunch[2].endsAt.getHours(), 13);
  assert.equal(lunch[2].endsAt.getMinutes(), 15);
  assert.ok(morning.every(slot => slot.endsAt.getTime() - slot.startsAt.getTime() === 5 * 60 * 1000));
  assert.ok(lunch.every(slot => slot.endsAt.getTime() - slot.startsAt.getTime() === 10 * 60 * 1000));
});

test("does not offer elapsed slots and preserves configured capacity", () => {
  const slots = buildUpcomingPickupSlots({
    now: new Date(2027, 0, 4, 11, 31),
    days: 1,
    capacity: 18
  });
  const morning = slots.filter(slot => slot.breakName === "Morning break");
  assert.equal(morning.length, 1);
  assert.equal(morning[0].startsAt.getMinutes(), 35);
  assert.equal(morning[0].capacity, 18);
  assert.ok(slots.every(slot => slot.capacity === 18));
});

test("uses per-break durations even when old settings specify one global interval", () => {
  const slots = buildUpcomingPickupSlots({
    now: new Date(2027, 0, 4, 9, 0),
    days: 1,
    settings: { pickupSlotMinutes: 5 }
  });
  assert.ok(slots.filter(slot => slot.breakName === "Morning break")
    .every(slot => slot.endsAt.getTime() - slot.startsAt.getTime() === 5 * 60 * 1000));
  assert.ok(slots.filter(slot => slot.breakName === "Lunch break")
    .every(slot => slot.endsAt.getTime() - slot.startsAt.getTime() === 10 * 60 * 1000));
});

test("rejects break settings that leave no service time before eating", () => {
  assert.throws(
    () => buildUpcomingPickupSlots({
      now: new Date(2027, 0, 4, 9, 0),
      days: 1,
      settings: { morningEatingMinutes: 15 }
    }),
    /morning break schedule is invalid/
  );
});
