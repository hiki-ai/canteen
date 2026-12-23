import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js";
import {
  collection, deleteField, doc, getDoc, getDocs, onSnapshot, runTransaction, serverTimestamp, setDoc, updateDoc, writeBatch
} from "https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js";
import { auth, db } from "../js/firebase.js";
import { demoMenuItems } from "../js/demo-menu.js";
import {
  advanceFirestoreOrder, listenCanteenSettings, publishPublicQueue, rejectFirestoreOrder
} from "../js/firestore-service.js";
import {
  ACTIVE_ORDER_STATUSES,
  DEFAULT_SLOT_CAPACITY,
  FIXED_DAILY_BREAKS,
  buildTodayPickupSlots,
  filterTodayFixedSlots,
  formatBreakWindowLabel,
  formatIstTime,
  formatMinuteHHMM,
  formatSlotTimeRange,
  getDefaultSlotSpec,
  getIstDateKey,
  getIstDateParts,
  getSlotAdminStatus,
  hour12ToMinute,
  istDateFromMinute,
  minuteTo12HourParts,
  normalizeCapacity,
  slotBreakKey,
  summarizeDailySlots,
  toDate
} from "../js/pickup-schedule.mjs";
import {
  DEFAULT_QUEUE_CONFIG,
  computeKitchenSchedule,
  computeQueueAnalytics,
  computeSlotOccupancy,
  filterOrdersForAnalytics,
  formatCountdown,
  normalizeQueueConfig,
  recommendBestSlot,
  simulateQueueImpact
} from "../js/queue-intelligence.mjs";
import { startNotificationCenter } from "../js/notification-center.js";
import { escapeHtml, rupees } from "../js/utils.js";

const content = document.getElementById("adminContent");
let orders = [];
let menuItems = [];
let slots = [];
let payments = [];
let feedbackItems = [];
let students = [];
let canteenSettings = { isOpen: true, notice: "", defaultCapacity: DEFAULT_SLOT_CAPACITY, slotCapacities: {}, slotTimes: {} };
let adminUser = null;
let activePanel = "overview";
let menuReady = false;
let slotsReady = false;
let dataReady = false;
let lastQueueState = null;
let queueSync = Promise.resolve();
let scheduleInitialized = false;
let lastRolloverDateKey = "";
let rolloverIntervalId = null;
let kitchenTickerId = null;
let rolloverSyncInFlight = null;
let unsubscribers = [];
let pendingAdminOrderId = null;
const analyticsFilters = {
  range: "today",
  breakFilter: "all"
};
const simulatorState = {
  students: 100,
  traditionalWait: 8,
  smartWait: 2
};
const customerFilters = {
  search: "",
  type: "all",
  department: "all",
  year: "all",
  orders: "all"
};

function hideAppLoader() {
  const loader = document.getElementById("appLoader");
  if (!loader || loader.classList.contains("is-hidden")) return;
  loader.classList.add("is-hidden");
  window.setTimeout(() => loader.remove(), 350);
}

function clearListeners() {
  unsubscribers.forEach(unsub => {
    try { unsub(); } catch (_) { }
  });
  unsubscribers = [];
  if (rolloverIntervalId) {
    window.clearInterval(rolloverIntervalId);
    rolloverIntervalId = null;
  }
  if (kitchenTickerId) {
    window.clearInterval(kitchenTickerId);
    kitchenTickerId = null;
  }
}

function icons() {
  if (window.lucide) window.lucide.createIcons();
}

function notify(message, isError = false) {
  const notice = document.getElementById("adminNotice");
  if (!notice) return;
  notice.textContent = message;
  notice.className = `admin-notice${isError ? " error" : ""}`;
  notice.hidden = false;
}

async function toggleCanteenStatus(button) {
  const isOpen = canteenSettings.isOpen === false;
  button.disabled = true;
  try {
    await setDoc(doc(db, "settings", "canteen"), {
      isOpen,
      updatedAt: serverTimestamp()
    }, { merge: true });
    canteenSettings = { ...canteenSettings, isOpen };
    if (activePanel === "slots") renderSlots();
    else renderOverview();
    await publishQueue({ silent: true, changedOnly: true });
    notify(`Canteen is now ${isOpen ? "open" : "closed"}.`);
  } catch (error) {
    notify(`Could not change canteen status: ${error.message}`, true);
    button.disabled = false;
  }
}

function showAdminConfirm({ title, message, confirmLabel = "Confirm", cancelLabel = "Cancel", danger = true }) {
  return new Promise(resolve => {
    const dialog = document.createElement("dialog");
    dialog.className = "admin-confirm-dialog";
    const heading = document.createElement("h2");
    heading.textContent = title;
    const description = document.createElement("p");
    description.textContent = message;
    const form = document.createElement("form");
    form.method = "dialog";
    const actions = document.createElement("div");
    actions.className = "admin-confirm-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "text-button";
    cancel.textContent = cancelLabel;
    const confirm = document.createElement("button");
    confirm.type = "submit";
    confirm.value = "confirm";
    confirm.className = danger ? "admin-danger" : "admin-primary";
    confirm.textContent = confirmLabel;
    actions.append(cancel, confirm);
    form.append(actions);
    dialog.append(heading, description, form);
    document.body.append(dialog);
    const finish = result => {
      dialog.remove();
      resolve(result);
    };
    cancel.addEventListener("click", () => { dialog.close("cancel"); });
    dialog.addEventListener("close", () => finish(dialog.returnValue === "confirm"));
    form.addEventListener("submit", event => {
      event.preventDefault();
      if (!confirm.disabled) dialog.close("confirm");
    });
    dialog.showModal();
  });
}

function token(order) {
  return /^\d{5}$/.test(order.id || "")
    ? order.id
    : String(order.tokenSequence).padStart(5, "0");
}

function paymentMethodLabel(method) {
  return ({
    "Demo UPI": "UPI",
    "Demo Card": "Card",
    "Pay at Pickup": "Legacy payment"
  })[method] || method || "—";
}

function sortedOrders() {
  return [...orders].sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
}

async function publishQueue(options = {}) {
  const sync = queueSync.catch(() => { }).then(async () => {
    lastQueueState = await publishPublicQueue(orders, {
      isOpen: canteenSettings.isOpen !== false,
      changedOnly: !!options.changedOnly,
      previousState: options.changedOnly ? lastQueueState : null,
      queueSettings: normalizeQueueConfig(canteenSettings)
    });
    if (!options.silent) {
      notify("Firestore orders and public queue are synchronized.");
    }
  });
  queueSync = sync;
  try {
    await sync;
  } catch (error) {
    notify(`Firestore updated, but live queue sync failed: ${error.message}`, true);
  }
}

function todaySlots() {
  return filterTodayFixedSlots(slots, new Date());
}

function ordersForSlot(slot) {
  return orders
    .filter(order => order.pickupSlotId === slot.id)
    .sort((a, b) => (a.tokenSequence || 0) - (b.tokenSequence || 0));
}

function activeOrdersForSlot(slot) {
  return ordersForSlot(slot).filter(order => ACTIVE_ORDER_STATUSES.includes(order.status));
}

function completedOrdersForSlot(slot) {
  return ordersForSlot(slot).filter(order => order.status === "Collected");
}

function isSlotExpired(slot, now = new Date()) {
  const endsMs = toDate(slot?.endsAt)?.getTime() || 0;
  return Boolean(endsMs && now.getTime() >= endsMs);
}

function buildTodaySlotsSectionMarkup({ showManageLink = false } = {}) {
  const now = new Date();
  const dailySlots = todaySlots();
  const summary = summarizeDailySlots(dailySlots, now);
  const canClearAny = dailySlots.some(slot =>
    activeOrdersForSlot(slot).length === 0
    && ((Number(slot.bookedOrders) || 0) > 0 || completedOrdersForSlot(slot).length > 0)
  );
  const hasAnyClearCandidate = dailySlots.some(slot =>
    (Number(slot.bookedOrders) || 0) > 0 || completedOrdersForSlot(slot).length > 0
  );

  const recResult = recommendBestSlot({
    slots: dailySlots,
    now,
    prepMinutes: 5,
    activeOrdersCount: orders.filter(o => ACTIVE_ORDER_STATUSES.includes(o.status)).length,
    settings: canteenSettings
  });
  const recommendedSlotId = recResult.recommended?.slot.id || null;

  const renderSlotCard = slot => {
    const status = getSlotAdminStatus(slot, now);
    const occ = computeSlotOccupancy(slot);
    const pct = Math.min(100, occ.occupancyPercent);
    const barColor = {
      green: "#16a34a",
      orange: "#f97316",
      red: "#dc2626",
      grey: "#9ca3af"
    }[status.tone];
    const slotOrders = ordersForSlot(slot);
    const activeKitchenCount = slotOrders.filter(o => ["Order Placed", "Confirmed", "Preparing"].includes(o.status)).length;
    const readyCount = slotOrders.filter(o => o.status === "Ready to Collect").length;
    const completedCount = slotOrders.filter(o => o.status === "Collected").length;
    const canClear = (status.booked > 0 || completedCount > 0);
    const isRecommended = recommendedSlotId === slot.id;
    return `<article class="slot-card-v2 tone-${status.tone}" data-slot-card="${escapeHtml(slot.id)}" role="button" tabindex="0" aria-label="View bookings for ${escapeHtml(formatSlotTimeRange(slot))}">
      <div class="slot-card-v2-head">
        <strong>${escapeHtml(formatSlotTimeRange(slot))}</strong>
        <span class="slot-status-pill tone-${status.tone}">${escapeHtml(status.label)}</span>
      </div>
      <div class="slot-rush-row">
        <span class="slot-rush-badge tone-${occ.tone}">Rush: ${escapeHtml(occ.rushLabel)} (${occ.occupancyPercent}%)</span>
        ${isRecommended ? `<span class="slot-rec-badge">Next recommended</span>` : ""}
      </div>
      <div class="slot-metrics">
        <div><span>Capacity</span><strong>${occ.capacity}</strong></div>
        <div><span>Booked</span><strong>${occ.booked}</strong></div>
        <div><span>Remaining</span><strong>${occ.remaining}</strong></div>
      </div>
      <div class="slot-bar"><span style="width:${pct}%;background:${barColor}"></span></div>
      <div class="slot-order-hint">
        <span>Kitchen: <b>${activeKitchenCount}</b> · Ready: <b>${readyCount}</b> · Done: <b>${completedCount}</b></span>
      </div>
      <div class="slot-card-v2-actions">
        <button type="button" class="slot-action-view" data-slot-view="${escapeHtml(slot.id)}">View Bookings</button>
        <button type="button" data-slot-edit="${escapeHtml(slot.id)}" title="Edit slot time & capacity">Edit</button>
        <button type="button" data-slot-toggle="${escapeHtml(slot.id)}">${slot.isAvailable === false ? "Enable" : "Disable"}</button>
        <button type="button" class="slot-delete" data-slot-clear="${escapeHtml(slot.id)}" ${canClear ? "" : "disabled"}>Clear</button>
      </div>
    </article>`;
  };

  const groupsMarkup = FIXED_DAILY_BREAKS.map(brk => {
    const breakSlots = dailySlots.filter(slot => slotBreakKey(slot) === brk.key);
    const windowLabel = formatBreakWindowLabel(breakSlots, brk.windowLabel);
    return `<section class="break-group">
      <div class="break-group-head">
        <div>
          <h3>${escapeHtml(brk.name)}</h3>
          <small>${escapeHtml(windowLabel)}</small>
        </div>
        <span class="eating-time-pill"><i data-lucide="utensils"></i> Eating: ${escapeHtml(brk.eatingLabel)}</span>
      </div>
      ${breakSlots.length
        ? `<div class="slot-fixed-grid">${breakSlots.map(renderSlotCard).join("")}</div>`
        : `<p class="admin-empty">Today's ${escapeHtml(brk.name.toLowerCase())} slots are initializing…</p>`}
    </section>`;
  }).join("");

  return `<section class="today-slots-section">
    <div class="today-slots-head">
      <div>
        <h2>Today’s Pickup Slots</h2>
        <small>5 fixed daily slots · Asia/Kolkata (IST) · No bookings allowed during eating time</small>
      </div>
      <div class="slot-admin-title-actions">
        ${showManageLink ? `<button type="button" class="text-button" data-go-slots>Full slot view →</button>` : ""}
        <button type="button" class="admin-danger" id="clearCompletedTodaySlots" ${hasAnyClearCandidate ? "" : "disabled"} title="${canClearAny ? "Archive and clear completed slot bookings" : "No completed bookings ready to clear"}">Clear Completed Bookings</button>
      </div>
    </div>
    <div class="slot-summary-grid">
      <div class="slot-summary-card"><span>Total fixed slots</span><strong>${summary.totalSlots}</strong></div>
      <div class="slot-summary-card"><span>Total capacity</span><strong>${summary.totalCapacity}</strong></div>
      <div class="slot-summary-card"><span>Booked orders</span><strong>${summary.totalBooked}</strong></div>
      <div class="slot-summary-card"><span>Remaining capacity</span><strong>${summary.totalRemaining}</strong></div>
      <div class="slot-summary-card tone-red"><span>Full slots</span><strong>${summary.fullSlots}</strong></div>
      <div class="slot-summary-card tone-green"><span>Available slots</span><strong>${summary.availableSlots}</strong></div>
    </div>
    ${groupsMarkup}
  </section>`;
}

function bindTodaySlotsHandlers() {
  content.querySelector("[data-go-slots]")?.addEventListener("click", () => showPanel("slots"));
  document.getElementById("clearCompletedTodaySlots")?.addEventListener("click", clearAllCompletedTodaySlots);

  content.querySelectorAll("[data-slot-card]").forEach(card => {
    const slot = todaySlots().find(item => item.id === card.dataset.slotCard);
    if (!slot) return;
    card.addEventListener("click", event => {
      if (event.target.closest("button")) return;
      openSlotBookingsModal(slot);
    });
    card.addEventListener("keydown", event => {
      if (event.key === "Enter" || event.key === " ") {
        if (event.target.closest("button")) return;
        event.preventDefault();
        openSlotBookingsModal(slot);
      }
    });
  });

  content.querySelectorAll("[data-slot-view]").forEach(button => {
    button.onclick = () => {
      const slot = todaySlots().find(item => item.id === button.dataset.slotView);
      if (slot) openSlotBookingsModal(slot);
    };
  });

  content.querySelectorAll("[data-slot-edit]").forEach(button => {
    button.onclick = () => {
      const slot = todaySlots().find(item => item.id === button.dataset.slotEdit);
      if (slot) openSlotCapacityModal(slot);
    };
  });

  content.querySelectorAll("[data-slot-toggle]").forEach(button => {
    button.onclick = async () => {
      const slot = todaySlots().find(item => item.id === button.dataset.slotToggle);
      if (!slot) return;
      const nextAvailable = slot.isAvailable === false;
      if (nextAvailable && isSlotExpired(slot)) {
        notify("This pickup slot has already ended for today and cannot be reopened.", true);
        return;
      }
      button.disabled = true;
      try {
        await updateDoc(doc(db, "pickupSlots", slot.id), {
          isAvailable: nextAvailable,
          updatedAt: serverTimestamp()
        });
        notify(`${formatSlotTimeRange(slot)} is now ${nextAvailable ? "enabled" : "closed"}.`);
      } catch (error) {
        notify(`Could not update pickup slot: ${error.message}`, true);
        button.disabled = false;
      }
    };
  });

  content.querySelectorAll("[data-slot-clear]").forEach(button => {
    button.onclick = () => {
      const slot = todaySlots().find(item => item.id === button.dataset.slotClear);
      if (slot) clearSingleSlot(slot);
    };
  });
}

function openSlotBookingsModal(slot) {
  const slotOrders = ordersForSlot(slot);
  const pending = slotOrders.filter(order => ACTIVE_ORDER_STATUSES.includes(order.status));
  const finished = slotOrders.filter(order => !ACTIVE_ORDER_STATUSES.includes(order.status));
  const status = getSlotAdminStatus(slot, new Date());
  const dialog = document.createElement("dialog");
  dialog.className = "admin-confirm-dialog slot-modal-dialog";

  const orderRow = order => {
    const itemsText = Object.values(order.items || {})
      .map(item => `${escapeHtml(item.name)} × ${item.quantity}`)
      .join(", ");
    const contact = resolveOrderContact(order);
    return `<tr>
      <td><strong>#${escapeHtml(token(order))}</strong></td>
      <td><div>${escapeHtml(order.customerName || order.studentName || "Customer")}</div><small>${contact.markup}</small></td>
      <td>${itemsText || "—"}</td>
      <td><span class="availability-pill ${ACTIVE_ORDER_STATUSES.includes(order.status) ? "" : "disabled"}">${escapeHtml(order.status)}</span></td>
      <td>${rupees(order.totalAmount || 0)}</td>
    </tr>`;
  };

  dialog.innerHTML = `<div class="order-details-head">
      <div>
        <span class="order-kicker">${escapeHtml(slot.breakName || "Pickup Slot")}</span>
        <h2>${escapeHtml(formatSlotTimeRange(slot))}</h2>
        <small>${status.booked} / ${status.capacity} booked · ${status.remaining} remaining · Status: ${escapeHtml(status.label)}</small>
      </div>
      <form method="dialog"><button class="order-dialog-close" aria-label="Close bookings"><i data-lucide="x"></i></button></form>
    </div>
    ${slotOrders.length ? `<div class="slot-bookings-groups">
      ${pending.length ? `<h4>Active / Pending Orders (${pending.length})</h4><div class="table-scroll"><table class="admin-table"><thead><tr><th>Token</th><th>Customer</th><th>Items</th><th>Status</th><th>Total</th></tr></thead><tbody>${pending.map(orderRow).join("")}</tbody></table></div>` : ""}
      ${finished.length ? `<h4>Completed / Closed Orders (${finished.length})</h4><div class="table-scroll"><table class="admin-table"><thead><tr><th>Token</th><th>Customer</th><th>Items</th><th>Status</th><th>Total</th></tr></thead><tbody>${finished.map(orderRow).join("")}</tbody></table></div>` : ""}
    </div>` : `<p class="admin-empty">No orders assigned to this pickup slot today.</p>`}
    <div class="admin-confirm-actions">
      ${pending.length ? `<button type="button" class="admin-primary" id="modalOpenOrders">Go to Order Board</button>` : ""}
      <form method="dialog"><button class="text-button" type="submit">Close</button></form>
    </div>`;

  document.body.append(dialog);
  dialog.querySelector("#modalOpenOrders")?.addEventListener("click", () => {
    dialog.close();
    showPanel("orders");
  });
  dialog.addEventListener("close", () => dialog.remove());
  dialog.showModal();
  icons();
}

function openPendingOrdersBlockerModal(blockedEntries, contextTitle) {
  const dialog = document.createElement("dialog");
  dialog.className = "admin-confirm-dialog slot-modal-dialog";
  const rows = blockedEntries.map(({ slot, pending }) => `
    <div class="blocked-slot-group">
      <strong>${escapeHtml(slot.breakName)} · ${escapeHtml(formatSlotTimeRange(slot))} (${pending.length} pending)</strong>
      <ul>${pending.map(order => `<li><b>#${escapeHtml(token(order))}</b> — ${escapeHtml(order.customerName || "Customer")} · <em>${escapeHtml(order.status)}</em></li>`).join("")}</ul>
    </div>`).join("");
  dialog.innerHTML = `<div class="order-details-head">
      <div>
        <span class="order-kicker">Cannot clear yet</span>
        <h2>${escapeHtml(contextTitle)}</h2>
      </div>
      <form method="dialog"><button class="order-dialog-close" aria-label="Close"><i data-lucide="x"></i></button></form>
    </div>
    <p>Please complete, cancel, or reject these unfinished orders before clearing the slot counter. Active bookings are never deleted or reset automatically.</p>
    ${rows}
    <div class="admin-confirm-actions">
      <button type="button" class="admin-primary" id="goResolveOrders">Open Order Board</button>
      <form method="dialog"><button class="text-button" type="submit">Close</button></form>
    </div>`;
  document.body.append(dialog);
  dialog.querySelector("#goResolveOrders")?.addEventListener("click", () => {
    dialog.close();
    showPanel("orders");
  });
  dialog.addEventListener("close", () => dialog.remove());
  dialog.showModal();
  icons();
}

function openSlotCapacityModal(slot) {
  const activeCount = activeOrdersForSlot(slot).length;
  const bookedCount = Number(slot.bookedOrders) || 0;
  const minCapacity = Math.max(1, bookedCount, activeCount);
  const dateKey = slot.dateKey || getIstDateKey(slot.startsAt || new Date());
  const defaultSpec = getDefaultSlotSpec(slot.slotKey);
  const currentStartParts = getIstDateParts(slot.startsAt || new Date());
  const currentEndParts = getIstDateParts(slot.endsAt || new Date());
  const initialStartMin = currentStartParts.minuteOfDay;
  const initialEndMin = currentEndParts.minuteOfDay;
  const defaultStartMin = defaultSpec ? defaultSpec.startMinute : initialStartMin;
  const defaultEndMin = defaultSpec ? defaultSpec.endMinute : initialEndMin;
  const initialStart12 = minuteTo12HourParts(initialStartMin);
  const initialEnd12 = minuteTo12HourParts(initialEndMin);
  const defaultStart12 = minuteTo12HourParts(defaultStartMin);
  const defaultEnd12 = minuteTo12HourParts(defaultEndMin);
  const buildTime12Picker = (prefix, label, parts) => {
    const hourOptions = Array.from({ length: 12 }, (_, idx) => {
      const h = idx + 1;
      return `<option value="${h}" ${h === parts.hour ? "selected" : ""}>${String(h).padStart(2, "0")}</option>`;
    }).join("");
    const minuteOptions = Array.from({ length: 60 }, (_, m) =>
      `<option value="${m}" ${m === parts.minute ? "selected" : ""}>${String(m).padStart(2, "0")}</option>`
    ).join("");
    return `<div class="slot-time-12h-field">
      <span>${escapeHtml(label)}</span>
      <div class="slot-time-12h-row" role="group" aria-label="${escapeHtml(label)}">
        <select name="${prefix}Hour" aria-label="${escapeHtml(label)} hour">${hourOptions}</select>
        <span class="slot-time-sep" aria-hidden="true">:</span>
        <select name="${prefix}Minute" aria-label="${escapeHtml(label)} minute">${minuteOptions}</select>
        <select name="${prefix}Period" aria-label="${escapeHtml(label)} AM or PM">
          <option value="AM" ${parts.period === "AM" ? "selected" : ""}>AM</option>
          <option value="PM" ${parts.period === "PM" ? "selected" : ""}>PM</option>
        </select>
      </div>
    </div>`;
  };
  const otherSlots = todaySlots().filter(item => item.id !== slot.id);
  const isCurrentlyDisabled = slot.isAvailable === false;
  const dialog = document.createElement("dialog");
  dialog.className = "admin-confirm-dialog";
  dialog.innerHTML = `<div class="order-details-head">
      <div>
        <span class="order-kicker">${escapeHtml(slot.breakName || "Pickup Slot")}</span>
        <h2>Edit Slot Time & Capacity</h2>
      </div>
      <form method="dialog"><button class="order-dialog-close" aria-label="Close"><i data-lucide="x"></i></button></form>
    </div>
    <p>Update the pickup timing (12-hour IST format) and maximum booking capacity for <strong>${escapeHtml(formatSlotTimeRange(slot))}</strong>.</p>
    <form class="admin-capacity-form" id="slotCapacityForm">
      <div class="slot-time-fields">
        ${buildTime12Picker("start", "Start time (IST)", initialStart12)}
        ${buildTime12Picker("end", "End time (IST)", initialEnd12)}
      </div>
      <div class="slot-time-preview" id="slotTimePreview" aria-live="polite"></div>
      ${defaultSpec ? `<div class="slot-reset-row">
        <small>Default schedule: ${escapeHtml(formatIstTime(istDateFromMinute(dateKey, defaultSpec.startMinute)))} – ${escapeHtml(formatIstTime(istDateFromMinute(dateKey, defaultSpec.endMinute)))}</small>
        <button type="button" class="text-button" id="resetSlotTimeBtn">Reset time</button>
      </div>` : ""}
      <label class="admin-confirm-input">
        <span>Maximum booking capacity (${minCapacity}–100)</span>
        <input type="number" name="capacity" min="${minCapacity}" max="100" step="1" value="${escapeHtml(slot.capacity)}" required>
      </label>
      <label class="slot-edit-option">
        <input type="checkbox" name="saveAsDefault" checked>
        <span>Apply this timing to future daily resets</span>
      </label>
      ${isCurrentlyDisabled ? `<label class="slot-edit-option">
        <input type="checkbox" name="enableSlot">
        <span>Enable this slot for bookings after saving</span>
      </label>` : ""}
      <small>Currently booked: ${bookedCount} · Active pending: ${activeCount}${activeCount > 0 ? " · Existing active orders stay assigned to this slot and Kitchen Scheduler will use the updated time." : ""}</small>
      <div class="admin-confirm-actions">
        <button type="button" class="text-button" id="cancelCapBtn">Cancel</button>
        <button type="submit" class="admin-primary">Save changes</button>
      </div>
    </form>`;
  document.body.append(dialog);

  const form = dialog.querySelector("#slotCapacityForm");
  const startHourEl = form.elements.namedItem("startHour");
  const startMinEl = form.elements.namedItem("startMinute");
  const startPeriodEl = form.elements.namedItem("startPeriod");
  const endHourEl = form.elements.namedItem("endHour");
  const endMinEl = form.elements.namedItem("endMinute");
  const endPeriodEl = form.elements.namedItem("endPeriod");
  const previewEl = dialog.querySelector("#slotTimePreview");
  const resetBtn = dialog.querySelector("#resetSlotTimeBtn");
  const enableCheckbox = form.elements.namedItem("enableSlot");

  const getStartMinute = () => hour12ToMinute(startHourEl.value, startMinEl.value, startPeriodEl.value);
  const getEndMinute = () => hour12ToMinute(endHourEl.value, endMinEl.value, endPeriodEl.value);
  const setTimePicker = (prefix, parts) => {
    form.elements.namedItem(`${prefix}Hour`).value = String(parts.hour);
    form.elements.namedItem(`${prefix}Minute`).value = String(parts.minute);
    form.elements.namedItem(`${prefix}Period`).value = parts.period;
  };

  const updatePreview = () => {
    const startMin = getStartMinute();
    const endMin = getEndMinute();
    if (resetBtn) {
      resetBtn.disabled = startMin === defaultStartMin && endMin === defaultEndMin;
    }
    if (startMin === null || endMin === null) {
      previewEl.className = "slot-time-preview tone-error";
      previewEl.textContent = "Choose both start and end times.";
      return;
    }
    if (endMin <= startMin) {
      previewEl.className = "slot-time-preview tone-error";
      previewEl.textContent = "End time must be after start time.";
      return;
    }
    const nextStartDate = istDateFromMinute(dateKey, startMin);
    const nextEndDate = istDateFromMinute(dateKey, endMin);
    const duration = endMin - startMin;
    const rangeLabel = `${formatIstTime(nextStartDate)} – ${formatIstTime(nextEndDate)}`;
    const overlaps = otherSlots.filter(other => {
      const oStart = toDate(other.startsAt)?.getTime() || 0;
      const oEnd = toDate(other.endsAt)?.getTime() || 0;
      return oStart && oEnd && nextStartDate.getTime() < oEnd && nextEndDate.getTime() > oStart;
    });
    const isPast = nextEndDate.getTime() <= Date.now();
    const disabledNote = isCurrentlyDisabled && !isPast && !enableCheckbox?.checked
      ? " · Currently closed (check Enable below to reopen)"
      : "";
    if (overlaps.length) {
      previewEl.className = "slot-time-preview tone-warn";
      previewEl.textContent = `${rangeLabel} (${duration} min) · Overlaps with ${overlaps.map(o => formatSlotTimeRange(o)).join(", ")}${disabledNote}`;
    } else if (isPast) {
      previewEl.className = "slot-time-preview tone-warn";
      previewEl.textContent = `${rangeLabel} (${duration} min) · Already in the past for today`;
    } else if (disabledNote) {
      previewEl.className = "slot-time-preview tone-warn";
      previewEl.textContent = `${rangeLabel} (${duration} min)${disabledNote}`;
    } else {
      previewEl.className = "slot-time-preview tone-ok";
      previewEl.textContent = `${rangeLabel} (${duration} min)`;
    }
  };

  [startHourEl, startMinEl, startPeriodEl, endHourEl, endMinEl, endPeriodEl].forEach(el => {
    el.addEventListener("change", updatePreview);
  });
  enableCheckbox?.addEventListener("change", updatePreview);
  resetBtn?.addEventListener("click", () => {
    setTimePicker("start", defaultStart12);
    setTimePicker("end", defaultEnd12);
    updatePreview();
  });
  updatePreview();

  dialog.querySelector("#cancelCapBtn").onclick = () => dialog.close();
  form.onsubmit = async event => {
    event.preventDefault();
    const startMin = getStartMinute();
    const endMin = getEndMinute();
    if (startMin === null || endMin === null) {
      notify("Select valid start and end times (12-hour format).", true);
      return;
    }
    if (endMin <= startMin) {
      notify("End time must be after start time.", true);
      return;
    }
    const nextCap = Number(form.elements.namedItem("capacity").value);
    if (!Number.isInteger(nextCap) || nextCap < minCapacity || nextCap > 100) {
      notify(`Capacity must be a whole number between ${minCapacity} and 100.`, true);
      return;
    }
    const nextStartsAt = istDateFromMinute(dateKey, startMin);
    const nextEndsAt = istDateFromMinute(dateKey, endMin);
    const nextLabel = `${formatIstTime(nextStartsAt)} – ${formatIstTime(nextEndsAt)}`;
    const saveAsDefault = Boolean(form.elements.namedItem("saveAsDefault")?.checked);
    const enableSlot = Boolean(form.elements.namedItem("enableSlot")?.checked);
    if (enableSlot && nextEndsAt.getTime() <= Date.now()) {
      notify("Cannot enable a slot whose end time has already passed today.", true);
      return;
    }
    const nextAvailable = isCurrentlyDisabled ? enableSlot : true;
    const submitBtn = form.querySelector("button[type=submit]");
    submitBtn.disabled = true;
    try {
      const slotKey = String(slot.slotKey || "").trim();
      const nextCapacities = slotKey
        ? { ...(canteenSettings.slotCapacities || {}), [slotKey]: nextCap }
        : { ...(canteenSettings.slotCapacities || {}) };
      const localSlotTimes = { ...(canteenSettings.slotTimes || {}) };
      const updates = [
        updateDoc(doc(db, "pickupSlots", slot.id), {
          startsAt: nextStartsAt,
          endsAt: nextEndsAt,
          label: nextLabel,
          capacity: nextCap,
          isAvailable: nextAvailable,
          updatedAt: serverTimestamp()
        })
      ];
      if (slotKey) {
        const settingsPayload = {
          slotCapacities: nextCapacities,
          updatedAt: serverTimestamp()
        };
        if (saveAsDefault) {
          const matchesDefault = defaultSpec
            && startMin === defaultSpec.startMinute
            && endMin === defaultSpec.endMinute;
          if (matchesDefault) {
            settingsPayload.slotTimes = { [slotKey]: deleteField() };
            delete localSlotTimes[slotKey];
          } else {
            const override = { startTime: formatMinuteHHMM(startMin), endTime: formatMinuteHHMM(endMin) };
            settingsPayload.slotTimes = { [slotKey]: override };
            localSlotTimes[slotKey] = override;
          }
        }
        updates.push(setDoc(doc(db, "settings", "canteen"), settingsPayload, { merge: true }));
      }
      await Promise.all(updates);
      canteenSettings = {
        ...canteenSettings,
        slotCapacities: nextCapacities,
        slotTimes: localSlotTimes
      };
      dialog.close();
      notify(`Updated slot to ${nextLabel} (capacity ${nextCap}).`);
    } catch (error) {
      notify(`Could not update pickup slot: ${error.message}`, true);
      submitBtn.disabled = false;
    }
  };
  dialog.addEventListener("close", () => dialog.remove());
  dialog.showModal();
  icons();
}

async function clearSingleSlot(slot) {
  const pending = activeOrdersForSlot(slot);
  if (pending.length > 0) {
    openPendingOrdersBlockerModal([{ slot, pending }], `${formatSlotTimeRange(slot)} has unfinished orders`);
    return;
  }
  const completed = completedOrdersForSlot(slot);
  const booked = Number(slot.bookedOrders) || 0;
  if (booked === 0 && completed.length === 0) {
    notify(`No completed bookings to clear for ${formatSlotTimeRange(slot)}.`);
    return;
  }
  const expired = isSlotExpired(slot);
  const confirmed = await showAdminConfirm({
    title: "Clear today's completed slot bookings?",
    message: `Archive ${completed.length || booked} completed booking(s) for ${formatSlotTimeRange(slot)} and reset its counter? Student order history, payments, and analytics are preserved.${expired ? " Because this slot has ended, it will stay closed for the rest of today." : ""}`,
    confirmLabel: "Yes, Clear",
    cancelLabel: "No, Cancel",
    danger: true
  });
  if (!confirmed) return;

  try {
    const slotRef = doc(db, "pickupSlots", slot.id);
    const archiveRef = doc(db, "slotArchives", `${slot.id}_${Date.now()}`);
    await runTransaction(db, async transaction => {
      const snap = await transaction.get(slotRef);
      if (!snap.exists()) return;
      const current = snap.data();
      transaction.set(archiveRef, {
        slotId: slot.id,
        dateKey: current.dateKey || getIstDateKey(new Date()),
        slotKey: current.slotKey || "",
        breakName: current.breakName || "",
        label: current.label || formatSlotTimeRange(slot),
        capacity: Number(current.capacity) || DEFAULT_SLOT_CAPACITY,
        archivedBookedOrders: Number(current.bookedOrders) || 0,
        completedOrderIds: completed.map(order => order.id),
        completedOrderCount: completed.length,
        clearedBy: adminUser?.uid || "",
        clearedAt: serverTimestamp()
      });
      transaction.update(slotRef, {
        bookedOrders: 0,
        isAvailable: expired ? false : current.isAvailable !== false,
        clearedAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
    });
    notify(`Cleared ${formatSlotTimeRange(slot)}. Reservations were archived and order history is preserved.`);
  } catch (error) {
    notify(`Could not clear slot bookings: ${error.message}`, true);
  }
}

async function clearAllCompletedTodaySlots() {
  const daily = todaySlots();
  const withActivity = daily.filter(slot =>
    (Number(slot.bookedOrders) || 0) > 0 || completedOrdersForSlot(slot).length > 0
  );
  if (!withActivity.length) {
    notify("There are no completed slot bookings to clear today.");
    return;
  }
  const eligible = [];
  const blocked = [];
  for (const slot of withActivity) {
    const pending = activeOrdersForSlot(slot);
    if (pending.length > 0) blocked.push({ slot, pending });
    else eligible.push({ slot, completed: completedOrdersForSlot(slot) });
  }
  if (!eligible.length && blocked.length > 0) {
    openPendingOrdersBlockerModal(blocked, "Unfinished orders must be resolved first");
    return;
  }
  const totalCompleted = eligible.reduce((sum, entry) => sum + (entry.completed.length || Number(entry.slot.bookedOrders) || 0), 0);
  const blockedNote = blocked.length
    ? ` ${blocked.length} slot(s) with unfinished orders will be skipped and kept intact.`
    : "";
  const confirmed = await showAdminConfirm({
    title: "Clear today's completed slot bookings?",
    message: `Archive ${totalCompleted} completed booking(s) across ${eligible.length} slot(s) and reset their booking counts? Order history, payments, and analytics are preserved. Expired slots stay closed for the rest of today.${blockedNote}`,
    confirmLabel: "Yes, Clear",
    cancelLabel: "No, Cancel",
    danger: true
  });
  if (!confirmed) return;

  try {
    const now = new Date();
    const stamp = Date.now();
    const batch = writeBatch(db);
    eligible.forEach(({ slot, completed }, index) => {
      const archiveRef = doc(db, "slotArchives", `${slot.id}_${stamp}_${index}`);
      batch.set(archiveRef, {
        slotId: slot.id,
        dateKey: slot.dateKey || getIstDateKey(now),
        slotKey: slot.slotKey || "",
        breakName: slot.breakName || "",
        label: slot.label || formatSlotTimeRange(slot),
        capacity: Number(slot.capacity) || DEFAULT_SLOT_CAPACITY,
        archivedBookedOrders: Number(slot.bookedOrders) || 0,
        completedOrderIds: completed.map(order => order.id),
        completedOrderCount: completed.length,
        clearedBy: adminUser?.uid || "",
        clearedAt: serverTimestamp()
      });
      batch.update(doc(db, "pickupSlots", slot.id), {
        bookedOrders: 0,
        isAvailable: isSlotExpired(slot, now) ? false : slot.isAvailable !== false,
        clearedAt: serverTimestamp(),
        updatedAt: serverTimestamp()
      });
    });
    await batch.commit();
    notify(`Archived and cleared ${eligible.length} slot(s).${blocked.length ? ` ${blocked.length} slot(s) with pending orders were skipped.` : ""}`);
  } catch (error) {
    notify(`Could not clear completed bookings: ${error.message}`, true);
  }
}

function buildKitchenOverviewWidget() {
  const { entries, summary } = computeKitchenSchedule({
    orders,
    slots,
    settings: canteenSettings,
    now: new Date()
  });
  const top = entries.slice(0, 4);
  return `<section class="kitchen-overview-widget">
    <div class="today-slots-head">
      <div>
        <h2>Kitchen Preparation Queue</h2>
        <small>Deadline-sorted using actual slot times & prepMinutes · Staff confirms every status change</small>
      </div>
      <button type="button" class="text-button" data-go-kitchen>Open Kitchen Scheduler →</button>
    </div>
    <div class="kitchen-stat-strip">
      <div><span>Awaiting</span><strong>${summary.awaitingPrep}</strong></div>
      <div class="tone-orange"><span>Start Now/Soon</span><strong>${summary.startNow}</strong></div>
      <div class="tone-red"><span>At Risk</span><strong>${summary.atRisk}</strong></div>
      <div class="tone-blue"><span>Preparing</span><strong>${summary.preparing}</strong></div>
      <div class="tone-green"><span>Ready</span><strong>${summary.ready}</strong></div>
    </div>
    ${top.length ? `<div class="table-scroll"><table class="admin-table"><thead><tr><th>Token</th><th>Items</th><th>Pickup</th><th>Start By</th><th>Countdown</th><th>Priority</th></tr></thead><tbody>${top.map(entry => `<tr>
      <td><strong>#${escapeHtml(token(entry.order))}</strong></td>
      <td>${Object.values(entry.order.items || {}).map(i => `${escapeHtml(i.name)} × ${i.quantity}`).join(", ")}</td>
      <td>${escapeHtml(entry.pickupLabel)}</td>
      <td>${entry.recommendedStart ? escapeHtml(formatIstTime(entry.recommendedStart)) : "—"}</td>
      <td data-countdown-target="${Number.isFinite(entry.countdownMs) ? entry.countdownMs : ""}" data-countdown-status="${escapeHtml(entry.order.status)}">${escapeHtml(entry.countdownText)}</td>
      <td><span class="kitchen-priority-pill tone-${entry.priorityTone}">${escapeHtml(entry.priorityLabel)}</span></td>
    </tr>`).join("")}</tbody></table></div>` : `<p class="admin-empty">No active kitchen orders awaiting preparation right now.</p>`}
  </section>`;
}

function renderKitchen() {
  const { entries, summary, config } = computeKitchenSchedule({
    orders,
    slots,
    settings: canteenSettings,
    now: new Date()
  });
  const rows = entries.map(entry => {
    const order = entry.order;
    const next = {
      "Order Placed": "Confirmed",
      Confirmed: "Preparing",
      Preparing: "Ready to Collect",
      "Ready to Collect": "Collected"
    }[order.status];
    const canReject = ["Order Placed", "Confirmed"].includes(order.status);
    const itemsText = Object.values(order.items || {})
      .map(item => `${escapeHtml(item.name)} × ${item.quantity}`)
      .join("<br>");
    return `<tr>
      <td><strong>#${escapeHtml(token(order))}</strong><br><small class="muted-cell">${escapeHtml(order.customerName || "Customer")}</small></td>
      <td>${itemsText || "—"}</td>
      <td>${escapeHtml(entry.pickupLabel)}<br><small class="muted-cell">${escapeHtml(resolveOrderBreakName(order) || "")}</small></td>
      <td>${entry.prepMinutes} min<br><small class="muted-cell">+${config.kitchenBufferMinutes}m buffer</small></td>
      <td>${entry.recommendedStart ? escapeHtml(formatIstTime(entry.recommendedStart)) : "—"}</td>
      <td class="kitchen-countdown-cell" data-countdown-target="${Number.isFinite(entry.countdownMs) ? entry.countdownMs : ""}" data-countdown-status="${escapeHtml(order.status)}">${escapeHtml(entry.countdownText)}</td>
      <td><span class="kitchen-priority-pill tone-${entry.priorityTone}">${escapeHtml(entry.priorityLabel)}</span></td>
      <td><span class="availability-pill ${ACTIVE_ORDER_STATUSES.includes(order.status) ? "" : "disabled"}">${escapeHtml(order.status)}</span></td>
      <td><div class="kitchen-actions">
        ${next ? `<button type="button" class="admin-primary kitchen-action-btn" data-kitchen-advance="${escapeHtml(order.id)}" data-status="${escapeHtml(next)}">${escapeHtml(next === "Ready to Collect" ? "Mark Ready" : next)}</button>` : ""}
        ${canReject ? `<button type="button" class="admin-reject kitchen-reject-btn" data-kitchen-reject="${escapeHtml(order.id)}">Reject</button>` : ""}
      </div></td>
    </tr>`;
  }).join("");

  content.innerHTML = `<div id="adminNotice" class="admin-notice" hidden></div>
    <div class="admin-title">
      <div>
        <h1>Kitchen Preparation Scheduler</h1>
        <small>Latest prep start = Pickup slot start − (prepMinutes + ${config.kitchenBufferMinutes} min buffer) · Live countdown updates locally</small>
      </div>
      <div class="slot-admin-title-actions">
        <button type="button" class="text-button" data-go-settings>Tune buffer & counters →</button>
      </div>
    </div>
    <div class="slot-summary-grid">
      <div class="slot-summary-card"><span>Awaiting prep</span><strong>${summary.awaitingPrep}</strong></div>
      <div class="slot-summary-card tone-orange"><span>Start Now / Soon</span><strong>${summary.startNow}</strong></div>
      <div class="slot-summary-card"><span>Upcoming</span><strong>${summary.upcoming}</strong></div>
      <div class="slot-summary-card tone-red"><span>At Risk</span><strong>${summary.atRisk}</strong></div>
      <div class="slot-summary-card tone-blue"><span>Preparing</span><strong>${summary.preparing}</strong></div>
      <div class="slot-summary-card tone-green"><span>Ready</span><strong>${summary.ready}</strong></div>
    </div>
    <section class="table-card table-scroll">
      ${entries.length
      ? `<table class="admin-table kitchen-table"><thead><tr><th>Token</th><th>Items</th><th>Pickup slot</th><th>Est. prep</th><th>Start by</th><th>Countdown</th><th>Priority</th><th>Status</th><th>Action</th></tr></thead><tbody>${rows}</tbody></table>`
      : `<p class="admin-empty">No active orders in the kitchen queue. Cancelled, rejected, and collected orders are excluded.</p>`}
      <p class="kitchen-assumption-note"><strong>Scheduling assumption:</strong> Estimates use each order's <code>prepMinutes</code> (longest dish in the order) plus the configured ${config.kitchenBufferMinutes} min buffer. This does not assume all meals cook in parallel or guarantee readiness — staff manually updates order status.</p>
    </section>`;

  content.querySelector("[data-go-settings]")?.addEventListener("click", () => showPanel("settings"));
  content.querySelectorAll("[data-kitchen-advance]").forEach(btn => btn.onclick = async () => {
    btn.disabled = true;
    try {
      await advanceFirestoreOrder(btn.dataset.kitchenAdvance, btn.dataset.status);
    } catch (error) {
      notify(`Could not update order: ${error.message}`, true);
      btn.disabled = false;
    }
  });
  content.querySelectorAll("[data-kitchen-reject]").forEach(btn => btn.onclick = async () => {
    btn.disabled = true;
    try {
      await rejectFirestoreOrder(btn.dataset.kitchenReject, adminUser.uid);
      notify("Order rejected, stock/slot released, and full demo refund issued.");
    } catch (error) {
      notify(`Could not reject order: ${error.message}`, true);
      btn.disabled = false;
    }
  });
  startKitchenTicker();
  icons();
}

function startKitchenTicker() {
  if (kitchenTickerId) window.clearInterval(kitchenTickerId);
  kitchenTickerId = window.setInterval(() => {
    if (activePanel !== "kitchen" && activePanel !== "overview") return;
    const nowMs = Date.now();
    content.querySelectorAll("[data-countdown-target]").forEach(cell => {
      const target = Number(cell.dataset.countdownTarget);
      const status = cell.dataset.countdownStatus;
      if (status === "Ready to Collect") {
        cell.textContent = "Ready";
        return;
      }
      if (Number.isFinite(target) && target > 0) {
        cell.textContent = formatCountdown(target, nowMs);
      }
    });
  }, 1000);
}

function renderOverview() {
  const count = status => orders.filter(order => order.status === status).length;
  const demoRevenue = payments
    .filter(payment => ["Simulated", "Paid"].includes(payment.paymentStatus))
    .reduce((sum, payment) => sum + (Number(payment.amount) || 0), 0);
  content.innerHTML = `<div id="adminNotice" class="admin-notice" hidden></div>
    <div class="admin-title"><div><h1>Today’s overview</h1><small>Live Firestore dashboard · Asia/Kolkata</small><span class="open-pill ${canteenSettings.isOpen === false ? "closed" : ""}">${canteenSettings.isOpen === false ? "Canteen closed" : "Canteen open"}</span></div><div class="overview-actions"><button class="admin-primary canteen-toggle ${canteenSettings.isOpen === false ? "closed" : ""}" id="canteenToggle">${canteenSettings.isOpen === false ? "Open canteen" : "Close canteen"}</button><button class="admin-primary" id="initializeDemo" ${dataReady ? "" : "disabled"}>Initialize demo data</button></div></div>
    <div class="stat-grid">
      ${[
      ["Orders", orders.length, "clipboard-list"],
      ["Preparing", count("Preparing"), "cooking-pot"],
      ["Ready", count("Ready to Collect"), "bell-ring"],
      ["Demo revenue", rupees(demoRevenue), "indian-rupee"]
    ].map(item => `<div class="stat-card"><div class="stat-card-head"><span>${item[0]}</span><i data-lucide="${item[2]}"></i></div><strong>${item[1]}</strong><small>Realtime Firestore data</small></div>`).join("")}
    </div>
    ${buildKitchenOverviewWidget()}
    ${buildTodaySlotsSectionMarkup({ showManageLink: true })}
    <div class="admin-grid" style="grid-template-columns:1fr"><section class="table-card table-scroll"><h3>Recent orders</h3>${renderOrderTable(sortedOrders().slice(0, 8))}</section></div>`;
  document.getElementById("initializeDemo").onclick = initializeDemoData;
  document.getElementById("canteenToggle").onclick = event => toggleCanteenStatus(event.currentTarget);
  content.querySelector("[data-go-kitchen]")?.addEventListener("click", () => showPanel("kitchen"));
  bindTodaySlotsHandlers();
  startKitchenTicker();
  icons();
}

function resolveOrderContact(order) {
  const userProfile = students.find(item => item.id === order.userId);
  const phone = String(order.customerPhone || userProfile?.phone || "").trim();
  if (phone) {
    return {
      type: "phone",
      text: phone,
      markup: `<a class="order-customer-phone" href="tel:${escapeHtml(phone)}">${escapeHtml(phone)}</a>`
    };
  }
  const roll = String(order.customerRollNumber || userProfile?.rollNumber || "").trim();
  if (roll) {
    return {
      type: "pin",
      text: `PIN: ${roll}`,
      markup: `<span class="order-customer-pin">PIN: ${escapeHtml(roll)}</span>`
    };
  }
  return {
    type: "none",
    text: "No phone / PIN",
    markup: `<span class="order-customer-phone">No phone / PIN</span>`
  };
}

function resolveOrderBreakName(order) {
  const explicit = String(order.breakName || "").trim();
  if (explicit) return explicit;
  const matchedSlot = slots.find(item => item.id === order.pickupSlotId);
  if (matchedSlot?.breakName) return matchedSlot.breakName;
  const label = String(order.pickupSlot || "").toLowerCase();
  if (label.includes("morning")) return "Morning Break";
  if (label.includes("lunch")) return "Lunch Break";
  if (/\b11:(3\d|4\d)\s*am\b/i.test(label)) return "Morning Break";
  if (/\b(12:\d\d|1:[0-3]\d)\s*pm\b/i.test(label)) return "Lunch Break";
  return "";
}

function renderOrderTable(list) {
  if (!list.length) return `<p class="admin-empty">No Firestore orders yet.</p>`;
  return `<table class="admin-table"><thead><tr><th>Token</th><th>Customer</th><th>Break</th><th>Pickup</th><th>Status</th><th>Total</th></tr></thead><tbody>${list.map(order => {
    const contact = resolveOrderContact(order);
    const breakName = resolveOrderBreakName(order);
    return `<tr><td>${escapeHtml(token(order))}</td><td><div>${escapeHtml(order.customerName || order.studentName || "Customer")}</div><small>${contact.markup}</small></td><td>${breakName ? `<span class="order-break-pill ${breakName.toLowerCase().includes("lunch") ? "lunch" : "morning"}">${escapeHtml(breakName)}</span>` : "—"}</td><td>${escapeHtml(order.pickupSlot || "")}</td><td>${escapeHtml(order.status)}</td><td>${rupees(order.totalAmount || 0)}</td></tr>`;
  }).join("")}</tbody></table>`;
}

function renderOrders() {
  const statuses = ["Order Placed", "Confirmed", "Preparing", "Ready to Collect", "Collected"];
  const columns = statuses.map(status => {
    const items = sortedOrders().filter(order => order.status === status);
    return `<section class="kanban-col"><h3>${escapeHtml(status)} · ${items.length}</h3>${items.map(order => {
      const next = {
        "Order Placed": "Confirmed",
        "Confirmed": "Preparing",
        "Preparing": "Ready to Collect",
        "Ready to Collect": "Collected"
      }[status];
      const canReject = ["Order Placed", "Confirmed"].includes(status);
      const contents = Object.values(order.items || {}).map(item => `${escapeHtml(item.name)} × ${item.quantity}`).join("<br>");
      const customerName = order.customerName || order.studentName || "Customer";
      const contact = resolveOrderContact(order);
      const breakName = resolveOrderBreakName(order);
      const breakPill = breakName
        ? `<span class="order-break-pill ${breakName.toLowerCase().includes("lunch") ? "lunch" : "morning"}">${escapeHtml(breakName)}</span>`
        : "";
      const paymentMethod = paymentMethodLabel(order.paymentMethod);
      return `<article class="order-ticket" data-order-card="${escapeHtml(order.id)}"><div class="order-ticket-heading"><strong>Order ${escapeHtml(token(order))}</strong><span>${rupees(order.totalAmount || 0)}</span></div><div class="order-customer-info"><b>${escapeHtml(customerName)}</b>${contact.markup}</div><small class="order-ticket-id">Order ID: ${escapeHtml(order.id)}</small><p>${contents}<br>${breakPill}${breakPill ? " " : ""}${escapeHtml(order.pickupSlot || "")}</p><small>${escapeHtml(paymentMethod)} · ${escapeHtml(order.paymentStatus)}</small>${canReject ? `<button class="admin-reject" data-reject="${escapeHtml(order.id)}">Reject & release stock</button>` : ""}<div class="ticket-actions">${next ? `<button data-advance="${escapeHtml(order.id)}" data-status="${escapeHtml(next)}">${escapeHtml(next)}</button>` : ""}</div></article>`;
    }).join("")}</section>`;
  }).join("");
  content.innerHTML = `<div id="adminNotice" class="admin-notice" hidden></div><div class="admin-title"><div><h1>Live order board</h1><small>Changes sync from Firestore snapshots</small></div><div class="admin-order-actions"><button id="reconcileQueue" class="admin-primary">Reconcile public queue</button><button id="deleteAllOrders" class="admin-danger" ${orders.length ? "" : "disabled"}>Delete all orders</button></div></div><div class="kanban">${columns}</div>`;
  document.getElementById("reconcileQueue").onclick = () => publishQueue({ changedOnly: false });
  document.getElementById("deleteAllOrders").onclick = deleteAllOrders;
  content.querySelectorAll("[data-advance]").forEach(button => button.onclick = async () => {
    button.disabled = true;
    try {
      await advanceFirestoreOrder(button.dataset.advance, button.dataset.status);
    } catch (error) {
      notify(`Could not update this order: ${error.message}`, true);
      button.disabled = false;
    }
  });
  content.querySelectorAll("[data-reject]").forEach(button => button.onclick = async () => {
    button.disabled = true;
    try {
      await rejectFirestoreOrder(button.dataset.reject, adminUser.uid);
      notify("Order rejected, stock/slot released, and full demo refund issued.");
    } catch (error) {
      notify(`Could not reject order: ${error.message}`, true);
      button.disabled = false;
    }
  });
  focusPendingAdminOrder();
  icons();
}

function focusPendingAdminOrder() {
  if (!pendingAdminOrderId) return;
  const orderCard = [...content.querySelectorAll("[data-order-card]")]
    .find(card => card.dataset.orderCard === pendingAdminOrderId);
  if (!orderCard) return;
  pendingAdminOrderId = null;
  window.requestAnimationFrame(() => {
    orderCard.scrollIntoView({ behavior: "smooth", block: "center" });
    orderCard.classList.add("notification-highlight");
    window.setTimeout(() => orderCard.classList.remove("notification-highlight"), 2200);
  });
}

async function deleteAllOrders() {
  const confirmed = await showAdminConfirm({
    title: "Delete all orders?",
    message: `This permanently deletes ${orders.length} order records and their public queue tokens. Payment records, menu stock, pickup slots, and the order counter remain unchanged.`,
    confirmLabel: "Yes, Delete",
    cancelLabel: "No, Cancel",
    danger: true
  });
  if (!confirmed) return;

  const button = document.getElementById("deleteAllOrders");
  if (button) {
    button.disabled = true;
    button.textContent = "Deleting…";
  }
  orders = [];
  await queueSync.catch(() => { });
  try {
    const [orderSnapshot, queueSnapshot] = await Promise.all([
      getDocs(collection(db, "orders")),
      getDocs(collection(db, "liveQueue"))
    ]);
    const queueDocs = queueSnapshot.docs.filter(snapshot => snapshot.id !== "summary");
    const refs = [
      ...orderSnapshot.docs.map(snapshot => snapshot.ref),
      ...queueDocs.map(snapshot => snapshot.ref)
    ];
    for (let offset = 0; offset < refs.length; offset += 450) {
      const batch = writeBatch(db);
      refs.slice(offset, offset + 450).forEach(ref => batch.delete(ref));
      await batch.commit();
    }
    orders = [];
    lastQueueState = new Map();
    await publishPublicQueue([], { isOpen: canteenSettings.isOpen !== false });
    renderOrders();
    notify(`Deleted ${orderSnapshot.size} order records. Payment history, menu stock, pickup slots, and counter were preserved.`);
  } catch (error) {
    const deleteError = error.message;
    try {
      const orderSnapshot = await getDocs(collection(db, "orders"));
      orders = orderSnapshot.docs.map(snapshot => ({ id: snapshot.id, ...snapshot.data() }));
      renderOrders();
      publishQueue({ changedOnly: false, silent: true });
      notify(`Could not finish deleting order records: ${deleteError}. Check Firestore rules; some batches may already have completed.`, true);
    } catch (refreshError) {
      notify(`Delete failed and the current order list could not be refreshed: ${refreshError.message}`, true);
    }
  }
}

function renderMenu() {
  const categories = [...new Set([...demoMenuItems, ...menuItems].map(item => item.category).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b));
  const categoryOptions = categories.map(category =>
    `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`
  ).join("");
  const availableCount = menuItems.filter(item => item.available && item.stock > 0).length;
  const lowStockCount = menuItems.filter(item => item.stock > 0 && item.stock <= 5).length;
  content.innerHTML = `<div id="adminNotice" class="admin-notice" hidden></div><div class="admin-title"><div><h1>Menu management</h1><small>Firestore menu items update for students in realtime</small></div><button class="admin-primary" id="newMenuItem">+ Add food item</button></div>
    <div class="menu-admin-stats"><div><strong>${menuItems.length}</strong><span>Menu items</span></div><div><strong>${availableCount}</strong><span>Available now</span></div><div><strong>${lowStockCount}</strong><span>Low stock (1–5)</span></div></div>
    <form class="menu-editor" id="menuEditor" hidden><input name="editId" type="hidden"><label><span>Food name</span><input name="name" placeholder="e.g. Masala dosa" required maxlength="80"></label><label><span>Category</span><select name="category" required><option value="" disabled selected>Choose category</option>${categoryOptions}</select></label><label><span>Price (₹)</span><input name="price" type="number" min="1" step="1" placeholder="Price ₹" required></label><label><span>Prep time (minutes)</span><input name="prepTime" type="number" min="1" max="1440" step="1" placeholder="Prep minutes" required></label><label><span>Available stock</span><input name="stock" type="number" min="0" step="1" placeholder="Stock" required></label><label><span>Food image URL</span><input name="imageUrl" type="url" placeholder="HTTPS food image URL" required></label><div class="image-preview" id="imagePreview" hidden><img id="imagePreviewPhoto" alt="Food image preview"><span id="imagePreviewStatus">Loading preview…</span></div><label class="menu-veg-toggle"><input name="isVeg" type="checkbox" checked> Vegetarian</label><div class="menu-form-actions"><button class="admin-primary" type="submit">Save menu item</button><button class="text-button" id="cancelMenuEdit" type="button">Cancel</button></div></form>
    <section class="table-card table-scroll"><table class="admin-table menu-admin-table"><thead><tr><th>Food item</th><th>Category</th><th>Price</th><th>Prep</th><th>Stock</th><th>Type</th><th>Status</th><th>Actions</th></tr></thead><tbody>${menuItems.map(item => `<tr><td><div class="admin-menu-item"><img src="${escapeHtml(item.imageUrl || "")}" alt="" loading="lazy" onerror="this.style.visibility='hidden'"><strong>${escapeHtml(item.name)}</strong></div></td><td>${escapeHtml(item.category || "—")}</td><td>${rupees(item.price)}</td><td>${Number(item.prepTime) || 0} min</td><td><span class="${item.stock > 0 && item.stock <= 5 ? "low-stock" : ""}">${Number(item.stock) || 0}</span></td><td>${item.isVeg ? "Veg" : "Non-veg"}</td><td><span class="availability-pill ${item.available && item.stock > 0 ? "" : "disabled"}">${item.available && item.stock > 0 ? "Available" : "Unavailable"}</span></td><td><div class="menu-row-actions"><button class="text-button" data-edit-menu="${escapeHtml(item.id)}">Edit</button><button class="text-button" data-toggle-menu="${escapeHtml(item.id)}">${item.available ? "Disable" : "Enable"}</button></div></td></tr>`).join("")}</tbody></table>${menuItems.length ? "" : "<p class='admin-empty'>No menu items found. Use Initialize demo menu & slots from Overview.</p>"}</section>`;
  const editor = document.getElementById("menuEditor");
  const preview = document.getElementById("imagePreview");
  const previewPhoto = document.getElementById("imagePreviewPhoto");
  const previewStatus = document.getElementById("imagePreviewStatus");
  let imageValid = false;
  const previewImage = url => {
    imageValid = false;
    preview.hidden = false;
    previewStatus.textContent = "Loading preview…";
    if (!/^https:\/\/.+/i.test(url)) {
      previewStatus.textContent = "Use a valid HTTPS image URL.";
      previewPhoto.removeAttribute("src");
      return;
    }
    if (previewPhoto.getAttribute("src") === url && previewPhoto.complete && previewPhoto.naturalWidth > 0) {
      imageValid = true;
      previewStatus.textContent = "Image preview ready";
      return;
    }
    previewPhoto.onload = () => {
      imageValid = true;
      previewStatus.textContent = "Image preview ready";
    };
    previewPhoto.onerror = () => {
      imageValid = false;
      previewStatus.textContent = "Could not load this image. Check the URL.";
    };
    previewPhoto.src = url;
  };
  editor.elements.namedItem("imageUrl").oninput = event => previewImage(event.target.value.trim());
  document.getElementById("newMenuItem").onclick = () => {
    editor.reset();
    editor.elements.namedItem("editId").value = "";
    editor.elements.namedItem("category").value = "";
    preview.hidden = true;
    previewPhoto.removeAttribute("src");
    imageValid = false;
    editor.hidden = false;
  };
  document.getElementById("cancelMenuEdit").onclick = () => {
    editor.reset();
    editor.hidden = true;
    preview.hidden = true;
    previewPhoto.removeAttribute("src");
    imageValid = false;
  };
  editor.onsubmit = async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const imageUrl = String(values.get("imageUrl")).trim();
    const price = Number(values.get("price"));
    const prepTime = Number(values.get("prepTime"));
    const stock = Number(values.get("stock"));
    if (!/^https:\/\/.+/i.test(imageUrl) || !imageValid) {
      notify("Enter a valid HTTPS food image URL and wait for its preview before saving.", true);
      return;
    }
    if (!Number.isInteger(price) || price < 1 || !Number.isInteger(prepTime) || prepTime < 1
      || prepTime > 1440 || !Number.isInteger(stock) || stock < 0) {
      notify("Price and stock must be whole numbers; prep time must be between 1 and 1440 minutes.", true);
      return;
    }
    const itemId = String(values.get("editId"));
    const data = {
      name: String(values.get("name")).trim(),
      category: String(values.get("category")).trim(),
      price,
      prepTime,
      stock,
      imageUrl,
      isVeg: values.has("isVeg"),
      updatedAt: serverTimestamp()
    };
    try {
      if (itemId) await updateDoc(doc(db, "menuItems", itemId), data);
      else await setDoc(doc(collection(db, "menuItems")), { ...data, available: true, rating: null });
      form.reset();
      editor.hidden = true;
      preview.hidden = true;
      notify(itemId ? "Menu item updated." : "Menu item added.");
    } catch (error) {
      notify(`Could not save menu item: ${error.message}`, true);
    }
  };
  content.querySelectorAll("[data-edit-menu]").forEach(button => button.onclick = () => {
    const item = menuItems.find(entry => entry.id === button.dataset.editMenu);
    if (!item) return;
    editor.elements.namedItem("editId").value = item.id;
    editor.elements.namedItem("name").value = item.name;
    editor.elements.namedItem("category").value = item.category;
    editor.elements.namedItem("price").value = item.price;
    editor.elements.namedItem("prepTime").value = item.prepTime;
    editor.elements.namedItem("stock").value = item.stock;
    editor.elements.namedItem("imageUrl").value = item.imageUrl;
    editor.elements.namedItem("isVeg").checked = !!item.isVeg;
    previewImage(item.imageUrl);
    editor.hidden = false;
    editor.scrollIntoView({ behavior: "smooth", block: "center" });
  });
  content.querySelectorAll("[data-toggle-menu]").forEach(button => button.onclick = async () => {
    const item = menuItems.find(entry => entry.id === button.dataset.toggleMenu);
    if (!item) return;
    try {
      await updateDoc(doc(db, "menuItems", item.id), { available: !item.available, updatedAt: serverTimestamp() });
      notify(`${item.name} is now ${!item.available ? "available" : "disabled"}.`);
    } catch (error) {
      notify(`Could not update menu availability: ${error.message}`, true);
    }
  });
}

function renderSlots() {
  content.innerHTML = `<div id="adminNotice" class="admin-notice" hidden></div>
    <div class="admin-title">
      <div>
        <h1>Pickup Slots</h1>
        <small>Only today’s 5 fixed daily slots are shown · Asia/Kolkata (IST)</small>
      </div>
      <div class="slot-admin-title-actions">
        <button class="admin-primary canteen-toggle ${canteenSettings.isOpen === false ? "closed" : ""}" id="slotCanteenToggle">${canteenSettings.isOpen === false ? "Open canteen" : "Close canteen"}</button>
      </div>
    </div>
    ${buildTodaySlotsSectionMarkup({ showManageLink: false })}`;
  document.getElementById("slotCanteenToggle").onclick = event => toggleCanteenStatus(event.currentTarget);
  bindTodaySlotsHandlers();
  icons();
}

function renderPayments() {
  const netDemoRevenue = payments
    .filter(p => ["Simulated", "Paid"].includes(p.paymentStatus))
    .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
  const refundedTotal = payments
    .filter(p => p.paymentStatus === "Refunded" || p.refundStatus === "Refunded")
    .reduce((sum, p) => sum + (Number(p.refundAmount ?? p.amount) || 0), 0);
  const refundedCount = payments.filter(p => p.paymentStatus === "Refunded" || p.refundStatus === "Refunded").length;

  content.innerHTML = `<div id="adminNotice" class="admin-notice" hidden></div>
    <div class="admin-title"><div><h1>Payments & Refunds</h1><small>Checkout prototype records; rejecting an order automatically issues a full demo refund.</small></div></div>
    <div class="menu-admin-stats">
      <div><strong>${rupees(netDemoRevenue)}</strong><span>Net demo revenue</span></div>
      <div><strong>${rupees(refundedTotal)}</strong><span>Total refunded (${refundedCount})</span></div>
      <div><strong>${payments.length}</strong><span>Total payment records</span></div>
    </div>
    <section class="table-card table-scroll">${payments.length ? `<table class="admin-table"><thead><tr><th>Transaction</th><th>Order</th><th>Method</th><th>Amount</th><th>Status</th><th>Refund ID</th></tr></thead><tbody>${payments.map(payment => {
    const isRefunded = payment.paymentStatus === "Refunded" || payment.refundStatus === "Refunded";
    const pillClass = isRefunded ? "availability-pill disabled" : "availability-pill";
    return `<tr><td>${escapeHtml(payment.transactionId || "—")}</td><td>${escapeHtml(payment.orderId)}</td><td>${escapeHtml(paymentMethodLabel(payment.paymentMethod))}</td><td>${rupees(payment.amount || 0)}</td><td><span class="${pillClass}">${escapeHtml(isRefunded ? "Refunded (Demo)" : payment.paymentStatus)}</span></td><td>${isRefunded ? `<code>${escapeHtml(payment.refundId || `REF-${String(payment.orderId || "").slice(0, 8).toUpperCase()}`)}</code>` : "—"}</td></tr>`;
  }).join("")}</tbody></table>` : "<p class='admin-empty'>No payment records yet.</p>"}</section>`;
}

function renderFeedback() {
  const orderedFeedback = [...feedbackItems].sort((a, b) => {
    const time = entry => entry.createdAt?.toMillis?.() || entry.createdAt?.getTime?.() || 0;
    return time(b) - time(a);
  });
  content.innerHTML = `<div id="adminNotice" class="admin-notice" hidden></div><div class="admin-title"><div><h1>Customer feedback</h1><small>${orderedFeedback.length} responses from collected orders</small></div></div>${orderedFeedback.length ? `<div class="feedback-admin-list">${orderedFeedback.map(entry => { const order = orders.find(item => item.id === entry.orderId); const date = entry.createdAt?.toDate?.() || entry.createdAt; const dateLabel = date instanceof Date && !Number.isNaN(date.getTime()) ? new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short" }).format(date) : "—"; return `<article class="feedback-admin-card"><div class="feedback-admin-head"><div><span class="order-kicker">ORDER ${escapeHtml(entry.orderId)}</span><h3>${escapeHtml(entry.customerName || "Customer")}</h3></div><span class="feedback-admin-rating" aria-label="${Number(entry.rating) || 0} out of 5 stars">${"★".repeat(Math.max(0, Math.min(5, Number(entry.rating) || 0)))}${"☆".repeat(5 - Math.max(0, Math.min(5, Number(entry.rating) || 0)))}</span></div><p>${escapeHtml(entry.comment || "No written comment.")}</p><small>${escapeHtml(order?.pickupSlot || "Pickup details unavailable")} · ${escapeHtml(dateLabel)}</small></article>`; }).join("")}</div>` : `<section class="table-card"><p class="admin-empty">Feedback from collected orders will appear here.</p></section>`}`;
}

function renderStudents() {
  const orderCountByUser = orders.reduce((map, order) => {
    map.set(order.userId, (map.get(order.userId) || 0) + 1);
    return map;
  }, new Map());
  const departments = [...new Set(students.map(s => String(s.department || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const years = [...new Set(students.map(s => String(s.year || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));

  content.innerHTML = `<div id="adminNotice" class="admin-notice" hidden></div>
    <div class="admin-title"><div><h1>Customers</h1><small id="customersCountLabel">${students.length} registered accounts in Firestore</small></div></div>
    <section class="table-card">
      <div class="customer-filters">
        <label class="customer-search-box"><i data-lucide="search"></i><input id="customerSearch" type="search" placeholder="Search name, roll no., phone, email, dept…" value="${escapeHtml(customerFilters.search)}" autocomplete="off"></label>
        <select id="customerTypeFilter" aria-label="Filter by account type">
          <option value="all" ${customerFilters.type === "all" ? "selected" : ""}>All accounts</option>
          <option value="student" ${customerFilters.type === "student" ? "selected" : ""}>Students</option>
          <option value="customer" ${customerFilters.type === "customer" ? "selected" : ""}>Customers</option>
          <option value="admin" ${customerFilters.type === "admin" ? "selected" : ""}>Admins</option>
        </select>
        <select id="customerDeptFilter" aria-label="Filter by department">
          <option value="all">All departments</option>
          ${departments.map(dept => `<option value="${escapeHtml(dept)}" ${customerFilters.department === dept ? "selected" : ""}>${escapeHtml(dept)}</option>`).join("")}
        </select>
        <select id="customerYearFilter" aria-label="Filter by year">
          <option value="all">All years</option>
          ${years.map(year => `<option value="${escapeHtml(year)}" ${customerFilters.year === year ? "selected" : ""}>${escapeHtml(year)}</option>`).join("")}
        </select>
        <select id="customerOrdersFilter" aria-label="Filter by orders">
          <option value="all" ${customerFilters.orders === "all" ? "selected" : ""}>Any orders</option>
          <option value="with-orders" ${customerFilters.orders === "with-orders" ? "selected" : ""}>With orders</option>
          <option value="no-orders" ${customerFilters.orders === "no-orders" ? "selected" : ""}>No orders yet</option>
        </select>
        <button type="button" class="text-button" id="resetCustomerFilters">Clear filters</button>
      </div>
      <div class="table-scroll" id="customersTableContainer"></div>
    </section>`;

  const updateCustomersTable = () => {
    const q = customerFilters.search.trim().toLowerCase();
    const filtered = students.filter(student => {
      const orderCount = orderCountByUser.get(student.id) || 0;
      const isAdminRole = student.role === "admin";
      const accountKind = isAdminRole ? "admin" : student.accountType === "customer" ? "customer" : "student";
      if (customerFilters.type !== "all" && accountKind !== customerFilters.type) return false;
      if (customerFilters.department !== "all" && String(student.department || "").trim() !== customerFilters.department) return false;
      if (customerFilters.year !== "all" && String(student.year || "").trim() !== customerFilters.year) return false;
      if (customerFilters.orders === "with-orders" && orderCount === 0) return false;
      if (customerFilters.orders === "no-orders" && orderCount > 0) return false;
      if (q) {
        const haystack = [
          student.fullName,
          student.email,
          student.phone,
          student.rollNumber,
          student.department,
          student.year
        ].map(v => String(v || "").toLowerCase()).join(" ");
        if (!haystack.includes(q)) return false;
      }
      return true;
    }).sort((a, b) => String(a.fullName || "").localeCompare(String(b.fullName || "")));

    const countLabel = document.getElementById("customersCountLabel");
    if (countLabel) {
      countLabel.textContent = filtered.length === students.length
        ? `${students.length} registered account${students.length === 1 ? "" : "s"} in Firestore`
        : `Showing ${filtered.length} of ${students.length} registered accounts`;
    }
    const container = document.getElementById("customersTableContainer");
    if (!container) return;
    if (!students.length) {
      container.innerHTML = "<p class='admin-empty'>No customer accounts found yet.</p>";
      return;
    }
    if (!filtered.length) {
      container.innerHTML = "<p class='admin-empty'>No accounts match your search or filters.</p>";
      return;
    }
    container.innerHTML = `<table class="admin-table"><thead><tr><th>Name</th><th>Account type</th><th>Phone</th><th>Roll no.</th><th>Department</th><th>Year</th><th>Email</th><th>Orders</th></tr></thead><tbody>${filtered.map(student => {
      const typeLabel = student.role === "admin"
        ? `<span class="availability-pill">Admin</span>`
        : student.accountType === "customer" ? "Customer" : "Student";
      return `<tr><td>${escapeHtml(student.fullName || "—")}</td><td>${typeLabel}</td><td>${student.phone ? `<a href="tel:${escapeHtml(student.phone)}">${escapeHtml(student.phone)}</a>` : "—"}</td><td>${escapeHtml(student.rollNumber || "—")}</td><td>${escapeHtml(student.department || "—")}</td><td>${escapeHtml(student.year || "—")}</td><td>${escapeHtml(student.email || "—")}</td><td>${orderCountByUser.get(student.id) || 0}</td></tr>`;
    }).join("")}</tbody></table>`;
  };

  document.getElementById("customerSearch").oninput = event => {
    customerFilters.search = event.target.value;
    updateCustomersTable();
  };
  document.getElementById("customerTypeFilter").onchange = event => {
    customerFilters.type = event.target.value;
    updateCustomersTable();
  };
  document.getElementById("customerDeptFilter").onchange = event => {
    customerFilters.department = event.target.value;
    updateCustomersTable();
  };
  document.getElementById("customerYearFilter").onchange = event => {
    customerFilters.year = event.target.value;
    updateCustomersTable();
  };
  document.getElementById("customerOrdersFilter").onchange = event => {
    customerFilters.orders = event.target.value;
    updateCustomersTable();
  };
  document.getElementById("resetCustomerFilters").onclick = () => {
    customerFilters.search = "";
    customerFilters.type = "all";
    customerFilters.department = "all";
    customerFilters.year = "all";
    customerFilters.orders = "all";
    renderStudents();
  };

  updateCustomersTable();
  icons();
}

function renderAnalytics() {
  const statusList = ["Order Placed", "Confirmed", "Preparing", "Ready to Collect", "Collected", "Cancelled", "Rejected"];
  const filteredOrders = filterOrdersForAnalytics(orders, {
    range: analyticsFilters.range,
    breakFilter: analyticsFilters.breakFilter,
    now: new Date()
  });
  const metrics = computeQueueAnalytics({ orders: filteredOrders, slots });
  const dailySlots = todaySlots();
  const maxStatusCount = Math.max(1, ...statusList.map(s => filteredOrders.filter(o => o.status === s).length));
  const itemCounts = new Map();
  filteredOrders.filter(o => !["Cancelled", "Rejected"].includes(o.status)).forEach(order => {
    Object.values(order.items || {}).forEach(item => {
      itemCounts.set(item.name, (itemCounts.get(item.name) || 0) + (Number(item.quantity) || 0));
    });
  });
  const topItems = [...itemCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  const maxItemQty = Math.max(1, ...topItems.map(([, qty]) => qty));

  const revenueByMethod = new Map();
  payments.forEach(p => {
    const key = p.paymentMethod || "Other";
    revenueByMethod.set(key, (revenueByMethod.get(key) || 0) + (Number(p.amount) || 0));
  });
  const paidTotal = payments.filter(p => ["Simulated", "Paid"].includes(p.paymentStatus)).reduce((s, p) => s + (Number(p.amount) || 0), 0);
  const refundedTotal = payments.filter(p => p.paymentStatus === "Refunded" || p.refundStatus === "Refunded").reduce((s, p) => s + (Number(p.refundAmount ?? p.amount) || 0), 0);
  const refundedCount = payments.filter(p => p.paymentStatus === "Refunded" || p.refundStatus === "Refunded").length;

  const rangeLabel = { today: "Today (IST)", "7d": "Last 7 days", "30d": "Last 30 days" }[analyticsFilters.range] || "Today";
  const sim = simulateQueueImpact({
    students: simulatorState.students,
    traditionalWaitMinutes: simulatorState.traditionalWait,
    smartWaitMinutes: simulatorState.smartWait
  });
  const maxSimWait = Math.max(1, sim.traditionalWaitMinutes, sim.smartWaitMinutes);

  content.innerHTML = `<div id="adminNotice" class="admin-notice" hidden></div>
    <div class="admin-title">
      <div><h1>Analytics & Queue Impact</h1><small>Measured Firestore data + Queue Impact Simulator · ${escapeHtml(rangeLabel)}</small></div>
      <div class="analytics-filters">
        <select id="analyticsRangeFilter" aria-label="Filter date range">
          <option value="today" ${analyticsFilters.range === "today" ? "selected" : ""}>Today</option>
          <option value="7d" ${analyticsFilters.range === "7d" ? "selected" : ""}>Last 7 days</option>
          <option value="30d" ${analyticsFilters.range === "30d" ? "selected" : ""}>Last 30 days</option>
        </select>
        <select id="analyticsBreakFilter" aria-label="Filter break">
          <option value="all" ${analyticsFilters.breakFilter === "all" ? "selected" : ""}>All breaks</option>
          <option value="morning" ${analyticsFilters.breakFilter === "morning" ? "selected" : ""}>Morning Break</option>
          <option value="lunch" ${analyticsFilters.breakFilter === "lunch" ? "selected" : ""}>Lunch Break</option>
        </select>
      </div>
    </div>

    <h2 class="analytics-section-title">Queue Impact (Measured from Lifecycle Timestamps)</h2>
    <div class="stat-grid">
      <div class="stat-card"><div class="stat-card-head"><span>Orders (${escapeHtml(rangeLabel)})</span><i data-lucide="clipboard-list"></i></div><strong>${metrics.totalOrders}</strong><small>${metrics.completedCount} collected</small></div>
      <div class="stat-card"><div class="stat-card-head"><span>Avg prep duration</span><i data-lucide="timer"></i></div><strong>${metrics.avgPrepMinutes !== null ? `${metrics.avgPrepMinutes} min` : "Insufficient data"}</strong><small>${metrics.prepSampleCount ? `${metrics.prepSampleCount} measured orders` : "Needs Preparing → Ready"}</small></div>
      <div class="stat-card"><div class="stat-card-head"><span>On-time prep rate</span><i data-lucide="check-circle-2"></i></div><strong>${metrics.onTimePrepRate !== null ? `${metrics.onTimePrepRate}%` : "Insufficient data"}</strong><small>${metrics.onTimeSampleCount ? `${metrics.delayedOrdersCount} delayed` : "Needs readyAt + pickupStart"}</small></div>
      <div class="stat-card"><div class="stat-card-head"><span>Peak demand slot</span><i data-lucide="flame"></i></div><strong>${metrics.peakDemandSlot ? escapeHtml(metrics.peakDemandSlot.label) : "—"}</strong><small>${metrics.peakDemandSlot ? `${metrics.peakDemandSlot.count} orders` : "No active demand yet"}</small></div>
    </div>
    <div class="stat-grid" style="margin-top:12px">
      <div class="stat-card"><div class="stat-card-head"><span>Avg ready → collected</span><i data-lucide="package-check"></i></div><strong>${metrics.avgReadyToCollectMinutes !== null ? `${metrics.avgReadyToCollectMinutes} min` : "Insufficient data"}</strong><small>Counter pickup interval (not wait)</small></div>
      <div class="stat-card"><div class="stat-card-head"><span>Measured pickup wait</span><i data-lucide="clock"></i></div><strong>${metrics.avgMeasuredWaitMinutes !== null ? `${metrics.avgMeasuredWaitMinutes} min` : "Insufficient data"}</strong><small>Requires arrivalAt + collectedAt</small></div>
      <div class="stat-card"><div class="stat-card-head"><span>Net order value</span><i data-lucide="indian-rupee"></i></div><strong>${rupees(paidTotal)}</strong><small>Excludes refunded orders</small></div>
      <div class="stat-card"><div class="stat-card-head"><span>Total refunded</span><i data-lucide="rotate-ccw"></i></div><strong>${rupees(refundedTotal)}</strong><small>${refundedCount} rejected order${refundedCount === 1 ? "" : "s"} (Demo)</small></div>
    </div>

    <div class="admin-grid">
      <section class="chart-card">
        <h3>Today’s slot occupancy</h3>
        ${dailySlots.length ? `<div class="analytics-list">${dailySlots.map(slot => {
    const occ = computeSlotOccupancy(slot);
    const color = occ.tone === "red" ? "#dc2626" : occ.tone === "orange" ? "#f97316" : occ.tone === "grey" ? "#9ca3af" : "#16a34a";
    return `<div class="analytics-row"><div class="analytics-row-head"><span>${escapeHtml(formatSlotTimeRange(slot))} (${escapeHtml(slot.breakName || "")})</span><strong>${occ.booked}/${occ.capacity} · ${occ.occupancyPercent}% (${escapeHtml(occ.rushLabel)})</strong></div><div class="analytics-track"><span style="width:${Math.min(100, occ.occupancyPercent)}%;background:${color}"></span></div></div>`;
  }).join("")}</div>` : `<p class="admin-empty">Today’s fixed slots are not loaded yet.</p>`}
        <h3 style="margin-top:20px">Order status breakdown</h3>
        <div class="analytics-list">${statusList.map(status => { const c = filteredOrders.filter(o => o.status === status).length; return `<div class="analytics-row"><div class="analytics-row-head"><span>${escapeHtml(status)}</span><strong>${c}</strong></div><div class="analytics-track"><span style="width:${Math.round((c / maxStatusCount) * 100)}%"></span></div></div>`; }).join("")}</div>
      </section>
      <section class="chart-card">
        <h3>Top dishes ordered</h3>
        ${topItems.length ? `<div class="analytics-list">${topItems.map(([name, qty]) => `<div class="analytics-row"><div class="analytics-row-head"><span>${escapeHtml(name)}</span><strong>${qty}</strong></div><div class="analytics-track"><span style="width:${Math.round((qty / maxItemQty) * 100)}%;background:#ffb703"></span></div></div>`).join("")}</div>` : `<p class="admin-empty">No dish orders in this period yet.</p>`}
        <h3 style="margin-top:20px">By payment method (all time)</h3>
        <div class="analytics-list">${revenueByMethod.size ? [...revenueByMethod.entries()].map(([method, total]) => `<div class="analytics-row-head"><span>${escapeHtml(method)}</span><strong>${rupees(total)}</strong></div>`).join("") : `<p class="admin-empty">No payments recorded.</p>`}</div>
      </section>
    </div>

    <section class="simulator-card">
      <div class="simulator-head">
        <div>
          <span class="simulator-badge">Queue Impact Simulation — Assumed Values</span>
          <h2>Queue Reduction Simulator</h2>
          <small>Interactive presentation calculator only — separate from measured Firestore analytics above.</small>
        </div>
      </div>
      <div class="simulator-grid">
        <div class="simulator-inputs">
          <label><span>Number of students</span><input id="simStudents" type="number" min="1" max="5000" step="10" value="${sim.students}"></label>
          <label><span>Traditional avg wait (min)</span><input id="simTraditional" type="number" min="1" max="60" step="1" value="${sim.traditionalWaitMinutes}"></label>
          <label><span>Smart canteen est. wait (min)</span><input id="simSmart" type="number" min="0" max="60" step="1" value="${sim.smartWaitMinutes}"></label>
        </div>
        <div class="simulator-results" id="simulatorResults">
          <div class="sim-metric-grid">
            <div><span>Time saved / student</span><strong id="simSavedPer">${sim.timeSavedPerStudent} min</strong></div>
            <div class="tone-green"><span>Wait reduction</span><strong id="simReduction">${sim.reductionPercent}%</strong></div>
            <div><span>Total time saved</span><strong id="simHours">${sim.totalStudentHoursSaved} hrs</strong></div>
          </div>
          <div class="analytics-list" style="margin-top:14px">
            <div class="analytics-row">
              <div class="analytics-row-head"><span>Traditional Queue</span><strong id="simTradLabel">${sim.traditionalWaitMinutes} min</strong></div>
              <div class="analytics-track"><span id="simTradBar" style="width:${Math.round((sim.traditionalWaitMinutes / maxSimWait) * 100)}%;background:#ef4444"></span></div>
            </div>
            <div class="analytics-row">
              <div class="analytics-row-head"><span>Smart Canteen</span><strong id="simSmartLabel">${sim.smartWaitMinutes} min</strong></div>
              <div class="analytics-track"><span id="simSmartBar" style="width:${Math.round((sim.smartWaitMinutes / maxSimWait) * 100)}%;background:#16a34a"></span></div>
            </div>
          </div>
        </div>
      </div>
    </section>`;

  document.getElementById("analyticsRangeFilter").onchange = e => {
    analyticsFilters.range = e.target.value;
    renderAnalytics();
  };
  document.getElementById("analyticsBreakFilter").onchange = e => {
    analyticsFilters.breakFilter = e.target.value;
    renderAnalytics();
  };
  const updateSim = () => {
    simulatorState.students = Number(document.getElementById("simStudents").value) || 0;
    simulatorState.traditionalWait = Number(document.getElementById("simTraditional").value) || 0;
    simulatorState.smartWait = Number(document.getElementById("simSmart").value) || 0;
    const next = simulateQueueImpact({
      students: simulatorState.students,
      traditionalWaitMinutes: simulatorState.traditionalWait,
      smartWaitMinutes: simulatorState.smartWait
    });
    const maxW = Math.max(1, next.traditionalWaitMinutes, next.smartWaitMinutes);
    document.getElementById("simSavedPer").textContent = `${next.timeSavedPerStudent} min`;
    document.getElementById("simReduction").textContent = `${next.reductionPercent}%`;
    document.getElementById("simHours").textContent = `${next.totalStudentHoursSaved} hrs`;
    document.getElementById("simTradLabel").textContent = `${next.traditionalWaitMinutes} min`;
    document.getElementById("simSmartLabel").textContent = `${next.smartWaitMinutes} min`;
    document.getElementById("simTradBar").style.width = `${Math.round((next.traditionalWaitMinutes / maxW) * 100)}%`;
    document.getElementById("simSmartBar").style.width = `${Math.round((next.smartWaitMinutes / maxW) * 100)}%`;
  };
  ["simStudents", "simTraditional", "simSmart"].forEach(id => {
    document.getElementById(id).oninput = updateSim;
  });
  icons();
}

function renderSettings() {
  const qConfig = normalizeQueueConfig(canteenSettings);
  const slotTimes = canteenSettings.slotTimes && typeof canteenSettings.slotTimes === "object"
    ? canteenSettings.slotTimes
    : {};
  const breakSummaryRows = FIXED_DAILY_BREAKS.map(brk => {
    const sampleSlots = buildTodayPickupSlots({ now: new Date(), slotTimes }).filter(s => s.breakKey === brk.key);
    const windowLabel = formatBreakWindowLabel(sampleSlots, brk.windowLabel);
    return `<div class="fixed-schedule-card">
      <strong>${escapeHtml(brk.name)} (${escapeHtml(windowLabel)})</strong>
      <ul>${sampleSlots.map(s => `<li>${escapeHtml(s.label)}</li>`).join("")}</ul>
      <small>Eating time (no bookings): ${escapeHtml(brk.eatingLabel)}</small>
    </div>`;
  }).join("");
  content.innerHTML = `<div id="adminNotice" class="admin-notice" hidden></div>
    <div class="admin-title"><div><h1>Canteen settings</h1><small>Synced to <code>settings/canteen</code> and live queue board</small></div></div>
    <section class="table-card">
      <form class="settings-form" id="settingsForm">
        <label class="checkbox-row"><input type="checkbox" name="isOpen" ${canteenSettings.isOpen !== false ? "checked" : ""}> Canteen open for student pre-orders</label>
        <label><span>Banner notice (shown on student home page)</span><textarea name="notice" rows="3" maxlength="200" placeholder="Pre-book your favourite campus food and pick it up at the perfect time—fresh, fast and ready.">${escapeHtml(canteenSettings.notice || "")}</textarea></label>
        <label><span>Default pickup slot capacity (for new days)</span><input name="defaultCapacity" type="number" min="1" max="100" step="1" value="${normalizeCapacity(canteenSettings.defaultCapacity, DEFAULT_SLOT_CAPACITY)}" required></label>
        <fieldset class="break-settings">
          <legend>Kitchen scheduler & queue estimate config</legend>
          <p>Used to calculate recommended prep start times, smart slot recommendations, and public queue delay estimates.</p>
          <div class="break-settings-grid">
            <label><span>Prep buffer (min)</span><input name="kitchenBufferMinutes" type="number" min="0" max="30" step="1" value="${qConfig.kitchenBufferMinutes}" required></label>
            <label><span>Workload / extra order (min)</span><input name="kitchenWorkloadPerOrderMinutes" type="number" min="0" max="15" step="1" value="${qConfig.kitchenWorkloadPerOrderMinutes}" required></label>
            <label><span>Max parallel orders</span><input name="maxParallelOrders" type="number" min="1" max="20" step="1" value="${qConfig.maxParallelOrders}" required></label>
            <label><span>Pickup counters</span><input name="pickupCounters" type="number" min="1" max="10" step="1" value="${qConfig.pickupCounters}" required></label>
            <label><span>Avg pickup service (min)</span><input name="pickupServiceMinutes" type="number" min="1" max="15" step="1" value="${qConfig.pickupServiceMinutes}" required></label>
          </div>
        </fieldset>
        <fieldset class="break-settings">
          <legend>Daily break schedule (Asia/Kolkata)</legend>
          <p>These 5 daily pickup slots reset automatically at midnight IST. Individual slot timings and capacities can be edited from the Pickup Slots section.</p>
          <div class="fixed-schedule-grid">${breakSummaryRows}</div>
        </fieldset>
        <div><button class="admin-primary" type="submit">Save settings</button></div>
      </form>
    </section>`;
  document.getElementById("settingsForm").onsubmit = async event => {
    event.preventDefault();
    const form = event.currentTarget;
    const isOpen = form.isOpen.checked;
    const notice = form.notice.value.trim();
    const defaultCapacity = Number(form.defaultCapacity.value);
    if (!Number.isInteger(defaultCapacity) || defaultCapacity < 1 || defaultCapacity > 100) {
      notify("Default slot capacity must be a whole number between 1 and 100.", true);
      return;
    }
    const queueConfig = normalizeQueueConfig({
      kitchenBufferMinutes: form.kitchenBufferMinutes.value,
      kitchenWorkloadPerOrderMinutes: form.kitchenWorkloadPerOrderMinutes.value,
      maxParallelOrders: form.maxParallelOrders.value,
      pickupCounters: form.pickupCounters.value,
      pickupServiceMinutes: form.pickupServiceMinutes.value
    });
    const nextSettings = {
      ...canteenSettings,
      isOpen,
      notice,
      defaultCapacity,
      ...queueConfig
    };
    try {
      await setDoc(doc(db, "settings", "canteen"), {
        isOpen,
        notice,
        defaultCapacity,
        ...queueConfig,
        updatedAt: serverTimestamp()
      }, { merge: true });
      canteenSettings = nextSettings;
      await publishQueue({ silent: true, changedOnly: true });
      notify("Settings saved.");
    } catch (error) {
      notify(`Could not save settings: ${error.message}`, true);
    }
  };
}

function showPanel(panel) {
  activePanel = panel;
  document.getElementById("sidebar")?.classList.remove("open");
  document.getElementById("sidebarBackdrop")?.classList.remove("open");
  document.querySelectorAll("[data-panel]").forEach(button => button.classList.toggle("active", button.dataset.panel === panel));
  const renderers = {
    overview: renderOverview,
    kitchen: renderKitchen,
    orders: renderOrders,
    menu: renderMenu,
    slots: renderSlots,
    payments: renderPayments,
    feedback: renderFeedback,
    students: renderStudents,
    analytics: renderAnalytics,
    settings: renderSettings
  };
  (renderers[panel] || renderOverview)();
  icons();
}

async function initializeDemoData() {
  if (!dataReady) return;
  const batch = writeBatch(db);
  let writes = 0;
  try {
    for (const item of demoMenuItems) {
      if (menuItems.some(existing => existing.id === item.id)) continue;
      const { id, ...data } = item;
      batch.set(doc(db, "menuItems", id), { ...data, updatedAt: serverTimestamp() });
      writes++;
    }
    const categories = ["Breakfast", "Tiffins", "Snacks", "Meals", "Beverages", "Desserts"];
    categories.forEach(name => batch.set(doc(db, "categories", name.toLowerCase()), { name, updatedAt: serverTimestamp() }, { merge: true }));
    writes += categories.length;
    const counterRef = doc(db, "counters", "orderToken");
    const counter = await getDoc(counterRef);
    if (!counter.exists()) {
      batch.set(counterRef, { count: 100, updatedAt: serverTimestamp() });
      writes++;
    }
    if (writes) await batch.commit();
    const scheduleResult = await syncScheduledPickupSlots();
    notify(`Setup complete. Added ${writes} menu/setup documents and ${scheduleResult.added} daily fixed slots; ${scheduleResult.retired} old/repeated slots cleaned up.`);
  } catch (error) {
    notify(`Demo setup failed: ${error.message}`, true);
  }
}

async function syncScheduledPickupSlots() {
  if (rolloverSyncInFlight) return rolloverSyncInFlight;
  rolloverSyncInFlight = (async () => {
    const now = new Date();
    const todayKey = getIstDateKey(now);
    const defaultCapacity = normalizeCapacity(canteenSettings.defaultCapacity, DEFAULT_SLOT_CAPACITY);
    const slotCapacities = canteenSettings.slotCapacities && typeof canteenSettings.slotCapacities === "object"
      ? canteenSettings.slotCapacities
      : {};
    const slotTimes = canteenSettings.slotTimes && typeof canteenSettings.slotTimes === "object"
      ? canteenSettings.slotTimes
      : {};
    const generated = buildTodayPickupSlots({ now, defaultCapacity, slotCapacities, slotTimes });
    const expectedIds = new Set(generated.map(slot => slot.id));
    let added = 0;
    let retired = 0;

    // Idempotent creation via transaction per deterministic slot ID so simultaneous
    // admin tabs/refreshes never duplicate or overwrite live bookedOrders counters.
    for (const slot of generated) {
      const { id, ...data } = slot;
      const slotRef = doc(db, "pickupSlots", id);
      const created = await runTransaction(db, async transaction => {
        const snap = await transaction.get(slotRef);
        if (snap.exists()) return false;
        transaction.set(slotRef, { ...data, updatedAt: serverTimestamp() });
        return true;
      });
      if (created) added++;
    }

    // Retire old, future-date, duplicate, and legacy demo slots cleanly without
    // cancelling or deleting any slot that still has booked/pending orders.
    const currentSnapshot = await getDocs(collection(db, "pickupSlots"));
    const pendingSlotIds = new Set(
      orders.filter(order => ACTIVE_ORDER_STATUSES.includes(order.status)).map(order => order.pickupSlotId)
    );
    const cleanupBatch = writeBatch(db);
    let cleanupWrites = 0;
    for (const snapshot of currentSnapshot.docs) {
      if (expectedIds.has(snapshot.id)) continue;
      const data = snapshot.data();
      const hasBookings = (Number(data.bookedOrders) || 0) > 0 || pendingSlotIds.has(snapshot.id);
      if (hasBookings) {
        if (data.isAvailable !== false || data.archived !== true) {
          cleanupBatch.update(snapshot.ref, {
            isAvailable: false,
            archived: true,
            updatedAt: serverTimestamp()
          });
          cleanupWrites++;
          retired++;
        }
      } else {
        cleanupBatch.delete(snapshot.ref);
        cleanupWrites++;
        retired++;
      }
    }
    if (cleanupWrites) await cleanupBatch.commit();
    lastRolloverDateKey = todayKey;
    return { added, updated: 0, retired };
  })();
  try {
    return await rolloverSyncInFlight;
  } finally {
    rolloverSyncInFlight = null;
  }
}

function startDailyRolloverWatcher() {
  if (rolloverIntervalId) window.clearInterval(rolloverIntervalId);
  rolloverIntervalId = window.setInterval(() => {
    const nowKey = getIstDateKey(new Date());
    if (lastRolloverDateKey && nowKey !== lastRolloverDateKey) {
      syncScheduledPickupSlots()
        .then(() => {
          notify("New day started (IST). Today's 5 fixed pickup slots have been initialized.");
          if (activePanel === "overview") renderOverview();
          if (activePanel === "slots") renderSlots();
        })
        .catch(error => notify(`Daily slot rollover failed: ${error.message}`, true));
      return;
    }
    // Re-render periodically so status badges transition to Expired right on time.
    if (activePanel === "overview") renderOverview();
    if (activePanel === "slots") renderSlots();
  }, 30000);
}

function toggleAdminSidebar() {
  const isMobile = window.matchMedia("(max-width: 900px)").matches;
  const sidebar = document.getElementById("sidebar");
  const backdrop = document.getElementById("sidebarBackdrop");
  const toggleBtn = document.getElementById("menuToggle");
  if (isMobile) {
    const open = sidebar.classList.toggle("open");
    backdrop?.classList.toggle("open", open);
    toggleBtn?.setAttribute("aria-expanded", String(open));
  } else {
    const collapsed = document.body.classList.toggle("sidebar-collapsed");
    try { localStorage.setItem("bvc-admin-sidebar-collapsed", collapsed ? "1" : "0"); } catch (_) { }
    toggleBtn?.setAttribute("aria-expanded", String(!collapsed));
  }
}

try {
  if (localStorage.getItem("bvc-admin-sidebar-collapsed") === "1" && !window.matchMedia("(max-width: 900px)").matches) {
    document.body.classList.add("sidebar-collapsed");
    document.getElementById("menuToggle")?.setAttribute("aria-expanded", "false");
  }
} catch (_) { }

document.querySelectorAll("[data-panel]").forEach(button => button.onclick = () => showPanel(button.dataset.panel));
document.getElementById("menuToggle").onclick = toggleAdminSidebar;
document.getElementById("sidebarBackdrop")?.addEventListener("click", () => {
  document.getElementById("sidebar")?.classList.remove("open");
  document.getElementById("sidebarBackdrop")?.classList.remove("open");
  document.getElementById("menuToggle")?.setAttribute("aria-expanded", "false");
});
window.setTimeout(hideAppLoader, 4500);
document.getElementById("adminSignOut").onclick = () => {
  clearListeners();
  signOut(auth);
};
content.innerHTML = "<div class='admin-empty'>Checking Firebase administrator access…</div>";

onAuthStateChanged(auth, async user => {
  clearListeners();
  if (!user) {
    adminUser = null;
    location.replace("login.html");
    return;
  }
  try {
    const profileSnapshot = await getDoc(doc(db, "users", user.uid));
    if (!profileSnapshot.exists() || profileSnapshot.data().role !== "admin") {
      await signOut(auth);
      location.replace("login.html?denied=1");
      return;
    }
    adminUser = user;
    lastQueueState = null;
    scheduleInitialized = false;
    document.querySelector(".admin-topbar small").textContent = "Live Firestore dashboard";
    document.querySelector(".admin-topbar strong").textContent = user.email || "Administrator";
    document.querySelector(".admin-avatar").textContent = (user.email || "AD").slice(0, 2).toUpperCase();
    unsubscribers.push(startNotificationCenter({
      userId: user.uid,
      role: "admin",
      bell: document.getElementById("notificationBell"),
      onViewOrder: notification => {
        pendingAdminOrderId = notification.orderId;
        showPanel("orders");
        focusPendingAdminOrder();
      },
      onError: message => notify(message, true)
    }));

    unsubscribers.push(
      listenCanteenSettings(settings => {
        canteenSettings = { isOpen: true, notice: "", defaultCapacity: DEFAULT_SLOT_CAPACITY, slotCapacities: {}, slotTimes: {}, ...settings };
        if (activePanel === "overview") renderOverview();
        if (activePanel === "slots") renderSlots();
        if (activePanel === "settings") renderSettings();
        if (!scheduleInitialized) {
          scheduleInitialized = true;
          syncScheduledPickupSlots().catch(error => notify(`Could not initialize today's fixed slots: ${error.message}`, true));
          startDailyRolloverWatcher();
        }
      }, error => notify(`Could not read settings: ${error.message}`, true))
    );
    unsubscribers.push(
      onSnapshot(collection(db, "orders"), snapshot => {
        orders = snapshot.docs.map(item => ({ id: item.id, ...item.data() }));
        if (activePanel === "overview") renderOverview();
        if (activePanel === "kitchen") renderKitchen();
        if (activePanel === "orders") renderOrders();
        if (activePanel === "slots") renderSlots();
        if (activePanel === "students") renderStudents();
        if (activePanel === "analytics") renderAnalytics();
        publishQueue({ changedOnly: lastQueueState !== null, silent: true });
      }, error => notify(`Could not read live orders: ${error.message}`, true))
    );
    unsubscribers.push(
      onSnapshot(collection(db, "menuItems"), snapshot => {
        menuItems = snapshot.docs.map(item => ({ id: item.id, ...item.data() }));
        menuReady = true;
        dataReady = menuReady && slotsReady;
        if (activePanel === "menu") renderMenu();
        if (activePanel === "overview") renderOverview();
        if (activePanel === "analytics") renderAnalytics();
      }, error => notify(`Could not read live menu: ${error.message}`, true))
    );
    unsubscribers.push(
      onSnapshot(collection(db, "pickupSlots"), snapshot => {
        slots = snapshot.docs.map(item => ({ id: item.id, ...item.data() }));
        slotsReady = true;
        dataReady = menuReady && slotsReady;
        if (activePanel === "slots") renderSlots();
        if (activePanel === "overview") renderOverview();
        if (activePanel === "kitchen") renderKitchen();
      }, error => notify(`Could not read live pickup slots: ${error.message}`, true))
    );
    unsubscribers.push(
      onSnapshot(collection(db, "payments"), snapshot => {
        payments = snapshot.docs.map(item => ({ id: item.id, ...item.data() }));
        if (activePanel === "payments") renderPayments();
        if (activePanel === "overview") renderOverview();
        if (activePanel === "analytics") renderAnalytics();
      }, error => notify(`Could not read payments: ${error.message}`, true))
    );
    unsubscribers.push(
      onSnapshot(collection(db, "feedback"), snapshot => {
        feedbackItems = snapshot.docs.map(item => ({ id: item.id, ...item.data() }));
        if (activePanel === "feedback") renderFeedback();
      }, error => notify(`Could not read customer feedback: ${error.message}`, true))
    );
    unsubscribers.push(
      onSnapshot(collection(db, "users"), snapshot => {
        students = snapshot.docs.map(item => ({ id: item.id, ...item.data() }));
        if (activePanel === "students") renderStudents();
        if (activePanel === "orders") renderOrders();
        if (activePanel === "overview") renderOverview();
      }, error => notify(`Could not read student accounts: ${error.message}`, true))
    );
    showPanel(activePanel);
    hideAppLoader();
  } catch (error) {
    hideAppLoader();
    notify(`Could not verify administrator access: ${error.message}`, true);
  }
});
