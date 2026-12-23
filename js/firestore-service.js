import {
  collection, doc, onSnapshot, query, runTransaction, serverTimestamp, setDoc, where, writeBatch
} from "https://www.gstatic.com/firebasejs/11.6.0/firebase-firestore.js";
import { db } from "./firebase.js";
import { getIstDateKey } from "./pickup-schedule.mjs";
import { computeQueueEstimates } from "./queue-intelligence.mjs";

export function listenMenu(onData, onError) {
  return onSnapshot(collection(db, "menuItems"), snapshot => {
    onData(snapshot.docs.map(item => ({ id: item.id, ...item.data() })));
  }, onError);
}

export function listenPickupSlots(onData, onError) {
  return onSnapshot(collection(db, "pickupSlots"), snapshot => {
    onData(snapshot.docs.map(item => ({ id: item.id, ...item.data() })));
  }, onError);
}

export function listenUserOrders(userId, onData, onError) {
  const orders = query(
    collection(db, "orders"),
    where("userId", "==", userId)
  );
  return onSnapshot(orders, snapshot => {
    onData(snapshot.docs
      .map(item => ({ id: item.id, ...item.data() }))
      .sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0)));
  }, onError);
}

function statusNotification(orderId, order, status) {
  return {
    orderId,
    status,
    tokenSequence: order.tokenSequence,
    totalAmount: order.totalAmount,
    pickupTime: order.pickupSlot || "",
    createdAt: serverTimestamp(),
    isRead: false,
    readAt: null
  };
}

function notificationId(orderId, status) {
  return `${orderId}_${status}`;
}

export function listenCanteenSettings(onData, onError) {
  return onSnapshot(doc(db, "settings", "canteen"), snapshot => {
    onData(snapshot.exists() ? snapshot.data() : { isOpen: true });
  }, onError);
}

export function listenPublicQueue(onData, onError) {
  return onSnapshot(collection(db, "liveQueue"), snapshot => {
    const records = snapshot.docs
      .filter(item => item.id !== "summary")
      .map(item => ({ id: item.id, ...item.data() }));
    const summary = snapshot.docs.find(item => item.id === "summary");
    onData(records, summary?.data() || {});
  }, onError);
}

export async function publishPublicQueue(orders, options = {}) {
  const { isOpen = true, changedOnly = false, previousState = null, queueSettings = {} } = options;
  const terminalStatuses = new Set(["Collected", "Rejected", "Cancelled"]);
  const orderNumber = order => /^\d{5}$/.test(order.id || "")
    ? order.id
    : String(order.tokenSequence).padStart(5, "0");
  const activeOrders = orders.filter(order => !terminalStatuses.has(order.status));
  const estimates = computeQueueEstimates({ orders: activeOrders, settings: queueSettings });
  const currentServing = activeOrders
    .filter(order => order.status === "Ready to Collect")
    .sort((a, b) => (a.tokenSequence || 0) - (b.tokenSequence || 0))[0];

  const ops = [];
  orders.forEach(order => {
    const tokenNumber = orderNumber(order);
    const pickupTime = order.pickupSlot || "";
    const sig = `${tokenNumber}|${order.status}|${pickupTime}`;
    if (changedOnly && previousState && previousState.get(order.id) === sig) return;
    if (terminalStatuses.has(order.status)) {
      if (previousState && !previousState.has(order.id)) return;
      ops.push({ type: "delete", ref: doc(db, "liveQueue", order.id) });
    } else {
      ops.push({
        type: "set",
        ref: doc(db, "liveQueue", order.id),
        data: { tokenNumber, status: order.status, pickupTime, updatedAt: serverTimestamp() }
      });
    }
  });

  for (let offset = 0; offset < ops.length; offset += 450) {
    const batch = writeBatch(db);
    ops.slice(offset, offset + 450).forEach(op => {
      if (op.type === "delete") batch.delete(op.ref);
      else batch.set(op.ref, op.data);
    });
    await batch.commit();
  }

  await setDoc(doc(db, "liveQueue", "summary"), {
    pendingCount: estimates.pendingCount,
    confirmedCount: estimates.confirmedCount,
    preparingCount: estimates.preparingCount,
    readyCount: estimates.readyCount,
    publicBoardCount: estimates.publicBoardCount,
    currentServingToken: currentServing
      ? orderNumber(currentServing)
      : "",
    isOpen: isOpen !== false,
    estimatedPrepDelay: estimates.estimatedPrepDelay,
    estimatedPickupDelay: estimates.estimatedPickupDelay,
    estimatedWaitingTime: estimates.estimatedWaitingTime,
    pickupCounters: estimates.pickupCounters,
    pickupServiceMinutes: estimates.pickupServiceMinutes,
    currentQueueLoad: estimates.activeCount,
    updatedAt: serverTimestamp()
  });

  const nextState = new Map();
  activeOrders.forEach(order => {
    const tokenNumber = orderNumber(order);
    nextState.set(order.id, `${tokenNumber}|${order.status}|${order.pickupSlot || ""}`);
  });
  return nextState;
}

export async function placeFirestoreOrder({ userId, customerName, customerPhone = "", customerRollNumber = "", cart, slotId, paymentMethod }) {
  const mergedMap = new Map();
  cart.forEach(item => {
    if (!item?.id) return;
    const existing = mergedMap.get(item.id);
    if (existing) existing.qty += item.qty;
    else mergedMap.set(item.id, { ...item });
  });
  const normalizedCart = Array.from(mergedMap.values());
  if (!normalizedCart.length) throw new Error("Your cart is empty.");
  if (normalizedCart.length > 6) throw new Error("A single order can include up to 6 different dishes.");

  const slotRef = doc(db, "pickupSlots", slotId);
  const counterRef = doc(db, "counters", "orderToken");
  const settingsRef = doc(db, "settings", "canteen");
  const menuRefs = normalizedCart.map(item => doc(db, "menuItems", item.id));

  return runTransaction(db, async transaction => {
    const [counterSnapshot, slotSnapshot, settingsSnapshot, ...itemSnapshots] = await Promise.all([
      transaction.get(counterRef),
      transaction.get(slotRef),
      transaction.get(settingsRef),
      ...menuRefs.map(ref => transaction.get(ref))
    ]);
    if (settingsSnapshot.exists() && settingsSnapshot.data().isOpen === false) {
      throw new Error("The canteen is closed. New orders are paused.");
    }
    if (!counterSnapshot.exists()) throw new Error("Order tokens are not initialized. Ask an administrator to initialize the canteen data.");
    if (!slotSnapshot.exists()) throw new Error("That pickup slot is no longer available. Refresh checkout and choose another slot.");

    const slot = slotSnapshot.data();
    const todayKey = getIstDateKey(new Date());
    if (slot.archived === true || (slot.dateKey && slot.dateKey !== todayKey)) {
      throw new Error("That pickup slot is not active for today. Refresh checkout and choose one of today's slots.");
    }
    if (typeof slot.label !== "string" || !Number.isInteger(slot.capacity) || slot.capacity < 1
      || !Number.isInteger(slot.bookedOrders) || slot.bookedOrders < 0
      || slot.isAvailable === false || slot.bookedOrders >= slot.capacity) {
      throw new Error("That pickup slot is full or closed. Please choose another slot.");
    }

    if (!["UPI", "Card"].includes(paymentMethod)) {
      throw new Error("Choose a supported demo payment method.");
    }
    if (customerPhone && !/^\d{10}$/.test(customerPhone)) {
      throw new Error("The customer phone number must contain 10 digits.");
    }

    const orderItems = {};
    let totalAmount = 0;
    let prepMinutes = 0;
    const stockUpdates = [];
    itemSnapshots.forEach((snapshot, index) => {
      const cartItem = normalizedCart[index];
      if (!snapshot.exists()) throw new Error(`${cartItem.name} was removed from the menu.`);
      const current = snapshot.data();
      if (typeof current.name !== "string" || !Number.isInteger(current.price) || current.price < 1
        || !Number.isInteger(current.prepTime) || current.prepTime < 1 || current.prepTime > 1440) {
        throw new Error(`${cartItem.name} has invalid menu data. Ask an administrator to correct it.`);
      }
      if (!Number.isInteger(cartItem.qty) || cartItem.qty < 1
        || !Number.isInteger(current.stock) || !current.available || current.stock < cartItem.qty) {
        throw new Error(`${current.name} is sold out or has insufficient stock.`);
      }
      const quantity = Math.floor(cartItem.qty);
      prepMinutes = Math.max(prepMinutes, current.prepTime);
      orderItems[snapshot.id] = {
        itemId: snapshot.id,
        name: current.name,
        price: current.price,
        quantity
      };
      totalAmount += current.price * quantity;
      stockUpdates.push({ ref: menuRefs[index], remaining: current.stock - quantity });
    });

    const slotStart = slot.startsAt?.toMillis?.();
    if (!Number.isFinite(slotStart) || slotStart <= Date.now() + prepMinutes * 60 * 1000) {
      throw new Error("The pickup slot is too soon for this order. Choose a later slot.");
    }

    const currentSequence = counterSnapshot.data().count;
    if (!Number.isInteger(currentSequence) || currentSequence < 100) {
      throw new Error("The order-token counter is invalid. Ask an administrator to initialize it.");
    }
    const tokenSequence = currentSequence + 1;
    if (tokenSequence > 99999) {
      throw new Error("Five-digit order numbers are full. Ask an administrator to reset the order counter.");
    }
    const orderId = String(tokenSequence).padStart(5, "0");
    const orderRef = doc(db, "orders", orderId);
    const paymentRef = doc(db, "payments", orderId);
    if (typeof customerName !== "string" || !customerName.trim()) {
      throw new Error("Enter a customer name before placing the order.");
    }
    const [existingOrder, existingPayment] = await Promise.all([
      transaction.get(orderRef),
      transaction.get(paymentRef)
    ]);
    if (existingOrder.exists() || existingPayment.exists()) {
      throw new Error(`Order number ${orderId} is already in use. Ask an administrator to check the order counter.`);
    }
    const paymentStatus = "Simulated";
    const timestamp = serverTimestamp();
    const cleanRoll = typeof customerRollNumber === "string" ? customerRollNumber.trim() : "";
    const slotBreakName = typeof slot.breakName === "string" ? slot.breakName.trim() : "";
    transaction.set(orderRef, {
      userId,
      customerName,
      customerPhone,
      customerRollNumber: cleanRoll,
      breakName: slotBreakName,
      items: orderItems,
      prepMinutes,
      tokenSequence,
      pickupSlotId: slotId,
      pickupSlot: slot.label,
      pickupStartAt: slot.startsAt,
      ...(slot.endsAt ? { pickupEndAt: slot.endsAt } : {}),
      totalAmount,
      paymentMethod,
      paymentStatus,
      status: "Order Placed",
      isDemo: true,
      createdAt: timestamp,
      updatedAt: timestamp
    });
    transaction.update(counterRef, { count: tokenSequence, lastOrderId: orderRef.id, updatedAt: timestamp });
    transaction.update(slotRef, {
      bookedOrders: slot.bookedOrders + 1,
      lastOrderId: orderRef.id,
      updatedAt: timestamp
    });
    stockUpdates.forEach(update => transaction.update(update.ref, {
      stock: update.remaining,
      lastOrderId: orderRef.id,
      updatedAt: timestamp
    }));
    transaction.set(paymentRef, {
      paymentId: paymentRef.id,
      orderId: orderRef.id,
      userId,
      amount: totalAmount,
      paymentMethod,
      paymentStatus,
      transactionId: `SIM-${orderRef.id.slice(0, 8).toUpperCase()}`,
      isDemo: true,
      createdAt: timestamp
    });
    transaction.set(doc(db, "adminNotifications", orderRef.id), {
      ...statusNotification(orderRef.id, {
        tokenSequence,
        totalAmount,
        pickupSlot: slot.label
      }, "Order Placed"),
      customerId: userId
    });

    return {
      id: orderRef.id,
      tokenSequence,
      slot: slot.label,
      breakName: slotBreakName,
      payment: paymentMethod,
      total: totalAmount,
      status: "Order Placed",
      items: Object.values(orderItems)
    };
  });
}

export async function rejectFirestoreOrder(orderId, adminUid) {
  const orderRef = doc(db, "orders", orderId);
  return runTransaction(db, async transaction => {
    const orderSnapshot = await transaction.get(orderRef);
    if (!orderSnapshot.exists()) throw new Error("This order no longer exists.");
    const order = orderSnapshot.data();
    if (!["Order Placed", "Confirmed"].includes(order.status)) {
      throw new Error("Only new or confirmed orders can be rejected.");
    }

    const slotRef = doc(db, "pickupSlots", order.pickupSlotId);
    const paymentRef = doc(db, "payments", orderId);
    const entries = Object.entries(order.items || {});
    const [slotSnapshot, paymentSnapshot, ...itemSnapshots] = await Promise.all([
      transaction.get(slotRef),
      transaction.get(paymentRef),
      ...entries.map(([itemId]) => transaction.get(doc(db, "menuItems", itemId)))
    ]);
    if (!slotSnapshot.exists()) throw new Error("The reserved pickup slot is missing; ask an administrator to reconcile it.");
    if (itemSnapshots.some(snapshot => !snapshot.exists())) {
      throw new Error("An ordered menu item is missing; ask an administrator to reconcile inventory.");
    }

    const timestamp = serverTimestamp();
    const refundAmount = Number(order.totalAmount) || 0;
    const refundId = `REF-${orderId.slice(0, 8).toUpperCase()}`;
    transaction.update(orderRef, {
      status: "Rejected",
      inventoryReleased: true,
      paymentStatus: "Refunded",
      refundStatus: "Refunded",
      refundAmount,
      refundId,
      refundedAt: timestamp,
      updatedAt: timestamp,
      rejectedBy: adminUid
    });
    if (paymentSnapshot.exists()) {
      transaction.update(paymentRef, {
        paymentStatus: "Refunded",
        refundStatus: "Refunded",
        refundAmount,
        refundId,
        refundedAt: timestamp,
        refundReason: "Order rejected by canteen"
      });
    }
    transaction.set(
      doc(db, "users", order.userId, "notifications", notificationId(orderId, "Rejected")),
      statusNotification(orderId, order, "Rejected")
    );
    transaction.update(slotRef, {
      bookedOrders: Math.max(0, slotSnapshot.data().bookedOrders - 1),
      lastOrderId: orderId,
      updatedAt: timestamp
    });
    itemSnapshots.forEach((snapshot, index) => {
      const [itemId, item] = entries[index];
      transaction.update(doc(db, "menuItems", itemId), {
        stock: snapshot.data().stock + item.quantity,
        lastOrderId: orderId,
        updatedAt: timestamp
      });
    });
  });
}

export async function advanceFirestoreOrder(orderId, nextStatus) {
  const orderRef = doc(db, "orders", orderId);
  return runTransaction(db, async transaction => {
    const snapshot = await transaction.get(orderRef);
    if (!snapshot.exists()) throw new Error("This order no longer exists.");
    const order = snapshot.data();
    const allowedNextStatus = {
      "Order Placed": "Confirmed",
      Confirmed: "Preparing",
      Preparing: "Ready to Collect",
      "Ready to Collect": "Collected"
    }[order.status];
    if (allowedNextStatus !== nextStatus) {
      throw new Error("This order status has already changed. Refresh the order board.");
    }

    const lifecycleField = {
      Confirmed: "confirmedAt",
      Preparing: "preparationStartedAt",
      "Ready to Collect": "readyAt",
      Collected: "collectedAt"
    }[nextStatus];
    const timestamp = serverTimestamp();
    transaction.update(orderRef, {
      status: nextStatus,
      updatedAt: timestamp,
      ...(lifecycleField ? { [lifecycleField]: timestamp } : {})
    });
    transaction.set(
      doc(db, "users", order.userId, "notifications", notificationId(orderId, nextStatus)),
      statusNotification(orderId, order, nextStatus)
    );
  });
}

export async function cancelFirestoreOrder(orderId, userId) {
  const orderRef = doc(db, "orders", orderId);
  return runTransaction(db, async transaction => {
    const orderSnapshot = await transaction.get(orderRef);
    if (!orderSnapshot.exists()) throw new Error("This order no longer exists.");
    const order = orderSnapshot.data();
    if (order.userId !== userId || !["Order Placed", "Confirmed"].includes(order.status)) {
      throw new Error("This order can no longer be cancelled.");
    }

    const slotRef = doc(db, "pickupSlots", order.pickupSlotId);
    const entries = Object.entries(order.items || {});
    const [slotSnapshot, ...itemSnapshots] = await Promise.all([
      transaction.get(slotRef),
      ...entries.map(([itemId]) => transaction.get(doc(db, "menuItems", itemId)))
    ]);
    if (!slotSnapshot.exists() || itemSnapshots.some(snapshot => !snapshot.exists())) {
      throw new Error("Order inventory could not be restored. Ask the canteen administrator to reconcile this order.");
    }

    const timestamp = serverTimestamp();
    transaction.update(orderRef, {
      status: "Cancelled",
      inventoryReleased: true,
      updatedAt: timestamp
    });
    transaction.set(
      doc(db, "users", order.userId, "notifications", notificationId(orderId, "Cancelled")),
      statusNotification(orderId, order, "Cancelled")
    );
    transaction.update(slotRef, {
      bookedOrders: Math.max(0, slotSnapshot.data().bookedOrders - 1),
      lastOrderId: orderId,
      updatedAt: timestamp
    });
    itemSnapshots.forEach((snapshot, index) => {
      const [itemId, item] = entries[index];
      transaction.update(doc(db, "menuItems", itemId), {
        stock: snapshot.data().stock + item.quantity,
        lastOrderId: orderId,
        updatedAt: timestamp
      });
    });
  });
}
