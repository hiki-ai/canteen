import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js";
import {
  collection, deleteDoc, doc, getDoc, getDocs, onSnapshot, serverTimestamp, setDoc, updateDoc, writeBatch
} from "https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js";
import { auth, db } from "../js/firebase.js";
import { demoMenuItems } from "../js/demo-menu.js";
import {
  advanceFirestoreOrder, listenCanteenSettings, publishPublicQueue, rejectFirestoreOrder
} from "../js/firestore-service.js";
import { DEFAULT_BREAK_SETTINGS, buildUpcomingPickupSlots } from "../js/pickup-schedule.mjs";
import { startNotificationCenter } from "../js/notification-center.js";
import { escapeHtml, rupees } from "../js/utils.js";

const content = document.getElementById("adminContent");
const CUSTOM_PICKUP_SLOT_MINUTES = 10;
let orders = [];
let menuItems = [];
let slots = [];
let payments = [];
let feedbackItems = [];
let students = [];
let canteenSettings = { isOpen: true, notice: "", defaultCapacity: 10, ...DEFAULT_BREAK_SETTINGS };
let adminUser = null;
let activePanel = "overview";
let menuReady = false;
let slotsReady = false;
let dataReady = false;
let lastQueueState = null;
let queueSync = Promise.resolve();
let scheduleInitialized = false;
let unsubscribers = [];
let pendingAdminOrderId = null;

function clearListeners() {
  unsubscribers.forEach(unsub => {
    try { unsub(); } catch (_) {}
  });
  unsubscribers = [];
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

function showAdminConfirm({ title, message, confirmLabel, requiredText = "" }) {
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
    cancel.textContent = "Cancel";
    const confirm = document.createElement("button");
    confirm.type = "submit";
    confirm.value = "confirm";
    confirm.className = "admin-danger";
    confirm.textContent = confirmLabel;
    actions.append(cancel, confirm);
    if (requiredText) {
      const label = document.createElement("label");
      label.className = "admin-confirm-input";
      const inputLabel = document.createElement("span");
      inputLabel.textContent = `Type ${requiredText} to continue`;
      const input = document.createElement("input");
      input.type = "text";
      input.autocomplete = "off";
      input.spellcheck = false;
      input.addEventListener("input", () => { confirm.disabled = input.value !== requiredText; });
      label.append(inputLabel, input);
      form.append(label);
      confirm.disabled = true;
    }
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

function sortedSlots() {
  return [...slots].sort((a, b) => (a.startsAt?.toMillis?.() || 0) - (b.startsAt?.toMillis?.() || 0));
}

async function publishQueue(options = {}) {
  const sync = queueSync.catch(() => {}).then(async () => {
    lastQueueState = await publishPublicQueue(orders, {
      isOpen: canteenSettings.isOpen !== false,
      changedOnly: !!options.changedOnly,
      previousState: options.changedOnly ? lastQueueState : null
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

function renderOverview() {
  const count = status => orders.filter(order => order.status === status).length;
  const demoRevenue = payments
    .filter(payment => ["Simulated", "Paid"].includes(payment.paymentStatus))
    .reduce((sum, payment) => sum + (Number(payment.amount) || 0), 0);
  const openPlaces = slots
    .filter(slot => slot.isAvailable !== false)
    .reduce((sum, slot) => sum + Math.max(0, (slot.capacity || 0) - (slot.bookedOrders || 0)), 0);
  content.innerHTML = `<div id="adminNotice" class="admin-notice" hidden></div>
    <div class="admin-title"><div><h1>Today’s overview</h1><small>Live Firestore dashboard</small><span class="open-pill ${canteenSettings.isOpen === false ? "closed" : ""}">${canteenSettings.isOpen === false ? "Canteen closed" : "Canteen open"}</span></div><div class="overview-actions"><button class="admin-primary canteen-toggle ${canteenSettings.isOpen === false ? "closed" : ""}" id="canteenToggle">${canteenSettings.isOpen === false ? "Open canteen" : "Close canteen"}</button><button class="admin-primary" id="initializeDemo" ${dataReady ? "" : "disabled"}>Initialize demo data</button></div></div>
    <div class="stat-grid">
      ${[
        ["Orders", orders.length, "clipboard-list"],
        ["Preparing", count("Preparing"), "cooking-pot"],
        ["Ready", count("Ready to Collect"), "bell-ring"],
        ["Demo revenue", rupees(demoRevenue), "indian-rupee"]
      ].map(item => `<div class="stat-card"><div class="stat-card-head"><span>${item[0]}</span><i data-lucide="${item[2]}"></i></div><strong>${item[1]}</strong><small>Realtime Firestore data</small></div>`).join("")}
    </div>
    <div class="admin-grid"><section class="table-card table-scroll"><h3>Recent orders</h3>${renderOrderTable(sortedOrders().slice(0, 8))}</section>
      <section class="queue-card"><h3>Pickup capacity</h3><p><strong style="font-size:32px">${openPlaces}</strong><br><small>open places across live slots</small></p><p><span class="open-pill ${canteenSettings.isOpen === false ? "closed" : ""}">${canteenSettings.isOpen === false ? "Canteen closed" : "Canteen open"}</span></p><button class="text-button" data-panel="slots">Manage slots →</button></section></div>`;
  document.getElementById("initializeDemo").onclick = initializeDemoData;
  document.getElementById("canteenToggle").onclick = event => toggleCanteenStatus(event.currentTarget);
  content.querySelector("[data-panel='slots']").onclick = () => showPanel("slots");
  icons();
}

function renderOrderTable(list) {
  if (!list.length) return `<p class="admin-empty">No Firestore orders yet.</p>`;
  return `<table class="admin-table"><thead><tr><th>Token</th><th>Pickup</th><th>Status</th><th>Total</th></tr></thead><tbody>${list.map(order => `<tr><td>${escapeHtml(token(order))}</td><td>${escapeHtml(order.pickupSlot || "")}</td><td>${escapeHtml(order.status)}</td><td>${rupees(order.totalAmount || 0)}</td></tr>`).join("")}</tbody></table>`;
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
      const phoneMarkup = order.customerPhone
        ? `<a class="order-customer-phone" href="tel:${escapeHtml(order.customerPhone)}">${escapeHtml(order.customerPhone)}</a>`
        : `<span class="order-customer-phone">No phone provided</span>`;
      const paymentMethod = paymentMethodLabel(order.paymentMethod);
      return `<article class="order-ticket" data-order-card="${escapeHtml(order.id)}"><div class="order-ticket-heading"><strong>Order ${escapeHtml(token(order))}</strong><span>${rupees(order.totalAmount || 0)}</span></div><div class="order-customer-info"><b>${escapeHtml(customerName)}</b>${phoneMarkup}</div><small class="order-ticket-id">Order ID: ${escapeHtml(order.id)}</small><p>${contents}<br>${escapeHtml(order.pickupSlot || "")}</p><small>${escapeHtml(paymentMethod)} · ${escapeHtml(order.paymentStatus)}</small>${canReject ? `<button class="admin-reject" data-reject="${escapeHtml(order.id)}">Reject & release stock</button>` : ""}<div class="ticket-actions">${next ? `<button data-advance="${escapeHtml(order.id)}" data-status="${escapeHtml(next)}">${escapeHtml(next)}</button>` : ""}</div></article>`;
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
      notify("Order rejected and stock/slot released.");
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
    confirmLabel: "Continue",
    requiredText: "DELETE"
  });
  if (!confirmed) return;

  const button = document.getElementById("deleteAllOrders");
  if (button) {
    button.disabled = true;
    button.textContent = "Deleting…";
  }
  orders = [];
  await queueSync.catch(() => {});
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
  const ordered = sortedSlots();
  const capacity = Number(canteenSettings.defaultCapacity) || 10;
  const scheduleNotice = canteenSettings.pickupScheduleEnabled === false
    ? "Automatic fixed slots are paused. Resume the daily schedule when you are ready."
    : `Daily fixed windows: morning every ${canteenSettings.morningSlotMinutes} minutes, lunch every ${canteenSettings.lunchSlotMinutes} minutes; eating buffers are kept free.`;
  content.innerHTML = `<div id="adminNotice" class="admin-notice" hidden></div>
    <div class="admin-title"><div><h1>Fixed pickup slots</h1><small>${escapeHtml(scheduleNotice)} Canteen closing remains a manual action.</small></div><div class="slot-admin-title-actions"><button class="admin-primary canteen-toggle ${canteenSettings.isOpen === false ? "closed" : ""}" id="slotCanteenToggle">${canteenSettings.isOpen === false ? "Open canteen" : "Close canteen"}</button>${canteenSettings.pickupScheduleEnabled === false ? `<button class="admin-primary" id="resumeFixedSchedule">Resume fixed schedule</button>` : ""}<button class="admin-danger" id="clearSlots" ${ordered.length ? "" : "disabled"}>Clear unbooked slots</button></div></div>
    <form class="slot-editor" id="slotEditor" hidden><input name="editId" type="hidden"><label><span>Break name</span><input name="breakName" maxlength="60" required></label><label><span>Date</span><input name="slotDate" type="date" required></label><label><span>Pickup starts</span><input name="startsAt" type="time" step="300" required></label><label><span>Pickup ends</span><input name="endsAt" type="time" step="300" required></label><label><span>Capacity</span><input name="capacity" type="number" min="1" max="100" step="1" value="${capacity}" required></label><small class="slot-editor-note" id="slotEditorNote">Fixed pickup times are managed by the daily schedule. Booked slots cannot have their time changed.</small><div class="slot-form-actions"><button class="admin-primary" type="submit">Save pickup slot</button><button class="text-button" id="cancelSlotEdit" type="button">Cancel</button></div></form>
    ${ordered.length ? `<div class="slot-admin-grid">${ordered.map(slot => { const booked = slot.bookedOrders || 0; const cap = slot.capacity || 0; const pct = cap ? Math.min(100, (booked / cap) * 100) : 100; const canDelete = Number(slot.bookedOrders) === 0; return `<article class="slot-admin"><span class="slot-break-name">${escapeHtml(slot.breakName || "Pickup")}</span><strong>${escapeHtml(slot.label)}</strong><small>${booked} / ${cap} booked · ${slot.isAvailable === false ? "Disabled" : "Open"}${slot.scheduleGenerated ? " · Fixed schedule" : ""}</small><div class="slot-bar"><span style="width:${pct}%;background:${booked >= cap * 0.9 ? "#f97316" : "#22c55e"}"></span></div><div class="slot-card-actions"><button class="text-button" data-slot-edit="${escapeHtml(slot.id)}">Edit</button><button class="text-button" data-slot-toggle="${escapeHtml(slot.id)}">${slot.isAvailable === false ? "Enable" : "Disable"}</button><button class="text-button slot-delete" data-slot-delete="${escapeHtml(slot.id)}" ${canDelete ? "" : "disabled"}>Clear</button></div></article>`; }).join("")}</div>` : "<p class='admin-empty'>No pickup slots are currently available. The fixed schedule is maintained automatically when enabled.</p>"}`;
  const form = document.getElementById("slotEditor");
  document.getElementById("slotCanteenToggle").onclick = event => toggleCanteenStatus(event.currentTarget);
  document.getElementById("resumeFixedSchedule")?.addEventListener("click", event => resumeFixedSchedule(event.currentTarget));
  document.getElementById("clearSlots").onclick = event => clearUnbookedPickupSlots(event.currentTarget);
  document.getElementById("cancelSlotEdit").onclick = () => { form.reset(); form.hidden = true; };
  form.onsubmit = async event => {
    event.preventDefault();
    const values = new FormData(form);
    const slotId = String(values.get("editId") || "");
    const existing = slots.find(slot => slot.id === slotId);
    const startsAt = existing?.bookedOrders
      ? existing.startsAt?.toDate?.()
      : dateTimeFromInputs(form.elements.namedItem("slotDate").value, form.elements.namedItem("startsAt").value);
    const endsAt = existing?.bookedOrders
      ? existing.endsAt?.toDate?.()
      : dateTimeFromInputs(form.elements.namedItem("slotDate").value, form.elements.namedItem("endsAt").value);
    const slotCapacity = Number(form.elements.namedItem("capacity").value);
    const breakName = String(form.elements.namedItem("breakName").value).trim();
    if (!startsAt || !endsAt || Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime())
      || (!existing?.bookedOrders && startsAt <= new Date()) || endsAt <= startsAt) {
      notify("Choose a future pickup start and an end time after it.", true);
      return;
    }
    const expectedDuration = pickupDurationForBreak(breakName, canteenSettings);
    if (!Number.isInteger(expectedDuration) || expectedDuration < 1 || expectedDuration > 30) {
      notify(`Could not determine a valid pickup duration for ${breakName}. Check the daily break settings.`, true);
      return;
    }
    if (!existing?.bookedOrders
      && endsAt.getTime() - startsAt.getTime() !== expectedDuration * 60 * 1000) {
      notify(`${breakName} pickup slots must be exactly ${expectedDuration} minutes long.`, true);
      return;
    }
    if (!Number.isInteger(slotCapacity) || slotCapacity < Math.max(1, existing?.bookedOrders || 0)
      || slotCapacity > 100 || !breakName) {
      notify("Enter a break name and capacity from current bookings up to 100.", true);
      return;
    }
    const data = {
      breakName,
      label: pickupLabel(breakName, startsAt, endsAt),
      startsAt,
      endsAt,
      capacity: slotCapacity,
      updatedAt: serverTimestamp(),
      scheduleGenerated: false
    };
    try {
      if (slotId) await updateDoc(doc(db, "pickupSlots", slotId), data);
      else await setDoc(doc(collection(db, "pickupSlots")), { ...data, bookedOrders: 0, isAvailable: true });
      form.hidden = true;
      notify(slotId ? "Pickup slot updated." : "Pickup slot added.");
    } catch (error) {
      notify(`Could not save pickup slot: ${error.message}`, true);
    }
  };
  content.querySelectorAll("[data-slot-edit]").forEach(button => button.onclick = () => {
    const slot = slots.find(item => item.id === button.dataset.slotEdit);
    if (!slot) return;
    form.reset();
    form.elements.namedItem("editId").value = slot.id;
    form.elements.namedItem("breakName").value = slot.breakName || "Custom pickup";
    form.elements.namedItem("slotDate").value = dateInputValue(slot.startsAt);
    form.elements.namedItem("startsAt").value = timeInputValue(slot.startsAt);
    form.elements.namedItem("endsAt").value = timeInputValue(slot.endsAt);
    form.elements.namedItem("capacity").value = slot.capacity;
    const locked = (slot.bookedOrders || 0) > 0;
    form.elements.namedItem("slotDate").disabled = locked;
    form.elements.namedItem("startsAt").disabled = locked;
    form.elements.namedItem("endsAt").disabled = locked;
    form.elements.namedItem("breakName").disabled = locked;
    document.getElementById("slotEditorNote").textContent = locked
      ? "This slot has bookings. Its pickup time and break name are locked; capacity cannot be set below bookings."
      : "Unbooked fixed slots can be edited. Booked slots keep their original pickup time.";
    form.hidden = false;
    form.scrollIntoView({ behavior: "smooth", block: "center" });
  });
  content.querySelectorAll("[data-slot-toggle]").forEach(button => button.onclick = async () => {
    const slot = slots.find(item => item.id === button.dataset.slotToggle);
    if (!slot) return;
    try {
      await updateDoc(doc(db, "pickupSlots", slot.id), { isAvailable: slot.isAvailable === false, updatedAt: serverTimestamp() });
      notify(`Updated ${slot.label}.`);
    } catch (error) {
      notify(`Could not update pickup slot: ${error.message}`, true);
    }
  });
  content.querySelectorAll("[data-slot-delete]").forEach(button => button.onclick = async () => {
    const slot = slots.find(item => item.id === button.dataset.slotDelete);
    if (!slot) return;
    if (Number(slot.bookedOrders) !== 0) {
      notify("This pickup slot has active bookings and cannot be deleted. Disable it instead.", true);
      return;
    }
    const confirmed = await showAdminConfirm({
      title: "Delete pickup slot?",
      message: `Delete "${slot.label}"? This slot can only be deleted when it has no bookings.`,
      confirmLabel: "Delete slot"
    });
    if (!confirmed) return;
    button.disabled = true;
    try {
      await deleteDoc(doc(db, "pickupSlots", slot.id));
      notify("Pickup slot deleted.");
    } catch (error) {
      notify(`Could not delete pickup slot: ${error.message}`, true);
      button.disabled = false;
    }
  });
}

async function clearUnbookedPickupSlots(button) {
  let deleted = 0;
  button.disabled = true;
  try {
    const snapshot = await getDocs(collection(db, "pickupSlots"));
    const unbooked = snapshot.docs.filter(item => Number(item.data().bookedOrders) === 0);
    const bookedCount = snapshot.size - unbooked.length;
    if (!unbooked.length) {
      notify(bookedCount
        ? `${bookedCount} booked or legacy slot(s) were kept because they cannot be safely deleted.`
        : "There are no pickup slots to delete.", !!bookedCount);
      return;
    }
    const confirmed = await showAdminConfirm({
      title: "Clear unbooked pickup slots?",
      message: `This will clear ${unbooked.length} unbooked slot(s). ${bookedCount} booked or legacy slot(s) will stay so existing orders are not broken. Clearing also pauses the fixed schedule.`,
      confirmLabel: "Clear unbooked slots",
      requiredText: "DELETE"
    });
    if (!confirmed) return;
    await setDoc(doc(db, "settings", "canteen"), {
      pickupScheduleEnabled: false,
      updatedAt: serverTimestamp()
    }, { merge: true });
    canteenSettings = { ...canteenSettings, pickupScheduleEnabled: false };
    for (let index = 0; index < unbooked.length; index += 450) {
      const batch = writeBatch(db);
      const page = unbooked.slice(index, index + 450);
      page.forEach(item => batch.delete(item.ref));
      await batch.commit();
      deleted += page.length;
    }
    notify(`Cleared ${deleted} unbooked slot(s). ${bookedCount} booked or legacy slot(s) were kept. Resume the fixed schedule when ready.`);
  } catch (error) {
    notify(`Could not finish clearing slots. ${deleted} unbooked slot(s) were cleared. Fixed schedule ${canteenSettings.pickupScheduleEnabled === false ? "is paused" : "could not be paused"}. ${error.message}`, true);
  } finally {
    button.disabled = false;
  }
}

function dateInputValue(value) {
  const date = value?.toDate?.() || (value instanceof Date ? value : null);
  if (!date || Number.isNaN(date.getTime())) return "";
  const pad = number => String(number).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function timeInputValue(value) {
  const date = value?.toDate?.() || (value instanceof Date ? value : null);
  if (!date || Number.isNaN(date.getTime())) return "";
  const pad = number => String(number).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function dateTimeFromInputs(dateValue, timeValue) {
  const dateParts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateValue || "");
  const timeParts = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(timeValue || "");
  if (!dateParts || !timeParts) return new Date(Number.NaN);
  return new Date(
    Number(dateParts[1]),
    Number(dateParts[2]) - 1,
    Number(dateParts[3]),
    Number(timeParts[1]),
    Number(timeParts[2])
  );
}

function renderPayments() {
  content.innerHTML = `<div id="adminNotice" class="admin-notice" hidden></div><div class="admin-title"><div><h1>Payments</h1><small>Checkout prototype records; no real payments are processed.</small></div></div><section class="table-card table-scroll">${payments.length ? `<table class="admin-table"><thead><tr><th>Transaction</th><th>Order</th><th>Method</th><th>Amount</th><th>Status</th></tr></thead><tbody>${payments.map(payment => `<tr><td>${escapeHtml(payment.transactionId || "—")}</td><td>${escapeHtml(payment.orderId)}</td><td>${escapeHtml(paymentMethodLabel(payment.paymentMethod))}</td><td>${rupees(payment.amount || 0)}</td><td>${escapeHtml(payment.paymentStatus)}</td></tr>`).join("")}</tbody></table>` : "<p class='admin-empty'>No payment records yet.</p>"}</section>`;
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
  content.innerHTML = `<div id="adminNotice" class="admin-notice" hidden></div>
    <div class="admin-title"><div><h1>Customers</h1><small>${students.length} registered accounts in Firestore</small></div></div>
    <section class="table-card table-scroll">${students.length ? `<table class="admin-table"><thead><tr><th>Name</th><th>Account type</th><th>Phone</th><th>Roll no.</th><th>Department</th><th>Year</th><th>Email</th><th>Orders</th></tr></thead><tbody>${students.map(student => `<tr><td>${escapeHtml(student.fullName || "—")}</td><td>${student.accountType === "customer" ? "Customer" : "Student"}</td><td>${student.phone ? `<a href="tel:${escapeHtml(student.phone)}">${escapeHtml(student.phone)}</a>` : "—"}</td><td>${escapeHtml(student.rollNumber || "—")}</td><td>${escapeHtml(student.department || "—")}</td><td>${escapeHtml(student.year || "—")}</td><td>${escapeHtml(student.email || "—")}</td><td>${orderCountByUser.get(student.id) || 0}</td></tr>`).join("")}</tbody></table>` : "<p class='admin-empty'>No customer accounts found yet.</p>"}</section>`;
}

function renderAnalytics() {
  const statusList = ["Order Placed", "Confirmed", "Preparing", "Ready to Collect", "Collected", "Cancelled", "Rejected"];
  const maxStatusCount = Math.max(1, ...statusList.map(s => orders.filter(o => o.status === s).length));
  const itemCounts = new Map();
  orders.filter(o => !["Cancelled", "Rejected"].includes(o.status)).forEach(order => {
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
  const pendingTotal = payments.filter(p => p.paymentStatus === "Pending").reduce((s, p) => s + (Number(p.amount) || 0), 0);

  content.innerHTML = `<div id="adminNotice" class="admin-notice" hidden></div>
    <div class="admin-title"><div><h1>Analytics</h1><small>Live insights computed from Firestore collections</small></div></div>
    <div class="stat-grid">
      <div class="stat-card"><div class="stat-card-head"><span>Total orders</span><i data-lucide="clipboard-list"></i></div><strong>${orders.length}</strong><small>All time</small></div>
      <div class="stat-card"><div class="stat-card-head"><span>Recorded order value</span><i data-lucide="indian-rupee"></i></div><strong>${rupees(paidTotal)}</strong><small>Simulated UPI & Card</small></div>
      <div class="stat-card"><div class="stat-card-head"><span>Legacy pending payments</span><i data-lucide="wallet"></i></div><strong>${rupees(pendingTotal)}</strong><small>Existing records only</small></div>
      <div class="stat-card"><div class="stat-card-head"><span>Menu items</span><i data-lucide="utensils"></i></div><strong>${menuItems.length}</strong><small>${menuItems.filter(i => i.available && i.stock > 0).length} in stock</small></div>
    </div>
    <div class="admin-grid">
      <section class="chart-card"><h3>Order status breakdown</h3><div class="analytics-list">${statusList.map(status => { const c = orders.filter(o => o.status === status).length; return `<div class="analytics-row"><div class="analytics-row-head"><span>${escapeHtml(status)}</span><strong>${c}</strong></div><div class="analytics-track"><span style="width:${Math.round((c / maxStatusCount) * 100)}%"></span></div></div>`; }).join("")}</div></section>
      <section class="chart-card"><h3>Top dishes ordered</h3>${topItems.length ? `<div class="analytics-list">${topItems.map(([name, qty]) => `<div class="analytics-row"><div class="analytics-row-head"><span>${escapeHtml(name)}</span><strong>${qty}</strong></div><div class="analytics-track"><span style="width:${Math.round((qty / maxItemQty) * 100)}%;background:#ffb703"></span></div></div>`).join("")}</div>` : `<p class="admin-empty">No completed dish orders yet.</p>`}<h3 style="margin-top:20px">By payment method</h3><div class="analytics-list">${revenueByMethod.size ? [...revenueByMethod.entries()].map(([method, total]) => `<div class="analytics-row-head"><span>${escapeHtml(method)}</span><strong>${rupees(total)}</strong></div>`).join("") : `<p class="admin-empty">No payments recorded.</p>`}</div></section>
    </div>`;
  icons();
}

function renderSettings() {
  content.innerHTML = `<div id="adminNotice" class="admin-notice" hidden></div>
    <div class="admin-title"><div><h1>Canteen settings</h1><small>Synced to <code>settings/canteen</code> and live queue board</small></div></div>
    <section class="table-card">
      <form class="settings-form" id="settingsForm">
        <label class="checkbox-row"><input type="checkbox" name="isOpen" ${canteenSettings.isOpen !== false ? "checked" : ""}> Canteen open for student pre-orders</label>
        <label><span>Banner notice (shown on student home page)</span><textarea name="notice" rows="3" maxlength="200" placeholder="Pre-book your favourite campus food and pick it up at the perfect time—fresh, fast and ready.">${escapeHtml(canteenSettings.notice || "")}</textarea></label>
        <label><span>Default pickup slot capacity</span><input name="defaultCapacity" type="number" min="1" max="100" step="1" value="${Number(canteenSettings.defaultCapacity) || 10}" required></label>
        <fieldset class="break-settings"><legend>Daily break schedule</legend><p>Pickup windows stop early to leave students time to eat. Changing these times updates unbooked generated slots; booked slots are kept.</p><div class="break-settings-grid">
          <label><span>Morning break starts</span><input name="morningStart" type="time" value="${escapeHtml(canteenSettings.morningStart || DEFAULT_BREAK_SETTINGS.morningStart)}" required></label>
          <label><span>Morning break ends</span><input name="morningEnd" type="time" value="${escapeHtml(canteenSettings.morningEnd || DEFAULT_BREAK_SETTINGS.morningEnd)}" required></label>
          <label><span>Minutes reserved for eating</span><input name="morningEatingMinutes" type="number" min="1" max="60" value="${Number(canteenSettings.morningEatingMinutes ?? DEFAULT_BREAK_SETTINGS.morningEatingMinutes)}" required></label>
          <label><span>Morning pickup slot length (minutes)</span><input name="morningSlotMinutes" type="number" min="1" max="30" value="${Number(canteenSettings.morningSlotMinutes ?? DEFAULT_BREAK_SETTINGS.morningSlotMinutes)}" required></label>
          <label><span>Lunch break starts</span><input name="lunchStart" type="time" value="${escapeHtml(canteenSettings.lunchStart || DEFAULT_BREAK_SETTINGS.lunchStart)}" required></label>
          <label><span>Lunch break ends</span><input name="lunchEnd" type="time" value="${escapeHtml(canteenSettings.lunchEnd || DEFAULT_BREAK_SETTINGS.lunchEnd)}" required></label>
          <label><span>Minutes reserved for eating</span><input name="lunchEatingMinutes" type="number" min="1" max="120" value="${Number(canteenSettings.lunchEatingMinutes ?? DEFAULT_BREAK_SETTINGS.lunchEatingMinutes)}" required></label>
          <label><span>Lunch pickup slot length (minutes)</span><input name="lunchSlotMinutes" type="number" min="1" max="30" value="${Number(canteenSettings.lunchSlotMinutes ?? DEFAULT_BREAK_SETTINGS.lunchSlotMinutes)}" required></label>
        </div></fieldset>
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
    const nextSettings = {
      ...canteenSettings,
      isOpen,
      notice,
      defaultCapacity,
      pickupScheduleEnabled: true,
      morningStart: form.morningStart.value,
      morningEnd: form.morningEnd.value,
      morningEatingMinutes: Number(form.morningEatingMinutes.value),
      morningSlotMinutes: Number(form.morningSlotMinutes.value),
      lunchStart: form.lunchStart.value,
      lunchEnd: form.lunchEnd.value,
      lunchEatingMinutes: Number(form.lunchEatingMinutes.value),
      lunchSlotMinutes: Number(form.lunchSlotMinutes.value)
    };
    delete nextSettings.pickupSlotMinutes;
    try {
      buildUpcomingPickupSlots({
        settings: nextSettings,
        now: new Date(),
        days: 1,
        capacity: defaultCapacity
      });
    } catch (error) {
      notify(error.message, true);
      return;
    }
    try {
      await setDoc(doc(db, "settings", "canteen"), {
        ...nextSettings,
        updatedAt: serverTimestamp()
      }, { merge: true });
    } catch (error) {
      notify(`Could not save settings: ${error.message}`, true);
      return;
    }
    canteenSettings = nextSettings;
    await publishQueue({ silent: true, changedOnly: true });
    try {
      const scheduleResult = await syncScheduledPickupSlots();
      notify(`Settings saved. ${scheduleResult.added} pickup slots added, ${scheduleResult.updated} updated; booked slots were preserved.`);
    } catch (error) {
      notify(`Settings saved, but pickup slots could not be refreshed: ${error.message}`, true);
    }
  };
}

function showPanel(panel) {
  activePanel = panel;
  document.getElementById("sidebar")?.classList.remove("open");
  document.querySelectorAll("[data-panel]").forEach(button => button.classList.toggle("active", button.dataset.panel === panel));
  const renderers = {
    overview: renderOverview,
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

function timeLabel(date) {
  return new Intl.DateTimeFormat("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true }).format(date);
}

function pickupDurationForBreak(breakName, settings) {
  const normalizedName = breakName.trim().toLowerCase();
  if (normalizedName === "morning break") {
    return Number(settings.morningSlotMinutes ?? DEFAULT_BREAK_SETTINGS.morningSlotMinutes);
  }
  if (normalizedName === "lunch break") {
    return Number(settings.lunchSlotMinutes ?? DEFAULT_BREAK_SETTINGS.lunchSlotMinutes);
  }
  return CUSTOM_PICKUP_SLOT_MINUTES;
}

function pickupLabel(breakName, startsAt, endsAt) {
  const day = new Intl.DateTimeFormat("en-IN", {
    weekday: "short",
    day: "numeric",
    month: "short"
  }).format(startsAt);
  return `${day} · ${breakName} · ${timeLabel(startsAt)} – ${timeLabel(endsAt)}`;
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
    await setDoc(doc(db, "settings", "canteen"), {
      pickupScheduleEnabled: true,
      updatedAt: serverTimestamp()
    }, { merge: true });
    canteenSettings = { ...canteenSettings, pickupScheduleEnabled: true };
    const scheduleResult = await syncScheduledPickupSlots();
    notify(`Demo setup complete. Added ${writes} menu/setup documents and ${scheduleResult.added} pickup slots, updated ${scheduleResult.updated}; existing bookings were preserved.`);
  } catch (error) {
    notify(`Demo setup failed: ${error.message}`, true);
  }
}

async function syncScheduledPickupSlots() {
  const capacity = Number.isInteger(canteenSettings.defaultCapacity) && canteenSettings.defaultCapacity > 0
    ? canteenSettings.defaultCapacity
    : 10;
  const generated = buildUpcomingPickupSlots({
    settings: canteenSettings,
    now: new Date(),
    days: 7,
    capacity
  });
  const expected = new Map(generated.map(slot => [slot.id, slot]));
  const currentSnapshot = await getDocs(collection(db, "pickupSlots"));
  const existing = new Map(currentSnapshot.docs.map(snapshot => [snapshot.id, {
    id: snapshot.id,
    ref: snapshot.ref,
    ...snapshot.data()
  }]));
  const batch = writeBatch(db);
  let added = 0;
  let updated = 0;
  let retired = 0;
  for (const slot of generated) {
    const current = existing.get(slot.id);
    if (current) {
      if (current.scheduleGenerated && Number(current.bookedOrders) === 0
        && (current.startsAt?.toMillis?.() !== slot.startsAt.getTime()
          || current.endsAt?.toMillis?.() !== slot.endsAt.getTime())) {
        batch.update(current.ref, {
          label: slot.label,
          breakName: slot.breakName,
          startsAt: slot.startsAt,
          endsAt: slot.endsAt,
          updatedAt: serverTimestamp()
        });
        updated++;
      }
      continue;
    }
    const { id, ...data } = slot;
    batch.set(doc(db, "pickupSlots", id), { ...data, updatedAt: serverTimestamp() });
    added++;
  }
  const legacyNames = new Set(["Demo next break", "Additional pickup break"]);
  for (const slot of existing.values()) {
    if (expected.has(slot.id)) continue;
    if (!slot.scheduleGenerated && !legacyNames.has(slot.breakName)) continue;
    if ((slot.bookedOrders || 0) > 0) {
      if (slot.isAvailable !== false) {
        batch.update(slot.ref, { isAvailable: false, updatedAt: serverTimestamp() });
        retired++;
      }
    } else {
      batch.delete(slot.ref);
      retired++;
    }
  }
  if (added || retired) await batch.commit();
  return { added, updated, retired };
}

async function resumeFixedSchedule(button) {
  button.disabled = true;
  try {
    await setDoc(doc(db, "settings", "canteen"), {
      pickupScheduleEnabled: true,
      updatedAt: serverTimestamp()
    }, { merge: true });
    canteenSettings = { ...canteenSettings, pickupScheduleEnabled: true };
    const result = await syncScheduledPickupSlots();
    renderSlots();
    notify(`Fixed schedule resumed: ${result.added} slots added, ${result.updated} slots updated.`);
  } catch (error) {
    notify(`Could not resume fixed slots: ${error.message}`, true);
    button.disabled = false;
  }
}

document.querySelectorAll("[data-panel]").forEach(button => button.onclick = () => showPanel(button.dataset.panel));
document.getElementById("menuToggle").onclick = () => document.getElementById("sidebar").classList.toggle("open");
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
        canteenSettings = { isOpen: true, notice: "", defaultCapacity: 10, ...DEFAULT_BREAK_SETTINGS, ...settings };
        if (activePanel === "overview") renderOverview();
        if (activePanel === "settings") renderSettings();
        if (!scheduleInitialized) {
          scheduleInitialized = true;
          if (canteenSettings.pickupScheduleEnabled !== false) {
            syncScheduledPickupSlots().catch(error => notify(`Could not create the break pickup schedule: ${error.message}`, true));
          }
        }
      }, error => notify(`Could not read settings: ${error.message}`, true))
    );
    unsubscribers.push(
      onSnapshot(collection(db, "orders"), snapshot => {
        orders = snapshot.docs.map(item => ({ id: item.id, ...item.data() }));
        if (activePanel === "overview") renderOverview();
        if (activePanel === "orders") renderOrders();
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
      }, error => notify(`Could not read student accounts: ${error.message}`, true))
    );
    showPanel(activePanel);
  } catch (error) {
    notify(`Could not verify administrator access: ${error.message}`, true);
  }
});
