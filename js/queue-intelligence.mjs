import {
  ACTIVE_ORDER_STATUSES,
  filterTodayFixedSlots,
  formatIstTime,
  formatSlotTimeRange,
  getIstDateKey,
  getSlotStudentStatus,
  slotBreakKey,
  toDate
} from "./pickup-schedule.mjs";

export const DEFAULT_QUEUE_CONFIG = Object.freeze({
  kitchenBufferMinutes: 2,
  kitchenWorkloadPerOrderMinutes: 1,
  pickupCounters: 2,
  pickupServiceMinutes: 1,
  maxParallelOrders: 3
});

export function normalizeQueueConfig(raw = {}) {
  const safeInt = (val, fallback, min, max) => {
    const num = Number(val);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.round(num)));
  };
  return {
    kitchenBufferMinutes: safeInt(raw.kitchenBufferMinutes, DEFAULT_QUEUE_CONFIG.kitchenBufferMinutes, 0, 30),
    kitchenWorkloadPerOrderMinutes: safeInt(raw.kitchenWorkloadPerOrderMinutes, DEFAULT_QUEUE_CONFIG.kitchenWorkloadPerOrderMinutes, 0, 15),
    pickupCounters: safeInt(raw.pickupCounters, DEFAULT_QUEUE_CONFIG.pickupCounters, 1, 10),
    pickupServiceMinutes: safeInt(raw.pickupServiceMinutes, DEFAULT_QUEUE_CONFIG.pickupServiceMinutes, 1, 15),
    maxParallelOrders: safeInt(raw.maxParallelOrders, DEFAULT_QUEUE_CONFIG.maxParallelOrders, 1, 20)
  };
}

/* ==========================================================================
 * 1. SMART KITCHEN PREPARATION SCHEDULER
 *    Latest prep start = pickupStart - (prepMinutes + bufferMinutes)
 *    Note: Assumes prepMinutes is the longest single-dish estimate in the order;
 *    staff can configure buffer/workload settings. Does not assume unlimited
 *    parallel cooking capacity or guarantee readiness.
 * ========================================================================== */

export function formatCountdown(targetMs, nowMs = Date.now()) {
  if (!Number.isFinite(targetMs)) return "—";
  const diffSec = Math.round((targetMs - nowMs) / 1000);
  const abs = Math.abs(diffSec);
  const mins = Math.floor(abs / 60);
  const secs = abs % 60;
  const text = mins >= 60
    ? `${Math.floor(mins / 60)}h ${mins % 60}m`
    : mins > 0
      ? `${mins}m ${String(secs).padStart(2, "0")}s`
      : `${secs}s`;
  if (diffSec > 0) return `in ${text}`;
  if (diffSec === 0) return "now";
  return `${text} overdue`;
}

export function resolveOrderPickupTimes(order, slotsById) {
  const joinedSlot = order?.pickupSlotId ? slotsById.get(order.pickupSlotId) : null;
  const start = toDate(joinedSlot?.startsAt) || toDate(order?.pickupStartAt);
  const end = toDate(joinedSlot?.endsAt) || toDate(order?.pickupEndAt);
  return {
    slot: joinedSlot || null,
    pickupStart: start,
    pickupEnd: end
  };
}

export function computeKitchenSchedule({
  orders = [],
  slots = [],
  settings = {},
  now = new Date()
} = {}) {
  const config = normalizeQueueConfig(settings);
  const nowDate = toDate(now) || new Date();
  const nowMs = nowDate.getTime();
  const slotsById = new Map(slots.map(slot => [slot.id, slot]));
  const excludedStatuses = new Set(["Cancelled", "Rejected", "Collected"]);

  const eligible = [];
  for (const order of orders) {
    if (!order || excludedStatuses.has(order.status)) continue;
    const { slot, pickupStart, pickupEnd } = resolveOrderPickupTimes(order, slotsById);
    const prepMinutes = Math.max(1, Number(order.prepMinutes) || 10);
    const effectivePrepMinutes = prepMinutes + config.kitchenBufferMinutes;
    const pickupStartMs = pickupStart ? pickupStart.getTime() : NaN;
    const prepStartMs = Number.isFinite(pickupStartMs)
      ? pickupStartMs - effectivePrepMinutes * 60 * 1000
      : NaN;

    let priorityKey = "upcoming";
    let priorityLabel = "Upcoming";
    let priorityTone = "green";
    let sortRank = 4;

    if (order.status === "Ready to Collect") {
      priorityKey = "ready";
      priorityLabel = "Ready";
      priorityTone = "green";
      sortRank = 5;
    } else if (order.status === "Preparing") {
      const remainingMs = Number.isFinite(pickupStartMs) ? pickupStartMs - nowMs : Infinity;
      if (remainingMs < 0) {
        priorityKey = "at-risk";
        priorityLabel = "At Risk";
        priorityTone = "red";
        sortRank = 0;
      } else {
        priorityKey = "preparing";
        priorityLabel = "Preparing";
        priorityTone = "blue";
        sortRank = 3;
      }
    } else if (Number.isFinite(pickupStartMs) && Number.isFinite(prepStartMs)) {
      const timeUntilPickupMs = pickupStartMs - nowMs;
      const timeUntilStartMs = prepStartMs - nowMs;
      if (timeUntilPickupMs < prepMinutes * 60 * 1000) {
        priorityKey = "at-risk";
        priorityLabel = "At Risk";
        priorityTone = "red";
        sortRank = 0;
      } else if (timeUntilStartMs <= 0) {
        priorityKey = "start-now";
        priorityLabel = "Start Now";
        priorityTone = "red";
        sortRank = 1;
      } else if (timeUntilStartMs <= 5 * 60 * 1000) {
        priorityKey = "start-soon";
        priorityLabel = "Start Soon";
        priorityTone = "orange";
        sortRank = 2;
      } else {
        priorityKey = "upcoming";
        priorityLabel = "Upcoming";
        priorityTone = "green";
        sortRank = 4;
      }
    }

    const countdownTargetMs = order.status === "Preparing" || priorityKey === "at-risk"
      ? pickupStartMs
      : prepStartMs;

    eligible.push({
      order,
      slot,
      pickupStart,
      pickupEnd,
      pickupLabel: slot ? formatSlotTimeRange(slot) : (pickupStart ? formatIstTime(pickupStart) : (order.pickupSlot || "—")),
      prepMinutes,
      effectivePrepMinutes,
      recommendedStart: Number.isFinite(prepStartMs) ? new Date(prepStartMs) : null,
      prepStartMs,
      pickupStartMs,
      countdownMs: Number.isFinite(countdownTargetMs) ? countdownTargetMs : NaN,
      countdownText: order.status === "Ready to Collect" ? "Ready" : formatCountdown(countdownTargetMs, nowMs),
      priorityKey,
      priorityLabel,
      priorityTone,
      sortRank
    });
  }

  eligible.sort((a, b) => {
    const aReady = a.priorityKey === "ready" ? 1 : 0;
    const bReady = b.priorityKey === "ready" ? 1 : 0;
    if (aReady !== bReady) return aReady - bReady;

    const aStart = Number.isFinite(a.prepStartMs) ? a.prepStartMs : Infinity;
    const bStart = Number.isFinite(b.prepStartMs) ? b.prepStartMs : Infinity;
    if (aStart !== bStart) return aStart - bStart;

    const aPickup = Number.isFinite(a.pickupStartMs) ? a.pickupStartMs : Infinity;
    const bPickup = Number.isFinite(b.pickupStartMs) ? b.pickupStartMs : Infinity;
    if (aPickup !== bPickup) return aPickup - bPickup;

    return (Number(a.order.tokenSequence) || 0) - (Number(b.order.tokenSequence) || 0);
  });

  const summary = {
    awaitingPrep: eligible.filter(e => ["Order Placed", "Confirmed"].includes(e.order.status)).length,
    startNow: eligible.filter(e => e.priorityKey === "start-now" || e.priorityKey === "start-soon").length,
    upcoming: eligible.filter(e => e.priorityKey === "upcoming").length,
    atRisk: eligible.filter(e => e.priorityKey === "at-risk").length,
    preparing: eligible.filter(e => e.order.status === "Preparing").length,
    ready: eligible.filter(e => e.order.status === "Ready to Collect").length
  };

  return { entries: eligible, summary, config };
}

/* ==========================================================================
 * 2. LIVE CROWD, OCCUPANCY & SMART SLOT RECOMMENDATION
 *    Values represent expected pickup demand from reservations, not physical
 *    crowd sensors.
 * ========================================================================== */

export function computeSlotOccupancy(slot) {
  const rawCap = Number(slot?.capacity);
  const capacity = Number.isFinite(rawCap) && rawCap > 0 ? Math.floor(rawCap) : 0;
  const rawBooked = Number(slot?.bookedOrders);
  const booked = Number.isFinite(rawBooked) && rawBooked >= 0 ? Math.floor(rawBooked) : 0;
  const remaining = Math.max(0, capacity - booked);
  const occupancyPercent = capacity > 0 ? Math.round((booked / capacity) * 100) : (booked > 0 ? 100 : 0);

  if (slot?.archived === true) {
    return { capacity, booked, remaining, occupancyPercent, rushKey: "archived", rushLabel: "Archived", tone: "grey" };
  }
  if (slot?.isAvailable === false) {
    return { capacity, booked, remaining, occupancyPercent, rushKey: "closed", rushLabel: "Closed", tone: "grey" };
  }
  if (capacity > 0 && occupancyPercent >= 100) {
    return { capacity, booked, remaining: 0, occupancyPercent, rushKey: "full", rushLabel: "Full", tone: "red" };
  }
  if (occupancyPercent >= 70) {
    return { capacity, booked, remaining, occupancyPercent, rushKey: "high", rushLabel: "High", tone: "orange" };
  }
  if (occupancyPercent >= 40) {
    return { capacity, booked, remaining, occupancyPercent, rushKey: "moderate", rushLabel: "Moderate", tone: "orange" };
  }
  return { capacity, booked, remaining, occupancyPercent, rushKey: "low", rushLabel: "Low", tone: "green" };
}

export function recommendBestSlot({
  slots = [],
  now = new Date(),
  prepMinutes = 1,
  breakKey = null,
  activeOrdersCount = 0,
  settings = {}
} = {}) {
  const config = normalizeQueueConfig(settings);
  const workloadDelayMinutes = Math.max(
    0,
    Math.ceil(Math.max(0, activeOrdersCount - config.maxParallelOrders + 1) * config.kitchenWorkloadPerOrderMinutes)
  );
  const effectivePrepMinutes = Math.max(1, Number(prepMinutes) || 1) + config.kitchenBufferMinutes + workloadDelayMinutes;

  const today = filterTodayFixedSlots(slots, now);
  const evaluated = today.map(slot => {
    const occupancy = computeSlotOccupancy(slot);
    const status = getSlotStudentStatus(slot, { now, prepMinutes: effectivePrepMinutes });
    const rawStatus = getSlotStudentStatus(slot, { now, prepMinutes });
    return {
      slot,
      breakKey: slotBreakKey(slot),
      occupancy,
      status: rawStatus,
      workloadFeasible: status.selectable
    };
  });

  const pool = breakKey
    ? evaluated.filter(e => e.breakKey === breakKey && e.status.selectable)
    : evaluated.filter(e => e.status.selectable);

  if (!pool.length) {
    return { recommended: null, reason: "", evaluated, effectivePrepMinutes };
  }

  // Prefer slots that also pass workload delay; within candidates prefer lower
  // occupancy if the time difference isn't huge, otherwise earliest feasible.
  const preferredPool = pool.some(e => e.workloadFeasible) ? pool.filter(e => e.workloadFeasible) : pool;
  const sorted = [...preferredPool].sort((a, b) => {
    const aOcc = a.occupancy.occupancyPercent;
    const bOcc = b.occupancy.occupancyPercent;
    // If one slot is significantly less crowded (>= 25% lower occupancy) and in the same break, prefer it.
    if (a.breakKey === b.breakKey && Math.abs(aOcc - bOcc) >= 25) {
      return aOcc - bOcc;
    }
    const aStart = toDate(a.slot.startsAt)?.getTime() || 0;
    const bStart = toDate(b.slot.startsAt)?.getTime() || 0;
    if (aStart !== bStart) return aStart - bStart;
    return aOcc - bOcc;
  });

  const best = sorted[0];
  const earliestSameBreak = [...pool].sort((a, b) =>
    (toDate(a.slot.startsAt)?.getTime() || 0) - (toDate(b.slot.startsAt)?.getTime() || 0)
  )[0];

  let reason = "Earliest available slot that fits your order preparation time.";
  if (earliestSameBreak && best.slot.id !== earliestSameBreak.slot.id && best.occupancy.occupancyPercent < earliestSameBreak.occupancy.occupancyPercent) {
    reason = "Recommended because this slot has fewer bookings and enough time to prepare your order.";
  } else if (best.occupancy.occupancyPercent < 40) {
    reason = "Recommended — low expected rush with enough time to prepare your order.";
  }

  return {
    recommended: best,
    reason,
    evaluated,
    effectivePrepMinutes
  };
}

export function computeQueueEstimates({
  orders = [],
  settings = {}
} = {}) {
  const config = normalizeQueueConfig(settings);
  const activeOrders = orders.filter(order => ACTIVE_ORDER_STATUSES.includes(order.status));
  const pendingOrders = activeOrders.filter(order => order.status === "Order Placed");
  const confirmedOrders = activeOrders.filter(order => order.status === "Confirmed");
  const preparingOrders = activeOrders.filter(order => order.status === "Preparing");
  const readyOrders = activeOrders.filter(order => order.status === "Ready to Collect");

  // Physical pickup queue delay (excludes future pre-orders not yet Ready).
  const estimatedPickupDelay = readyOrders.length > 0
    ? Math.ceil(readyOrders.length / config.pickupCounters) * config.pickupServiceMinutes
    : 0;

  // Preparation delay estimate (uses active kitchen workload ÷ parallel capacity).
  const inKitchenCount = pendingOrders.length + confirmedOrders.length + preparingOrders.length;
  const avgPrepBase = inKitchenCount > 0
    ? Math.round(
        [...pendingOrders, ...confirmedOrders, ...preparingOrders]
          .reduce((sum, o) => sum + (Number(o.prepMinutes) || 8), 0) / inKitchenCount
      )
    : 0;
  const estimatedPrepDelay = inKitchenCount > 0
    ? Math.max(
        config.kitchenServiceFallback || 2,
        Math.ceil(inKitchenCount / config.maxParallelOrders) * Math.max(2, Math.round(avgPrepBase * 0.5))
      )
    : 0;

  return {
    pendingCount: pendingOrders.length,
    confirmedCount: confirmedOrders.length,
    preparingCount: preparingOrders.length,
    readyCount: readyOrders.length,
    activeCount: activeOrders.length,
    publicBoardCount: confirmedOrders.length + preparingOrders.length + readyOrders.length,
    estimatedPrepDelay,
    estimatedPickupDelay,
    estimatedWaitingTime: estimatedPrepDelay + estimatedPickupDelay,
    pickupCounters: config.pickupCounters,
    pickupServiceMinutes: config.pickupServiceMinutes
  };
}

export function estimateOverallRush(slots = [], now = new Date()) {
  const today = filterTodayFixedSlots(slots, now).filter(s => s.isAvailable !== false && s.archived !== true);
  if (!today.length) return { label: "Closed", tone: "grey", percent: 0, remaining: 0, capacity: 0, booked: 0 };
  const totalCap = today.reduce((sum, s) => sum + Math.max(0, Number(s.capacity) || 0), 0);
  const totalBooked = today.reduce((sum, s) => sum + Math.max(0, Number(s.bookedOrders) || 0), 0);
  const remaining = Math.max(0, totalCap - totalBooked);
  const percent = totalCap > 0 ? Math.round((totalBooked / totalCap) * 100) : 0;
  if (percent >= 100) return { label: "Full", tone: "red", percent, remaining, capacity: totalCap, booked: totalBooked };
  if (percent >= 70) return { label: "High", tone: "orange", percent, remaining, capacity: totalCap, booked: totalBooked };
  if (percent >= 40) return { label: "Moderate", tone: "orange", percent, remaining, capacity: totalCap, booked: totalBooked };
  return { label: "Low", tone: "green", percent, remaining, capacity: totalCap, booked: totalBooked };
}

/* ==========================================================================
 * 3. QUEUE IMPACT ANALYTICS & SIMULATOR
 *    Never fabricates missing historical timestamps.
 * ========================================================================== */

export function filterOrdersForAnalytics(orders = [], { range = "today", breakFilter = "all", now = new Date() } = {}) {
  const nowDate = toDate(now) || new Date();
  const todayKey = getIstDateKey(nowDate);
  const cutoffMs = range === "7d"
    ? nowDate.getTime() - 7 * 24 * 60 * 60 * 1000
    : range === "30d"
      ? nowDate.getTime() - 30 * 24 * 60 * 60 * 1000
      : 0;

  return orders.filter(order => {
    const created = toDate(order?.createdAt);
    if (range === "today") {
      if (!created || getIstDateKey(created) !== todayKey) return false;
    } else if (cutoffMs > 0) {
      if (!created || created.getTime() < cutoffMs) return false;
    }
    if (breakFilter !== "all") {
      const bName = String(order.breakName || order.pickupSlot || "").toLowerCase();
      if (breakFilter === "morning" && !bName.includes("morning") && !/\b11:(3\d|4\d)\s*am\b/i.test(bName)) return false;
      if (breakFilter === "lunch" && !bName.includes("lunch") && !/\b(12:\d\d|1:[0-3]\d)\s*pm\b/i.test(bName)) return false;
    }
    return true;
  });
}

export function computeQueueAnalytics({ orders = [], slots = [] } = {}) {
  const slotsById = new Map(slots.map(s => [s.id, s]));
  const completedOrders = orders.filter(o => o.status === "Collected");

  const prepDurations = [];
  const readyToCollectDurations = [];
  const measuredWaitDurations = [];
  let readyWithDeadlineCount = 0;
  let onTimeReadyCount = 0;
  let delayedOrdersCount = 0;

  const slotCompletedMap = new Map();
  const slotDemandMap = new Map();

  for (const order of orders) {
    const label = order.pickupSlot || "Unspecified";
    if (!["Cancelled", "Rejected"].includes(order.status)) {
      slotDemandMap.set(label, (slotDemandMap.get(label) || 0) + 1);
    }
    if (order.status === "Collected") {
      slotCompletedMap.set(label, (slotCompletedMap.get(label) || 0) + 1);
    }

    const prepStart = toDate(order.preparationStartedAt);
    const readyAt = toDate(order.readyAt);
    const collectedAt = toDate(order.collectedAt);
    const arrivalAt = toDate(order.arrivalAt);
    const joinedSlot = order.pickupSlotId ? slotsById.get(order.pickupSlotId) : null;
    const pickupStart = toDate(order.pickupStartAt) || toDate(joinedSlot?.startsAt);

    if (prepStart && readyAt && readyAt >= prepStart) {
      prepDurations.push((readyAt.getTime() - prepStart.getTime()) / 60000);
    }
    if (readyAt && collectedAt && collectedAt >= readyAt) {
      readyToCollectDurations.push((collectedAt.getTime() - readyAt.getTime()) / 60000);
    }
    if (arrivalAt && collectedAt && collectedAt >= arrivalAt) {
      measuredWaitDurations.push((collectedAt.getTime() - arrivalAt.getTime()) / 60000);
    }
    if (readyAt && pickupStart) {
      readyWithDeadlineCount += 1;
      if (readyAt.getTime() <= pickupStart.getTime()) {
        onTimeReadyCount += 1;
      } else {
        delayedOrdersCount += 1;
      }
    }
  }

  const avg = list => list.length ? Math.round((list.reduce((a, b) => a + b, 0) / list.length) * 10) / 10 : null;
  const peakEntry = [...slotDemandMap.entries()].sort((a, b) => b[1] - a[1])[0] || null;

  return {
    totalOrders: orders.length,
    completedCount: completedOrders.length,
    avgPrepMinutes: avg(prepDurations),
    prepSampleCount: prepDurations.length,
    onTimePrepRate: readyWithDeadlineCount > 0 ? Math.round((onTimeReadyCount / readyWithDeadlineCount) * 100) : null,
    onTimeSampleCount: readyWithDeadlineCount,
    avgReadyToCollectMinutes: avg(readyToCollectDurations),
    readyToCollectSampleCount: readyToCollectDurations.length,
    avgMeasuredWaitMinutes: avg(measuredWaitDurations),
    measuredWaitSampleCount: measuredWaitDurations.length,
    delayedOrdersCount,
    peakDemandSlot: peakEntry ? { label: peakEntry[0], count: peakEntry[1] } : null,
    completedPerSlot: [...slotCompletedMap.entries()].map(([label, count]) => ({ label, count }))
  };
}

export function simulateQueueImpact({ students = 100, traditionalWaitMinutes = 8, smartWaitMinutes = 2 } = {}) {
  const count = Math.max(0, Number(students) || 0);
  const trad = Math.max(0, Number(traditionalWaitMinutes) || 0);
  const smart = Math.max(0, Number(smartWaitMinutes) || 0);
  const timeSavedPerStudent = Math.max(0, trad - smart);
  const reductionPercent = trad > 0 ? Math.round((timeSavedPerStudent / trad) * 100) : 0;
  const totalStudentHoursSaved = Math.round(((count * timeSavedPerStudent) / 60) * 10) / 10;

  return {
    students: count,
    traditionalWaitMinutes: trad,
    smartWaitMinutes: smart,
    timeSavedPerStudent,
    reductionPercent,
    totalStudentHoursSaved
  };
}
