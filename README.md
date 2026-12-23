# BVC Canteen

Premium, mobile-first canteen pre-order prototype for ACT 2K26 (PS-04).

## Run locally

Open `index.html` with a local server:

```powershell
python -m http.server 8080
```

Then open `http://localhost:8080`. Home, menu, cart, and favorites are available without signing in; checkout, order tracking, and profile require `/login.html`. Provisioned administrators use `/admin/login.html`; the public TV board is `/display.html`.

## Student authentication

The customer app uses Firebase Authentication email/password accounts with browser persistence. Signup writes the customer profile to `users/{uid}` in Firestore and always assigns the `student` role. Sign-in includes remember-me behavior, loading states and readable Firebase errors. Password recovery is available on `/forgot-password.html`. Unauthenticated visitors can browse and save a cart and favorites locally; they are prompted to sign in only when entering checkout, order tracking, or profile.

Before using signup/sign-in in Firebase:

1. In Firebase Console, open **Authentication → Sign-in method** and enable **Email/Password**.
2. Add `localhost` and your deployed domain under **Authentication → Settings → Authorized domains**.
3. Create Firestore and deploy `firestore.rules`.
4. Serve the app from a local HTTP server (ES modules and Firebase Auth do not work reliably from `file://`).

## Firestore live data

- Student menu and pickup slots use Firestore `onSnapshot` listeners.
- Favorites can be saved from menu cards and opened from the heart icon; guest favorites stay in the browser, and signed-in favorites sync to the user's Firestore profile. Favorite dishes remain orderable from that view.
- Student order history updates live from a user-filtered Firestore query and sorts results in the client, avoiding a required composite index for this screen.
- Each student's order card has a three-dot menu with an order-details view; access stays within the authenticated student's own order history and includes the Firestore order ID.
- Collected orders allow one owner-authenticated rating and optional comment. Feedback is keyed to the order ID, checked against the collected order in Firestore rules, and shown live in the admin Feedback panel.
- Customer-facing pickup labels show only the time range; dates remain available to administrators for schedule management.
- New order documents use a five-digit numeric order ID from the transactional counter. The admin Orders page can permanently remove order documents and public-queue tokens using a custom confirmation dialog; payment history, menu stock, pickup-slot documents/bookings, and the token counter remain unchanged. The Pickup Slots page has its own delete control, limited to slots with no bookings.
- Admin Overview provides an Open/Close canteen control. The open/closed state is shown on the customer home/menu pages, and a closed canteen blocks adding items and continuing from the cart.
- Signup supports student accounts and non-student customer accounts. Non-student accounts must provide a 10-digit phone number, which is included on new orders and visible to administrators.
- Admins can choose menu categories from a dropdown, review item photos/prep/stock/availability, and add, edit, enable or disable menu items. Admin order cards display customer name, phone, and order ID.
- The default fixed schedule creates five-minute morning pickup windows from 11:30–11:40 AM and ten-minute lunch pickup windows from 12:45–1:15 PM, leaving the final 5 and 15 minutes of each break for eating. The admin dashboard automatically maintains the next seven days; admins can configure break times and per-break slot lengths, edit or disable slots, and manually open or close the canteen from Pickup Slots. Clearing unbooked slots preserves booked slots and pauses the fixed schedule until an admin resumes it.
- The canteen open/closed state is shown on the student home and menu views and blocks checkout while closed.
- Checkout previews UPI and card choices and clearly states no real payment is processed. The decorative QR is not scannable and card details are never collected. A Firestore transaction re-checks canteen status, current prices, stock, preparation time, token counter and pickup capacity, then writes the order, simulated payment record, stock decrement and slot reservation together. Firestore rules independently enforce the total, menu-price snapshots, payment state, canteen status and pickup feasibility.
- In-app notifications are written atomically with order creation, status changes, cancellations, and rejections. Admins receive new-order records; students can read only notification documents nested under their own user profile. Deterministic notification IDs prevent duplicate events, and the admin/student listeners update unread counts and history across signed-in devices.
- Notification history and read state persist in Firestore. A newly connected tab loads existing notifications without replaying their popup or sound; live additions while active show a toast and optional short Web Audio tone after the browser has received a user gesture. Sound preference is stored on that browser. Notifications do not use push, browser permission prompts, FCM, Cloud Functions, or another server, and therefore do not alert while the site is closed.
- The notification listeners use single-field `createdAt` ordering and `isRead` filtering, which use Firestore's automatic single-field indexes; no additional composite index is required.
- The admin board subscribes to orders, menu items, pickup slots and payments. Status changes are written to Firestore.
- After authoritative Firestore order updates, the admin client publishes only token/status/pickup time and queue counts to the public-readable `liveQueue` Firestore collection. The display at `/display.html` listens to that collection in realtime. It contains no student identity or payment details.
- The admin Overview has **Initialize demo data**. It creates missing sample documents and an order-token counter, ensures the next seven days of fixed break slots, and preserves booked slots.

Collections in use: `users`, `menuItems`, `categories`, `orders`, `payments`, `pickupSlots`, `counters`, `breakSchedules`, `favorites`, `feedback`, `settings`, and `liveQueue`.

## Admin sign-in

1. Create the account using the normal student signup flow.
2. In Firebase Console → Authentication → Users, copy the user's UID.
3. In Firestore, open `users/{UID}` and change the `role` field from `student` to the string `admin`. Do not add a separate user document; edit the profile created during signup.
4. Open `/admin/login.html` and sign in with that account.

The admin app checks `users/{UID}.role`, and Firestore rules use the same field for authorization. Users cannot change their own role from the app. A project owner or authorized Firebase Console operator must make this change.

## Demo behavior

The included build provides the student account flow, 26 realistic menu items, cart, pickup slots, simulated payments, order token, order tracking, dark mode, responsive navigation and a Firestore-backed admin board. Cart and theme preferences remain browser-local; inventory, orders, payment records, token allocation and slot reservations are in Firestore.

## Firebase setup

1. Enable Email/Password in Firebase Authentication.
2. Create Firestore in the configured Firebase project.
3. Add `localhost` and the deployed host under Authentication → Settings → Authorized domains.
4. Install the Firebase CLI, run `firebase login`, and deploy the rules/indexes with `firebase deploy --only firestore:rules,firestore:indexes,database`.
5. Set the administrator's Firestore profile role as described above, then select **Initialize demo data** from Overview.
6. Never let a user grant themselves the admin role from client code.

Deploy the Firestore rules before using the app; otherwise Firebase reads and writes will be denied. The bundled Realtime Database rules deny access because the public queue now uses Firestore. I have not deployed rules to the configured live project from this workspace.

The Firebase configuration is public client configuration, not a service-account secret. Do not place private credentials in this repository.

## Limitations

This is a hackathon demo with no trusted application server or Cloud Functions. Firestore transactions and rules protect order/token/stock/slot writes. Admin access is provisioned by an authorized operator editing the user's Firestore profile; the client signup flow always creates student profiles and cannot change roles. All payment records are fictional and no real payment is processed.

Firebase web config values identify the client project and are not service-account credentials. Do not place service-account keys in the website or repository.
