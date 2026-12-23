import {
  collection, doc, getDocs, limit, onSnapshot, orderBy, query, serverTimestamp, startAfter, updateDoc, where, writeBatch
} from "https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js";
import { db } from "./firebase.js";

const SOUND_KEY = "bvc-notification-sound";
const SESSION_SEEN_KEY = "bvc-notification-seen";
let audioContext = null;
let audioUnlocked = false;

const statusCopy = {
  Confirmed: ["Your Order Is Confirmed!", "The canteen has confirmed your order."],
  Preparing: ["Your Order Is Being Prepared!", "The kitchen has started preparing your order."],
  "Ready to Collect": ["Your Order Is Ready!", "Please visit the canteen pickup counter."],
  Collected: ["Order Collected", "Thanks for ordering with BVC Canteen."],
  Cancelled: ["Order Cancelled", "Your order has been cancelled."],
  Rejected: ["Order Rejected", "The canteen could not fulfil this order."]
};

function orderToken(notification) {
  return `BVC-${String(notification.tokenSequence || notification.orderId).padStart(5, "0")}`;
}

function formatAmount(amount) {
  return `₹${new Intl.NumberFormat("en-IN").format(Number(amount) || 0)}`;
}

function notificationCopy(notification, role) {
  const token = orderToken(notification);
  if (role === "admin") {
    return {
      title: "New Order Received!",
      message: `Order ${token} has been placed.`,
      icon: "shopping-bag"
    };
  }
  const [title, message] = statusCopy[notification.status] || ["Order update", "Your order status has changed."];
  return { title, message: `${message} (${token})`, icon: notification.status === "Ready to Collect" ? "package-check" : "bell" };
}

function notificationTime(timestamp) {
  const date = timestamp?.toDate?.() || timestamp;
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return "Just now";
  return new Intl.DateTimeFormat("en-IN", {
    dateStyle: "medium",
    timeStyle: "short"
  }).format(date);
}

function readSeenIds(key) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || "[]");
    return new Set(Array.isArray(saved) ? saved.filter(id => typeof id === "string") : []);
  } catch (_) {
    return new Set();
  }
}

function saveSeenIds(ids, key) {
  try {
    sessionStorage.setItem(key, JSON.stringify([...ids].slice(-100)));
  } catch (_) {}
}

function unlockAudio() {
  const AudioContextConstructor = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextConstructor) return;
  if (!audioContext) audioContext = new AudioContextConstructor();
  audioContext.resume().then(() => { audioUnlocked = true; }).catch(() => {});
}

document.addEventListener("pointerdown", unlockAudio, { once: true });
document.addEventListener("keydown", unlockAudio, { once: true });

function playSound(role, status) {
  if (localStorage.getItem(SOUND_KEY) === "false" || !audioUnlocked || !audioContext) return;
  const frequencies = role === "admin"
    ? [660, 880]
    : status === "Ready to Collect" ? [523, 784, 1046] : [587, 740];
  const start = audioContext.currentTime;
  frequencies.forEach((frequency, index) => {
    const oscillator = audioContext.createOscillator();
    const gain = audioContext.createGain();
    const time = start + index * 0.13;
    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(frequency, time);
    gain.gain.setValueAtTime(0.0001, time);
    gain.gain.exponentialRampToValueAtTime(0.11, time + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, time + 0.11);
    oscillator.connect(gain);
    gain.connect(audioContext.destination);
    oscillator.start(time);
    oscillator.stop(time + 0.12);
  });
}

function createNotificationCard(notification, role, onRead, onView) {
  const copy = notificationCopy(notification, role);
  const card = document.createElement("article");
  card.className = `notification-card${notification.isRead ? " is-read" : " is-unread"}`;

  const icon = document.createElement("span");
  icon.className = "notification-card-icon";
  icon.innerHTML = `<i data-lucide="${copy.icon}"></i>`;

  const body = document.createElement("div");
  body.className = "notification-card-body";
  const heading = document.createElement("strong");
  heading.textContent = copy.title;
  const message = document.createElement("p");
  message.textContent = copy.message;
  const details = document.createElement("small");
  details.textContent = `${formatAmount(notification.totalAmount)} · Pickup ${notification.pickupTime || "time unavailable"}`;
  const time = document.createElement("time");
  time.textContent = notificationTime(notification.createdAt);
  body.append(heading, message, details, time);

  const actions = document.createElement("div");
  actions.className = "notification-card-actions";
  if (!notification.isRead) {
    const markRead = document.createElement("button");
    markRead.type = "button";
    markRead.className = "notification-read-button";
    markRead.textContent = "Mark read";
    markRead.setAttribute("aria-label", `Mark ${orderToken(notification)} notification as read`);
    markRead.addEventListener("click", () => onRead(notification.id));
    actions.append(markRead);
  }
  const view = document.createElement("button");
  view.type = "button";
  view.className = "notification-view-button";
  view.textContent = "View Order";
  view.addEventListener("click", () => onView(notification));
  actions.append(view);

  card.append(icon, body, actions);
  return card;
}

export function startNotificationCenter({ userId, role, bell, onViewOrder, onError }) {
  if (!userId || !bell) return () => {};
  const panel = bell.parentElement.querySelector(".notification-panel");
  if (!panel) throw new Error("The notification panel markup is missing.");

  const toastRegion = document.createElement("div");
  toastRegion.className = "notification-toast-region";
  toastRegion.setAttribute("aria-live", "polite");
  document.body.append(toastRegion);
  bell.hidden = false;
  panel.innerHTML = `
    <div class="notification-panel-head">
      <div><strong>Notifications</strong><small class="notification-summary">Loading your updates…</small></div>
      <label class="notification-sound-setting"><input class="notification-sound-toggle" type="checkbox"> Sound</label>
    </div>
    <div class="notification-panel-actions"><button type="button" class="notification-mark-all">Mark all as read</button></div>
    <div class="notification-list" aria-live="polite"></div>
    <button type="button" class="notification-load-more" hidden>Load older notifications</button>`;

  const list = panel.querySelector(".notification-list");
  const summary = panel.querySelector(".notification-summary");
  const markAll = panel.querySelector(".notification-mark-all");
  const loadMore = panel.querySelector(".notification-load-more");
  const soundToggle = panel.querySelector(".notification-sound-toggle");
  const seenIds = readSeenIds(`${SESSION_SEEN_KEY}-${role}-${userId}`);
  const timers = new Set();
  let notifications = [];
  let latestNotifications = [];
  let olderNotifications = [];
  let unreadNotifications = [];
  let latestCursor = null;
  let olderCursor = null;
  let hasMoreHistory = false;
  let loadingMore = false;
  let isInitialSnapshot = true;
  let historyLoaded = false;
  let historyError = false;
  let active = true;

  soundToggle.checked = localStorage.getItem(SOUND_KEY) !== "false";
  soundToggle.addEventListener("change", () => {
    localStorage.setItem(SOUND_KEY, String(soundToggle.checked));
  });

  const notificationCollection = role === "admin"
    ? collection(db, "adminNotifications")
    : collection(db, "users", userId, "notifications");
  const notificationQuery = query(notificationCollection, orderBy("createdAt", "desc"), limit(60));
  const unreadQuery = query(notificationCollection, where("isRead", "==", false));

  function updateBadge(unreadCount) {
    let badge = bell.querySelector(".notification-badge");
    if (!badge) {
      badge = document.createElement("span");
      badge.className = "notification-badge";
      badge.setAttribute("aria-hidden", "true");
      bell.append(badge);
    }
    badge.textContent = unreadCount > 99 ? "99+" : String(unreadCount);
    badge.hidden = unreadCount === 0;
    bell.setAttribute("aria-label", unreadCount ? `Notifications, ${unreadCount} unread` : "Notifications");
  }

  function showToast(notification) {
    const copy = notificationCopy(notification, role);
    const toast = document.createElement("article");
    toast.className = "notification-toast";
    const icon = document.createElement("span");
    icon.className = "notification-toast-icon";
    icon.innerHTML = `<i data-lucide="${copy.icon}"></i>`;
    const content = document.createElement("div");
    content.className = "notification-toast-content";
    const title = document.createElement("strong");
    title.textContent = copy.title;
    const message = document.createElement("p");
    message.textContent = `${copy.message} ${formatAmount(notification.totalAmount)} · Pickup ${notification.pickupTime || "time unavailable"}.`;
    const view = document.createElement("button");
    view.type = "button";
    view.textContent = "View Order";
    view.addEventListener("click", () => {
      markAsRead(notification.id);
      onViewOrder(notification);
      toast.remove();
    });
    content.append(title, message, view);
    toast.append(icon, content);
    toastRegion.prepend(toast);
    if (window.lucide) window.lucide.createIcons();
    const timer = window.setTimeout(() => {
      toast.remove();
      timers.delete(timer);
    }, 8000);
    timers.add(timer);
  }

  async function markAsRead(id) {
    try {
      await updateDoc(doc(notificationCollection, id), {
        isRead: true,
        readAt: serverTimestamp()
      });
    } catch (error) {
      onError?.(`Could not update notification: ${error.message}`);
    }
  }

  async function markAllAsRead() {
    const unread = unreadNotifications;
    if (!unread.length) return;
    markAll.disabled = true;
    try {
      for (let offset = 0; offset < unread.length; offset += 450) {
        const batch = writeBatch(db);
        unread.slice(offset, offset + 450).forEach(notification => batch.update(
          doc(notificationCollection, notification.id),
          { isRead: true, readAt: serverTimestamp() }
        ));
        await batch.commit();
      }
    } catch (error) {
      onError?.(`Could not mark notifications as read: ${error.message}`);
    } finally {
      markAll.disabled = false;
    }
  }

  async function loadOlderNotifications() {
    const cursor = olderCursor || latestCursor;
    if (!cursor || !hasMoreHistory || loadingMore) return;
    loadingMore = true;
    loadMore.disabled = true;
    loadMore.textContent = "Loading…";
    try {
      const olderQuery = query(
        notificationCollection,
        orderBy("createdAt", "desc"),
        startAfter(cursor),
        limit(60)
      );
      const snapshot = await getDocs(olderQuery);
      const knownIds = new Set([...latestNotifications, ...olderNotifications].map(item => item.id));
      olderNotifications = [
        ...olderNotifications,
        ...snapshot.docs
          .map(item => ({ id: item.id, ...item.data() }))
          .filter(item => !knownIds.has(item.id))
      ];
      if (snapshot.docs.length) olderCursor = snapshot.docs[snapshot.docs.length - 1];
      hasMoreHistory = snapshot.docs.length === 60;
      notifications = mergeHistory();
    } catch (error) {
      onError?.(`Could not load older notifications: ${error.message}`);
    } finally {
      loadingMore = false;
      loadMore.disabled = false;
      loadMore.textContent = "Load older notifications";
      render();
    }
  }

  function mergeHistory() {
    const byId = new Map(olderNotifications.map(notification => [notification.id, notification]));
    latestNotifications.forEach(notification => byId.set(notification.id, notification));
    const createdAtMillis = notification => notification.createdAt?.toMillis?.()
      || notification.createdAt?.getTime?.()
      || 0;
    return [...byId.values()].sort((a, b) => createdAtMillis(b) - createdAtMillis(a));
  }

  function render() {
    if (!active) return;
    const unreadCount = unreadNotifications.length;
    updateBadge(unreadCount);
    if (!historyLoaded && !historyError) {
      summary.textContent = "Loading your updates…";
      markAll.disabled = true;
      loadMore.hidden = true;
      list.replaceChildren();
      const loading = document.createElement("div");
      loading.className = "notification-empty";
      loading.innerHTML = '<i data-lucide="loader-circle"></i><strong>Loading notifications</strong><span>Your latest order updates will appear here.</span>';
      list.append(loading);
      if (window.lucide) window.lucide.createIcons();
      return;
    }
    if (historyError) {
      summary.textContent = "Notifications could not be loaded.";
      markAll.disabled = true;
      loadMore.hidden = true;
      list.replaceChildren();
      const failed = document.createElement("div");
      failed.className = "notification-empty";
      failed.innerHTML = '<i data-lucide="wifi-off"></i><strong>Could not load notifications</strong><span>Check your connection and try again.</span>';
      list.append(failed);
      if (window.lucide) window.lucide.createIcons();
      return;
    }
    summary.textContent = unreadCount ? `${unreadCount} unread update${unreadCount === 1 ? "" : "s"}` : "You're all caught up";
    markAll.disabled = unreadCount === 0;
    loadMore.hidden = !hasMoreHistory;
    loadMore.disabled = loadingMore;
    if (loadingMore) loadMore.textContent = "Loading…";
    list.replaceChildren();
    if (!notifications.length) {
      const empty = document.createElement("div");
      empty.className = "notification-empty";
      empty.innerHTML = '<i data-lucide="bell"></i><strong>No notifications yet</strong><span>Order updates will appear here.</span>';
      list.append(empty);
    } else {
      notifications.forEach(notification => {
        list.append(createNotificationCard(
          notification,
          role,
          markAsRead,
          item => {
            markAsRead(item.id);
            panel.hidden = true;
            bell.setAttribute("aria-expanded", "false");
            onViewOrder(item);
          }
        ));
      });
    }
    if (window.lucide) window.lucide.createIcons();
  }

  function handleSnapshot(snapshot) {
    if (!active) return;
    historyLoaded = true;
    historyError = false;
    latestNotifications = snapshot.docs.map(item => ({ id: item.id, ...item.data() }));
    latestCursor = snapshot.docs.length ? snapshot.docs[snapshot.docs.length - 1] : null;
    if (!olderCursor) hasMoreHistory = snapshot.docs.length === 60;
    notifications = mergeHistory();
    if (isInitialSnapshot) {
      latestNotifications.forEach(notification => seenIds.add(notification.id));
      saveSeenIds(seenIds, `${SESSION_SEEN_KEY}-${role}-${userId}`);
      if (!snapshot.metadata.fromCache) isInitialSnapshot = false;
    } else {
      snapshot.docChanges().forEach(change => {
        const notification = { id: change.doc.id, ...change.doc.data() };
        if (change.type !== "added" || seenIds.has(notification.id)) return;
        seenIds.add(notification.id);
        showToast(notification);
        playSound(role, notification.status);
      });
      saveSeenIds(seenIds, `${SESSION_SEEN_KEY}-${role}-${userId}`);
    }
    render();
  }

  function togglePanel() {
    panel.hidden = !panel.hidden;
    bell.setAttribute("aria-expanded", String(!panel.hidden));
  }

  function closeOnOutsideClick(event) {
    if (!bell.parentElement.contains(event.target)) {
      panel.hidden = true;
      bell.setAttribute("aria-expanded", "false");
    }
  }

  function closeOnEscape(event) {
    if (event.key === "Escape" && !panel.hidden) {
      panel.hidden = true;
      bell.setAttribute("aria-expanded", "false");
      bell.focus();
    }
  }

  bell.setAttribute("aria-expanded", "false");
  bell.addEventListener("click", togglePanel);
  markAll.addEventListener("click", markAllAsRead);
  loadMore.addEventListener("click", loadOlderNotifications);
  document.addEventListener("click", closeOnOutsideClick);
  document.addEventListener("keydown", closeOnEscape);
  const unsubscribeHistory = onSnapshot(notificationQuery, { includeMetadataChanges: true }, handleSnapshot, error => {
    if (!active) return;
    historyLoaded = true;
    historyError = true;
    render();
    onError?.(`Could not load notifications: ${error.message}`);
  });
  const unsubscribeUnread = onSnapshot(unreadQuery, snapshot => {
    if (!active) return;
    unreadNotifications = snapshot.docs.map(item => ({ id: item.id, ...item.data() }));
    render();
  }, error => {
    if (active) onError?.(`Could not load unread notification count: ${error.message}`);
  });

  return () => {
    active = false;
    unsubscribeHistory();
    unsubscribeUnread();
    bell.removeEventListener("click", togglePanel);
    markAll.removeEventListener("click", markAllAsRead);
    loadMore.removeEventListener("click", loadOlderNotifications);
    document.removeEventListener("click", closeOnOutsideClick);
    document.removeEventListener("keydown", closeOnEscape);
    timers.forEach(timer => window.clearTimeout(timer));
    toastRegion.remove();
    panel.replaceChildren();
    panel.hidden = true;
    bell.hidden = true;
    bell.setAttribute("aria-expanded", "false");
    bell.querySelector(".notification-badge")?.remove();
  };
}
