import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTodayPickupSlots,
  filterTodayFixedSlots,
  formatBreakWindowLabel,
  formatIstTime,
  formatMinuteHHMM,
  getDefaultSlotSpec,
  getIstDateKey,
  getSlotAdminStatus,
  getSlotStudentStatus,
  hour12ToMinute,
  isEatingTime,
  minuteTo12HourParts,
  normalizeSlotTimeOverride,
  parseTimeHHMM,
  summarizeDailySlots
} from "../js/pickup-schedule.mjs";

// 2026-12-23 09:00 AM IST = 2026-12-23T03:30:00Z
const morningIst = new Date("2026-12-23T03:30:00Z");

test("generates exactly 5 fixed daily pickup slots in Asia/Kolkata with eating buffers excluded", () => {
  const slots = buildTodayPickupSlots({ now: morningIst });
  assert.equal(slots.length, 5);

  const morning = slots.filter(slot => slot.breakKey === "morning");
  const lunch = slots.filter(slot => slot.breakKey === "lunch");
  assert.equal(morning.length, 2);
  assert.equal(lunch.length, 3);

  assert.equal(formatIstTime(morning[0].startsAt), "11:30 AM");
  assert.equal(formatIstTime(morning[0].endsAt), "11:35 AM");
  assert.equal(formatIstTime(morning[1].startsAt), "11:35 AM");
  assert.equal(formatIstTime(morning[1].endsAt), "11:40 AM");

  assert.equal(formatIstTime(lunch[0].startsAt), "12:45 PM");
  assert.equal(formatIstTime(lunch[0].endsAt), "12:55 PM");
  assert.equal(formatIstTime(lunch[1].startsAt), "12:55 PM");
  assert.equal(formatIstTime(lunch[1].endsAt), "1:05 PM");
  assert.equal(formatIstTime(lunch[2].startsAt), "1:05 PM");
  assert.equal(formatIstTime(lunch[2].endsAt), "1:15 PM");

  // Deterministic date-based IDs
  assert.equal(morning[0].id, "slot-20261223-morning-0690");
  assert.equal(lunch[2].id, "slot-20261223-lunch-0785");
  assert.ok(slots.every(slot => slot.capacity === 10 && slot.bookedOrders === 0));
  assert.ok(slots.every(slot => !/Tue|Wed|Thu|Fri|Sat|Sun|Mon/i.test(slot.label)));
});

test("preserves per-slot capacities and default capacity across date rollover", () => {
  const nextDayIst = new Date("2026-12-24T03:30:00Z");
  const slots = buildTodayPickupSlots({
    now: nextDayIst,
    defaultCapacity: 12,
    slotCapacities: {
      "morning-0690": 18,
      "lunch-0765": 25
    }
  });
  assert.equal(getIstDateKey(nextDayIst), "20261224");
  assert.equal(slots[0].id, "slot-20261224-morning-0690");
  assert.equal(slots[0].capacity, 18);
  assert.equal(slots[1].capacity, 12);
  assert.equal(slots[2].capacity, 25);
  assert.ok(slots.every(slot => slot.bookedOrders === 0));
});

test("correctly detects morning and lunch eating buffers in IST", () => {
  assert.equal(isEatingTime(new Date("2026-12-23T06:10:00Z")), true);  // 11:40 AM IST
  assert.equal(isEatingTime(new Date("2026-12-23T06:14:00Z")), true);  // 11:44 AM IST
  assert.equal(isEatingTime(new Date("2026-12-23T06:15:00Z")), false); // 11:45 AM IST
  assert.equal(isEatingTime(new Date("2026-12-23T07:45:00Z")), true);  // 1:15 PM IST
  assert.equal(isEatingTime(new Date("2026-12-23T07:59:00Z")), true);  // 1:29 PM IST
  assert.equal(isEatingTime(new Date("2026-12-23T08:00:00Z")), false); // 1:30 PM IST
});

test("filters out old, future-date, archived, and duplicate demo slots", () => {
  const todaySlots = buildTodayPickupSlots({ now: morningIst });
  const yesterdaySlots = buildTodayPickupSlots({ now: new Date("2026-12-22T03:30:00Z") });
  const tomorrowSlots = buildTodayPickupSlots({ now: new Date("2026-12-24T03:30:00Z") });
  const demoSlot = {
    id: "break-20261223-morning-0690",
    breakName: "Demo next break",
    startsAt: todaySlots[0].startsAt,
    endsAt: todaySlots[0].endsAt,
    capacity: 10,
    bookedOrders: 0,
    isAvailable: true
  };

  const filtered = filterTodayFixedSlots(
    [...yesterdaySlots, ...todaySlots, ...tomorrowSlots, demoSlot],
    morningIst
  );
  assert.equal(filtered.length, 5);
  assert.ok(filtered.every(slot => slot.dateKey === "20261223"));
});

test("computes admin/student statuses and summary stats accurately", () => {
  const slots = buildTodayPickupSlots({ now: morningIst });
  slots[0].bookedOrders = 10; // Full
  slots[1].bookedOrders = 7;  // Almost full (70%)
  slots[2].isAvailable = false; // Closed
  // slots[3] & slots[4] Available

  assert.equal(getSlotAdminStatus(slots[0], morningIst).key, "full");
  assert.equal(getSlotAdminStatus(slots[1], morningIst).key, "almost-full");
  assert.equal(getSlotAdminStatus(slots[2], morningIst).key, "closed");
  assert.equal(getSlotAdminStatus(slots[3], morningIst).key, "available");

  // Too soon for 150-minute prep at 9:00 AM -> 11:30 AM slot needs prep
  const justBeforeLunch = new Date("2026-12-23T07:10:00Z"); // 12:40 PM IST
  assert.equal(
    getSlotStudentStatus(slots[3], { now: justBeforeLunch, prepMinutes: 20 }).key,
    "too-soon"
  );
  assert.equal(
    getSlotStudentStatus(slots[4], { now: justBeforeLunch, prepMinutes: 20 }).selectable,
    true
  );

  const summary = summarizeDailySlots(slots, morningIst);
  assert.deepEqual(summary, {
    totalSlots: 5,
    totalCapacity: 50,
    totalBooked: 17,
    totalRemaining: 33,
    fullSlots: 1,
    availableSlots: 3
  });
});

test("marks slots expired after their end time in IST", () => {
  const slots = buildTodayPickupSlots({ now: morningIst });
  const afterMorning = new Date("2026-12-23T06:06:00Z"); // 11:36 AM IST
  assert.equal(getSlotAdminStatus(slots[0], afterMorning).key, "expired");
  assert.equal(getSlotStudentStatus(slots[0], { now: afterMorning, prepMinutes: 1 }).key, "expired");
  assert.equal(getSlotStudentStatus(slots[1], { now: afterMorning, prepMinutes: 1 }).key, "expired"); // already started
});

test("supports parsing, formatting, and normalizing custom slot times", () => {
  assert.equal(parseTimeHHMM("11:30"), 690);
  assert.equal(parseTimeHHMM("00:05"), 5);
  assert.equal(parseTimeHHMM("23:59"), 1439);
  assert.equal(parseTimeHHMM("24:00"), null);
  assert.equal(parseTimeHHMM("12:60"), null);
  assert.equal(parseTimeHHMM("bad"), null);

  assert.equal(formatMinuteHHMM(690), "11:30");
  assert.equal(formatMinuteHHMM(5), "00:05");

  assert.deepEqual(normalizeSlotTimeOverride({ startTime: "10:15", endTime: "10:30" }), {
    startMinute: 615,
    endMinute: 630,
    startTime: "10:15",
    endTime: "10:30"
  });
  assert.deepEqual(normalizeSlotTimeOverride({ startMinute: 615, endMinute: 630 }), {
    startMinute: 615,
    endMinute: 630,
    startTime: "10:15",
    endTime: "10:30"
  });
  assert.equal(normalizeSlotTimeOverride({ startMinute: null, endMinute: 600 }), null);
  assert.equal(normalizeSlotTimeOverride({ startMinute: "", endMinute: 600 }), null);
  assert.equal(normalizeSlotTimeOverride({ startTime: "10:30", endTime: "10:15" }), null);
  assert.equal(normalizeSlotTimeOverride({ startTime: "10:30", endTime: "10:30" }), null);
  assert.equal(normalizeSlotTimeOverride(null), null);

  const spec = getDefaultSlotSpec("morning-0690");
  assert.equal(spec?.startMinute, 690);
  assert.equal(spec?.endMinute, 695);
  assert.equal(getDefaultSlotSpec("missing"), null);
});

test("converts between minutes-of-day and 12-hour AM/PM parts accurately", () => {
  assert.deepEqual(minuteTo12HourParts(0), { hour: 12, minute: 0, period: "AM" });
  assert.deepEqual(minuteTo12HourParts(690), { hour: 11, minute: 30, period: "AM" });
  assert.deepEqual(minuteTo12HourParts(720), { hour: 12, minute: 0, period: "PM" });
  assert.deepEqual(minuteTo12HourParts(765), { hour: 12, minute: 45, period: "PM" });
  assert.deepEqual(minuteTo12HourParts(785), { hour: 1, minute: 5, period: "PM" });
  assert.deepEqual(minuteTo12HourParts(1439), { hour: 11, minute: 59, period: "PM" });

  assert.equal(hour12ToMinute(12, 0, "AM"), 0);
  assert.equal(hour12ToMinute(11, 30, "AM"), 690);
  assert.equal(hour12ToMinute(12, 0, "PM"), 720);
  assert.equal(hour12ToMinute(12, 45, "PM"), 765);
  assert.equal(hour12ToMinute(1, 5, "PM"), 785);
  assert.equal(hour12ToMinute(11, 59, "PM"), 1439);

  assert.equal(hour12ToMinute(0, 10, "AM"), null);
  assert.equal(hour12ToMinute(13, 0, "PM"), null);
  assert.equal(hour12ToMinute(10, 60, "AM"), null);
  assert.equal(hour12ToMinute(10, 30, "XX"), null);
});

test("applies custom slotTimes overrides across date rollover and ignores invalid overrides", () => {
  const nextDayIst = new Date("2026-12-24T03:30:00Z");
  const slots = buildTodayPickupSlots({
    now: nextDayIst,
    slotTimes: {
      "morning-0690": { startTime: "10:45", endTime: "11:00" },
      "lunch-0765": { startTime: "14:00", endTime: "13:30" } // invalid: end before start
    }
  });

  assert.equal(slots[0].id, "slot-20261224-morning-0690");
  assert.equal(formatIstTime(slots[0].startsAt), "10:45 AM");
  assert.equal(formatIstTime(slots[0].endsAt), "11:00 AM");
  assert.equal(slots[0].label, "10:45 AM – 11:00 AM");

  // Invalid override falls back to default schedule
  assert.equal(formatIstTime(slots[2].startsAt), "12:45 PM");
  assert.equal(formatIstTime(slots[2].endsAt), "12:55 PM");

  // Break window label reflects edited slots dynamically
  const morningSlots = slots.filter(slot => slot.breakKey === "morning");
  assert.equal(formatBreakWindowLabel(morningSlots), "10:45 AM – 11:40 AM");
  assert.equal(formatBreakWindowLabel([], "Fallback"), "Fallback");

  // Edited slots remain visible through filterTodayFixedSlots
  assert.equal(filterTodayFixedSlots(slots, nextDayIst).length, 5);
});
