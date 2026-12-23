import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/11.6.0/firebase-auth.js";
import { doc, getDoc, serverTimestamp, setDoc, updateDoc } from "https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js";
import { auth, db } from "./firebase.js";
import {
  cancelFirestoreOrder,
  listenCanteenSettings,
  listenMenu,
  listenPickupSlots,
  listenPublicQueue,
  listenUserOrders,
  placeFirestoreOrder
} from "./firestore-service.js";
import { demoMenuItems } from "./demo-menu.js";
import { demoImage, escapeHtml, imageUrl, rupees, toast } from "./utils.js";
import { startNotificationCenter } from "./notification-center.js";
import {
  FIXED_DAILY_BREAKS,
  filterTodayFixedSlots,
  formatBreakWindowLabel,
  formatIstTime,
  formatSlotTimeRange,
  getSlotAdminStatus,
  getSlotStudentStatus,
  isEatingTime,
  slotBreakKey,
  toDate
} from "./pickup-schedule.mjs";
import {
  estimateOverallRush,
  recommendBestSlot
} from "./queue-intelligence.mjs";

let menuItems = demoMenuItems.map(item => ({
  ...item,
  image: imageUrl(item.imageUrl),
  time: item.prepTime,
  veg: item.isVeg
}));
let pickupSlots = [];
let userOrders = [];
let feedbackByOrder = new Map();
let canteenSettings = { isOpen: true, notice: "", defaultCapacity: 10 };
let menuLoadedFromFirestore = false;
let ordersLoaded = false;
let ordersError = "";
let liveQueueSummary = {};
let lastRushUpdateAt = null;
let checkoutInvalidSlotNotice = "";

function hideAppLoader() {
  const loader = document.getElementById("appLoader");
  if (!loader || loader.classList.contains("is-hidden")) return;
  loader.classList.add("is-hidden");
  window.setTimeout(() => loader.remove(), 350);
}

let cart = [];
let currentRoute = "home";
const GUEST_CART_KEY = "bvc-cart-guest";
const GUEST_FAVORITES_KEY = "bvc-favorites-guest";
const AUTH_REQUIRED_ROUTES = new Set(["checkout", "payment-success", "orders", "profile"]);
let selectedMenuFilter = "All";
let checkoutBreakKey = null;
let checkoutSlotId = null;
let checkoutPaymentMethod = "UPI";
let currentUser = null;
let profileData = {};
let favoriteIds = new Set();
let unsubscribers = [];
let currentAuthUser = null;
let pendingNotificationOrderId = null;

function clearListeners() {
  unsubscribers.forEach(unsub => {
    try { unsub(); } catch (_) {}
  });
  unsubscribers = [];
}

function safeJsonParse(raw, fallback) {
  try {
    const parsed = JSON.parse(raw);
    return parsed ?? fallback;
  } catch (_) {
    return fallback;
  }
}

function isFavorite(itemId) {
  return favoriteIds.has(itemId);
}

function readFavoriteIds() {
  const saved = safeJsonParse(localStorage.getItem(GUEST_FAVORITES_KEY) || "[]", []);
  return Array.isArray(saved) ? saved.filter(id => typeof id === "string") : [];
}

function saveCart() {
  const cartKey = currentUser ? `bvc-cart-${currentUser.uid}` : GUEST_CART_KEY;
  try { localStorage.setItem(cartKey, JSON.stringify(cart)); } catch (_) {}
  updateCartCount();
}

function readSavedCart(key) {
  const saved = safeJsonParse(localStorage.getItem(key) || "[]", []);
  return Array.isArray(saved)
    ? saved.filter(item => item && typeof item.id === "string" && Number.isInteger(item.qty) && item.qty > 0)
    : [];
}

function mergeCarts(savedCart, guestCart) {
  const merged = new Map();
  [...savedCart, ...guestCart].forEach(item => {
    const existing = merged.get(item.id);
    if (existing) existing.qty += item.qty;
    else merged.set(item.id, { ...item });
  });
  return [...merged.values()].slice(0, 6);
}

function syncCartWithMenu() {
  if (!menuLoadedFromFirestore || !cart.length) return;
  let changed = false;
  cart = cart.reduce((acc, entry) => {
    const live = menuItems.find(item => item.id === entry.id);
    if (!live) {
      changed = true;
      return acc;
    }
    const maxStock = Number.isInteger(live.stock) ? live.stock : entry.qty;
    const nextQty = live.available && maxStock > 0 ? Math.min(entry.qty, maxStock) : 0;
    if (nextQty <= 0) {
      changed = true;
      return acc;
    }
    if (nextQty !== entry.qty || live.price !== entry.price || live.name !== entry.name || live.image !== entry.image || live.time !== entry.time) {
      changed = true;
    }
    acc.push({ ...live, qty: nextQty });
    return acc;
  }, []);
  if (changed) saveCart();
}

function updateStickyCart() {
  const existing = document.getElementById("stickyCart");
  const count = cart.reduce((n, i) => n + i.qty, 0);
  const total = cart.reduce((n, i) => n + i.price * i.qty, 0);
  if (currentRoute !== "menu") return;
  if (!count) {
    existing?.remove();
    return;
  }
  if (existing) {
    existing.querySelector("span").textContent = `${count} ${count === 1 ? "item" : "items"} in cart`;
    existing.querySelector("strong").textContent = rupees(total);
  } else {
    const btn = document.createElement("button");
    btn.className = "sticky-cart";
    btn.id = "stickyCart";
    btn.dataset.route = "cart";
    btn.innerHTML = `<span>${count} ${count === 1 ? "item" : "items"} in cart</span><strong>${rupees(total)}</strong><b>View</b>`;
    btn.onclick = e => { e.preventDefault(); navigate("cart"); };
    document.getElementById("mainContent")?.appendChild(btn);
  }
}

function updateCartCount() {
  const count = cart.reduce((n, i) => n + i.qty, 0);
  ["cartCount", "mobileCartCount"].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.textContent = count;
  });
  updateStickyCart();
}

function addItem(id) {
  if (canteenSettings.isOpen === false) {
    toast("Canteen is currently closed for pre-orders.", "error");
    return;
  }
  const item = menuItems.find(x => x.id === id);
  if (!item || !item.available) return;
  const maxStock = Number.isInteger(item.stock) ? item.stock : Infinity;
  const existing = cart.find(x => x.id === id);
  if (!existing && cart.length >= 6) {
    toast("A single order can include up to 6 different dishes.", "error");
    return;
  }
  if (existing && existing.qty >= maxStock) {
    toast(`Only ${maxStock} left in stock for ${item.name}.`, "error");
    return;
  }
  if (maxStock <= 0) {
    toast(`${item.name} is currently sold out.`, "error");
    return;
  }
  existing ? existing.qty++ : cart.push({ ...item, qty: 1 });
  saveCart();
  const card = document.querySelector(`.food-card[data-id="${CSS.escape(id)}"]`);
  card?.classList.remove("cart-added");
  if (card) {
    void card.offsetWidth;
    card.classList.add("cart-added");
  }
  const cartButton = document.querySelector(".cart-button");
  cartButton?.classList.remove("cart-bounce");
  if (cartButton) {
    void cartButton.offsetWidth;
    cartButton.classList.add("cart-bounce");
  }
  toast(`${item.name} added to cart`);
}

function categoryImage(categoryName, fallback) {
  const match = menuItems.find(item => item.category === categoryName);
  return imageUrl(match?.image || fallback);
}

function nextSlotSummary() {
  const now = new Date();
  const today = filterTodayFixedSlots(pickupSlots, now);
  const upcoming = today
    .map(slot => ({ slot, status: getSlotStudentStatus(slot, { now, prepMinutes: 1 }) }))
    .filter(entry => entry.status.selectable);
  const nextEntry = upcoming[0];
  if (!nextEntry) {
    const label = canteenSettings.isOpen === false
      ? "Canteen closed"
      : isEatingTime(now)
        ? "Eating time now"
        : "No slots left today";
    return {
      label,
      eta: canteenSettings.isOpen === false ? "Closed" : "Done today",
      progress: 0
    };
  }
  const next = nextEntry.slot;
  const startsMs = toDate(next.startsAt)?.getTime() || now.getTime();
  const minsAway = Math.max(1, Math.round((startsMs - now.getTime()) / 60000));
  const ratio = next.capacity ? Math.min(100, Math.round(((next.bookedOrders || 0) / next.capacity) * 100)) : 0;
  return {
    label: formatSlotTimeRange(next),
    eta: `${minsAway} min`,
    progress: Math.max(8, ratio)
  };
}

function slotTimeLabel(slot) {
  return formatSlotTimeRange(slot);
}

function pickupTimeOnly(label) {
  const times = String(label || "").match(/\b\d{1,2}:\d{2}\s?(?:AM|PM)\b/gi) || [];
  if (times.length >= 2) return `${times[times.length - 2].toUpperCase()} – ${times[times.length - 1].toUpperCase()}`;
  return times[0]?.toUpperCase() || "Time unavailable";
}

function resolveStudentOrderSlot(order) {
  const liveSlot = order?.pickupSlotId
    ? pickupSlots.find(item => item.id === order.pickupSlotId) || null
    : null;
  const originalLabel = order?.pickupSlot ? pickupTimeOnly(order.pickupSlot) : "";
  const liveLabel = liveSlot ? formatSlotTimeRange(liveSlot) : "";
  const normalizeRange = value => String(value || "").replace(/\s+/g, " ").trim().toUpperCase();
  const isTimeUpdated = Boolean(
    liveLabel
    && originalLabel
    && normalizeRange(liveLabel) !== normalizeRange(originalLabel)
  );
  return {
    liveSlot,
    timeLabel: liveLabel || originalLabel || "Time unavailable",
    originalLabel,
    breakName: liveSlot?.breakName || order?.breakName || "",
    isTimeUpdated
  };
}

function buildStudentTodaySlotsMarkup({ heading = "Today’s Pickup Slots", compact = false } = {}) {
  const now = new Date();
  const today = filterTodayFixedSlots(pickupSlots, now);
  if (!today.length) {
    return `<section class="student-slots-panel ${compact ? "is-compact" : ""}" aria-label="${escapeHtml(heading)}">
      <div class="student-slots-head">
        <div>
          <h3>${escapeHtml(heading)}</h3>
          <small>Live pickup schedule · Asia/Kolkata (IST)</small>
        </div>
      </div>
      <p class="student-slots-empty">Today’s pickup slots are not open yet. Check back shortly.</p>
    </section>`;
  }

  const groupsMarkup = FIXED_DAILY_BREAKS.map(brk => {
    const breakSlots = today.filter(slot => slotBreakKey(slot) === brk.key);
    if (!breakSlots.length) return "";
    const windowLabel = formatBreakWindowLabel(breakSlots, brk.windowLabel);
    const cards = breakSlots.map(slot => {
      const status = getSlotAdminStatus(slot, now);
      const pct = status.capacity > 0 ? Math.min(100, Math.round((status.booked / status.capacity) * 100)) : 0;
      const barColor = {
        green: "#16a34a",
        orange: "#f97316",
        red: "#dc2626",
        grey: "#9ca3af"
      }[status.tone];
      return `<article class="student-slot-card tone-${status.tone}">
        <div class="student-slot-card-head">
          <strong>${escapeHtml(formatSlotTimeRange(slot))}</strong>
          <span class="slot-status-pill tone-${status.tone}">${escapeHtml(status.label)}</span>
        </div>
        <div class="student-slot-meta">
          <span>${status.booked} / ${status.capacity} booked</span>
          <strong>${status.remaining} left</strong>
        </div>
        <div class="slot-bar"><span style="width:${pct}%;background:${barColor}"></span></div>
      </article>`;
    }).join("");
    return `<div class="student-slots-group">
      <div class="student-slots-group-head">
        <strong>${escapeHtml(brk.name)}</strong>
        <small>${escapeHtml(windowLabel)} · Eating: ${escapeHtml(brk.eatingLabel)}</small>
      </div>
      <div class="student-slots-grid">${cards}</div>
    </div>`;
  }).join("");

  return `<section class="student-slots-panel ${compact ? "is-compact" : ""}" aria-label="${escapeHtml(heading)}">
    <div class="student-slots-head">
      <div>
        <h3>${escapeHtml(heading)}</h3>
        <small>Synced live with canteen slot management · Asia/Kolkata (IST)</small>
      </div>
      <button type="button" class="text-button" data-route="menu">Order food <i data-lucide="arrow-right"></i></button>
    </div>
    <div class="student-slots-groups">${groupsMarkup}</div>
  </section>`;
}

function foodCard(item) {
  const fav = isFavorite(item.id);
  const canOrder = item.available && canteenSettings.isOpen !== false;
  const safeId = escapeHtml(item.id);
  const safeImg = escapeHtml(imageUrl(item.image));
  const safeName = escapeHtml(item.name);
  const safeCat = escapeHtml(item.category);
  return `<article class="food-card ${item.available ? "" : "sold-out"}" data-id="${safeId}">
    <div class="food-image"><img src="${safeImg}" alt="${safeName}" loading="lazy" onerror="this.onerror=null;this.src='${demoImage}'"><span class="veg-dot ${item.veg ? "" : "nonveg"}" title="${item.veg ? "Veg" : "Non-veg"}"></span><button class="favorite ${fav ? "active" : ""}" data-fav-id="${safeId}" aria-label="${fav ? "Remove from" : "Add to"} favorites" aria-pressed="${fav}"><i data-lucide="heart"></i></button></div>
    <div class="food-info"><div class="food-title-row"><h3>${safeName}</h3>${item.rating ? `<span class="rating">★ ${escapeHtml(item.rating)}</span>` : ""}</div><div class="food-meta"><span>${safeCat}</span><span>• ${Number(item.time) || 0} min</span></div><div class="food-footer"><span class="price">${rupees(item.price)}</span><button class="add-btn" aria-label="${canteenSettings.isOpen === false ? "Canteen closed" : `Add ${safeName}`}" ${canOrder ? "" : "disabled"}><i data-lucide="${canOrder ? "plus" : "clock"}"></i></button></div></div>
  </article>`;
}

function renderHome() {
  const popular = menuItems.slice(0, 8);
  const cats = [
    ["Breakfast", categoryImage("Breakfast", "https://images.unsplash.com/photo-1539136788836-5699e78bfc75?auto=format&fit=crop&w=500&q=80")],
    ["Tiffins", categoryImage("Tiffins", demoMenuItems[0]?.imageUrl)],
    ["Snacks", categoryImage("Snacks", demoMenuItems[7]?.imageUrl)],
    ["Meals", categoryImage("Meals", demoMenuItems[14]?.imageUrl)],
    ["Beverages", categoryImage("Beverages", demoMenuItems[18]?.imageUrl)],
    ["Desserts", categoryImage("Desserts", demoMenuItems[22]?.imageUrl)]
  ];
  const isOpen = canteenSettings.isOpen !== false;
  const slotInfo = nextSlotSummary();
  const now = new Date();
  const rush = estimateOverallRush(pickupSlots, now);
  const homeRec = recommendBestSlot({
    slots: pickupSlots,
    now,
    prepMinutes: 5,
    activeOrdersCount: Number(liveQueueSummary.currentQueueLoad) || 0,
    settings: canteenSettings
  });
  const queueCount = Number(liveQueueSummary.currentQueueLoad) || 0;
  const lastUpdatedLabel = lastRushUpdateAt ? formatIstTime(lastRushUpdateAt) : "Live";
  const rushWidgetMarkup = `<section class="section rush-widget-section" aria-label="Live Canteen Rush">
    <div class="rush-widget">
      <div class="rush-widget-head">
        <div>
          <span class="rush-kicker"><i data-lucide="activity"></i> Expected Pickup Demand</span>
          <h2>Live Canteen Rush</h2>
        </div>
        <span class="slot-status-pill tone-${rush.tone}">${escapeHtml(isOpen ? rush.label : "Closed")}${isOpen && rush.capacity ? ` · ${rush.percent}%` : ""}</span>
      </div>
      <div class="rush-metrics-grid">
        <div><span>Upcoming slot</span><strong>${escapeHtml(slotInfo.label)}</strong></div>
        <div><span>Available capacity</span><strong>${rush.remaining} / ${rush.capacity}</strong></div>
        <div><span>Current queue</span><strong>${queueCount} active</strong></div>
        <div><span>Recommended pickup</span><strong>${homeRec.recommended ? escapeHtml(slotTimeLabel(homeRec.recommended.slot)) : "Unavailable"}</strong></div>
      </div>
      <div class="rush-widget-foot">
        <small>Updated ${escapeHtml(lastUpdatedLabel)} IST · Estimated from pre-order bookings, not physical sensors.</small>
        <button type="button" class="text-button" data-route="menu">Pre-order now <i data-lucide="arrow-right"></i></button>
      </div>
    </div>
  </section>`;
  document.getElementById("mainContent").innerHTML = `
    <section class="hero">
      <div class="hero-copy"><span class="eyebrow"><i class="eyebrow-dot"></i> Smart pre-order is ${isOpen ? "live" : "paused"}</span><h1>Skip the queue.<br><em>Own your break.</em></h1><p>${escapeHtml(canteenSettings.notice || "Pre-book your favourite campus food and pick it up at the perfect time—fresh, fast and ready.")}</p><div class="hero-actions"><button class="primary-btn" data-route="menu">Order now <i data-lucide="arrow-right"></i></button><button class="secondary-btn" data-route="orders"><i data-lucide="scan-line"></i> Track order</button></div></div>
      <div class="hero-image"><img src="${escapeHtml(imageUrl("https://images.unsplash.com/photo-1633945274405-b6c8069047b0?auto=format&fit=crop&w=1200&q=88"))}" alt="Fresh South Indian dosa meal" fetchpriority="high" onerror="this.onerror=null;this.src='${demoMenuItems[1].imageUrl}'"></div>
      <div class="live-card"><div class="live-card-head"><h3>Next pickup slot</h3><span class="open-pill ${isOpen ? "" : "closed"}">${isOpen ? "Canteen open" : "Canteen closed"}</span></div><div class="countdown-row"><span>Starts in</span><strong>${escapeHtml(slotInfo.eta)}</strong></div><div class="progress-track"><span style="width:${slotInfo.progress}%"></span></div><div class="countdown-row"><span>Next slot</span><strong>${escapeHtml(slotInfo.label)}</strong></div></div>
    </section>
    ${rushWidgetMarkup}
    <section class="section">${buildStudentTodaySlotsMarkup({ heading: "Today’s Pickup Slots", compact: true })}</section>
    <section class="section"><div class="section-head"><div><h2>What are you craving?</h2><p>Choose a category</p></div></div><div class="category-grid">${cats.map(([name, src]) => `<button class="category-card" data-category="${escapeHtml(name)}"><img src="${escapeHtml(src)}" alt="${escapeHtml(name)}" loading="lazy" onerror="this.onerror=null;this.src='${demoImage}'"><strong>${escapeHtml(name)}</strong></button>`).join("")}</div></section>
    <section class="section"><div class="section-head"><div><h2>Popular right now</h2><p>Campus favourites, freshly prepared</p></div><button class="text-button" data-route="menu">View menu <i data-lucide="arrow-right"></i></button></div><div class="food-grid">${popular.map(foodCard).join("")}</div></section>
  `;
  bindDynamic();
  if (window.lucide) lucide.createIcons();
}

function renderMenu() {
  const filters = ["All", "Veg", "Non-veg", "Breakfast", "Tiffins", "Snacks", "Meals", "Beverages", "Desserts"];
  if (!filters.includes(selectedMenuFilter)) selectedMenuFilter = "All";
  const count = cart.reduce((n, i) => n + i.qty, 0);
  const total = cart.reduce((n, i) => n + i.price * i.qty, 0);
  const isOpen = canteenSettings.isOpen !== false;
  document.getElementById("mainContent").innerHTML = `<div class="menu-page"><div class="canteen-status-banner ${isOpen ? "open" : "closed"}"><span class="open-pill ${isOpen ? "" : "closed"}">${isOpen ? "Canteen open" : "Canteen closed"}</span><span>${escapeHtml(canteenSettings.notice || (isOpen ? "Pre-orders are available for the next pickup breaks." : "New pre-orders are paused until the canteen reopens."))}</span></div><div class="section-head"><div><h1 class="page-title" style="margin:0">Explore the menu</h1><p>Freshly prepared in the BVC kitchen</p></div></div><div class="menu-toolbar"><label class="search-box"><i data-lucide="search"></i><input id="menuSearch" placeholder="Search dosa, tea, biryani…" autocomplete="off"></label><div class="filter-chips">${filters.map(f => `<button class="chip ${selectedMenuFilter === f ? "active" : ""}" data-filter="${escapeHtml(f)}">${escapeHtml(f)}</button>`).join("")}</div></div><div class="food-grid" id="menuGrid"></div></div>${count ? `<button class="sticky-cart" id="stickyCart" data-route="cart"><span>${count} ${count === 1 ? "item" : "items"} in cart</span><strong>${rupees(total)}</strong><b>View</b></button>` : ""}`;
  const search = document.getElementById("menuSearch");
  function filterMenu() {
    const q = search.value.trim().toLowerCase();
    const items = menuItems.filter(i =>
      (selectedMenuFilter === "All"
        || i.category === selectedMenuFilter
        || (selectedMenuFilter === "Veg" && i.veg)
        || (selectedMenuFilter === "Non-veg" && !i.veg))
      && i.name.toLowerCase().includes(q)
    );
    document.getElementById("menuGrid").innerHTML = items.length
      ? items.map(foodCard).join("")
      : `<div class="empty-state" style="grid-column:1/-1"><h2>No dishes found</h2><p>Try another search or category.</p></div>`;
    bindDynamic();
    if (window.lucide) lucide.createIcons();
  }
  filterMenu();
  search.addEventListener("input", filterMenu);
  document.querySelectorAll(".chip").forEach(chip => chip.onclick = () => {
    document.querySelectorAll(".chip").forEach(c => c.classList.remove("active"));
    chip.classList.add("active");
    selectedMenuFilter = chip.dataset.filter;
    filterMenu();
  });
}

function renderFavorites() {
  const favorites = menuItems.filter(item => isFavorite(item.id));
  document.getElementById("mainContent").innerHTML = `<div class="menu-page favorites-page"><div class="section-head"><div><h1 class="page-title" style="margin:0">Your favorites</h1><p>Saved dishes you can add to your cart anytime.</p></div></div>${favorites.length ? `<div class="food-grid">${favorites.map(foodCard).join("")}</div>` : `<div class="empty-state"><i data-lucide="heart"></i><h2>No favorites saved yet</h2><p>Tap the heart on a dish to keep it here.</p><button class="primary-btn" data-route="menu">Browse menu</button></div>`}</div>`;
  bindDynamic();
  if (window.lucide) lucide.createIcons();
}

function renderCart() {
  if (!cart.length) {
    document.getElementById("mainContent").innerHTML = `<div class="cart-page"><h1 class="page-title">Your cart</h1><div class="empty-state"><i data-lucide="shopping-bag"></i><h2>Your cart is empty</h2><p>Add something delicious to get started.</p><button class="primary-btn" data-route="menu">Browse menu</button></div></div>`;
    bindDynamic();
    if (window.lucide) lucide.createIcons();
    return;
  }
  const subtotal = cart.reduce((n, i) => n + i.price * i.qty, 0);
  const isOpen = canteenSettings.isOpen !== false;
  const cartItems = cart.map(item => `<div class="cart-item" data-id="${escapeHtml(item.id)}"><img src="${escapeHtml(imageUrl(item.image))}" alt="${escapeHtml(item.name)}" onerror="this.onerror=null;this.src='${demoImage}'"><div><h3>${escapeHtml(item.name)}</h3><p>${rupees(item.price)} • ${Number(item.time) || 0} min</p></div><div class="qty"><button class="minus" aria-label="Decrease quantity">−</button><span>${item.qty}</span><button class="plus" aria-label="Increase quantity" ${isOpen ? "" : "disabled"}>+</button></div></div>`).join("");
  document.getElementById("mainContent").innerHTML = `<div class="cart-page"><h1 class="page-title">Your cart</h1>${isOpen ? "" : `<div class="canteen-status-banner closed"><span class="open-pill closed">Canteen closed</span><span>Ordering is paused. Your cart is saved, but you cannot add items or continue to checkout until it reopens.</span></div>`}<div class="cart-layout"><div class="cart-list">${cartItems}</div><aside class="summary-card"><h3>Order summary</h3><div class="summary-row"><span>Subtotal</span><strong>${rupees(subtotal)}</strong></div><div class="summary-row"><span>Canteen fee</span><strong>₹0</strong></div><div class="summary-row total"><span>Total</span><strong>${rupees(subtotal)}</strong></div><button class="checkout-btn" data-route="checkout" ${isOpen ? "" : "disabled"}>${isOpen ? "Choose pickup slot" : "Canteen closed"}</button></aside></div></div>`;
  bindDynamic();
  if (window.lucide) lucide.createIcons();
  document.querySelectorAll(".cart-item").forEach(row => {
    const item = cart.find(i => i.id === row.dataset.id);
    if (!item) return;
    row.querySelector(".plus").onclick = () => {
      if (canteenSettings.isOpen === false) return;
      const live = menuItems.find(m => m.id === item.id);
      const maxStock = live && Number.isInteger(live.stock) ? live.stock : Infinity;
      if (item.qty >= maxStock) {
        toast(`Only ${maxStock} left in stock for ${item.name}.`, "error");
        return;
      }
      item.qty++;
      saveCart();
      renderCart();
    };
    row.querySelector(".minus").onclick = () => {
      item.qty--;
      if (item.qty <= 0) cart.splice(cart.indexOf(item), 1);
      saveCart();
      renderCart();
    };
  });
}

function renderCheckout() {
  if (!cart.length) {
    renderCart();
    return;
  }
  const now = new Date();
  const subtotal = cart.reduce((n, i) => n + i.price * i.qty, 0);
  const prepMinutes = Math.max(...cart.map(item => Number(item.time) || 1));
  const isOpen = canteenSettings.isOpen !== false;
  const todaySlots = filterTodayFixedSlots(pickupSlots, now);
  const globalRec = recommendBestSlot({
    slots: pickupSlots,
    now,
    prepMinutes,
    activeOrdersCount: Number(liveQueueSummary.currentQueueLoad) || 0,
    settings: canteenSettings
  });
  const evaluated = globalRec.evaluated;
  const feasibleAll = evaluated.filter(entry => entry.status.selectable);
  const eatingNow = isEatingTime(now);

  // Pick a default break on first entry or if unset: recommended slot's break, else morning.
  if (checkoutBreakKey !== "morning" && checkoutBreakKey !== "lunch") {
    checkoutBreakKey = globalRec.recommended?.breakKey || "morning";
  }

  const breakRec = recommendBestSlot({
    slots: pickupSlots,
    now,
    prepMinutes,
    breakKey: checkoutBreakKey,
    activeOrdersCount: Number(liveQueueSummary.currentQueueLoad) || 0,
    settings: canteenSettings
  });
  const recommended = breakRec.recommended || globalRec.recommended || null;
  const recommendationReason = breakRec.recommended ? breakRec.reason : globalRec.reason;

  const breakSlots = evaluated.filter(entry => entry.breakKey === checkoutBreakKey);
  const feasibleInBreak = breakSlots.filter(entry => entry.status.selectable);
  const previousSlotId = checkoutSlotId;
  const currentSlotValid = feasibleInBreak.find(entry => entry.slot.id === checkoutSlotId);
  if (previousSlotId && !currentSlotValid) {
    const prevObj = evaluated.find(entry => entry.slot.id === previousSlotId);
    if (prevObj && prevObj.breakKey === checkoutBreakKey) {
      checkoutInvalidSlotNotice = `${slotTimeLabel(prevObj.slot)} is now ${prevObj.status.label.toLowerCase()}. Please choose the next available slot.`;
    } else {
      checkoutInvalidSlotNotice = "";
    }
  } else {
    checkoutInvalidSlotNotice = "";
  }
  const selectedEntry = currentSlotValid || breakRec.recommended || feasibleInBreak[0] || null;
  const selectedSlot = selectedEntry?.slot || null;
  checkoutSlotId = selectedSlot?.id || null;

  const currentBreakMeta = FIXED_DAILY_BREAKS.find(brk => brk.key === checkoutBreakKey) || FIXED_DAILY_BREAKS[0];

  const breakSummaryBadge = brkKey => {
    const entries = evaluated.filter(entry => entry.breakKey === brkKey);
    if (!entries.length) return { text: "Unavailable", tone: "grey" };
    const openCount = entries.filter(entry => entry.status.selectable).length;
    if (openCount > 0) return { text: `${openCount} open`, tone: "green" };
    if (entries.every(entry => entry.status.key === "full")) return { text: "Full", tone: "red" };
    if (entries.every(entry => entry.status.key === "closed")) return { text: "Closed", tone: "grey" };
    if (entries.every(entry => entry.status.key === "expired")) return { text: "Ended", tone: "grey" };
    return { text: "Unavailable", tone: "grey" };
  };

  const breakCardsMarkup = FIXED_DAILY_BREAKS.map(brk => {
    const badge = breakSummaryBadge(brk.key);
    const active = checkoutBreakKey === brk.key;
    const brkSlots = evaluated.filter(entry => entry.breakKey === brk.key).map(entry => entry.slot);
    const windowLabel = formatBreakWindowLabel(brkSlots, brk.windowLabel);
    return `<button type="button" class="break-choice-card ${active ? "selected" : ""}" data-break-choice="${escapeHtml(brk.key)}" aria-pressed="${active}">
      <div class="break-choice-top">
        <strong>${escapeHtml(brk.name)}</strong>
        <span class="slot-status-pill tone-${badge.tone}">${escapeHtml(badge.text)}</span>
      </div>
      <span class="break-choice-time">${escapeHtml(windowLabel)}</span>
      <small>Eating time: ${escapeHtml(brk.eatingLabel)}</small>
    </button>`;
  }).join("");

  const slotCardsMarkup = breakSlots.length
    ? breakSlots.map(({ slot, status }) => {
        const isSelected = slot.id === checkoutSlotId;
        const isRecommended = recommended?.slot.id === slot.id;
        const pct = status.capacity ? Math.min(100, Math.round((status.booked / status.capacity) * 100)) : 0;
        const barColor = {
          green: "#16a34a",
          orange: "#f97316",
          red: "#dc2626",
          grey: "#9ca3af"
        }[status.tone];
        return `<button type="button" class="slot-option tone-${status.tone} ${isSelected ? "selected" : ""}" data-slot="${escapeHtml(slot.id)}" ${status.selectable ? "" : "disabled"}>
          <div class="slot-option-head">
            <strong>${escapeHtml(slotTimeLabel(slot))}</strong>
            ${isRecommended ? `<span class="slot-rec-badge">Recommended</span>` : ""}
          </div>
          <small class="slot-option-status tone-${status.tone}">${escapeHtml(status.label)}</small>
          <div class="slot-bar"><span style="width:${pct}%;background:${barColor}"></span></div>
        </button>`;
      }).join("")
    : `<div class="empty-state" style="padding:18px 8px"><h3>No ${escapeHtml(currentBreakMeta.name.toLowerCase())} slots</h3><p>Today's fixed pickup slots are not available right now.</p></div>`;

  const allClosedBanner = !todaySlots.length
    ? `<div class="slot-alert-banner"><strong>Today’s pickup slots are not open yet.</strong><span>Please check back shortly or contact the canteen.</span></div>`
    : !feasibleAll.length
      ? `<div class="slot-alert-banner"><strong>${eatingNow ? "It’s currently eating time." : "All pickup slots for today are full or closed."}</strong><span>No pickup bookings can be accepted right now.</span></div>`
      : checkoutInvalidSlotNotice
        ? `<div class="slot-alert-banner"><strong>Selected slot unavailable</strong><span>${escapeHtml(checkoutInvalidSlotNotice)}</span></div>`
        : recommended && recommended.breakKey !== checkoutBreakKey
          ? `<div class="slot-tip-banner"><span>Next recommended slot is in <strong>${escapeHtml(recommended.slot.breakName)}</strong> (${escapeHtml(slotTimeLabel(recommended.slot))}).</span><button type="button" class="text-button" data-break-choice="${escapeHtml(recommended.breakKey)}">Switch</button></div>`
          : recommendationReason && breakRec.recommended
            ? `<div class="slot-tip-banner"><span><i data-lucide="sparkles" style="width:14px;height:14px;vertical-align:-2px;margin-right:4px"></i>${escapeHtml(recommendationReason)}</span></div>`
            : "";

  document.getElementById("mainContent").innerHTML = `<div class="checkout-page"><div class="checkout-heading"><span class="checkout-kicker">Secure checkout preview</span><h1 class="page-title">Almost yours.</h1><p>Select your break first, then choose an available pickup time (prep time: ${prepMinutes} min).</p></div>${isOpen ? "" : `<div class="empty-state" style="padding:20px 0 10px"><h2>Canteen is currently closed</h2><p>New orders are paused until an administrator re-opens the canteen.</p></div>`}<div class="checkout-layout"><div><section class="slot-panel"><div class="checkout-section-heading"><span class="checkout-section-icon"><i data-lucide="clock-3"></i></span><div><h3>1. Choose break</h3><p>Today’s fixed daily breaks · Asia/Kolkata (IST)</p></div></div><div class="break-choice-grid">${breakCardsMarkup}</div>${allClosedBanner}<div class="slot-step-divider"><h3>2. Choose ${escapeHtml(currentBreakMeta.name)} slot</h3><small>Eating time ${escapeHtml(currentBreakMeta.eatingLabel)} is reserved for eating.</small></div><div class="slot-grid">${slotCardsMarkup}</div></section><section class="payment-panel" id="paymentPanel" style="margin-top:12px"><div class="checkout-section-heading"><span class="checkout-section-icon"><i data-lucide="credit-card"></i></span><div><h3>3. Payment method</h3><p>Realistic demo checkout. No real money is charged.</p></div></div><div class="payment-method-grid">${[["UPI", "qr-code", "UPI App / QR"], ["Card", "credit-card", "Credit / Debit Card"]].map(([val, icon, label]) => `<button type="button" class="payment-option ${checkoutPaymentMethod === val ? "selected" : ""}" data-payment="${escapeHtml(val)}"><i data-lucide="${icon}"></i><strong>${escapeHtml(label)}</strong><span></span></button>`).join("")}</div><div class="payment-preview" id="paymentPreview"></div></section></div><aside class="summary-card checkout-summary"><span class="summary-label">Order total</span><strong class="checkout-total">${rupees(subtotal)}</strong><div class="summary-row"><span>Items</span><strong>${cart.reduce((n, i) => n + i.qty, 0)}</strong></div><div class="summary-row"><span>Break</span><strong id="summaryBreakLabel">${selectedSlot ? escapeHtml(selectedSlot.breakName || currentBreakMeta.name) : "—"}</strong></div><div class="summary-row"><span>Pickup</span><strong id="summaryPickupLabel">${selectedSlot ? escapeHtml(slotTimeLabel(selectedSlot)) : "Unavailable"}</strong></div><div class="checkout-flow-note"><span>1. Reserve slot</span>→<span>2. Pay</span>→<span>3. Confirmed</span></div><button class="checkout-btn" id="placeOrder" ${selectedSlot && isOpen ? "" : "disabled"}>${!isOpen ? "Canteen closed" : selectedSlot ? (checkoutPaymentMethod === "UPI" ? `Pay ${rupees(subtotal)} via UPI` : `Pay ${rupees(subtotal)} by Card`) : feasibleAll.length ? "Select an available break" : "All slots full or closed"}</button><small class="payment-disclaimer">Prototype demo checkout — no real payment is processed or card data saved.</small></aside></div></div>`;
  bindDynamic();
  if (window.lucide) lucide.createIcons();

  document.querySelectorAll("[data-break-choice]").forEach(btn => btn.onclick = () => {
    const nextBreak = btn.dataset.breakChoice;
    if (nextBreak !== "morning" && nextBreak !== "lunch") return;
    checkoutBreakKey = nextBreak;
    checkoutSlotId = null;
    renderCheckout();
  });

  document.querySelectorAll(".slot-option:not(:disabled)").forEach(b => b.onclick = () => {
    document.querySelectorAll(".slot-option").forEach(x => x.classList.remove("selected"));
    b.classList.add("selected");
    checkoutSlotId = b.dataset.slot;
    const picked = evaluated.find(entry => entry.slot.id === checkoutSlotId)?.slot;
    const pickupNode = document.getElementById("summaryPickupLabel");
    if (pickupNode && picked) pickupNode.textContent = slotTimeLabel(picked);
  });
  document.querySelectorAll(".payment-option").forEach(b => b.onclick = () => {
    document.querySelectorAll(".payment-option").forEach(x => x.classList.remove("selected"));
    b.classList.add("selected");
    checkoutPaymentMethod = b.dataset.payment;
    renderPaymentPreview(subtotal);
    const payBtn = document.getElementById("placeOrder");
    if (payBtn && !payBtn.disabled) {
      payBtn.textContent = checkoutPaymentMethod === "UPI"
        ? `Pay ${rupees(subtotal)} via UPI`
        : `Pay ${rupees(subtotal)} by Card`;
    }
  });
  renderPaymentPreview(subtotal);
  document.getElementById("placeOrder").onclick = async () => {
    if (!checkoutSlotId || canteenSettings.isOpen === false) return;
    const chosenSlot = evaluated.find(entry => entry.slot.id === checkoutSlotId)?.slot;
    if (!chosenSlot) {
      toast("Selected pickup slot is no longer available. Please choose another.", "error");
      renderCheckout();
      return;
    }
    if (checkoutPaymentMethod === "Card") {
      const cardValidation = readAndValidateDemoCard();
      if (!cardValidation.ok) {
        toast(cardValidation.error, "error");
        cardValidation.focusEl?.focus();
        return;
      }
      // Wipe inputs immediately so card digits never linger in DOM/state.
      clearDemoCardForm();
      await runOrderConfirmationFlow({
        slot: chosenSlot,
        amount: subtotal,
        paymentMethod: "Card",
        paymentDetailLabel: `Card •••• ${cardValidation.last4}`
      });
      return;
    }
    openUpiPaymentModal({
      slot: chosenSlot,
      amount: subtotal
    });
  };
}

function buildDemoQrHtml() {
  const tiles = Array.from({ length: 81 }, (_, index) => {
    const row = Math.floor(index / 9);
    const col = index % 9;
    const finder = (row < 3 && col < 3) || (row < 3 && col > 5) || (row > 5 && col < 3);
    const filled = finder
      ? row === 0 || row === 2 || row === 6 || row === 8 || col === 0 || col === 2 || col === 6 || col === 8
        || (row === 1 && col === 1) || (row === 1 && col === 7) || (row === 7 && col === 1)
      : ((row * 13 + col * 7 + row * col) % 5) < 2;
    return `<i class="${filled ? "filled" : ""}"></i>`;
  }).join("");
  return `<div class="demo-qr demo-qr-lg" aria-hidden="true">${tiles}</div>`;
}

function formatCardNumber(value) {
  return String(value || "").replace(/\D/g, "").slice(0, 16).replace(/(.{4})/g, "$1 ").trim();
}

function formatCardExpiry(value) {
  const digits = String(value || "").replace(/\D/g, "").slice(0, 4);
  if (digits.length <= 2) return digits;
  return `${digits.slice(0, 2)}/${digits.slice(2)}`;
}

function readAndValidateDemoCard() {
  const nameEl = document.getElementById("demoCardName");
  const numEl = document.getElementById("demoCardNumber");
  const expEl = document.getElementById("demoCardExpiry");
  const cvvEl = document.getElementById("demoCardCvv");
  const name = String(nameEl?.value || "").trim();
  const digits = String(numEl?.value || "").replace(/\D/g, "");
  const expiry = String(expEl?.value || "").trim();
  const cvv = String(cvvEl?.value || "").replace(/\D/g, "");

  if (name.length < 2) return { ok: false, error: "Enter the cardholder name.", focusEl: nameEl };
  if (digits.length !== 16) return { ok: false, error: "Enter a valid 16-digit card number.", focusEl: numEl };
  const expMatch = /^(0[1-9]|1[0-2])\/(\d{2})$/.exec(expiry);
  if (!expMatch) return { ok: false, error: "Enter expiry date as MM/YY.", focusEl: expEl };
  if (cvv.length < 3 || cvv.length > 4) return { ok: false, error: "Enter a 3 or 4 digit CVV.", focusEl: cvvEl };
  return { ok: true, last4: digits.slice(-4) };
}

function clearDemoCardForm() {
  ["demoCardName", "demoCardNumber", "demoCardExpiry", "demoCardCvv"].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = "";
  });
}

function delay(ms) {
  return new Promise(resolve => window.setTimeout(resolve, ms));
}

function createPaymentModal(title) {
  const dialog = document.createElement("dialog");
  dialog.className = "payment-modal-dialog";
  dialog.setAttribute("aria-label", title);
  document.body.append(dialog);
  return dialog;
}

function renderStepsBarHtml(activeStep, doneSteps = []) {
  const labels = ["Slot Booked", "Payment", "Order Confirmed"];
  return `<div class="checkout-steps-bar">${labels.map((label, idx) => {
    const stepNum = idx + 1;
    const isDone = doneSteps.includes(stepNum);
    const isActive = activeStep === stepNum && !isDone;
    return `<div class="checkout-step-item ${isDone ? "done" : ""} ${isActive ? "active" : ""}">
      <span class="checkout-step-dot">${isDone ? "✓" : stepNum}</span>
      <span>${escapeHtml(label)}</span>
    </div>`;
  }).join("")}</div>`;
}

function openUpiPaymentModal({ slot, amount }) {
  const dialog = createPaymentModal("UPI Payment");
  const slotRange = slotTimeLabel(slot);
  const breakLabel = slot.breakName || "Fixed Break";

  const showQrScreen = () => {
    dialog.innerHTML = `<div class="payment-modal-head">
        <div>
          <span class="checkout-kicker">Demo UPI Checkout</span>
          <h2>Pay ${rupees(amount)}</h2>
        </div>
        <button type="button" class="order-dialog-close" id="upiCloseBtn" aria-label="Cancel payment"><i data-lucide="x"></i></button>
      </div>
      ${renderStepsBarHtml(2, [1])}
      <div class="upi-slot-reserved-banner">
        <i data-lucide="check-circle-2"></i>
        <span>Slot reserved: <strong>${escapeHtml(breakLabel)} · ${escapeHtml(slotRange)}</strong></span>
      </div>
      <div class="upi-modal-qr-box">
        ${buildDemoQrHtml()}
        <div class="upi-modal-merchant">
          <strong>BVC Canteen (Demo)</strong>
          <span>bvccanteen@demo</span>
          <small>Visual demo QR — no real money charged</small>
        </div>
      </div>
      <div class="upi-app-section">
        <small>Or open a UPI app (simulated redirect):</small>
        <div class="upi-apps-grid">
          ${["GPay", "PhonePe", "Paytm", "BHIM"].map(app => `<button type="button" class="upi-app-btn" data-upi-app="${app}">${app}</button>`).join("")}
        </div>
      </div>
      <div class="payment-modal-actions">
        <button type="button" class="checkout-btn" id="upiPaidBtn">I’ve Paid · Back to Website</button>
        <button type="button" class="text-button" id="upiCancelBtn">Cancel payment</button>
      </div>`;
    if (window.lucide) lucide.createIcons();

    dialog.querySelector("#upiCloseBtn").onclick = () => dialog.close("cancel");
    dialog.querySelector("#upiCancelBtn").onclick = () => dialog.close("cancel");
    dialog.querySelector("#upiPaidBtn").onclick = async () => {
      dialog.close("confirm");
      await runOrderConfirmationFlow({
        slot,
        amount,
        paymentMethod: "UPI",
        paymentDetailLabel: "UPI App (Demo)"
      });
    };
    dialog.querySelectorAll("[data-upi-app]").forEach(btn => {
      btn.onclick = () => showAppRedirectScreen(btn.dataset.upiApp);
    });
  };

  const showAppRedirectScreen = appName => {
    dialog.innerHTML = `<div class="payment-modal-head">
        <div>
          <span class="checkout-kicker">Opening ${escapeHtml(appName)}</span>
          <h2>Complete Payment</h2>
        </div>
        <button type="button" class="order-dialog-close" id="upiCloseBtn" aria-label="Cancel payment"><i data-lucide="x"></i></button>
      </div>
      ${renderStepsBarHtml(2, [1])}
      <div class="upi-redirect-state">
        <div class="upi-spinner" aria-hidden="true"></div>
        <strong>Redirected to ${escapeHtml(appName)}</strong>
        <p>Approve payment of <b>${rupees(amount)}</b> to <b>BVC Canteen (Demo)</b>, then return to this website to confirm your order.</p>
        <small>Simulated app redirect for prototype testing — works on mobile & desktop.</small>
      </div>
      <div class="payment-modal-actions">
        <button type="button" class="checkout-btn" id="upiReturnSuccess">Payment Done · Back to Website</button>
        <button type="button" class="text-button" id="upiBackQr">← Back to QR code</button>
      </div>`;
    if (window.lucide) lucide.createIcons();
    dialog.querySelector("#upiCloseBtn").onclick = () => dialog.close("cancel");
    dialog.querySelector("#upiBackQr").onclick = showQrScreen;
    dialog.querySelector("#upiReturnSuccess").onclick = async () => {
      dialog.close("confirm");
      await runOrderConfirmationFlow({
        slot,
        amount,
        paymentMethod: "UPI",
        paymentDetailLabel: `${appName} (Demo)`
      });
    };
  };

  dialog.addEventListener("close", () => dialog.remove());
  showQrScreen();
  dialog.showModal();
}

async function runOrderConfirmationFlow({ slot, amount, paymentMethod, paymentDetailLabel }) {
  const dialog = createPaymentModal("Confirming order");
  dialog.addEventListener("cancel", event => event.preventDefault());
  const slotRange = slotTimeLabel(slot);
  const breakLabel = slot.breakName || "Fixed Break";

  const renderProgress = ({ activeStep, doneSteps, headline, detail, isError = false }) => {
    dialog.innerHTML = `<div class="payment-modal-head">
        <div>
          <span class="checkout-kicker">${isError ? "Could not complete" : "Order Processing"}</span>
          <h2>${escapeHtml(headline)}</h2>
        </div>
      </div>
      ${renderStepsBarHtml(activeStep, doneSteps)}
      <div class="upi-redirect-state ${isError ? "is-error" : ""}">
        ${isError ? `<i data-lucide="alert-circle" style="width:42px;height:42px;color:#dc2626"></i>` : doneSteps.length === 3 ? `<i data-lucide="check-circle-2" style="width:48px;height:48px;color:#16a34a"></i>` : `<div class="upi-spinner" aria-hidden="true"></div>`}
        <p>${escapeHtml(detail)}</p>
        <small>${escapeHtml(breakLabel)} · ${escapeHtml(slotRange)} · ${escapeHtml(paymentDetailLabel)} · ${rupees(amount)}</small>
      </div>
      ${isError ? `<div class="payment-modal-actions"><button type="button" class="checkout-btn" id="flowRetryBtn">Back to Checkout</button></div>` : ""}`;
    if (window.lucide) lucide.createIcons();
  };

  dialog.showModal();
  try {
    renderProgress({
      activeStep: 1,
      doneSteps: [],
      headline: "Booking pickup slot…",
      detail: `Checking live availability for ${breakLabel} (${slotRange}).`
    });
    await delay(450);

    renderProgress({
      activeStep: 2,
      doneSteps: [1],
      headline: "Confirming payment…",
      detail: `Verifying ${paymentDetailLabel} payment of ${rupees(amount)}.`
    });
    await delay(700);

    renderProgress({
      activeStep: 3,
      doneSteps: [1, 2],
      headline: "Confirming order…",
      detail: "Reserving slot, confirming payment & sending order to canteen admin."
    });

    const order = await placeFirestoreOrder({
      userId: currentUser.uid,
      customerName: profileData.fullName || currentUser.displayName || "Customer",
      customerPhone: profileData.phone || "",
      customerRollNumber: profileData.rollNumber || "",
      cart,
      slotId: slot.id,
      paymentMethod
    });

    renderProgress({
      activeStep: 3,
      doneSteps: [1, 2, 3],
      headline: "Order confirmed!",
      detail: `Token #${order.id} confirmed and sent to the canteen kitchen.`
    });
    await delay(850);

    order.token = order.id;
    order.paymentLabel = paymentDetailLabel;
    cart.length = 0;
    checkoutSlotId = null;
    checkoutBreakKey = null;
    saveCart();
    sessionStorage.setItem("bvc-last-order", JSON.stringify(order));
    dialog.close();
    dialog.remove();
    navigate("payment-success");
  } catch (error) {
    renderProgress({
      activeStep: 1,
      doneSteps: [],
      headline: "Order not placed",
      detail: `${error.message || "Could not place the order."} No order was sent to the canteen.`,
      isError: true
    });
    dialog.querySelector("#flowRetryBtn")?.addEventListener("click", () => {
      dialog.close();
      dialog.remove();
      renderCheckout();
    });
  }
}

function renderPaymentPreview(amount) {
  const preview = document.getElementById("paymentPreview");
  if (!preview) return;
  if (checkoutPaymentMethod === "UPI") {
    preview.innerHTML = `<div class="upi-preview">
      ${buildDemoQrHtml()}
      <div>
        <strong>UPI QR & App Payment (Demo)</strong>
        <p>Amount: <b>${rupees(amount)}</b> · Merchant: <b>BVC Canteen</b></p>
        <span>Click <b>Pay ${rupees(amount)} via UPI</b> to open the QR / UPI app redirect flow, confirm payment, and return to the website.</span>
      </div>
    </div>`;
    return;
  }
  preview.innerHTML = `<div class="card-preview" id="liveCardPreview">
      <div class="card-preview-top"><span>BVC CANTEEN</span><i data-lucide="contactless"></i></div>
      <div class="card-preview-number" id="cardPreviewNumber">•••• &nbsp; •••• &nbsp; •••• &nbsp; 4242</div>
      <div class="card-preview-bottom">
        <div><span>CARDHOLDER</span><strong id="cardPreviewName" style="display:block;font-size:12px">STUDENT NAME</strong></div>
        <div style="text-align:right"><span>EXPIRES</span><strong id="cardPreviewExpiry" style="display:block;font-size:12px">MM/YY</strong></div>
      </div>
    </div>
    <div class="demo-card-form">
      <div class="demo-card-form-head">
        <small>Enter demo card details (never saved or sent)</small>
        <button type="button" class="text-button" id="fillTestCardBtn">Fill test card</button>
      </div>
      <label><span>Cardholder name</span><input id="demoCardName" type="text" maxlength="40" placeholder="e.g. A Yaswanth" autocomplete="off"></label>
      <label><span>Card number</span><input id="demoCardNumber" type="text" inputmode="numeric" maxlength="19" placeholder="4242 4242 4242 4242" autocomplete="off"></label>
      <div class="demo-card-row">
        <label><span>Expiry (MM/YY)</span><input id="demoCardExpiry" type="text" inputmode="numeric" maxlength="5" placeholder="12/28" autocomplete="off"></label>
        <label><span>CVV</span><input id="demoCardCvv" type="password" inputmode="numeric" maxlength="4" placeholder="123" autocomplete="off"></label>
      </div>
      <p class="card-preview-note">Demo payment only — do NOT enter real bank card details. Card data is validated locally and never stored.</p>
    </div>`;
  const nameInput = document.getElementById("demoCardName");
  const numInput = document.getElementById("demoCardNumber");
  const expInput = document.getElementById("demoCardExpiry");
  const cvvInput = document.getElementById("demoCardCvv");

  const syncPreview = () => {
    const cleanName = (nameInput.value.trim() || "STUDENT NAME").toUpperCase();
    const digits = numInput.value.replace(/\D/g, "");
    const masked = digits.length >= 4
      ? `••••  ••••  ••••  ${digits.slice(-4)}`
      : "••••  ••••  ••••  4242";
    document.getElementById("cardPreviewName").textContent = cleanName;
    document.getElementById("cardPreviewNumber").textContent = masked;
    document.getElementById("cardPreviewExpiry").textContent = expInput.value.trim() || "MM/YY";
  };

  nameInput.oninput = syncPreview;
  numInput.oninput = () => {
    numInput.value = formatCardNumber(numInput.value);
    syncPreview();
  };
  expInput.oninput = () => {
    expInput.value = formatCardExpiry(expInput.value);
    syncPreview();
  };
  cvvInput.oninput = () => {
    cvvInput.value = cvvInput.value.replace(/\D/g, "").slice(0, 4);
  };
  document.getElementById("fillTestCardBtn").onclick = () => {
    nameInput.value = profileData.fullName || currentUser?.displayName || "BVC Student";
    numInput.value = "4242 4242 4242 4242";
    expInput.value = "12/28";
    cvvInput.value = "123";
    syncPreview();
  };
  if (window.lucide) lucide.createIcons();
}

function renderSuccess() {
  const o = safeJsonParse(sessionStorage.getItem("bvc-last-order") || "{}", {});
  document.getElementById("mainContent").innerHTML = `<div class="cart-page" style="max-width:620px;margin:auto;text-align:center"><div style="width:74px;height:74px;border-radius:50%;background:#eaf7ee;color:var(--primary);display:grid;place-items:center;margin:20px auto"><i data-lucide="check" style="width:40px;height:40px"></i></div><h1 class="page-title" style="margin-bottom:8px">Order confirmed!</h1><p>Slot booked · Payment confirmed (Demo) · Sent to canteen kitchen</p><div class="summary-card" style="position:static;text-align:left;margin-top:22px"><div style="text-align:center;padding:12px"><span style="font-size:12px;color:var(--muted)">Order number</span><div style="font-size:42px;font-weight:800;color:var(--primary);margin:4px">${escapeHtml(o.token || String(o.tokenSequence || 100).padStart(5, "0"))}</div></div>${o.breakName ? `<div class="summary-row"><span>Break</span><strong>${escapeHtml(o.breakName)}</strong></div>` : ""}<div class="summary-row"><span>Pickup time</span><strong>${escapeHtml(pickupTimeOnly(o.slot) || "—")}</strong></div><div class="summary-row"><span>Payment</span><strong>${escapeHtml(o.paymentLabel || o.payment || "UPI")} · Confirmed (Demo)</strong></div><div class="summary-row total"><span>Amount</span><strong>${rupees(o.total || 0)}</strong></div><button class="checkout-btn" data-route="orders">Track order</button></div></div>`;
  bindDynamic();
  if (window.lucide) lucide.createIcons();
}

function renderOrders() {
  const activeOrders = userOrders.filter(order => !["Collected", "Cancelled", "Rejected"].includes(order.status));
  const recentOrders = userOrders.filter(order => ["Collected", "Cancelled", "Rejected"].includes(order.status));
  const token = order => /^\d{5}$/.test(order.id || "")
    ? order.id
    : String(order.tokenSequence).padStart(5, "0");
  const steps = ["Order Placed", "Confirmed", "Preparing", "Ready to Collect"];
  const statusIndex = status => Math.max(0, steps.indexOf(status));
  const feedbackMarkup = order => {
    const feedback = feedbackByOrder.get(order.id);
    if (feedback) {
      return `<div class="feedback-submitted"><span>Thank you for your feedback</span><strong>${"★".repeat(feedback.rating)}${"☆".repeat(5 - feedback.rating)}</strong>${feedback.comment ? `<p>${escapeHtml(feedback.comment)}</p>` : ""}</div>`;
    }
    return `<form class="feedback-form" data-feedback-form="${escapeHtml(order.id)}"><strong>How was your order?</strong><div class="feedback-stars" role="radiogroup" aria-label="Rate your order">${[1, 2, 3, 4, 5].map(rating => `<label><input type="radio" name="rating" value="${rating}" required><span aria-label="${rating} stars">★</span></label>`).join("")}</div><label class="feedback-comment"><span>Anything we can improve? (optional)</span><textarea name="comment" rows="2" maxlength="500" placeholder="Share a quick note"></textarea></label><button class="feedback-submit" type="submit">Send feedback</button></form>`;
  };
  const orderActions = order => `<div class="order-head-actions"><span class="status-pill">${escapeHtml(order.status)}</span><div class="order-menu-wrap"><button class="order-menu-trigger" type="button" aria-label="More actions for order ${escapeHtml(token(order))}" aria-expanded="false"><i data-lucide="ellipsis-vertical"></i></button><div class="order-menu" hidden><button type="button" data-order-details="${escapeHtml(order.id)}">Order details</button></div></div></div>`;
  const activeMarkup = activeOrders.map(order => {
    const slotInfo = resolveStudentOrderSlot(order);
    return `<article class="order-card active-order-card"><div class="order-head"><div><span class="order-kicker">ORDER IN PROGRESS</span><div class="token">#${escapeHtml(token(order))}</div></div>${orderActions(order)}</div><div class="track-order-summary"><div class="track-pickup-icon"><i data-lucide="package-check"></i></div><div><span>Pickup window${slotInfo.breakName ? ` · ${escapeHtml(slotInfo.breakName)}` : ""}</span><strong class="order-slot-live-line">${escapeHtml(slotInfo.timeLabel)}${slotInfo.isTimeUpdated ? ` <span class="slot-updated-pill">Time updated</span>` : ""}</strong>${slotInfo.isTimeUpdated ? `<small class="slot-updated-note">Previously ${escapeHtml(slotInfo.originalLabel)}</small>` : ""}</div><div class="track-order-items">${Object.values(order.items || {}).map(item => `${escapeHtml(item.name)} × ${item.quantity}`).join(" · ")}</div></div><div class="track-status-copy"><strong>${escapeHtml(order.status)}</strong><span>${order.status === "Ready to Collect" ? "Your order is ready. Head to the pickup counter." : "We’ll update your order here as it moves through the kitchen."}</span></div><div class="stepper">${steps.map((step, index) => `<div class="step ${index <= statusIndex(order.status) ? "done" : ""} ${index === statusIndex(order.status) ? "current" : ""}"><span class="step-dot">${index < statusIndex(order.status) ? "✓" : index + 1}</span><span>${step === "Order Placed" ? "Placed" : step === "Ready to Collect" ? "Ready" : step}</span></div>`).join("")}</div>${["Order Placed", "Confirmed"].includes(order.status) ? `<button class="text-button cancel-order" data-order-id="${escapeHtml(order.id)}">Cancel order</button>` : ""}</article>`;
  }).join("");
  const refundMarkup = order => {
    if (order.status !== "Rejected" && order.refundStatus !== "Refunded" && order.paymentStatus !== "Refunded") return "";
    const amount = Number(order.refundAmount ?? order.totalAmount) || 0;
    const refId = order.refundId || `REF-${String(order.id || "").slice(0, 8).toUpperCase()}`;
    return `<div class="refund-banner"><span class="refund-banner-icon"><i data-lucide="rotate-ccw"></i></span><div><strong>Refund Issued (Demo) · ${rupees(amount)}</strong><span>Order rejected by canteen · Refund ID: <code>${escapeHtml(refId)}</code></span></div></div>`;
  };
  const recentMarkup = recentOrders.map(order => {
    const slotInfo = resolveStudentOrderSlot(order);
    return `<article class="order-card recent-order-card"><div class="order-head"><div><span class="order-kicker">${order.status === "Collected" ? "COMPLETED ORDER" : order.status === "Rejected" ? "REJECTED & REFUNDED" : "ORDER UPDATE"}</span><div class="token">#${escapeHtml(token(order))}</div></div>${orderActions(order)}</div><p>${Object.values(order.items || {}).map(item => `${escapeHtml(item.name)} × ${item.quantity}`).join(" · ")}</p><div class="recent-order-slot"><span><i data-lucide="clock-3"></i> ${slotInfo.breakName ? `${escapeHtml(slotInfo.breakName)} · ` : ""}${escapeHtml(slotInfo.timeLabel)}</span>${slotInfo.isTimeUpdated ? `<span class="slot-updated-pill">Time updated</span>` : ""}</div>${refundMarkup(order)}${order.status === "Collected" ? feedbackMarkup(order) : ""}</article>`;
  }).join("");
  const orderState = !ordersLoaded
    ? `<div class="order-card">Loading orders…</div>`
    : ordersError
      ? `<div class="empty-state"><h2>Orders could not be loaded</h2><p>${escapeHtml(ordersError)}</p><p>Check your connection and Firestore access, then reload this page.</p></div>`
      : activeMarkup || `<div class="empty-state"><i data-lucide="receipt-text"></i><h2>No active orders</h2><p>${recentOrders.length ? "Your completed orders are listed below." : "Your upcoming pickups will appear here."}</p>${recentOrders.length ? "" : `<button class="primary-btn" data-route="menu">Order food</button>`}</div>`;
  document.getElementById("mainContent").innerHTML = `<div class="orders-page"><h1 class="page-title">My orders</h1>${orderState}${buildStudentTodaySlotsMarkup({ heading: "Today’s Pickup Slots" })}${!ordersError && recentOrders.length ? `<h2 class="recent-orders-title">Recent orders</h2>${recentMarkup}` : ""}<dialog class="order-details-dialog" id="orderDetailsDialog"><div class="order-details-head"><div><span class="order-kicker">Order details</span><h2 id="orderDetailsTitle"></h2></div><form method="dialog"><button class="order-dialog-close" aria-label="Close order details"><i data-lucide="x"></i></button></form></div><div id="orderDetailsBody"></div></dialog></div>`;
  bindDynamic();
  if (window.lucide) lucide.createIcons();
  document.querySelectorAll(".order-menu-trigger").forEach(button => button.onclick = () => {
    const menu = button.parentElement.querySelector(".order-menu");
    const isOpening = menu.hidden;
    document.querySelectorAll(".order-menu").forEach(node => { node.hidden = true; });
    document.querySelectorAll(".order-menu-trigger").forEach(node => node.setAttribute("aria-expanded", "false"));
    menu.hidden = !isOpening;
    button.setAttribute("aria-expanded", String(isOpening));
  });
  document.querySelectorAll("[data-order-details]").forEach(button => button.onclick = () => {
    const order = userOrders.find(item => item.id === button.dataset.orderDetails);
    if (!order) return;
    const createdAt = order.createdAt?.toDate?.();
    const createdLabel = createdAt
      ? new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short" }).format(createdAt)
      : "—";
    const itemRows = Object.values(order.items || {}).map(item => {
      const quantity = Number(item.quantity) || 0;
      const price = Number(item.price) || 0;
      return `<tr><td>${escapeHtml(item.name)}</td><td>${quantity}</td><td>${rupees(price)}</td><td>${rupees(price * quantity)}</td></tr>`;
    }).join("");
    document.getElementById("orderDetailsTitle").textContent = token(order);
    const paymentMethod = ({ "Demo UPI": "UPI", "Demo Card": "Card", "Pay at Pickup": "Legacy payment" })[order.paymentMethod] || order.paymentMethod || "—";
    const isRefunded = order.status === "Rejected" || order.refundStatus === "Refunded" || order.paymentStatus === "Refunded";
    const refundRow = isRefunded
      ? `<div><span>Refund (Demo)</span><strong>${rupees(order.refundAmount ?? order.totalAmount ?? 0)} · ${escapeHtml(order.refundId || `REF-${String(order.id || "").slice(0, 8).toUpperCase()}`)}</strong></div>`
      : "";
    const slotInfo = resolveStudentOrderSlot(order);
    const pickupDetailText = `${slotInfo.breakName ? `${slotInfo.breakName} · ` : ""}${slotInfo.timeLabel}${slotInfo.isTimeUpdated ? ` (updated from ${slotInfo.originalLabel})` : ""}`;
    document.getElementById("orderDetailsBody").innerHTML = `<div class="order-detail-meta"><div><span>Customer name</span><strong>${escapeHtml(order.customerName || order.studentName || profileData.fullName || currentUser.displayName || "Customer")}</strong></div><div><span>Order ID</span><strong>${escapeHtml(order.id)}</strong></div><div><span>Placed</span><strong>${escapeHtml(createdLabel)}</strong></div><div><span>Pickup time</span><strong>${escapeHtml(pickupDetailText || "—")}</strong></div><div><span>Payment</span><strong>${escapeHtml(paymentMethod)} · ${escapeHtml(isRefunded ? "Refunded" : order.paymentStatus || "—")}</strong></div>${refundRow}</div><div class="table-scroll"><table class="admin-table order-detail-items"><thead><tr><th>Item</th><th>Qty</th><th>Price</th><th>Subtotal</th></tr></thead><tbody>${itemRows}</tbody></table></div><div class="order-detail-total"><span>${escapeHtml(order.status || "Order")}</span><strong>${rupees(order.totalAmount || 0)}</strong></div>`;
    document.querySelectorAll(".order-menu").forEach(node => { node.hidden = true; });
    document.getElementById("orderDetailsDialog").showModal();
    if (window.lucide) lucide.createIcons();
  });
  if (pendingNotificationOrderId) {
    const orderButton = [...document.querySelectorAll("[data-order-details]")]
      .find(button => button.dataset.orderDetails === pendingNotificationOrderId);
    if (orderButton) {
      pendingNotificationOrderId = null;
      orderButton.click();
    }
  }
  document.querySelectorAll(".cancel-order").forEach(button => button.onclick = async () => {
    button.disabled = true;
    try {
      await cancelFirestoreOrder(button.dataset.orderId, currentUser.uid);
      toast("Order cancelled and slot released.");
    } catch (error) {
      toast(error.message || "Could not cancel this order.", "error");
      button.disabled = false;
    }
  });
  document.querySelectorAll("[data-feedback-form]").forEach(form => form.onsubmit = async event => {
    event.preventDefault();
    const orderId = form.dataset.feedbackForm;
    const order = userOrders.find(item => item.id === orderId);
    const rating = Number(new FormData(form).get("rating"));
    const comment = String(new FormData(form).get("comment") || "").trim();
    if (!order || order.status !== "Collected" || !Number.isInteger(rating) || rating < 1 || rating > 5) {
      toast("Choose a rating for a collected order before sending feedback.", "error");
      return;
    }
    const submit = form.querySelector("button[type=submit]");
    submit.disabled = true;
    try {
      const feedback = {
        orderId,
        userId: currentUser.uid,
        customerName: order.customerName || profileData.fullName || currentUser.displayName || "Customer",
        rating,
        comment,
        createdAt: serverTimestamp()
      };
      await setDoc(doc(db, "feedback", orderId), feedback);
      feedbackByOrder.set(orderId, { ...feedback, createdAt: new Date() });
      renderOrders();
      toast("Thanks! Your feedback was sent to the canteen.");
    } catch (error) {
      toast(`Could not send feedback: ${error.message}`, "error");
      submit.disabled = false;
    }
  });
}

function syncAdminSwitch() {
  const link = document.getElementById("adminSwitchLink");
  if (!link) return;
  link.hidden = profileData.role !== "admin";
  if (!link.hidden && window.lucide) lucide.createIcons();
}

function renderProfile() {
  const name = profileData.fullName || currentUser.displayName || "Customer";
  const initials = name.split(/\s+/).filter(Boolean).map(part => part[0]).slice(0, 2).join("").toUpperCase() || "ST";
  const activeOrders = userOrders.filter(order => !["Collected", "Cancelled", "Rejected"].includes(order.status)).length;
  const meta = profileData.accountType === "customer"
    ? "Customer"
    : [profileData.department || "Student", profileData.year, profileData.rollNumber].filter(Boolean).join(" · ");
  const adminAction = profileData.role === "admin"
    ? `<a class="primary-btn profile-admin-switch" href="admin/index.html"><i data-lucide="layout-dashboard"></i> Switch to Admin Dashboard</a>`
    : "";
  document.getElementById("mainContent").innerHTML = `<div class="profile-page"><h1 class="page-title">Profile</h1><div class="order-card profile-summary"><div class="profile-avatar">${escapeHtml(initials)}</div><div><h2>${escapeHtml(name)}</h2><p>${escapeHtml(meta)}</p><span>${escapeHtml(currentUser.email || "")}</span></div></div><div class="food-grid profile-stats"><div class="order-card"><strong>${userOrders.length}</strong><p>Total orders</p></div><div class="order-card"><strong>${activeOrders}</strong><p>Active orders</p></div><div class="order-card"><strong>${Array.isArray(profileData.favorites) ? profileData.favorites.length : 0}</strong><p>Favorites</p></div></div><div class="profile-actions">${adminAction}<button class="secondary-btn" id="logoutButton"><i data-lucide="log-out"></i> Sign out</button></div></div>`;
  document.getElementById("logoutButton").onclick = async () => {
    navigate("home");
    clearListeners();
    try { await signOut(auth); }
    catch (error) { toast(error.message || "Could not sign out. Try again.", "error"); }
  };
  if (window.lucide) lucide.createIcons();
}

function navigate(route) {
  const allowed = { home: renderHome, menu: renderMenu, favorites: renderFavorites, cart: renderCart, checkout: renderCheckout, "payment-success": renderSuccess, orders: renderOrders, profile: renderProfile };
  const nextRoute = allowed[route] ? route : "home";
  if (AUTH_REQUIRED_ROUTES.has(nextRoute) && !currentUser) {
    location.assign(`login.html?next=${encodeURIComponent(nextRoute)}`);
    return;
  }
  currentRoute = nextRoute;
  document.querySelectorAll("[data-route]").forEach(el => el.classList.toggle("active", el.dataset.route === currentRoute));
  allowed[currentRoute]();
  updateCartCount();
  window.scrollTo({ top: 0, behavior: "smooth" });
  const nextHash = `#${currentRoute}`;
  if (location.hash !== nextHash) history.replaceState(null, "", nextHash);
}

async function toggleFavorite(button) {
  const itemId = button.dataset.favId;
  if (!itemId) return;
  const currentlyFav = isFavorite(itemId);
  const nextFavorites = new Set(favoriteIds);
  if (currentlyFav) nextFavorites.delete(itemId);
  else nextFavorites.add(itemId);
  button.disabled = true;
  try {
    if (currentUser) {
      await updateDoc(doc(db, "users", currentUser.uid), {
        favorites: [...nextFavorites]
      });
      profileData.favorites = [...nextFavorites];
    } else {
      localStorage.setItem(GUEST_FAVORITES_KEY, JSON.stringify([...nextFavorites]));
    }
    favoriteIds = nextFavorites;
    button.classList.toggle("active", !currentlyFav);
    button.classList.remove("favorite-pop");
    void button.offsetWidth;
    button.classList.add("favorite-pop");
    button.setAttribute("aria-pressed", String(!currentlyFav));
    button.setAttribute("aria-label", `${!currentlyFav ? "Remove from" : "Add to"} favorites`);
    const item = menuItems.find(entry => entry.id === itemId);
    toast(`${item?.name || "Item"} ${currentlyFav ? "removed from" : "added to"} favorites`);
    if (currentRoute === "favorites" && currentlyFav) renderFavorites();
  } catch (error) {
    toast(error.message || "Could not update favorites.", "error");
  } finally {
    button.disabled = false;
  }
}

function bindDynamic() {
  document.querySelectorAll("[data-route]").forEach(el => el.onclick = e => {
    e.preventDefault();
    const route = el.dataset.route;
    navigate(route);
    if (el.classList.contains("search-toggle")) {
      setTimeout(() => document.getElementById("menuSearch")?.focus(), 50);
    }
  });
  document.querySelectorAll(".add-btn").forEach(btn => btn.onclick = e => {
    e.stopPropagation();
    const card = btn.closest(".food-card");
    if (card) addItem(card.dataset.id);
  });
  document.querySelectorAll(".category-card").forEach(btn => btn.onclick = () => {
    selectedMenuFilter = btn.dataset.category || "All";
    navigate("menu");
  });
  document.querySelectorAll(".favorite").forEach(btn => btn.onclick = e => {
    e.stopPropagation();
    toggleFavorite(btn);
  });
}

function syncThemeIcon() {
  const toggle = document.querySelector(".theme-toggle");
  if (!toggle) return;
  const isDark = document.body.classList.contains("dark");
  toggle.innerHTML = `<i data-lucide="${isDark ? "sun" : "moon"}"></i>`;
  if (window.lucide) lucide.createIcons();
}

document.querySelector(".theme-toggle").onclick = () => {
  const isDark = document.body.classList.toggle("dark");
  localStorage.setItem("bvc-theme", isDark ? "dark" : "light");
  syncThemeIcon();
};
if (localStorage.getItem("bvc-theme") === "dark") {
  document.body.classList.add("dark");
  syncThemeIcon();
}

window.addEventListener("hashchange", () => {
  if (!currentUser) return;
  const route = location.hash.slice(1) || "home";
  if (route !== currentRoute) navigate(route);
});

cart = readSavedCart(GUEST_CART_KEY);
favoriteIds = new Set(readFavoriteIds());
renderHome();
updateCartCount();
window.setTimeout(hideAppLoader, 3500);
onAuthStateChanged(auth, async user => {
  clearListeners();
  currentUser = user;
  currentAuthUser = user;
  pendingNotificationOrderId = null;
  ordersLoaded = false;
  ordersError = "";
  userOrders = [];
  feedbackByOrder = new Map();
  profileData = {};
  syncAdminSwitch();
  if (!user) {
    cart = readSavedCart(GUEST_CART_KEY);
    favoriteIds = new Set(readFavoriteIds());
    updateCartCount();
    navigate(location.hash.slice(1) || "home");
    startPublicListeners();
    hideAppLoader();
    return;
  }
  cart = mergeCarts(readSavedCart(`bvc-cart-${user.uid}`), readSavedCart(GUEST_CART_KEY));
  try {
    localStorage.removeItem(GUEST_CART_KEY);
    saveCart();
  } catch (_) {
    saveCart();
  }
  try {
    const snapshot = await getDoc(doc(db, "users", user.uid));
    if (!snapshot.exists()) {
      if (currentAuthUser !== user) return;
      toast("Your account profile is missing. You can browse, but ask the administrator to restore it before ordering.", "error");
    } else {
      profileData = snapshot.data();
    }
  } catch (error) {
    if (currentAuthUser !== user) return;
    toast(`Could not load your account profile: ${error.message}`, "error");
  }
  if (currentAuthUser !== user) return;
  syncAdminSwitch();
  const guestFavorites = readFavoriteIds();
  favoriteIds = new Set([
    ...(Array.isArray(profileData.favorites) ? profileData.favorites : []),
    ...guestFavorites
  ]);
  if (guestFavorites.length && profileData.role) {
    try {
      profileData.favorites = [...favoriteIds];
      await updateDoc(doc(db, "users", user.uid), { favorites: profileData.favorites });
      localStorage.removeItem(GUEST_FAVORITES_KEY);
    } catch (error) {
      toast(`Could not sync saved guest favorites: ${error.message}`, "error");
    }
  }
  if (currentAuthUser !== user) return;
  const name = profileData.fullName || user.displayName || user.email || "Customer";
  document.getElementById("profileInitials").textContent = name.split(/\s+/).filter(Boolean).map(part => part[0]).slice(0, 2).join("").toUpperCase() || "ST";

  unsubscribers.push(startNotificationCenter({
    userId: user.uid,
    role: "student",
    bell: document.getElementById("notificationBell"),
    onViewOrder: notification => {
      pendingNotificationOrderId = notification.orderId;
      if (currentRoute === "orders") renderOrders();
      else navigate("orders");
    },
    onError: message => toast(message, "error")
  }));
  startPublicListeners();
  unsubscribers.push(
    listenUserOrders(user.uid, orders => {
      userOrders = orders;
      ordersLoaded = true;
      ordersError = "";
      const completed = orders.filter(order => order.status === "Collected");
      Promise.all(completed.map(async order => {
        const snapshot = await getDoc(doc(db, "feedback", order.id));
        return snapshot.exists() ? [order.id, snapshot.data()] : null;
      })).then(entries => {
        if (currentAuthUser !== user) return;
        const loadedFeedback = new Map(feedbackByOrder);
        entries.filter(Boolean).forEach(([orderId, feedback]) => loadedFeedback.set(orderId, feedback));
        feedbackByOrder = loadedFeedback;
        if (currentRoute === "orders") renderOrders();
      }).catch(error => toast(`Order feedback could not be loaded: ${error.message}`, "error"));
      if (currentRoute === "orders") renderOrders();
      if (currentRoute === "profile") renderProfile();
    }, error => {
      ordersLoaded = true;
      ordersError = error.message || "Firestore rejected the orders request.";
      if (currentRoute === "orders") renderOrders();
      toast(`Live order sync failed: ${ordersError}`, "error");
    })
  );
  navigate(location.hash.slice(1) || "home");
  hideAppLoader();
}, error => {
  currentUser = null;
  currentAuthUser = null;
  profileData = {};
  syncAdminSwitch();
  cart = readSavedCart(GUEST_CART_KEY);
  favoriteIds = new Set(readFavoriteIds());
  updateCartCount();
  navigate(location.hash.slice(1) || "home");
  startPublicListeners();
  hideAppLoader();
  toast(`Authentication unavailable: ${error.message}`, "error");
});

function startPublicListeners() {
  unsubscribers.push(
    listenCanteenSettings(settings => {
      canteenSettings = { isOpen: true, notice: "", defaultCapacity: 10, ...settings };
      if (currentRoute === "home") renderHome();
      if (currentRoute === "menu") renderMenu();
      if (currentRoute === "cart") renderCart();
      if (currentRoute === "checkout") renderCheckout();
    }, error => toast(`Canteen settings could not sync: ${error.message}`, "error"))
  );
  unsubscribers.push(
    listenMenu(items => {
      if (items.length) {
        menuItems = items.map(item => ({
          ...item,
          image: imageUrl(item.imageUrl),
          time: item.prepTime,
          veg: item.isVeg,
          available: item.available && item.stock > 0
        }));
        menuLoadedFromFirestore = true;
        syncCartWithMenu();
        if (["home", "menu", "favorites"].includes(currentRoute)) navigate(currentRoute);
        if (currentRoute === "cart") renderCart();
      } else if (!menuLoadedFromFirestore) {
        toast("Firestore menu is empty. Showing the demo menu until an administrator initializes it.");
      }
    }, error => toast(`Live menu sync failed: ${error.message}`, "error"))
  );
  unsubscribers.push(
    listenPickupSlots(nextSlots => {
      pickupSlots = nextSlots;
      if (currentRoute === "home") renderHome();
      if (currentRoute === "checkout") renderCheckout();
      if (currentRoute === "orders") {
        const activeEl = document.activeElement;
        const isTyping = activeEl && ["INPUT", "TEXTAREA"].includes(activeEl.tagName);
        const dialogOpen = document.getElementById("orderDetailsDialog")?.open;
        if (!isTyping && !dialogOpen) renderOrders();
      }
    }, error => toast(`Pickup slots could not sync: ${error.message}`, "error"))
  );
  unsubscribers.push(
    listenPublicQueue((records, summary) => {
      liveQueueSummary = summary || {};
      lastRushUpdateAt = new Date();
      if (currentRoute === "home") renderHome();
    }, () => {})
  );
}
