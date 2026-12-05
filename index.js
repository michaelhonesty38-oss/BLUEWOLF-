/* Blue Wolf cloud helpers. Two jobs:
   1) Push alerts to phones when the app is closed (new request to nearby drivers, driver accepted / arrived, trip confirmations).
   2) Password reset for customers and drivers who added a recovery email.
   Nothing here touches money, prices, bank details or API keys. */
const functions = require("firebase-functions/v1");
const admin = require("firebase-admin");
admin.initializeApp();
const db = admin.database();

function km(a, b) {
  const R = 6371, r = (x) => (x * Math.PI) / 180;
  const dLat = r(b.lat - a.lat), dLng = r(b.lng - a.lng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
async function tokenOf(uid) {
  const s = await db.ref("pushTokens/" + uid + "/token").get();
  return s.exists() ? s.val() : null;
}
async function send(tokens, title, body) {
  tokens = (tokens || []).filter(Boolean);
  if (!tokens.length) return;
  for (let i = 0; i < tokens.length; i += 500) {
    const res = await admin.messaging().sendEachForMulticast({
      tokens: tokens.slice(i, i + 500),
      notification: { title, body },
      android: { priority: "high", notification: { channelId: "bw_alerts", sound: "default", defaultVibrateTimings: true } },
    });
    /* drop tokens that are no longer valid */
    res.responses.forEach((r, k) => {
      const code = r.error && r.error.code;
      if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token") {
        db.ref("pushTokens").orderByChild("token").equalTo(tokens.slice(i, i + 500)[k]).get()
          .then((s) => s.forEach((c) => c.ref.remove())).catch(() => {});
      }
    });
  }
}

/* 1. A new ride request: tell approved drivers who are online nearby (16 km), or whose position is unknown */
exports.onNewRequest = functions.database.ref("/openRequests/{id}").onCreate(async (snap) => {
  const r = snap.val() || {};
  if (typeof r.pickupLat !== "number" || typeof r.pickupLng !== "number") return null;
  const [users, live, toks] = await Promise.all([
    db.ref("users").orderByChild("driverStatus").equalTo("approved").get(),
    db.ref("driverLive").get(), db.ref("pushTokens").get(),
  ]);
  const L = live.val() || {}, T = toks.val() || {}, out = [];
  users.forEach((u) => {
    const uid = u.key, v = u.val() || {};
    if (v.status !== "active" || uid === r.riderId || !T[uid] || !T[uid].token) return;
    const p = L[uid];
    if (p && Date.now() - (p.t || 0) < 15 * 60000 && km({ lat: r.pickupLat, lng: r.pickupLng }, p) > 16) return;
    out.push(T[uid].token);
  });
  const what = r.type === "ride" ? "ride" : "delivery";
  await send(out.slice(0, 400), "New " + what + " request near you", "Open Blue Wolf to accept it.");
  return null;
});

/* 2. Trip updates for the customer and the driver */
exports.onTripUpdate = functions.database.ref("/orders/{id}").onUpdate(async (change) => {
  const a = change.before.val() || {}, b = change.after.val() || {};
  const jobs = [];
  if (b.riderId) {
    if (a.status === "requested" && b.status === "accepted") jobs.push([b.riderId, "A driver accepted your request", "Your driver is on the way."]);
    if (a.status !== "arrived" && b.status === "arrived") jobs.push([b.riderId, "Your driver has arrived", "Your driver is waiting at the pickup location."]);
    if (!a.driverConfirmed && b.driverConfirmed && b.status !== "done") jobs.push([b.riderId, "The driver says the trip is finished", "Open the app and confirm if that is true."]);
    if (a.status !== "done" && b.status === "done") jobs.push([b.riderId, "Trip completed", "Please rate your driver."]);
  }
  if (b.driverId) {
    if (!a.riderConfirmed && b.riderConfirmed && b.status !== "done") jobs.push([b.driverId, "The customer confirmed the trip", "Confirm on your side to get paid."]);
    if (a.status !== "cancelled" && b.status === "cancelled") jobs.push([b.driverId, "The customer cancelled this trip", ""]);
  }
  for (const [uid, t, body] of jobs) { const tk = await tokenOf(uid); if (tk) await send([tk], t, body); }
  return null;
});

/* 3. Password reset for customers and drivers. The login of these accounts is a phone-number address, which cannot
   receive email. If the person added a recovery email, we move the login to that email and the app then asks Firebase
   to send the standard reset link to it. Only works when the phone and email both match what the person saved. */
exports.resetPassword = functions.https.onRequest(async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") { res.status(204).send(""); return; }
  if (req.method !== "POST") { res.status(405).json({ ok: false }); return; }
  try {
    const phone = String((req.body || {}).phone || ""), email = String((req.body || {}).email || "").trim().toLowerCase();
    if (!/^234[0-9]{10}$/.test(phone) || !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) { res.status(400).json({ ok: false, error: "bad" }); return; }
    let user;
    try { user = await admin.auth().getUserByEmail(phone + "@users.bluewolf.app"); }
    catch (e) {
      try { user = await admin.auth().getUserByEmail(email); } catch (e2) { res.status(404).json({ ok: false, error: "nomatch" }); return; }
    }
    const prof = (await db.ref("users/" + user.uid).get()).val() || {};
    if (prof.phone !== phone || String(prof.recoveryEmail || "").toLowerCase() !== email) { res.status(404).json({ ok: false, error: "nomatch" }); return; }
    if (prof.status === "suspended") { res.status(403).json({ ok: false, error: "suspended" }); return; }
    const last = (await db.ref("resetLog/" + user.uid).get()).val() || 0;
    if (Date.now() - last < 10 * 60000) { res.status(429).json({ ok: false, error: "wait" }); return; }
    await db.ref("resetLog/" + user.uid).set(Date.now());
    if (user.email !== email) await admin.auth().updateUser(user.uid, { email, emailVerified: true });
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "server" });
  }
});

/* Added helpers: each file adds its own functions. */
["smile", "paystack", "sms", "phonereset", "tracker", "gps", "insurance", "fraud", "helpers"].forEach((m) => Object.assign(exports, require("./" + m)));
