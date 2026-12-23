export const CANTEEN_TIMEZONE = "Asia/Kolkata";
const IST_OFFSET_MS = 330 * 60 * 1000;

export const DEFAULT_SLOT_CAPACITY = 10;

export const FIXED_DAILY_BREAKS = Object.freeze([
  Object.freeze({
    key: "morning",
    name: "Morning Break",
    startMinute: 11 * 60 + 30, // 11:30 AM
    endMinute: 11 * 60 + 45,   // 11:45 AM
    eatingMinutes: 5,          // 11:40 AM - 11:45 AM
    slotMinutes: 5,
    windowLabel: "11:30 AM – 11:45 AM",
    eatingLabel: "11:40 AM – 11:45 AM (5 min)"
  }),
  Object.freeze({
    key: "lunch",
    name: "Lunch Break",
    startMinute: 12 * 60 + 45, // 12:45 PM
    endMinute: 13 * 60 + 30,   // 1:30 PM
    eatingMinutes: 15,         // 1:15 PM - 1:30 PM
    slotMinutes: 10,
    windowLabel: "12:45 PM – 1:30 PM",
    eatingLabel: "1:15 PM – 1:30 PM (15 min)"
  })
]);

export const DEFAULT_BREAK_SETTINGS = Object.freeze({
  morningStart: "11:30",
  morningEnd: "11:45",
  morningEatingMinutes: 5,
  morningSlotMinutes: 5,
  lunchStart: "12:45",
  lunchEnd: "13:30",
  lunchEatingMinutes: 15,
  lunchSlotMinutes: 10
});

export const ACTIVE_ORDER_STATUSES = Object.freeze([
  "Order Placed",
  "Confirmed",
  "Preparing",
  "Ready to Collect"
]);

export const TERMINAL_ORDER_STATUSES = Object.freeze([
  "Collected",
  "Cancelled",
  "Rejected"
]);

export function toDate(value) {
  if (!value) return null;
  if (typeof value.toDate === "function") return value.toDate();
  if (value instanceof Date) return value;
  if (typeof value.toMillis === "function") return new Date(value.toMillis());
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function getIstDateParts(input = new Date()) {
  const date = toDate(input) || new Date();
  const shifted = new Date(date.getTime() + IST_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const hours = shifted.getUTCHours();
  const minutes = shifted.getUTCMinutes();
  const seconds = shifted.getUTCSeconds();
  const pad = n => String(n).padStart(2, "0");
  return {
    year,
    month,
    day,
    hours,
    minutes,
    seconds,
    minuteOfDay: hours * 60 + minutes,
    dateKey: `${year}${pad(month)}${pad(day)}`,
    isoDate: `${year}-${pad(month)}-${pad(day)}`
  };
}

export function getIstDateKey(input = new Date()) {
  return getIstDateParts(input).dateKey;
}

export function istDateFromMinute(dateKey, minuteOfDay) {
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(String(dateKey || ""));
  if (!match) throw new Error(`Invalid IST date key: ${dateKey}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return new Date(Date.UTC(year, month - 1, day, 0, minuteOfDay) - IST_OFFSET_MS);
}

export function formatIstTime(input) {
  const date = toDate(input);
  if (!date || Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: CANTEEN_TIMEZONE,
    hour: "numeric",
    minute: "2-digit",
    hour12: true
  })
    .format(date)
    .replace(/\b(am|pm)\b/gi, match => match.toUpperCase());
}

export function formatSlotTimeRange(slot) {
  const start = formatIstTime(slot?.startsAt);
  const end = formatIstTime(slot?.endsAt);
  if (start && end) return `${start} – ${end}`;
  const times = String(slot?.label || "").match(/\b\d{1,2}:\d{2}\s?(?:AM|PM)\b/gi) || [];
  if (times.length >= 2) {
    return `${times[times.length - 2].toUpperCase()} – ${times[times.length - 1].toUpperCase()}`;
  }
  return times[0]?.toUpperCase() || "Time unavailable";
}

export function slotBreakKey(slot) {
  const rawKey = String(slot?.breakKey || "").trim().toLowerCase();
  if (rawKey === "morning" || rawKey === "lunch") return rawKey;
  const rawName = String(slot?.breakName || "").trim().toLowerCase();
  if (rawName.includes("morning")) return "morning";
  if (rawName.includes("lunch")) return "lunch";
  const parts = getIstDateParts(slot?.startsAt);
  return parts.minuteOfDay < 12 * 60 ? "morning" : "lunch";
}

export function buildDailyFixedSlotSpecs() {
  const specs = [];
  for (const brk of FIXED_DAILY_BREAKS) {
    const lastPickupMinute = brk.endMinute - brk.eatingMinutes;
    for (
      let minute = brk.startMinute;
      minute + brk.slotMinutes <= lastPickupMinute;
      minute += brk.slotMinutes
    ) {
      const endMinute = minute + brk.slotMinutes;
      specs.push({
        slotKey: `${brk.key}-${String(minute).padStart(4, "0")}`,
        breakKey: brk.key,
        breakName: brk.name,
        eatingLabel: brk.eatingLabel,
        startMinute: minute,
        endMinute,
        durationMinutes: brk.slotMinutes
      });
    }
  }
  return specs;
}

export function formatBreakWindowLabel(slots, fallback = "") {
  const valid = (Array.isArray(slots) ? slots : [])
    .map(slot => ({
      start: toDate(slot?.startsAt)?.getTime() || 0,
      end: toDate(slot?.endsAt)?.getTime() || 0
    }))
    .filter(item => item.start > 0 && item.end > 0);
  if (!valid.length) return fallback;
  const minStart = Math.min(...valid.map(item => item.start));
  const maxEnd = Math.max(...valid.map(item => item.end));
  return `${formatIstTime(new Date(minStart))} – ${formatIstTime(new Date(maxEnd))}`;
}

export function parseTimeHHMM(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value || "").trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null;
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return hours * 60 + minutes;
}

export function formatMinuteHHMM(minuteOfDay) {
  const num = Number(minuteOfDay);
  if (!Number.isFinite(num)) return "";
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(num)));
  const hours = Math.floor(clamped / 60);
  const minutes = clamped % 60;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

export function minuteTo12HourParts(minuteOfDay) {
  const num = Number(minuteOfDay);
  if (!Number.isFinite(num)) return { hour: 12, minute: 0, period: "AM" };
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(num)));
  const h24 = Math.floor(clamped / 60);
  const minute = clamped % 60;
  const period = h24 >= 12 ? "PM" : "AM";
  const hour = h24 % 12 || 12;
  return { hour, minute, period };
}

export function hour12ToMinute(hour, minute, period) {
  const h = Number(hour);
  const m = Number(minute);
  const p = String(period || "").trim().toUpperCase();
  if (!Number.isInteger(h) || h < 1 || h > 12) return null;
  if (!Number.isInteger(m) || m < 0 || m > 59) return null;
  if (p !== "AM" && p !== "PM") return null;
  const h24 = (h % 12) + (p === "PM" ? 12 : 0);
  return h24 * 60 + m;
}

export function normalizeSlotTimeOverride(raw) {
  if (!raw || typeof raw !== "object") return null;
  const toMinute = (minuteVal, timeVal) => {
    if (typeof minuteVal === "number" && Number.isInteger(minuteVal)) return minuteVal;
    if (typeof minuteVal === "string" && /^\d+$/.test(minuteVal.trim())) return Number(minuteVal.trim());
    if (minuteVal !== undefined) return null;
    return parseTimeHHMM(timeVal);
  };
  const startMinute = toMinute(raw.startMinute, raw.startTime);
  const endMinute = toMinute(raw.endMinute, raw.endTime);
  if (startMinute === null || endMinute === null) return null;
  if (startMinute < 0 || startMinute >= 24 * 60 || endMinute <= startMinute || endMinute > 24 * 60 - 1) {
    return null;
  }
  return {
    startMinute,
    endMinute,
    startTime: formatMinuteHHMM(startMinute),
    endTime: formatMinuteHHMM(endMinute)
  };
}

export function getDefaultSlotSpec(slotKey) {
  return buildDailyFixedSlotSpecs().find(spec => spec.slotKey === slotKey) || null;
}

export function buildSlotId(dateKey, slotKey) {
  return `slot-${dateKey}-${slotKey}`;
}

export function normalizeCapacity(value, fallback = DEFAULT_SLOT_CAPACITY) {
  const num = Number(value);
  if (Number.isInteger(num) && num >= 1 && num <= 100) return num;
  return fallback;
}

export function buildTodayPickupSlots({
  now = new Date(),
  defaultCapacity = DEFAULT_SLOT_CAPACITY,
  slotCapacities = {},
  slotTimes = {}
} = {}) {
  const baseCapacity = normalizeCapacity(defaultCapacity, DEFAULT_SLOT_CAPACITY);
  const nowDate = toDate(now) || new Date();
  const { dateKey } = getIstDateParts(nowDate);
  const capacities = slotCapacities && typeof slotCapacities === "object" ? slotCapacities : {};
  const customTimes = slotTimes && typeof slotTimes === "object" ? slotTimes : {};

  return buildDailyFixedSlotSpecs().map(spec => {
    const override = normalizeSlotTimeOverride(customTimes[spec.slotKey]);
    const startMinute = override ? override.startMinute : spec.startMinute;
    const endMinute = override ? override.endMinute : spec.endMinute;
    const startsAt = istDateFromMinute(dateKey, startMinute);
    const endsAt = istDateFromMinute(dateKey, endMinute);
    const label = `${formatIstTime(startsAt)} – ${formatIstTime(endsAt)}`;
    const capacity = normalizeCapacity(capacities[spec.slotKey], baseCapacity);
    return {
      id: buildSlotId(dateKey, spec.slotKey),
      dateKey,
      slotKey: spec.slotKey,
      breakKey: spec.breakKey,
      breakName: spec.breakName,
      eatingTimeLabel: spec.eatingLabel,
      label,
      startsAt,
      endsAt,
      capacity,
      bookedOrders: 0,
      isAvailable: nowDate.getTime() < endsAt.getTime(),
      scheduleGenerated: true,
      archived: false
    };
  });
}

export function filterTodayFixedSlots(slots, now = new Date()) {
  const todayKey = getIstDateKey(now);
  const validKeys = new Set(buildDailyFixedSlotSpecs().map(spec => spec.slotKey));
  const byId = new Map();

  for (const slot of Array.isArray(slots) ? slots : []) {
    if (!slot || slot.archived === true) continue;
    const derivedKey = slot.dateKey || (slot.startsAt ? getIstDateKey(slot.startsAt) : "");
    if (derivedKey !== todayKey) continue;
    if (slot.slotKey && validKeys.has(slot.slotKey)) {
      byId.set(slot.id, slot);
      continue;
    }
    const expectedIds = new Set(buildDailyFixedSlotSpecs().map(spec => buildSlotId(todayKey, spec.slotKey)));
    if (expectedIds.has(slot.id)) {
      byId.set(slot.id, slot);
    }
  }

  return [...byId.values()].sort((a, b) => {
    const aMs = toDate(a.startsAt)?.getTime() || 0;
    const bMs = toDate(b.startsAt)?.getTime() || 0;
    return aMs - bMs;
  });
}

export function isEatingTime(now = new Date()) {
  const { minuteOfDay } = getIstDateParts(now);
  return FIXED_DAILY_BREAKS.some(
    brk => minuteOfDay >= brk.endMinute - brk.eatingMinutes && minuteOfDay < brk.endMinute
  );
}

export function getSlotAdminStatus(slot, now = new Date()) {
  const nowMs = (toDate(now) || new Date()).getTime();
  const endsMs = toDate(slot?.endsAt)?.getTime() || 0;
  const capacity = Math.max(0, Number(slot?.capacity) || 0);
  const booked = Math.max(0, Number(slot?.bookedOrders) || 0);
  const remaining = Math.max(0, capacity - booked);

  if (slot?.isAvailable === false || slot?.archived === true) {
    return { key: "closed", label: "Closed", tone: "grey", remaining, capacity, booked };
  }
  if (endsMs && nowMs >= endsMs) {
    return { key: "expired", label: "Expired", tone: "grey", remaining, capacity, booked };
  }
  if (capacity > 0 && booked >= capacity) {
    return { key: "full", label: "Full", tone: "red", remaining: 0, capacity, booked };
  }
  if (capacity > 0 && booked / capacity >= 0.7) {
    return { key: "almost-full", label: "Almost Full", tone: "orange", remaining, capacity, booked };
  }
  return { key: "available", label: "Available", tone: "green", remaining, capacity, booked };
}

export function getSlotStudentStatus(slot, { now = new Date(), prepMinutes = 1 } = {}) {
  const nowMs = (toDate(now) || new Date()).getTime();
  const startsMs = toDate(slot?.startsAt)?.getTime() || 0;
  const endsMs = toDate(slot?.endsAt)?.getTime() || 0;
  const capacity = Math.max(0, Number(slot?.capacity) || 0);
  const booked = Math.max(0, Number(slot?.bookedOrders) || 0);
  const remaining = Math.max(0, capacity - booked);
  const earliestPickup = nowMs + Math.max(1, Number(prepMinutes) || 1) * 60 * 1000;

  if (slot?.isAvailable === false || slot?.archived === true) {
    return { key: "closed", label: "Closed", tone: "grey", selectable: false, remaining, capacity, booked };
  }
  if ((endsMs && nowMs >= endsMs) || (startsMs && nowMs >= startsMs)) {
    return { key: "expired", label: "Expired", tone: "grey", selectable: false, remaining, capacity, booked };
  }
  if (capacity > 0 && booked >= capacity) {
    return { key: "full", label: "Full", tone: "red", selectable: false, remaining: 0, capacity, booked };
  }
  if (startsMs && startsMs < earliestPickup) {
    return {
      key: "too-soon",
      label: `Needs ${Math.max(1, Number(prepMinutes) || 1)} min prep`,
      tone: "grey",
      selectable: false,
      remaining,
      capacity,
      booked
    };
  }
  if (capacity > 0 && booked / capacity >= 0.7) {
    return { key: "almost-full", label: `${remaining} left`, tone: "orange", selectable: true, remaining, capacity, booked };
  }
  return { key: "available", label: `${remaining} left`, tone: "green", selectable: true, remaining, capacity, booked };
}

export function summarizeDailySlots(todaySlots, now = new Date()) {
  let totalCapacity = 0;
  let totalBooked = 0;
  let totalRemaining = 0;
  let fullSlots = 0;
  let availableSlots = 0;

  for (const slot of todaySlots) {
    const status = getSlotAdminStatus(slot, now);
    totalCapacity += status.capacity;
    totalBooked += status.booked;
    totalRemaining += status.remaining;
    if (status.key === "full") fullSlots += 1;
    if (status.key === "available" || status.key === "almost-full") availableSlots += 1;
  }

  return {
    totalSlots: todaySlots.length,
    totalCapacity,
    totalBooked,
    totalRemaining,
    fullSlots,
    availableSlots
  };
}

// Legacy alias kept only so older imports don't break if referenced; always returns today's 5 slots.
export function buildUpcomingPickupSlots({ now = new Date(), capacity = DEFAULT_SLOT_CAPACITY, slotCapacities = {} } = {}) {
  return buildTodayPickupSlots({ now, defaultCapacity: capacity, slotCapacities });
}
