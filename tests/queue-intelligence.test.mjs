import assert from "node:assert/strict";
import test from "node:test";
import { buildTodayPickupSlots } from "../js/pickup-schedule.mjs";
import {
  computeKitchenSchedule,
  computeQueueAnalytics,
  computeQueueEstimates,
  computeSlotOccupancy,
  estimateOverallRush,
  filterOrdersForAnalytics,
  recommendBestSlot,
  simulateQueueImpact
} from "../js/queue-intelligence.mjs";

// 2026-12-23 11:00 AM IST = 2026-12-23T05:30:00Z
const baseNow = new Date("2026-12-23T05:30:00Z");

test("computes preparation deadlines and priority sorting using joined slot times", () => {
  const slots = buildTodayPickupSlots({ now: baseNow });
  const morning1 = slots[0]; // 11:30 AM IST
  const morning2 = slots[1]; // 11:35 AM IST

  const orders = [
    {
      id: "00105",
      tokenSequence: 105,
      pickupSlotId: morning2.id,
      pickupSlot: morning2.label,
      prepMinutes: 8,
      items: { samosa: { name: "Samosa", quantity: 2 } },
      status: "Confirmed"
    },
    {
      id: "00104",
      tokenSequence: 104,
      pickupSlotId: morning1.id,
      pickupSlot: morning1.label,
      prepMinutes: 15,
      items: { dosa: { name: "Masala Dosa", quantity: 1 } },
      status: "Confirmed"
    },
    {
      id: "00106",
      tokenSequence: 106,
      pickupSlotId: morning1.id,
      pickupSlot: morning1.label,
      prepMinutes: 10,
      items: { idli: { name: "Idli", quantity: 1 } },
      status: "Collected" // Must be excluded
    },
    {
      id: "00107",
      tokenSequence: 107,
      pickupSlotId: morning1.id,
      pickupSlot: morning1.label,
      prepMinutes: 10,
      items: { tea: { name: "Tea", quantity: 1 } },
      status: "Cancelled" // Must be excluded
    }
  ];

  // With 0 buffer: 00104 starts 11:15 AM, 00105 starts 11:27 AM
  const result = computeKitchenSchedule({
    orders,
    slots,
    settings: { kitchenBufferMinutes: 0 },
    now: new Date("2026-12-23T05:42:00Z") // 11:12 AM IST
  });

  assert.equal(result.entries.length, 2);
  assert.equal(result.entries[0].order.id, "00104");
  assert.equal(result.entries[0].priorityKey, "start-soon"); // 3 min away
  assert.equal(result.entries[1].order.id, "00105");
  assert.equal(result.entries[1].priorityKey, "upcoming");   // 15 min away

  // Exact deadline: 11:30 - 15m = 11:15 AM IST (05:45Z)
  assert.equal(result.entries[0].recommendedStart.toISOString(), "2026-12-23T05:45:00.000Z");
  // Exact deadline: 11:35 - 8m = 11:27 AM IST (05:57Z)
  assert.equal(result.entries[1].recommendedStart.toISOString(), "2026-12-23T05:57:00.000Z");
});

test("flags At Risk when remaining time is less than prepMinutes", () => {
  const slots = buildTodayPickupSlots({ now: baseNow });
  const result = computeKitchenSchedule({
    orders: [
      { id: "00201", tokenSequence: 201, pickupSlotId: slots[0].id, prepMinutes: 15, status: "Confirmed" }
    ],
    slots,
    settings: { kitchenBufferMinutes: 0 },
    now: new Date("2026-12-23T05:50:00Z") // 11:20 AM IST -> only 10 min until 11:30
  });
  assert.equal(result.entries[0].priorityKey, "at-risk");
  assert.equal(result.summary.atRisk, 1);
});

test("classifies slot occupancy rush levels and handles invalid capacity/closed/archived", () => {
  assert.equal(computeSlotOccupancy({ capacity: 10, bookedOrders: 3 }).rushLabel, "Low");
  assert.equal(computeSlotOccupancy({ capacity: 10, bookedOrders: 4 }).rushLabel, "Moderate");
  assert.equal(computeSlotOccupancy({ capacity: 10, bookedOrders: 7 }).rushLabel, "High");
  assert.equal(computeSlotOccupancy({ capacity: 10, bookedOrders: 10 }).rushLabel, "Full");
  assert.equal(computeSlotOccupancy({ capacity: 10, bookedOrders: 12 }).rushLabel, "Full");
  assert.equal(computeSlotOccupancy({ capacity: 10, bookedOrders: 2, isAvailable: false }).rushLabel, "Closed");
  assert.equal(computeSlotOccupancy({ capacity: 10, bookedOrders: 2, archived: true }).rushLabel, "Archived");
  assert.equal(computeSlotOccupancy({ capacity: -1, bookedOrders: 0 }).occupancyPercent, 0);
});

test("recommends less crowded feasible slot within selected break with reason", () => {
  const slots = buildTodayPickupSlots({ now: baseNow });
  // Morning slot 1 = 80% full, Morning slot 2 = 10% full
  slots[0].bookedOrders = 8;
  slots[1].bookedOrders = 1;

  const rec = recommendBestSlot({
    slots,
    now: baseNow,
    prepMinutes: 10,
    breakKey: "morning",
    settings: { kitchenBufferMinutes: 0 }
  });
  assert.equal(rec.recommended.slot.id, slots[1].id);
  assert.match(rec.reason, /fewer bookings/i);
});

test("respects preparation duration and skips full/expired slots in recommendation", () => {
  const slots = buildTodayPickupSlots({ now: baseNow });
  slots[0].bookedOrders = 10; // Full
  const justBeforeMorning2 = new Date("2026-12-23T06:00:00Z"); // 11:30 AM IST
  const rec = recommendBestSlot({
    slots,
    now: justBeforeMorning2,
    prepMinutes: 15, // Needs 11:45+, so morning2 (11:35) is too soon
    settings: { kitchenBufferMinutes: 0 }
  });
  assert.equal(rec.recommended.slot.breakKey, "lunch");
});

test("separates preparation delay and pickup queue delay in live queue estimates", () => {
  const orders = [
    { status: "Order Placed", prepMinutes: 6 },
    { status: "Confirmed", prepMinutes: 8 },
    { status: "Preparing", prepMinutes: 10 },
    { status: "Ready to Collect", prepMinutes: 5 },
    { status: "Ready to Collect", prepMinutes: 5 },
    { status: "Ready to Collect", prepMinutes: 5 },
    { status: "Collected", prepMinutes: 5 }
  ];
  const est = computeQueueEstimates({
    orders,
    settings: { pickupCounters: 2, pickupServiceMinutes: 2, maxParallelOrders: 3 }
  });
  assert.equal(est.pendingCount, 1);
  assert.equal(est.confirmedCount, 1);
  assert.equal(est.preparingCount, 1);
  assert.equal(est.readyCount, 3);
  assert.equal(est.publicBoardCount, 5);
  assert.equal(est.activeCount, 6);
  // ceil(3 ready / 2 counters) * 2 min = 4 min physical pickup wait
  assert.equal(est.estimatedPickupDelay, 4);
  assert.ok(est.estimatedPrepDelay > 0);
  assert.equal(est.estimatedWaitingTime, est.estimatedPrepDelay + est.estimatedPickupDelay);
});

test("calculates overall rush accurately across today's open slots", () => {
  const slots = buildTodayPickupSlots({ now: baseNow });
  slots.forEach(s => { s.bookedOrders = 5; }); // 50% across all 5
  const rush = estimateOverallRush(slots, baseNow);
  assert.equal(rush.label, "Moderate");
  assert.equal(rush.percent, 50);
  assert.equal(rush.remaining, 25);
});

test("handles valid and missing lifecycle timestamps in analytics without fabricating data", () => {
  const slots = buildTodayPickupSlots({ now: baseNow });
  const orders = [
    {
      id: "00001",
      status: "Collected",
      pickupSlotId: slots[0].id,
      pickupSlot: slots[0].label,
      pickupStartAt: new Date("2026-12-23T06:00:00Z"), // 11:30
      preparationStartedAt: new Date("2026-12-23T05:45:00Z"), // 11:15
      readyAt: new Date("2026-12-23T05:57:00Z"), // 11:27 (12m prep, on time!)
      collectedAt: new Date("2026-12-23T06:02:00Z"), // 11:32 (5m ready->collected)
      arrivalAt: new Date("2026-12-23T06:00:00Z"), // 11:30 (2m measured wait)
      createdAt: baseNow
    },
    {
      id: "00002",
      status: "Collected",
      pickupSlotId: slots[1].id,
      pickupSlot: slots[1].label,
      createdAt: baseNow // Missing lifecycle timestamps!
    }
  ];

  const analytics = computeQueueAnalytics({ orders, slots });
  assert.equal(analytics.totalOrders, 2);
  assert.equal(analytics.completedCount, 2);
  assert.equal(analytics.avgPrepMinutes, 12);
  assert.equal(analytics.prepSampleCount, 1);
  assert.equal(analytics.onTimePrepRate, 100);
  assert.equal(analytics.avgReadyToCollectMinutes, 5);
  assert.equal(analytics.avgMeasuredWaitMinutes, 2);

  // When no timestamps exist, metrics must return null (not fabricated 0)
  const emptyMetrics = computeQueueAnalytics({ orders: [orders[1]], slots });
  assert.equal(emptyMetrics.avgPrepMinutes, null);
  assert.equal(emptyMetrics.onTimePrepRate, null);
  assert.equal(emptyMetrics.avgMeasuredWaitMinutes, null);
});

test("filters analytics orders by date range and break", () => {
  const orders = [
    { id: "1", createdAt: baseNow, breakName: "Morning Break", status: "Collected" },
    { id: "2", createdAt: new Date("2026-12-20T05:30:00Z"), breakName: "Lunch Break", status: "Collected" },
    { id: "3", createdAt: new Date("2026-11-01T05:30:00Z"), breakName: "Lunch Break", status: "Collected" }
  ];
  assert.equal(filterOrdersForAnalytics(orders, { range: "today", now: baseNow }).length, 1);
  assert.equal(filterOrdersForAnalytics(orders, { range: "7d", now: baseNow }).length, 2);
  assert.equal(filterOrdersForAnalytics(orders, { range: "30d", breakFilter: "lunch", now: baseNow }).length, 1);
});

test("simulates queue impact using assumed values accurately", () => {
  const sim = simulateQueueImpact({
    students: 100,
    traditionalWaitMinutes: 8,
    smartWaitMinutes: 2
  });
  assert.equal(sim.timeSavedPerStudent, 6);
  assert.equal(sim.reductionPercent, 75);
  assert.equal(sim.totalStudentHoursSaved, 10);
});
