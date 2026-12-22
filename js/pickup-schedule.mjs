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

function parseTime(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value || "");
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function localDateKey(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}${month}${day}`;
}

function formatTime(date) {
  return new Intl.DateTimeFormat("en-IN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: true
  }).format(date);
}

function formatDay(date) {
  return new Intl.DateTimeFormat("en-IN", {
    weekday: "short",
    day: "numeric",
    month: "short"
  }).format(date);
}

export function buildUpcomingPickupSlots({
  settings = {},
  now = new Date(),
  days = 7,
  capacity = 10
} = {}) {
  const config = { ...DEFAULT_BREAK_SETTINGS, ...settings };
  if (!Number.isInteger(days) || days < 1 || days > 31) {
    throw new Error("Pickup schedule range must be between 1 and 31 days.");
  }
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 100) {
    throw new Error("Pickup slot capacity must be between 1 and 100.");
  }

  const breaks = [
    {
      key: "morning",
      name: "Morning break",
      start: parseTime(config.morningStart),
      end: parseTime(config.morningEnd),
      eatingMinutes: Number(config.morningEatingMinutes),
      slotMinutes: Number(config.morningSlotMinutes)
    },
    {
      key: "lunch",
      name: "Lunch break",
      start: parseTime(config.lunchStart),
      end: parseTime(config.lunchEnd),
      eatingMinutes: Number(config.lunchEatingMinutes),
      slotMinutes: Number(config.lunchSlotMinutes)
    }
  ];

  breaks.forEach(breakTime => {
    if (breakTime.start === null || breakTime.end === null
      || !Number.isInteger(breakTime.eatingMinutes)
      || !Number.isInteger(breakTime.slotMinutes)
      || breakTime.end <= breakTime.start
      || breakTime.eatingMinutes < 1
      || breakTime.eatingMinutes >= breakTime.end - breakTime.start
      || breakTime.slotMinutes < 1
      || breakTime.slotMinutes > 30) {
      throw new Error(`The ${breakTime.name.toLowerCase()} schedule is invalid.`);
    }
  });

  const slots = [];
  for (let dayOffset = 0; dayOffset < days; dayOffset++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset);
    const dateKey = localDateKey(day);
    breaks.forEach(breakTime => {
      const lastPickupMinute = breakTime.end - breakTime.eatingMinutes;
      for (let minute = breakTime.start; minute + breakTime.slotMinutes <= lastPickupMinute; minute += breakTime.slotMinutes) {
        const startsAt = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, minute);
        const endsAt = new Date(startsAt.getTime() + breakTime.slotMinutes * 60 * 1000);
        if (startsAt <= now) continue;
        const startLabel = formatTime(startsAt);
        const endLabel = formatTime(endsAt);
        slots.push({
          id: `break-${dateKey}-${breakTime.key}-${String(minute).padStart(4, "0")}`,
          label: `${formatDay(startsAt)} · ${breakTime.name} · ${startLabel} – ${endLabel}`,
          breakName: breakTime.name,
          startsAt,
          endsAt,
          capacity,
          bookedOrders: 0,
          isAvailable: true,
          scheduleGenerated: true
        });
      }
    });
  }
  return slots;
}
