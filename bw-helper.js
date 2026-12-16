/* Blue Wolf helper server - ONE file. Start with:  node bw-helper.js   (needs the firebase-admin package).
   Generated from the helper source files. Settings come from environment variables: FIREBASE_SERVICE_ACCOUNT, FIREBASE_DATABASE_URL, OWNER_EMAIL, HELPER_BASE_URL. */
"use strict";
const __path = require("path");
const __def = {}, __cache = {};
function __req(from) {
  return function (spec) {
    if (spec === "firebase-functions/v1") spec = "/shim/v1.js";
    if (spec[0] !== "." && spec[0] !== "/") return require(spec);
    let id = spec[0] === "/" ? spec.slice(1) : __path.posix.normalize(__path.posix.join(__path.posix.dirname(from), spec));
    if (!__def[id]) { if (__def[id + ".js"]) id += ".js"; else if (__def[id + "/index.js"]) id += "/index.js"; else throw new Error("missing module " + id); }
    if (__cache[id]) return __cache[id].exports;
    const m = { exports: {} }; __cache[id] = m; __def[id](m, m.exports, __req(id)); return m.exports;
  };
}

/* ---- functions/fraud.js ---- */
__def["functions/fraud.js"] = function (module, exports, require) {
/* The Assistant (the automatic "second admin"). No person uses it. It:
   - checks every driver withdrawal request and TELLS THE OWNER FIRST (it never approves or pays a withdrawal);
   - every 15 minutes looks for fraud signs (customers saying they paid when no payment exists, repeated failed payment checks,
     many cancellations, impossible GPS) and TELLS THE OWNER, and flags the account (a flag is only a mark; nothing is suspended);
   - customer payments are approved automatically only when Paystack confirms them and every check passes (see lib/autopay.js). */
const functions = require("firebase-functions/v1");
const C = require("./lib/common");
const P = require("./lib/pure");
const { notice, flagAccount } = require("./lib/notice");

const naira = (n) => "NGN " + Math.round(Number(n) || 0).toLocaleString("en-US");

exports.onWithdrawalCheck = functions.database.ref("/withdrawals/{uid}/{id}").onCreate(async (snap, ctx) => {
  const w = snap.val() || {}, uid = ctx.params.uid, id = ctx.params.id;
  const [u, orders, wds] = await Promise.all([C.db.ref("users/" + uid).get(), C.db.ref("orders").get(), C.db.ref("withdrawals/" + uid).get()]);
  const user = u.val() || {}, r = P.assessWithdrawal(id, w, user, orders.val() || {}, wds.val() || {}, Date.now());
  await C.db.ref("withdrawalChecks/" + id).set({ ok: r.ok, notes: r.notes, t: Date.now(), uid });
  const bad = r.notes.filter((x) => !x.ok).map((x) => x.t);
  await notice({ key: "wd_" + id, type: "withdrawal", sev: "high", uid, sms: true, ref: id,
    text: (user.name || "A driver") + " asked to withdraw " + naira(w.amount) + ". " + (r.ok ? "All checks passed. Waiting for you." : "Check failed: " + bad.join(" ")) });
  if (r.notes.some((x) => !x.ok && /Requested/.test(x.t))) await flagAccount(uid, "asked to withdraw more than finished trips could have paid");
  return null;
});

exports.fraudScan = functions.pubsub.schedule("every 15 minutes").onRun(async () => {
  const s = await C.cfg(); if (s.fraudWatch === false) return null;
  const [o, a, g] = await Promise.all([C.db.ref("orders").get(), C.db.ref("paymentAlerts").get(), C.db.ref("gpsFlags").get()]);
  const finds = P.fraudFindings(o.val() || {}, a.val() || {}, g.val() || {}, Date.now());
  let n = 0;
  for (const f of finds) {
    const sent = await notice({ key: f.key, type: f.type, sev: f.sev, uid: f.uid, sms: f.sev === "high", text: f.text + (f.flag ? " The account has been flagged." : "") });
    if (sent) { n++; if (f.flag) await flagAccount(f.uid, f.text); }
  }
  await C.note("fraud", true, n + " new notice(s) at " + new Date().toISOString().slice(11, 16) + " UTC");
  return null;
});

};

/* ---- functions/gps.js ---- */
__def["functions/gps.js"] = function (module, exports, require) {
/* GPS cleaning. Phones and trackers sometimes report a point in the sea, at 0,0, or a jump of hundreds of kilometres.
   - driverLive -> driverLiveClean: only believable points are kept; bad ones are counted in /gpsFlags/<driver>.
   - availableDrivers: a driver whose point is at 0,0 or outside Nigeria is taken off the customer's list.
   - tracker vs phone: if the vehicle tracker and the driver's phone are far apart, /gpsFlags/<driver>/tracker is raised.
   - finished trips: /gpsChecks/<trip> holds the raw and cleaned distance and the number of impossible jumps.
   Nothing here changes a fare, a price or any money. The admin page shows the flags. */
const functions = require("firebase-functions/v1");
const C = require("./lib/common");
const P = require("./lib/pure");

async function compareTracker(uid) {
  const s = await C.cfg(), limitKm = (Number(s.gpsMismatchM) || 800) / 1000;
  const [tl, dl] = await Promise.all([C.db.ref("trackerLive/" + uid).get(), C.db.ref("driverLiveClean/" + uid).get()]);
  const t = tl.val(), d = dl.val(), ref = C.db.ref("gpsFlags/" + uid + "/tracker");
  if (!t || !d || Math.abs(t.t - d.t) > 180000) return;
  const dist = P.km(t, d);
  if (dist > limitKm) await ref.set({ km: Math.round(dist * 100) / 100, t: Math.max(t.t, d.t) }); else await ref.remove();
}

/* How far the driver's vehicle is from the driver. Written to /vehicleDist/<driver>, which only that driver can read.
   m = metres between the phone and the tracker, dir = compass word from the phone towards the vehicle,
   t = when this was worked out, tt = when the tracker last reported (the app says so if the tracker has gone quiet). */
const DIRS = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];
function compass(a, b) {
  const r = Math.PI / 180, y = Math.sin((b.lng - a.lng) * r) * Math.cos(b.lat * r);
  const x = Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lng - a.lng) * r);
  const deg = (Math.atan2(y, x) / r + 360) % 360;
  return DIRS[Math.round(deg / 45) % 8];
}
async function updateVehicleDist(uid) {
  const [tl, cl, ll] = await Promise.all([C.db.ref("trackerLive/" + uid).get(), C.db.ref("driverLiveClean/" + uid).get(), C.db.ref("driverLive/" + uid).get()]);
  const t = tl.val(), d = cl.val() || ll.val(), ref = C.db.ref("vehicleDist/" + uid);
  if (!t || !d || typeof t.lat !== "number" || typeof d.lat !== "number") return;
  const m = Math.round(P.km(d, t) * 1000);
  await ref.set({ m, dir: m < 15 ? "" : compass(d, t), t: Date.now(), tt: t.t || 0, pt: d.t || 0 });
}

exports.onDriverLive = functions.database.ref("/driverLive/{uid}").onWrite(async (change, ctx) => {
  const uid = ctx.params.uid, after = change.after.val();
  if (!after) { await C.db.ref("driverLiveClean/" + uid).remove(); await C.db.ref("vehicleDist/" + uid).remove(); return null; }
  const s = await C.cfg(); if (s.gpsCleaning === false) return null;
  const clean = C.db.ref("driverLiveClean/" + uid), prev = (await clean.get()).val();
  const r = P.cleanPoint(prev, after, { maxKmh: Number(s.gpsMaxKmh) || 160 });
  if (r.ok && !r.still) await clean.set({ lat: after.lat, lng: after.lng, t: after.t });
  else if (!r.ok && r.reason !== "old") {
    const f = C.db.ref("gpsFlags/" + uid + "/bad");
    await f.transaction((v) => ({ reason: r.reason, t: Date.now(), n: ((v && v.n) || 0) + 1 }));
  }
  if (r.ok) await compareTracker(uid);
  try { await updateVehicleDist(uid); } catch (e) { console.error("vehicleDist", e.message || e); }
  return null;
});

exports.onTrackerLive = functions.database.ref("/trackerLive/{uid}").onWrite(async (change, ctx) => {
  if (!change.after.exists()) { await C.db.ref("gpsFlags/" + ctx.params.uid + "/tracker").remove(); return null; }
  await compareTracker(ctx.params.uid);
  try { await updateVehicleDist(ctx.params.uid); } catch (e) { console.error("vehicleDist", e.message || e); }
  return null;
});

exports.onAvailableDriver = functions.database.ref("/availableDrivers/{uid}").onWrite(async (change) => {
  const a = change.after.val(); if (!a) return null;
  const s = await C.cfg(); if (s.gpsCleaning === false) return null;
  if (P.geoBad(a)) { await change.after.ref.remove(); await C.db.ref("gpsFlags/" + change.after.key + "/bad").set({ reason: P.geoBad(a), t: Date.now(), n: 1 }); }
  return null;
});

exports.onTripGps = functions.database.ref("/orders/{id}").onUpdate(async (change, ctx) => {
  const a = change.before.val() || {}, b = change.after.val() || {};
  if (a.status === "done" || b.status !== "done" || !b.driverId) return null;
  const s = await C.cfg(); if (s.gpsCleaning === false) return null;
  const tr = (await C.db.ref("trails/" + ctx.params.id + "/driver").get()).val();
  if (!tr) { await C.db.ref("gpsChecks/" + ctx.params.id).set({ points: 0, ok: null, note: "no trail", t: Date.now(), driverId: b.driverId }); return null; }
  const r = P.cleanTrail(P.parseTrail(Object.keys(tr).sort().map((k) => tr[k])), { maxKmh: Number(s.gpsMaxKmh) || 160 });
  await C.db.ref("gpsChecks/" + ctx.params.id).set(Object.assign({ ok: r.jumps <= 3 && r.cleanKm > 0, t: Date.now(), driverId: b.driverId }, r));
  return null;
});

};

/* ---- functions/helpers.js ---- */
__def["functions/helpers.js"] = function (module, exports, require) {
/* helperTest: the admin page calls this to test each connection. Only the owner's signed-in login is accepted
   (the owner email is set at deploy time as OWNER_EMAIL). It never returns a secret key. */
const functions = require("firebase-functions/v1");
const C = require("./lib/common");
const P = require("./lib/pure");
const { sendSms } = require("./lib/smsend");
const { pull } = require("./lib/tracklib");
const { submit } = require("./lib/inslib");

const basic = (a, b) => "Basic " + Buffer.from(a + ":" + b).toString("base64");

const tests = {
  async urls() {
    const u = C.baseUrl();
    return { ok: true, msg: "Addresses ready.", urls: { paystackWebhook: u + "/paystackWebhook", trackerIngest: u + "/trackerIngest", insurerCallback: u + "/insurerCallback" } };
  },
  async paystack() {
    const k = await C.conn("paystack"); if (!k.secretKey) return { ok: false, msg: "Save the Paystack secret key first." };
    const r = await C.jf("https://api.paystack.co/bank?country=nigeria&perPage=1", { headers: { Authorization: "Bearer " + k.secretKey } });
    return r.ok ? { ok: true, msg: "Paystack accepted your secret key. Now add the webhook address in Paystack (Settings > API Keys & Webhooks)." } : { ok: false, msg: "Paystack refused the key (" + r.status + "). Check you copied the secret key (sk_...)." };
  },
  async sms(b) {
    const s = await C.cfg();
    if (s.smsProvider === "termii") {
      const k = await C.conn("termii"); if (!k.apiKey) return { ok: false, msg: "Save the Termii key first." };
    } else {
      const k = await C.conn("twilio");
      if (!k.accountSid || !k.authToken) return { ok: false, msg: "Save the Twilio account SID and auth token first." };
      const r = await C.jf("https://api.twilio.com/2010-04-01/Accounts/" + encodeURIComponent(k.accountSid) + ".json", { headers: { Authorization: basic(k.accountSid, k.authToken) } });
      if (!r.ok) return { ok: false, msg: "Twilio refused the account SID or token (" + r.status + ")." };
      if (!b.to) return { ok: true, msg: "Twilio accepted your login (account " + (r.json.status || "ok") + "). Type a phone number to send a test text." };
    }
    if (!b.to) return { ok: true, msg: "Key saved. Type a phone number to send a test text." };
    const r2 = await sendSms(b.to, "Arrival test message. Your SMS connection works.", s);
    return r2.ok ? { ok: true, msg: "Test text sent." } : { ok: false, msg: r2.error };
  },
  async tracker() {
    const r = await pull();
    const t = (await C.db.ref("trackers").get()).val() || {};
    return { ok: r.ok, msg: r.msg + ". Drivers with a tracker ID saved: " + Object.keys(t).length + "." };
  },
  async gps() {
    const now = Date.now(), ok = [];
    ok.push(P.cleanPoint(null, { lat: 6.2, lng: 6.7, t: now }, { now }).ok === true);
    ok.push(P.cleanPoint(null, { lat: 0, lng: 0, t: now }, { now }).reason === "zero");
    ok.push(P.cleanPoint({ lat: 6.2, lng: 6.7, t: now - 10000 }, { lat: 9.0, lng: 7.4, t: now }, { now }).reason === "jump");
    const f = (await C.db.ref("gpsFlags").get()).val() || {};
    return ok.every(Boolean) ? { ok: true, msg: "GPS cleaning self-check passed. Drivers flagged now: " + Object.keys(f).length + "." } : { ok: false, msg: "GPS cleaning self-check failed." };
  },
  async insurance(b) {
    const k = await C.conn("insurer");
    if (b.id) { const r = await submit(String(b.id)); return { ok: r.ok, msg: r.msg }; }
    if (!k.apiUrl || !k.apiKey) return { ok: false, msg: "Not connected. Orders wait for you in the Insurance list and you buy by hand." };
    const s = await C.cfg();
    return { ok: true, msg: "Insurer address and key are saved. Automatic buying is " + (s.insuranceAuto === true ? "ON." : "OFF (switch it on below).") };
  },
};

exports.helperTest = functions.https.onRequest(async (req, res) => {
  if (C.cors(req, res)) return;
  if (req.method !== "POST") { res.status(405).json({ ok: false }); return; }
  if (!C.OWNER) { res.status(503).json({ ok: false, msg: "OWNER_EMAIL was not set when the helpers were deployed (see the guide)." }); return; }
  if (!(await C.isOwner(req))) { res.status(401).json({ ok: false, msg: "Sign in to the owner admin page again." }); return; }
  const b = req.body || {}, fn = Object.prototype.hasOwnProperty.call(tests, b.action) ? tests[b.action] : null;
  if (!fn) { res.status(400).json({ ok: false, msg: "Unknown test." }); return; }
  try {
    const out = await fn(b);
    if (b.action !== "urls") await C.note(b.action === "sms" ? "sms" : b.action, out.ok, out.msg);
    res.json(out);
  } catch (e) { console.error(e); res.json({ ok: false, msg: "Test failed: " + String(e.message || e).slice(0, 120) }); }
});

};

/* ---- functions/index.js ---- */
__def["functions/index.js"] = function (module, exports, require) {
/* Arrival cloud helpers. Two jobs:
   1) Push alerts to phones when the app is closed (new request to nearby drivers, driver accepted / arrived, trip confirmations).
   2) Password reset for customers and drivers who added a recovery email.
   Nothing here touches money, prices, bank details or API keys. */
const functions = require("firebase-functions/v1");
const admin = require("firebase-admin");
if (!admin.apps.length) admin.initializeApp();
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

/* 0. A customer bought from a shop: tell the shop owner */
exports.onShopOrder = functions.database.ref("/shopOrders/{uid}/{oid}").onCreate(async (snap, ctx) => {
  const t = await tokenOf(ctx.params.uid);
  if (!t) return null;
  const v = snap.val() || {};
  await send([t], "New order", (v.c || "A customer") + " ordered from your shop");
  return null;
});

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
    if (r.vType === "haulage" && (v.driver && v.driver.tier) !== "haulage") return;
    const p = L[uid];
    if (p && Date.now() - (p.t || 0) < 15 * 60000 && km({ lat: r.pickupLat, lng: r.pickupLng }, p) > 16) return;
    out.push(T[uid].token);
  });
  const what = r.vType === "haulage" ? "haulage" : r.type === "ride" ? "ride" : "delivery";
  await send(out.slice(0, 400), "New " + what + " request near you", "Open Arrival to accept it.");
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

/* 3. Password reset by email. Customers and drivers log in with a phone-number address, which cannot receive email.
   The person types only the email they added to their account. We find the one account that has it as its recovery email,
   move its login to that email, and the app then asks Firebase to send the standard reset link. The answer never says
   whether an account exists. (Reset by phone number is phoneResetStart / phoneResetFinish, with an SMS code.) */
exports.resetPassword = functions.https.onRequest(async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") { res.status(204).send(""); return; }
  if (req.method !== "POST") { res.status(405).json({ ok: false }); return; }
  try {
    const email = String((req.body || {}).email || "").trim().toLowerCase();
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) { res.status(400).json({ ok: false, error: "bad" }); return; }
    const found = (await db.ref("users").orderByChild("recoveryEmail").equalTo(email).get()).val() || {};
    const uids = Object.keys(found);
    if (uids.length !== 1) { res.json({ ok: true }); return; }          /* none or ambiguous: say nothing */
    const uid = uids[0], prof = found[uid] || {};
    if (prof.status === "suspended") { res.status(403).json({ ok: false, error: "suspended" }); return; }
    let user; try { user = await admin.auth().getUser(uid); } catch (e) { res.json({ ok: true }); return; }
    const last = (await db.ref("resetLog/" + uid).get()).val() || 0;
    if (Date.now() - last < 10 * 60000) { res.status(429).json({ ok: false, error: "wait" }); return; }
    await db.ref("resetLog/" + uid).set(Date.now());
    if (String(user.email || "").toLowerCase() !== email) { try { await admin.auth().updateUser(uid, { email, emailVerified: true }); } catch (e) { console.error(e); } }
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "server" });
  }
});

/* Added helpers: each file adds its own functions. */
["smile", "paystack", "sms", "phonereset", "tracker", "gps", "insurance", "fraud", "helpers"].forEach((m) => Object.assign(exports, require("./" + m)));

};

/* ---- functions/insurance.js ---- */
__def["functions/insurance.js"] = function (module, exports, require) {
/* Automatic insurance purchase.
   Arrival does not issue insurance. When a driver's prepaid plan starts or is extended (or a driver earns next month's cover by
   completing the required trips), this helper writes an order in /insuranceOrders and, if you switch "Buy insurance automatically" on
   and connect your licensed insurer or broker (admin Setup > Insurance partner), sends that order to the insurer's web address.
   The insurer must accept the format described in the connection guide, or a small adapter is needed.
   Without a connected insurer the order simply waits in the admin page for you to buy by hand and type the policy number.
   Nothing is marked "bought" unless the insurer returns a policy number. */
const functions = require("firebase-functions/v1");
const C = require("./lib/common");
const P = require("./lib/pure");
const { queue } = require("./lib/inslib");

exports.onPlanInsurance = functions.database.ref("/driverPlans/{uid}").onWrite(async (change, ctx) => {
  const b = change.before.val(), a = change.after.val();
  if (!a || !a.until || (b && a.until <= b.until)) return null;
  const now = Date.now(), from = b && b.until > now ? b.until : a.from || now;
  await queue(ctx.params.uid, from, a.until, Math.round((a.until - from) / (30 * 86400000)), "plan");
  return null;
});

/* On the 1st of each month (Lagos time): drivers without a paid plan who completed the required trips last month get this month's cover. */
exports.insuranceEarned = functions.pubsub.schedule("0 3 1 * *").timeZone("Africa/Lagos").onRun(async () => {
  const plans = (await C.db.ref("config/plans").get()).val() || {}, need = Number(plans.trips || 0);
  if (!(need > 0)) { await C.note("insurance", true, "monthly check skipped: trips required is not set in Setup"); return null; }
  const R = P.monthRangeLagos(Date.now()), now = Date.now();
  const orders = (await C.db.ref("orders").get()).val() || {}, counts = {};
  Object.keys(orders).forEach((k) => { const o = orders[k]; const ts = o && (o.updatedAt || o.createdAt); if (o && o.status === "done" && o.driverId && ts >= R.prev && ts < R.cur) counts[o.driverId] = (counts[o.driverId] || 0) + 1; });
  const dp = (await C.db.ref("driverPlans").get()).val() || {};
  let n = 0;
  for (const uid of Object.keys(counts)) {
    if (counts[uid] < need || (dp[uid] && dp[uid].until > now)) continue;
    const u = (await C.db.ref("users/" + uid).get()).val() || {};
    if (u.driverStatus !== "approved" || u.status !== "active") continue;
    await queue(uid, R.cur, R.next, 1, "earned"); n++;
  }
  await C.note("insurance", true, "monthly check: " + n + " driver(s) earned cover");
  return null;
});

exports.insurerCallback = functions.https.onRequest(async (req, res) => {
  if (req.method !== "POST") { res.status(405).send(""); return; }
  const k = await C.conn("insurer");
  const key = req.query.key || (req.get ? req.get("x-bw-key") : "");
  if (!k.callbackKey || !key || !C.safeEq(key, k.callbackKey)) { res.status(401).send(""); return; }
  const b = req.body || {}, id = C.safeKey(b.reference || ""), policy = P.policyFrom(b);
  const ref = C.db.ref("insuranceOrders/" + id);
  if (!id || !(await ref.get()).exists()) { res.status(404).send(""); return; }
  if (policy) await ref.update({ status: "bought", policyNumber: String(policy).slice(0, 60), boughtAt: Date.now(), error: null });
  else if (/^(failed|rejected|declined)$/i.test(String(b.status || ""))) await ref.update({ status: "failed", error: "insurer declined", triedAt: Date.now() });
  await C.note("insurance", true, "insurer reply for " + id);
  res.status(200).send("ok");
});

};

/* ---- functions/paystack.js ---- */
__def["functions/paystack.js"] = function (module, exports, require) {
/* Paystack server checks.
   1) paystackWebhook: Paystack calls this after every card payment. We check its signature, ask Paystack again whether the
      payment really succeeded (and for how much), and only then switch on the driver's prepaid plan.
   2) paystackVerify: the app calls this right after the card page closes, so the plan switches on at once.
   Uses the Secret key saved in admin Setup > Paystack. Money is never moved by this file. */
const functions = require("firebase-functions/v1");
const C = require("./lib/common");
const { signOk } = require("./lib/pure");
const { handleOrderPayment } = require("./lib/autopay");

async function verifyTx(secret, ref) {
  const r = await C.jf("https://api.paystack.co/transaction/verify/" + encodeURIComponent(ref), { headers: { Authorization: "Bearer " + secret } });
  const d = r.json && r.json.data;
  return r.ok && r.json.status === true && d ? d : null;
}
async function activate(uid, months, amount, ref) {
  const now = Date.now(), node = C.db.ref("driverPlans/" + uid), cur = (await node.get()).val();
  const live = cur && cur.until > now, base = live ? cur.until : now, until = C.addMonths(base, months);
  await node.set({ from: live ? cur.from : now, until, months, amount, paidAt: now, ref, method: "card", card: true, auto: true });
  return until;
}
async function log(ref, result, uid) { await C.db.ref("paystackLog").push().set({ t: Date.now(), ref: String(ref).slice(0, 60), result, uid: uid || null }); }

/* Returns one of: activated, renewed, duplicate, unverified, currency, amount_mismatch, no_match, not_yours, manual */
async function processCharge(secret, reference, onlyUid, settings) {
  const lock = C.db.ref("paystackSeen/" + C.safeKey(reference));
  const got = await lock.transaction((v) => (v ? undefined : Date.now()));
  if (!got.committed) return "duplicate";
  let result = "no_match", uid = null;
  try {
    const v = await verifyTx(secret, reference);
    if (!v || v.status !== "success") { result = "unverified"; await lock.remove(); await log(reference, result); return result; }
    if (v.currency && v.currency !== "NGN") { result = "currency"; await log(reference, result); return result; }
    if (/^BW/.test(reference)) {          /* a customer paying for an order */
      result = await handleOrderPayment(v, reference, settings, onlyUid);
      if (result === "not_yours") { await lock.remove(); return result; }
      await log(reference, result, null);
      return result;
    }
    const reqs = (await C.db.ref("planRequests").get()).val() || {};
    uid = Object.keys(reqs).find((u) => reqs[u] && reqs[u].ref === reference && reqs[u].status === "pending") || null;
    const custCode = v.customer && v.customer.customer_code ? C.safeKey(v.customer.customer_code) : null;
    if (uid) {
      if (onlyUid && uid !== onlyUid) { result = "not_yours"; await lock.remove(); return result; }
      const q = reqs[uid];
      if (Math.round(q.amount * 100) !== Number(v.amount)) {
        result = "amount_mismatch";
        await C.db.ref("planRequests/" + uid + "/flag").set("paid " + v.amount / 100 + " but plan costs " + q.amount);
      } else if (settings.paystackAuto === false) {
        result = "manual";
        await C.db.ref("planRequests/" + uid + "/paid").set(true);
      } else {
        await activate(uid, q.months, q.amount, reference);
        await C.db.ref("planRequests/" + uid).update({ status: "confirmed", auto: true });
        if (custCode) await C.db.ref("cardCustomers/" + custCode).set(uid);
        result = "activated";
      }
    } else if (!onlyUid && custCode) {
      const owner = (await C.db.ref("cardCustomers/" + custCode).get()).val();
      if (owner) {
        uid = owner;
        const plans = (await C.db.ref("config/plans").get()).val() || {};
        const p1 = Number(plans.p1 || 0);
        if (p1 > 0 && Math.round(p1 * 100) !== Number(v.amount)) result = "amount_mismatch";
        else if (settings.paystackAuto === false) result = "manual";
        else { await activate(uid, 1, v.amount / 100, reference); result = "renewed"; }
      }
    }
    if (result === "no_match" && !onlyUid && !/^PLC/.test(reference)) {      /* a payment Arrival cannot place: show it to the owner */
      await C.db.ref("paymentAlerts/" + C.safeKey(reference)).set({ ref: String(reference).slice(0, 60), amount: Number(v.amount) / 100, channel: String(v.channel || "").slice(0, 20), sender: String((v.authorization && (v.authorization.sender_name || v.authorization.account_name)) || "").slice(0, 60), t: Date.now(), status: "unmatched", reasons: ["This payment does not belong to any order or plan."] });
    }
    if (result === "no_match") await lock.remove();      /* the app may not have saved its request yet: let a later check try again */
    await log(reference, result, uid);
    return result;
  } catch (e) { await lock.remove().catch(() => {}); throw e; }
}

exports.paystackWebhook = functions.https.onRequest(async (req, res) => {
  if (req.method !== "POST") { res.status(405).send(""); return; }
  const c = await C.conn("paystack");
  if (!c.secretKey) { res.status(503).send("not set up"); return; }
  if (!signOk(req.rawBody, req.get("x-paystack-signature"), c.secretKey)) { res.status(401).send(""); return; }
  const ev = req.body || {}, settings = await C.cfg();
  try {
    let result = "ignored";
    if (ev.event === "charge.success" && ev.data && ev.data.reference) result = await processCharge(c.secretKey, ev.data.reference, null, settings);
    else if (/^(invoice\.payment_failed|subscription\.disable|subscription\.not_renew)$/.test(ev.event || "")) { result = "noted"; await log(ev.event, "noted", null); }
    await C.note("paystack", true, "last event " + (ev.event || "?") + ": " + result);
    res.status(200).send("ok");
  } catch (e) {
    console.error(e); await C.note("paystack", false, String(e.message || e));
    res.status(500).send("retry");
  }
});

exports.paystackVerify = functions.https.onRequest(async (req, res) => {
  if (C.cors(req, res)) return;
  if (req.method !== "POST") { res.status(405).json({ ok: false }); return; }
  const w = await C.who(req);
  if (!w) { res.status(401).json({ ok: false, error: "signin" }); return; }
  const ref = String((req.body || {}).reference || "");
  if (!/^[A-Za-z0-9_-]{4,40}$/.test(ref)) { res.status(400).json({ ok: false, error: "bad" }); return; }
  const c = await C.conn("paystack");
  if (!c.secretKey) { res.status(503).json({ ok: false, error: "notset" }); return; }
  try { res.json({ ok: true, result: await processCharge(c.secretKey, ref, w.uid, await C.cfg()) }); }
  catch (e) { console.error(e); res.status(500).json({ ok: false }); }
});

};

/* ---- functions/phonereset.js ---- */
__def["functions/phonereset.js"] = function (module, exports, require) {
/* Password reset by SMS code, for people who never added an email.
   phoneResetStart  { phone }                 -> sends a 6-digit code to that phone (if an account exists). Always answers ok, so nobody can probe which numbers are registered.
   phoneResetFinish { phone, code, password } -> checks the code (10 minutes, 5 tries) and sets the new password.
   Limits: 3 codes per phone per hour, 300 codes per day in total (stops someone running up your SMS bill). Suspended accounts are refused. */
const crypto = require("crypto");
const functions = require("firebase-functions/v1");
const C = require("./lib/common");
const { sendSms } = require("./lib/smsend");

const hash = (uid, code) => crypto.createHash("sha256").update(uid + ":" + code + ":" + (process.env.OWNER_EMAIL || "bw")).digest("hex");
const okPhone = (p) => /^234[0-9]{10}$/.test(String(p || ""));
const today = () => new Date().toISOString().slice(0, 10);

async function findUser(phone) {
  try { return await C.admin.auth().getUserByEmail(await C.phoneEmail(phone)); } catch (e) { return null; }
}
async function bump(path, limit, windowMs) {
  const t = await C.db.ref(path).transaction((v) => {
    v = v || { n: 0, t: Date.now() };
    if (Date.now() - v.t > windowMs) v = { n: 0, t: Date.now() };
    if (v.n >= limit) return undefined; v.n++; return v;
  });
  return t.committed;
}

exports.phoneResetStart = functions.https.onRequest(async (req, res) => {
  if (C.cors(req, res)) return;
  if (req.method !== "POST") { res.status(405).json({ ok: false }); return; }
  const phone = String((req.body || {}).phone || "");
  if (!okPhone(phone)) { res.status(400).json({ ok: false, error: "bad" }); return; }
  try {
    const s = await C.cfg();
    if (s.phoneReset === false) { res.status(403).json({ ok: false, error: "off" }); return; }
    const user = await findUser(phone);
    if (user) {
      const prof = (await C.db.ref("users/" + user.uid).get()).val() || {};
      if (prof.status !== "suspended" && prof.phone === phone
        && await bump("resetSms/" + user.uid, 3, 3600000) && await bump("resetSmsDay/" + today(), 300, 86400000)) {
        const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
        await C.db.ref("resetCodes/" + user.uid).set({ h: hash(user.uid, code), t: Date.now(), n: 0 });
        const r = await sendSms(phone, "Arrival: your password reset code is " + code + ". It works for 10 minutes. Do not share it.", s);
        await C.note("sms", r.ok, r.ok ? "reset code sent" : r.error);
        if (!r.ok) { res.status(502).json({ ok: false, error: "send" }); return; }
      }
    }
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ ok: false, error: "server" }); }
});

exports.phoneResetFinish = functions.https.onRequest(async (req, res) => {
  if (C.cors(req, res)) return;
  if (req.method !== "POST") { res.status(405).json({ ok: false }); return; }
  const b = req.body || {}, phone = String(b.phone || ""), code = String(b.code || ""), pw = String(b.password || "");
  if (!okPhone(phone) || !/^[0-9]{6}$/.test(code) || pw.length < 8 || pw.length > 100) { res.status(400).json({ ok: false, error: "bad" }); return; }
  try {
    const user = await findUser(phone);
    if (!user) { res.status(400).json({ ok: false, error: "code" }); return; }
    const ref = C.db.ref("resetCodes/" + user.uid), rec = (await ref.get()).val();
    if (!rec || Date.now() - rec.t > 600000 || rec.n >= 5) { res.status(400).json({ ok: false, error: "code" }); return; }
    if (!C.safeEq(rec.h, hash(user.uid, code))) { await C.db.ref("resetCodes/" + user.uid + "/n").set(rec.n + 1); res.status(400).json({ ok: false, error: "code" }); return; }
    const prof = (await C.db.ref("users/" + user.uid).get()).val() || {};
    if (prof.status === "suspended") { res.status(403).json({ ok: false, error: "suspended" }); return; }
    await C.admin.auth().updateUser(user.uid, { password: pw });
    await ref.remove();
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ ok: false, error: "server" }); }
});

};

/* ---- functions/smile.js ---- */
__def["functions/smile.js"] = function (module, exports, require) {
/* Smile ID helpers for Arrival. Add to functions/index.js:   Object.assign(exports, require("./smile"));
   Uses the keys you saved in the owner admin page (Setup > Driver identity). Nothing secret lives in this file.
   firebase-functions v1, Node 20 (global fetch). */
const functions = require("firebase-functions/v1");
const admin = require("firebase-admin");
const crypto = require("crypto");
if (!admin.apps.length) admin.initializeApp();
const db = () => admin.database();

async function keys() {
  const [c, k] = await Promise.all([db().ref("config/kyc").once("value"), db().ref("connections/smileid").once("value")]);
  return { cfg: c.val() || {}, key: k.val() || {} };
}
/* Smile ID signature (documented for webhooks): base64( HMAC-SHA256( apiKey, timestamp + partnerId + "sid_request" ) ) */
function sign(apiKey, partnerId, ts) { return crypto.createHmac("sha256", apiKey).update(ts + partnerId + "sid_request").digest("base64"); }
function same(a, b) { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); }

/* 1. The app asks for a verification link for the signed-in driver. */
exports.smileStart = functions.https.onRequest(async (req, res) => {
  res.set("Access-Control-Allow-Origin", "*"); res.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
  if (req.method === "OPTIONS") return res.status(204).send("");
  try {
    const m = /^Bearer (.+)$/.exec(req.get("Authorization") || ""); if (!m) return res.status(401).json({ error: "Sign in first." });
    const uid = (await admin.auth().verifyIdToken(m[1])).uid;
    const u = (await db().ref("users/" + uid).once("value")).val();
    if (!u || !u.driver) return res.status(403).json({ error: "Only drivers can verify." });
    const { cfg, key } = await keys();
    if (!cfg.on || !key.apiKey || !key.partnerId || !cfg.hosted) return res.status(503).json({ error: "Identity check is not switched on yet." });
    const ts = new Date().toISOString(), base = cfg.env === "production" ? "https://api.smileidentity.com" : "https://testapi.smileidentity.com";
    const body = { source_sdk: "rest_api", source_sdk_version: "1.0.0", signature: sign(key.apiKey, key.partnerId, ts), timestamp: ts, partner_id: key.partnerId, user_id: uid, job_id: "bw-" + uid + "-" + Date.now(), product: "biometric_kyc", callback_url: "https://" + req.get("host") + "/smileCallback" };
    const r = await fetch(base + "/v1/token", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.token) { console.error("smile token", r.status, JSON.stringify(j).slice(0, 300)); return res.status(502).json({ error: "Smile ID did not give a link. Try again later." }); }
    return res.json({ url: String(cfg.hosted).replace("{token}", encodeURIComponent(j.token)) });
  } catch (e) { console.error(e); return res.status(500).json({ error: "Something went wrong." }); }
});

/* 2. Smile ID posts the result here. Set this address as the callback in your Smile ID portal too. */
exports.smileCallback = functions.https.onRequest(async (req, res) => {
  try {
    if (req.method !== "POST") return res.status(405).send("");
    const sig = req.get("Response-Signature"), ts = req.get("Response-Timestamp"), jobId = req.get("smileid-job-id"), uid = req.get("user-id") || (req.body && req.body.PartnerParams && req.body.PartnerParams.user_id);
    const { cfg, key } = await keys();
    if (!sig || !ts || !key.apiKey || !key.partnerId) return res.status(401).send("");
    if (Math.abs(Date.now() - Date.parse(ts)) > 5 * 60 * 1000) return res.status(401).send("old");
    if (!same(sign(key.apiKey, key.partnerId, ts), sig)) return res.status(401).send("bad signature");
    if (!uid || !/^[A-Za-z0-9]{10,40}$/.test(uid)) return res.status(200).send("ignored");
    const b = req.body || {}, code = String(b.ResultCode || ""), pass = String(cfg.passCodes || "").split(",").map((x) => x.trim()).filter(Boolean);
    const status = b.IsFinalResult === false || b.IsFinalResult === "false" ? "waiting" : pass.indexOf(code) > -1 ? "passed" : "review";
    /* Only a short summary is kept. No images or ID numbers are copied from the payload. */
    await db().ref("driverKyc/" + uid).set({ status, code: code.slice(0, 10), text: String(b.ResultText || "").slice(0, 120), jobId: String(jobId || b.SmileJobID || "").slice(0, 60), t: Date.now() });
    return res.status(200).send("ok");
  } catch (e) { console.error(e); return res.status(500).send(""); }
});

};

/* ---- functions/sms.js ---- */
__def["functions/sms.js"] = function (module, exports, require) {
/* SMS helper (Twilio, or Termii as the alternative). Keys come from admin Setup. Phones never hold these keys.
   - Trip texts (driver accepted / arrived / trip finished) when the owner switches "SMS trip alerts" on.
   - An SMS to the owner's number when someone presses SOS (owner switch).
   - Phone check codes (Twilio Verify) for signed-in users: otpStart / otpCheck (owner switch, not used by the app yet). */
const functions = require("firebase-functions/v1");
const C = require("./lib/common");
const { sendSms } = require("./lib/smsend");

async function phoneOf(uid) { return (await C.db.ref("users/" + uid + "/phone").get()).val(); }
async function once(key) { const t = await C.db.ref("smsLog/" + C.safeKey(key)).transaction((v) => (v ? undefined : Date.now())); return t.committed; }
async function textUser(uid, key, text, settings) {
  if (settings.smsOnlyIfNoPush !== false && (await C.db.ref("pushTokens/" + uid + "/token").get()).exists()) return;
  if (!(await once(key))) return;
  const ph = await phoneOf(uid); if (!ph) return;
  const r = await sendSms(ph, text, settings);
  await C.note("sms", r.ok, r.ok ? "sent: " + key : r.error);
}
function tripEvents(a, b) {
  const out = [];
  if (b.riderId) {
    if (a.status === "requested" && b.status === "accepted") out.push([b.riderId, "accepted", "Arrival: a driver accepted your request and is on the way."]);
    if (a.status !== "arrived" && b.status === "arrived") out.push([b.riderId, "arrived", "Arrival: your driver has arrived."]);
    if (a.status !== "done" && b.status === "done") out.push([b.riderId, "done", "Arrival: your trip is complete. Thank you for riding."]);
  }
  if (b.driverId && a.status !== "cancelled" && b.status === "cancelled") out.push([b.driverId, "cancelled", "Arrival: the customer cancelled this trip."]);
  return out;
}
exports.onTripSms = functions.database.ref("/orders/{id}").onUpdate(async (change, ctx) => {
  const s = await C.cfg(); if (s.smsAlerts !== true) return null;
  for (const [uid, ev, text] of tripEvents(change.before.val() || {}, change.after.val() || {})) await textUser(uid, ctx.params.id + "_" + ev, text, s);
  return null;
});
exports.onSosSms = functions.database.ref("/sos/{id}").onCreate(async (snap, ctx) => {
  const s = await C.cfg(); if (s.sosSms !== true || !s.ownerPhone) return null;
  if (!(await once("sos_" + ctx.params.id))) return null;
  const r = await sendSms(s.ownerPhone, "Arrival SOS: someone pressed the SOS button. Open the admin page now.", s);
  await C.note("sms", r.ok, r.ok ? "SOS text sent" : r.error);
  return null;
});

async function verifyCall(path, form) {
  const k = await C.conn("twilio");
  if (!k.accountSid || !k.authToken || !k.verifyServiceSid) return { ok: false, error: "notset" };
  const r = await C.jf("https://verify.twilio.com/v2/Services/" + encodeURIComponent(k.verifyServiceSid) + path, { method: "POST",
    headers: { Authorization: "Basic " + Buffer.from(k.accountSid + ":" + k.authToken).toString("base64"), "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) });
  return { ok: r.ok, json: r.json };
}
exports.otpStart = functions.https.onRequest(async (req, res) => {
  if (C.cors(req, res)) return;
  const w = await C.who(req); if (!w) { res.status(401).json({ ok: false }); return; }
  const s = await C.cfg(); if (s.otpEnabled !== true) { res.status(403).json({ ok: false, error: "off" }); return; }
  const to = C.e164(await phoneOf(w.uid)); if (!to) { res.status(400).json({ ok: false, error: "nophone" }); return; }
  const lg = await C.db.ref("otpLog/" + w.uid).transaction((v) => { v = v || { n: 0, t: Date.now() }; if (Date.now() - v.t > 3600000) v = { n: 0, t: Date.now() }; if (v.n >= 5) return undefined; v.n++; return v; });
  if (!lg.committed) { res.status(429).json({ ok: false, error: "wait" }); return; }
  const r = await verifyCall("/Verifications", { To: to, Channel: "sms" });
  res.status(r.ok ? 200 : 502).json({ ok: r.ok });
});
exports.otpCheck = functions.https.onRequest(async (req, res) => {
  if (C.cors(req, res)) return;
  const w = await C.who(req); if (!w) { res.status(401).json({ ok: false }); return; }
  const code = String((req.body || {}).code || ""); if (!/^[0-9]{4,8}$/.test(code)) { res.status(400).json({ ok: false }); return; }
  const to = C.e164(await phoneOf(w.uid)); if (!to) { res.status(400).json({ ok: false }); return; }
  const r = await verifyCall("/VerificationCheck", { To: to, Code: code });
  const good = !!(r.ok && r.json && r.json.status === "approved");
  if (good) await C.db.ref("phoneVerified/" + w.uid).set(Date.now());
  res.json({ ok: good });
});

};

/* ---- functions/tracker.js ---- */
__def["functions/tracker.js"] = function (module, exports, require) {
/* Vehicle tracker bridge (Traccar).
   Two ways in, both end in /trackerLive/<driver>, which the admin and staff pages already read:
   1) trackerIngest: your Traccar server pushes every position to this web address (needs the "bridge password" from admin Setup).
   2) trackerPull: every 2 minutes Arrival asks your Traccar server for the latest positions (needs the server address and API token).
   A tracker is matched to a driver by the tracker ID the admin typed on the driver's card (Drivers tab). */
const functions = require("firebase-functions/v1");
const C = require("./lib/common");
const P = require("./lib/pure");
const { idMap, store, pull } = require("./lib/tracklib");

exports.trackerIngest = functions.https.onRequest(async (req, res) => {
  try {
    const c = await C.conn("tracker");
    if (!c.bridgeKey) { res.status(503).json({ ok: false, error: "bridge password not set" }); return; }
    const key = req.query.key || (req.get ? req.get("x-bw-key") : "");
    if (!key || !C.safeEq(key, c.bridgeKey)) { res.status(401).json({ ok: false }); return; }
    const p = P.parseIngest(req.body, req.query);
    if (!p) { res.status(400).json({ ok: false, error: "unreadable" }); return; }
    const r = await store(p, await idMap());
    await C.note("tracker", true, r.stored ? "position stored" : "skipped: " + r.reason);
    res.status(200).json({ ok: true, stored: r.stored, reason: r.reason || null });
  } catch (e) { console.error(e); await C.note("tracker", false, String(e.message || e)); res.status(500).json({ ok: false }); }
});

exports.trackerPull = functions.pubsub.schedule("every 2 minutes").onRun(async () => {
  const s = await C.cfg(); if (s.trackerPull === false) return null;
  const c = await C.conn("tracker"); if (!c.serverUrl || !c.apiToken) return null;
  try { const r = await pull(); await C.note("tracker", r.ok, r.msg); } catch (e) { console.error(e); await C.note("tracker", false, String(e.message || e)); }
  return null;
});

};

/* ---- functions/lib/autopay.js ---- */
__def["functions/lib/autopay.js"] = function (module, exports, require) {
/* Automatic payment checking for customer orders paid through Paystack bank transfer.
   A verified payment is matched to its order and checked: paid in naira, exact amount, order still waiting, customer's account
   active, the sender's name on the transfer matches the customer's name, pick-up and drop-off set, chosen driver approved.
   All correct and automatic approval ON -> the money is marked as held and the trip opens to drivers (nothing is released to anyone).
   Anything else -> the payment waits in the admin page with the reasons. Nothing here pays out money. */
const C = require("./common");
const P = require("./pure");
const { notice } = require("./notice");

const alertKey = (ref) => C.safeKey(ref);

async function findOrder(tx, reference) {
  const md = tx.metadata && typeof tx.metadata === "object" ? tx.metadata : {};
  let id = typeof md.orderId === "string" && /^[-_A-Za-z0-9]{10,40}$/.test(md.orderId) ? md.orderId : null;
  if (!id) {
    const m = /^BW([A-Za-z0-9]+?)X[0-9]*$/.exec(String(reference || ""));
    if (m) {
      const q = (await C.db.ref("orders").orderByChild("status").equalTo("requested").get()).val() || {};
      id = Object.keys(q).find((k) => P.compactId(k) === m[1]) || null;
    }
  }
  if (!id) return null;
  const o = (await C.db.ref("orders/" + id).get()).val();
  return o ? Object.assign({ id }, o) : null;
}

async function approve(o, tx, reference, sender) {
  const t = Date.now(), due = P.orderDue(o);
  await C.db.ref("staffPayConfirms/" + o.id).set({ by: "assistant", byName: "Assistant (automatic)", amount: due, note: ("Paystack " + reference + ", sender " + sender).slice(0, 300), t });
  await C.db.ref("orders/" + o.id + "/pay").update({ status: "held", confirmedAt: t, ref: String(reference).slice(0, 60), auto: true });
  await C.db.ref("orders/" + o.id + "/updatedAt").set(t);
  await C.db.ref("openRequests/" + o.id).set(P.openRequestFor(o, t));
}

/* Returns "approved", "review", "unmatched", or "manual" (automatic approval switched off). onlyUid limits it to that customer's own order. */
async function handleOrderPayment(tx, reference, settings, onlyUid) {
  const key = alertKey(reference), o = await findOrder(tx, reference);
  const base = { ref: String(reference).slice(0, 60), amount: Number(tx.amount) / 100, channel: String(tx.channel || "").slice(0, 20), sender: String((tx.authorization && (tx.authorization.sender_name || tx.authorization.account_name)) || "").slice(0, 60), t: Date.now() };
  const money = (n) => "NGN " + Math.round(Number(n) || 0).toLocaleString("en-US");
  if (!o) {
    await C.db.ref("paymentAlerts/" + key).set(Object.assign(base, { status: "unmatched", reasons: ["No order was found for this payment."] }));
    await notice({ key: "pay_" + key, type: "payment_review", sev: "high", sms: true, ref: key, text: "A payment of " + money(base.amount) + " came in but no order matches it." });
    return "unmatched";
  }
  if (onlyUid && o.riderId !== onlyUid) return "not_yours";
  const [rider, driver] = await Promise.all([C.db.ref("users/" + o.riderId).get(), o.toDriver ? C.db.ref("users/" + o.toDriver).get() : Promise.resolve(null)]);
  const r = P.assessOrderPayment(tx, o, rider.val(), driver ? driver.val() : null);
  const rec = Object.assign(base, { orderId: o.id, riderId: o.riderId, code: String(o.id).replace(/[^a-z0-9]/gi, "").slice(-5).toUpperCase(), rider: String((rider.val() || {}).name || "").slice(0, 60), reasons: r.checks.filter((c) => !c.ok).map((c) => c.t) });
  const who = rec.rider || "a customer";
  if (!r.ok) {
    await C.db.ref("paymentAlerts/" + key).set(Object.assign(rec, { status: "review" }));
    await notice({ key: "pay_" + key, type: "payment_review", sev: "high", sms: true, uid: o.riderId, orderId: o.id, ref: key, text: money(base.amount) + " from " + (base.sender || "an unknown sender") + " for " + who + " needs your look: " + rec.reasons.join(" ") });
    return "review";
  }
  if (settings.autoApprove === false) {
    await C.db.ref("paymentAlerts/" + key).set(Object.assign(rec, { status: "review", reasons: ["Automatic approval is switched off."] }));
    await notice({ key: "pay_" + key, type: "payment_review", sev: "high", sms: true, uid: o.riderId, orderId: o.id, ref: key, text: money(base.amount) + " for " + who + " passed every check. Automatic approval is off, so it waits for you." });
    return "manual";
  }
  await approve(o, tx, reference, r.sender);
  await C.db.ref("paymentAlerts/" + key).set(Object.assign(rec, { status: "approved", reasons: [] }));
  await notice({ key: "pay_" + key, type: "payment_ok", sev: "low", sms: false, uid: o.riderId, orderId: o.id, ref: key, text: "Approved automatically: " + money(base.amount) + " from " + base.sender + " for " + who + ", code " + rec.code + ". The trip is open to drivers." });
  return "approved";
}
module.exports = { handleOrderPayment, findOrder };

};

/* ---- functions/lib/common.js ---- */
__def["functions/lib/common.js"] = function (module, exports, require) {
/* Shared helpers for the Blue Wolf cloud helpers. Keys are read from the owner-only /connections/* nodes at run time;
   nothing secret is stored in these files. The owner's login email comes from the OWNER_EMAIL setting made at deploy time. */
const admin = require("firebase-admin");
const crypto = require("crypto");
if (!admin.apps.length) admin.initializeApp();
const db = admin.database();
const OWNER = String(process.env.OWNER_EMAIL || "").trim().toLowerCase();

const conn = async (n) => (await db.ref("connections/" + n).get()).val() || {};
const cfg = async () => (await db.ref("helperConfig").get()).val() || {};
async function note(name, ok, msg) {
  try { await db.ref("helperStatus/" + name).update({ ok: !!ok, msg: String(msg || "").slice(0, 200), t: Date.now() }); } catch (e) { /* status only */ }
}
async function jf(url, opts) {
  const r = await fetch(url, opts);
  const text = await r.text();
  let j; try { j = JSON.parse(text); } catch (e) { j = { raw: text.slice(0, 300) }; }
  return { ok: r.ok, status: r.status, json: j };
}
function e164(phone) {
  const p = String(phone || "").replace(/[^0-9]/g, "");
  if (/^234[0-9]{10}$/.test(p)) return "+" + p;
  if (/^0[0-9]{10}$/.test(p)) return "+234" + p.slice(1);
  return null;
}
function bearer(req) {
  const h = String((req.get ? req.get("authorization") : (req.headers || {}).authorization) || "");
  const m = /^Bearer (.+)$/.exec(h); return m ? m[1] : null;
}
async function who(req) {
  const t = bearer(req); if (!t) return null;
  try { const d = await admin.auth().verifyIdToken(t); return { uid: d.uid, email: String(d.email || "").toLowerCase() }; } catch (e) { return null; }
}
async function isOwner(req) { const w = await who(req); return w && OWNER && w.email === OWNER ? w : null; }
function cors(req, res) {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  if (req.method === "OPTIONS") { res.status(204).send(""); return true; }
  return false;
}
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function km(a, b) {
  const R = 6371, r = (x) => (x * Math.PI) / 180;
  const dLat = r(b.lat - a.lat), dLng = r(b.lng - a.lng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
function addMonths(ts, n) { const d = new Date(ts); d.setMonth(d.getMonth() + n); return d.getTime(); }
function safeKey(s) { return String(s).replace(/[.$#\[\]\/]/g, "_").slice(0, 120); }
function baseUrl() { if (process.env.HELPER_BASE_URL) return String(process.env.HELPER_BASE_URL).replace(/\/+$/, ""); return "https://" + (process.env.FUNCTION_REGION || "us-central1") + "-" + (process.env.GCLOUD_PROJECT || "YOUR-PROJECT") + ".cloudfunctions.net"; }
async function phoneEmail(phone) { const g = Number((await db.ref("phoneGen/" + phone).get()).val()) || 0; return phone + (g > 0 ? "-r" + g : "") + "@users.bluewolf.app"; }
module.exports = { phoneEmail, admin, db, OWNER, conn, cfg, note, jf, e164, bearer, who, isOwner, cors, safeEq, km, addMonths, safeKey, baseUrl };

};

/* ---- functions/lib/inslib.js ---- */
__def["functions/lib/inslib.js"] = function (module, exports, require) {
/* Insurance order helpers shared by the triggers and the connection test. */
const C = require("./common");
const P = require("./pure");

async function submit(id) {
  const ref = C.db.ref("insuranceOrders/" + id), o = (await ref.get()).val();
  if (!o) return { ok: false, msg: "order not found" };
  if (o.status === "bought") return { ok: true, msg: "already bought" };
  const k = await C.conn("insurer");
  if (!k.apiUrl || !k.apiKey) return { ok: false, msg: "insurer address or key not saved" };
  if (!/^https:\/\//.test(k.apiUrl)) return { ok: false, msg: "insurer address must start with https://" };
  const headers = { "Content-Type": "application/json" };
  if (k.authHeader) headers[k.authHeader] = k.apiKey; else headers.Authorization = "Bearer " + k.apiKey;
  let r;
  try { r = await C.jf(k.apiUrl, { method: "POST", headers, body: JSON.stringify(P.insurancePayload(o, id, C.baseUrl() + "/insurerCallback")) }); }
  catch (e) { await ref.update({ status: "failed", error: "network: " + String(e.message || e).slice(0, 80), triedAt: Date.now() }); return { ok: false, msg: "could not reach the insurer" }; }
  if (!r.ok) { await ref.update({ status: "failed", error: "insurer answered " + r.status, triedAt: Date.now() }); return { ok: false, msg: "insurer answered " + r.status }; }
  const policy = P.policyFrom(r.json);
  if (policy) await ref.update({ status: "bought", policyNumber: String(policy).slice(0, 60), boughtAt: Date.now(), triedAt: Date.now(), error: null });
  else await ref.update({ status: "submitted", triedAt: Date.now(), error: null });
  return { ok: true, msg: policy ? "bought, policy " + policy : "sent, waiting for the insurer to confirm" };
}

async function queue(uid, from, until, months, source) {
  const u = (await C.db.ref("users/" + uid).get()).val() || {}, d = u.driver || {};
  const id = C.safeKey(uid + "_" + until);
  const t = await C.db.ref("insuranceOrders/" + id).transaction((v) => (v ? undefined : {
    uid, name: u.name || "", phone: u.phone || "", vehicle: d.vehicle || "", plate: d.plate || "", tier: d.tier || "",
    months: Math.max(1, months || 1), from, until, source, status: "queued", createdAt: Date.now() }));
  if (t.committed && (await C.cfg()).insuranceAuto === true) { const r = await submit(id); await C.note("insurance", r.ok, r.msg); }
  else if (t.committed) await C.note("insurance", true, "order waiting for you in the admin page");
  return id;
}

module.exports = { submit, queue };

};

/* ---- functions/lib/notice.js ---- */
__def["functions/lib/notice.js"] = function (module, exports, require) {
/* The Assistant tells the owner first. Every notice is written to /ownerNotices (shown on the admin page) and, for the important ones,
   sent as a text message to the owner's phone when "text me" is on. A notice with the same key is only sent once. */
const C = require("./common");
const { sendSms } = require("./smsend");

async function notice(n) {
  const t = await C.db.ref("ownerNotices/" + C.safeKey(n.key)).transaction((v) => (v ? undefined : { type: n.type, sev: n.sev || "med", uid: n.uid || null, text: String(n.text).slice(0, 400), t: Date.now(), read: false, orderId: n.orderId || null, ref: n.ref || null }));
  if (!t.committed) return false;
  const s = await C.cfg();
  if (n.sms && s.noticeSms !== false && s.ownerPhone) {
    const r = await sendSms(s.ownerPhone, "Blue Wolf: " + String(n.text).slice(0, 120) + " Open the admin page.", s);
    await C.note("sms", r.ok, r.ok ? "owner notice sent" : r.error);
  }
  return true;
}
/* Flags an account (a flag is only a mark you can see and clear; nothing is suspended or blocked). */
async function flagAccount(uid, note) {
  const ref = C.db.ref("adminNotes/" + uid), cur = (await ref.get()).val() || {};
  if (cur.flagged === true) return false;
  await ref.set({ flagged: true, note: ("Auto: " + note).slice(0, 200), at: Date.now(), auto: true });
  return true;
}
module.exports = { notice, flagAccount };

};

/* ---- functions/lib/pure.js ---- */
__def["functions/lib/pure.js"] = function (module, exports, require) {
/* Pure helpers (no database, no network) so they can be tested on their own. */
const crypto = require("crypto");

function km(a, b) {
  const R = 6371, r = (x) => (x * Math.PI) / 180;
  const dLat = r(b.lat - a.lat), dLng = r(b.lng - a.lng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
function safeEq(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function signOk(raw, sig, secret) {
  if (!raw || !sig || !secret) return false;
  return safeEq(crypto.createHmac("sha512", secret).update(raw).digest("hex"), String(sig).toLowerCase());
}

/* ---------- GPS cleaning ---------- */
const BOX = { minLat: 3.5, maxLat: 14.2, minLng: 2.4, maxLng: 15.0 };   /* a box around Nigeria */
function geoBad(p) {
  if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lng)) return "invalid";
  if (Math.abs(p.lat) < 0.0001 && Math.abs(p.lng) < 0.0001) return "zero";
  if (p.lat < BOX.minLat || p.lat > BOX.maxLat || p.lng < BOX.minLng || p.lng > BOX.maxLng) return "outside";
  return null;
}
/* prev and cur are {lat, lng, t} with t in milliseconds. Returns {ok, reason, still}. */
function cleanPoint(prev, cur, o) {
  o = o || {};
  const maxKmh = o.maxKmh || 160, now = o.now || Date.now();
  const bad = geoBad(cur); if (bad) return { ok: false, reason: bad };
  if (!Number.isFinite(cur.t)) return { ok: false, reason: "invalid" };
  if (cur.t > now + 120000) return { ok: false, reason: "future" };
  if (now - cur.t > 600000) return { ok: false, reason: "stale" };
  if (prev && Number.isFinite(prev.t)) {
    if (cur.t <= prev.t) return { ok: false, reason: "old" };
    const dt = cur.t - prev.t, d = km(prev, cur);
    if (dt < 600000 && dt >= 1000 && d > 0.05 && d / (dt / 3600000) > maxKmh) return { ok: false, reason: "jump" };
    if (d < 0.008 && dt < 30000) return { ok: true, still: true };
  }
  return { ok: true };
}
/* trail strings look like "lat,lng,seconds;lat,lng,seconds" */
function parseTrail(batches) {
  const pts = [];
  (batches || []).forEach((s) => String(s || "").split(";").forEach((r) => {
    const a = r.split(",").map(Number);
    if (a.length >= 3 && a.every(Number.isFinite)) pts.push({ lat: a[0], lng: a[1], t: a[2] });
  }));
  return pts.sort((x, y) => x.t - y.t);
}
function cleanTrail(pts, o) {
  o = o || {};
  const maxKmh = o.maxKmh || 160;
  let rawKm = 0, cleanKm = 0, jumps = 0, bad = 0, kept = 0, last = null, prevRaw = null;
  pts.forEach((p) => {
    if (prevRaw) rawKm += km(prevRaw, p);
    prevRaw = p;
    if (geoBad(p)) { bad++; return; }
    if (!last) { last = p; kept++; return; }
    const dt = p.t - last.t; if (dt <= 0) { bad++; return; }
    const d = km(last, p);
    if (d / (dt / 3600) > maxKmh && d > 0.05) { jumps++; return; }
    if (d >= 0.005) cleanKm += d;
    last = p; kept++;
  });
  return { rawKm: Math.round(rawKm * 100) / 100, cleanKm: Math.round(cleanKm * 100) / 100, jumps, bad, kept, total: pts.length };
}

/* ---------- Tracker messages ---------- */
function toMs(v) {
  if (v == null || v === "") return null;
  if (typeof v === "number" || /^[0-9.]+$/.test(String(v))) { const n = Number(v); return n < 1e12 ? n * 1000 : n; }
  const t = Date.parse(v); return Number.isFinite(t) ? t : null;
}
/* Accepts Traccar's "forward as JSON" body, the OsmAnd style query, or a plain {id, lat, lng, speed, t}. Speed is stored as km/h. */
function parseIngest(body, query) {
  body = body || {}; query = query || {};
  if (body.position && body.device) {
    const p = body.position, d = body.device;
    return { id: String(d.uniqueId || ""), lat: Number(p.latitude), lng: Number(p.longitude), speed: Math.round((Number(p.speed) || 0) * 1.852 * 10) / 10, t: toMs(p.fixTime || p.deviceTime), valid: p.valid !== false };
  }
  const q = Object.assign({}, query, body);
  const id = q.id || q.deviceid || q.uniqueId;
  const lat = q.lat != null ? q.lat : q.latitude, lng = q.lon != null ? q.lon : q.lng != null ? q.lng : q.longitude;
  if (id == null || lat == null || lng == null) return null;
  const knots = query.lat != null && query.lon != null && body.lat == null;       /* OsmAnd style sends knots */
  const sp = Number(q.speed) || 0;
  return { id: String(id), lat: Number(lat), lng: Number(lng), speed: Math.round((knots ? sp * 1.852 : sp) * 10) / 10, t: toMs(q.timestamp != null ? q.timestamp : q.t) || Date.now(), valid: true };
}

/* ---------- Insurance ---------- */
function insurancePayload(o, id, callbackUrl) {
  return {
    reference: id,
    driver: { name: o.name || "", phone: o.phone || "" },
    vehicle: { type: o.tier || "", description: o.vehicle || "", plate: o.plate || "" },
    cover: { from: new Date(o.from).toISOString(), until: new Date(o.until).toISOString(), months: o.months || 1 },
    callbackUrl,
  };
}
function policyFrom(j) {
  if (!j || typeof j !== "object") return null;
  const d = j.data && typeof j.data === "object" ? j.data : {};
  return j.policyNumber || j.policy_number || j.policyNo || d.policyNumber || d.policy_number || null;
}
function monthRangeLagos(now) {
  /* Lagos is UTC+1 all year. Returns the start of last month, this month and next month as UTC milliseconds. */
  const d = new Date(now + 3600000), y = d.getUTCFullYear(), m = d.getUTCMonth();
  const at = (yy, mm) => Date.UTC(yy, mm, 1) - 3600000;
  return { prev: at(y, m - 1), cur: at(y, m), next: at(y, m + 1) };
}


/* ---------- Automatic payment checks ---------- */
const TITLES = new Set(["MR", "MRS", "MISS", "MS", "CHIEF", "ENGR", "DR", "PROF", "ALHAJI", "ALHAJA", "HON", "PST", "BARR", "MALLAM", "MAL", "SIR", "MADAM", "OLORI", "OLOGBO"]);
function nameTokens(s) {
  return String(s || "").toUpperCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^A-Z ]/g, " ").split(/\s+/).filter((t) => t.length >= 2 && !TITLES.has(t));
}
function lev(a, b) {
  const m = a.length, n = b.length, d = [];
  for (let i = 0; i <= m; i++) { d[i] = [i]; }
  for (let j = 1; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[m][n];
}
function sameTok(a, b) { return a === b || (a.length >= 5 && b.length >= 5 && lev(a, b) <= 1); }
/* The sender on the bank transfer must be the account holder: at least two name parts in common, in any order. */
function nameMatch(sender, rider) {
  const A = nameTokens(sender), B = nameTokens(rider);
  if (B.length < 2 || A.length < 2) return false;
  let hit = 0; B.forEach((tb) => { if (A.some((ta) => sameTok(ta, tb))) hit++; });
  return hit >= 2;
}
function orderDue(o) { return Number((o.pay && o.pay.amount) || (Number(o.fare || 0) + Number(o.itemsTotal || 0))); }
const okNum = (n) => typeof n === "number" && Number.isFinite(n) && n !== 0;
function tripProblems(o, driver) {
  const p = [];
  if (!String(o.pickup || "").trim() || !okNum(o.pLat) || !okNum(o.pLng)) p.push("No pick-up location on this trip.");
  if (!String(o.dropoff || "").trim() || !okNum(o.dLat) || !okNum(o.dLng)) p.push("No drop-off location on this trip.");
  if (o.toDriver && (!driver || driver.driverStatus !== "approved" || driver.status !== "active")) p.push("The chosen driver is not approved.");
  return p;
}
/* tx is the verified Paystack payment, o the order, rider the customer's account, driver the chosen driver's account (or null).
   Returns the list of checks and whether all of them passed. */
function assessOrderPayment(tx, o, rider, driver) {
  const checks = [], add = (ok, t) => checks.push({ ok: !!ok, t });
  const auth = tx.authorization || {}, sender = auth.sender_name || auth.account_name || "";
  add(!!o && o.status === "requested" && o.pay && o.pay.status === "awaiting", "The order is still waiting for its payment.");
  if (!o) return { checks, ok: false, sender };
  const due = orderDue(o);
  add(tx.currency === "NGN" || !tx.currency, "Paid in naira.");
  add(Math.round(due * 100) === Number(tx.amount), "Amount paid is " + (Number(tx.amount) / 100) + " and the order needs " + due + ".");
  add(!!rider && rider.status === "active", "The customer's account is active.");
  add(!!sender, sender ? "Sender name on the transfer: " + sender + "." : "The bank did not give the sender's name.");
  add(!!sender && !!rider && nameMatch(sender, rider.name), sender ? "Sender name matches the customer's name (" + (rider && rider.name || "") + ")." : "The sender's name could not be compared.");
  const pr = tripProblems(o, driver);
  if (pr.length) pr.forEach((x) => add(false, x)); else add(true, "Pick-up and drop-off are set, and the chosen driver (if any) is approved.");
  return { checks, ok: checks.every((c) => c.ok), sender };
}
function openRequestFor(o, t) {
  const near = (n) => Math.round(n * 1000) / 1000;
  const hint = /^(Pin on map|My location)/.test(o.pickup || "") ? "Near " + near(o.pLat) + ", " + near(o.pLng) : o.pickup;
  const rd = { type: o.type, riderId: o.riderId, pickupHint: String(hint).slice(0, 80), pickupLat: near(o.pLat), pickupLng: near(o.pLng), km: o.km || 0, fare: o.fare,
    item: o.type === "delivery" ? (o.item || "") : "", size: o.size || "", vType: o.vType || "", pax: o.pax > 1 ? o.pax : 1,
    list: (o.type === "shop" || o.type === "market") ? (o.list || "") : "", budget: o.budget || 0, createdAt: t };
  if (o.toDriver) rd.toDriver = o.toDriver;
  if (o.thumb) rd.thumb = o.thumb;
  if (o.type === "market") { rd.shopName = String(o.shopName || "").slice(0, 60); rd.itemsTotal = o.itemsTotal || 0; }
  return rd;
}
function compactId(id) { return String(id || "").replace(/[^A-Za-z0-9]/g, ""); }


/* ---------- Fraud watch ---------- */
const DAY = 864e5, WEEK = 7 * DAY;
/* Looks for things the owner should know about. Returns [{key, type, sev, uid, text, flag}]; flag = true means the account is also flagged. */
function fraudFindings(orders, alerts, gps, now) {
  const out = [], seen = {}, paidFor = new Set(), claims = {}, cancels = {}, reviews = {};
  Object.keys(alerts || {}).forEach((k) => { const a = alerts[k]; if (a && a.orderId) paidFor.add(a.orderId); });
  Object.keys(orders || {}).forEach((id) => {
    const o = orders[id]; if (!o || !o.riderId) return;
    const cl = o.pay && o.pay.claimed, unpaid = o.pay && o.pay.status === "awaiting";
    if (cl && unpaid && !paidFor.has(id) && now - cl > 20 * 60000) {
      const old = now - cl > DAY;
      if (old && now - cl < WEEK) claims[o.riderId] = (claims[o.riderId] || 0) + 1;
      out.push({ key: "claim_" + id, type: "fake_claim", sev: "med", uid: o.riderId, text: "A customer says they paid " + (o.pay.amount || o.fare) + " (order code " + String(id).replace(/[^a-z0-9]/gi, "").slice(-5).toUpperCase() + ") but no payment has been found.", flag: false, _old: old });
    }
    if (o.status === "cancelled" && now - (o.createdAt || 0) < WEEK) cancels[o.riderId] = (cancels[o.riderId] || 0) + 1;
  });
  Object.keys(claims).forEach((u) => { if (claims[u] >= 2) out.push({ key: "claims_" + u + "_" + Math.floor(now / WEEK), type: "fake_claim_repeat", sev: "high", uid: u, text: "This customer said they paid " + claims[u] + " times in a week but no payment was ever found.", flag: true }); });
  Object.keys(alerts || {}).forEach((k) => { const a = alerts[k]; if (a && a.riderId && a.status === "review" && now - (a.t || 0) < WEEK && (a.reasons || []).some((r) => /match|Amount paid/.test(r))) reviews[a.riderId] = (reviews[a.riderId] || 0) + 1; });
  Object.keys(reviews).forEach((u) => { if (reviews[u] >= 2) out.push({ key: "rev_" + u + "_" + Math.floor(now / WEEK), type: "payment_mismatch_repeat", sev: "high", uid: u, text: "Payments for this customer failed the name or amount check " + reviews[u] + " times in a week.", flag: true }); });
  Object.keys(cancels).forEach((u) => { if (cancels[u] >= 6) out.push({ key: "cancel_" + u + "_" + Math.floor(now / WEEK), type: "many_cancels", sev: cancels[u] >= 8 ? "high" : "med", uid: u, text: "This customer cancelled " + cancels[u] + " orders in a week.", flag: cancels[u] >= 8 }); });
  Object.keys(gps || {}).forEach((u) => { const f = gps[u] || {};
    if (f.tracker && f.tracker.km >= 3 && now - (f.tracker.t || 0) < 30 * 60000) out.push({ key: "gpsT_" + u + "_" + Math.floor(now / DAY), type: "tracker_far", sev: "med", uid: u, text: "This driver's vehicle tracker is " + f.tracker.km + " km from the driver's phone.", flag: false });
    if (f.bad && f.bad.n >= 10) out.push({ key: "gpsB_" + u + "_" + Math.floor(now / DAY), type: "gps_bad", sev: "med", uid: u, text: "This driver's phone sent " + f.bad.n + " impossible GPS points (" + f.bad.reason + ").", flag: false });
  });
  return out.filter((x) => !seen[x.key] && (seen[x.key] = 1));
}
/* A withdrawal request, checked against what the driver could possibly have earned. Never approves anything. */
function assessWithdrawal(id, w, driver, orders, wds, now) {
  const notes = [], add = (ok, t) => notes.push({ ok: !!ok, t });
  add(driver && driver.driverStatus === "approved" && driver.status === "active", "The driver's account is approved and active.");
  let gross = 0, n = 0;
  Object.keys(orders || {}).forEach((k) => { const o = orders[k]; if (o && o.driverId === w.uid && o.status === "done" && o.pay && o.pay.status === "released") { gross += Number(o.fare || 0); n++; } });
  let taken = 0, recent = 0;
  Object.keys(wds || {}).forEach((k) => { const x = wds[k]; if (!x) return; if (k !== id && x.status !== "rejected") taken += Number(x.amount || 0); if (now - (x.t || 0) < DAY) recent++; });
  const room = gross - taken;
  add(w.amount <= room, "Requested " + w.amount + ". Finished trips paid " + gross + " in total (" + n + " trips); " + taken + " was asked for before.");
  add(recent < 3, recent + " withdrawal request(s) in the last 24 hours.");
  return { ok: notes.every((x) => x.ok), notes, gross, taken };
}

module.exports = { fraudFindings, assessWithdrawal, nameMatch, nameTokens, orderDue, tripProblems, assessOrderPayment, openRequestFor, compactId, km, safeEq, signOk, BOX, geoBad, cleanPoint, parseTrail, cleanTrail, toMs, parseIngest, insurancePayload, policyFrom, monthRangeLagos };

};

/* ---- functions/lib/smsend.js ---- */
__def["functions/lib/smsend.js"] = function (module, exports, require) {
/* Sends one SMS through Twilio (default) or Termii. Keys are read from /connections. */
const C = require("./common");

async function sendSms(to, text, settings) {
  to = C.e164(to); if (!to) return { ok: false, error: "bad number" };
  const prov = (settings && settings.smsProvider) === "termii" ? "termii" : "twilio";
  if (prov === "termii") {
    const k = await C.conn("termii"); if (!k.apiKey) return { ok: false, error: "Termii key missing" };
    const r = await C.jf("https://api.ng.termii.com/api/sms/send", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to: to.replace("+", ""), from: k.senderId || "BlueWolf", sms: text, type: "plain", channel: "generic", api_key: k.apiKey }) });
    return { ok: r.ok, error: r.ok ? null : "Termii " + r.status };
  }
  const k = await C.conn("twilio");
  if (!k.accountSid || !k.authToken || !k.fromNumber) return { ok: false, error: "Twilio keys missing (account SID, auth token, sender)" };
  const body = new URLSearchParams({ To: to, Body: text });
  if (/^MG/.test(k.fromNumber)) body.set("MessagingServiceSid", k.fromNumber); else body.set("From", k.fromNumber);
  const r = await C.jf("https://api.twilio.com/2010-04-01/Accounts/" + encodeURIComponent(k.accountSid) + "/Messages.json", {
    method: "POST", headers: { Authorization: "Basic " + Buffer.from(k.accountSid + ":" + k.authToken).toString("base64"), "Content-Type": "application/x-www-form-urlencoded" }, body });
  return { ok: r.ok, error: r.ok ? null : "Twilio " + r.status + " " + ((r.json && r.json.message) || "") };
}
module.exports = { sendSms };

};

/* ---- functions/lib/tracklib.js ---- */
__def["functions/lib/tracklib.js"] = function (module, exports, require) {
/* Tracker helpers shared by the bridge and the connection test. */
const C = require("./common");
const P = require("./pure");

async function idMap() {
  const t = (await C.db.ref("trackers").get()).val() || {}, m = {};
  Object.keys(t).forEach((uid) => { if (t[uid] && t[uid].id) m[String(t[uid].id).trim().toLowerCase()] = uid; });
  return m;
}
/* Stores one position. Returns {stored, reason}. */
async function store(p, map) {
  if (!p || !p.id) return { stored: false, reason: "no id" };
  if (p.valid === false) return { stored: false, reason: "invalid fix" };
  if (P.geoBad(p)) return { stored: false, reason: P.geoBad(p) };
  const now = Date.now(), t = Number.isFinite(p.t) ? p.t : now;
  if (t > now + 120000 || now - t > 600000) return { stored: false, reason: "old or future time" };
  const uid = map[String(p.id).trim().toLowerCase()];
  if (!uid) return { stored: false, reason: "unknown tracker id" };
  const ref = C.db.ref("trackerLive/" + uid), cur = (await ref.get()).val();
  if (cur && cur.t >= t) return { stored: false, reason: "not newer" };
  await ref.set({ lat: Math.round(p.lat * 1e5) / 1e5, lng: Math.round(p.lng * 1e5) / 1e5, t, speed: Math.max(0, Math.round(Number(p.speed) || 0)) });
  return { stored: true, uid };
}

async function pull() {
  const c = await C.conn("tracker");
  if (!c.serverUrl || !c.apiToken) return { ok: false, msg: "server address or API token not saved" };
  const base = String(c.serverUrl).trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(base)) return { ok: false, msg: "server address must start with http:// or https://" };
  const h = { headers: { Authorization: "Bearer " + c.apiToken, Accept: "application/json" } };
  const [d, p] = await Promise.all([C.jf(base + "/api/devices", h), C.jf(base + "/api/positions", h)]);
  if (!d.ok || !p.ok || !Array.isArray(d.json) || !Array.isArray(p.json)) return { ok: false, msg: "Traccar answered " + d.status + "/" + p.status + " (check the address and token)" };
  const uniq = {}; d.json.forEach((x) => { uniq[x.id] = x.uniqueId; });
  const map = await idMap(); let n = 0;
  for (const x of p.json) {
    const r = await store({ id: uniq[x.deviceId], lat: Number(x.latitude), lng: Number(x.longitude), speed: (Number(x.speed) || 0) * 1.852, t: P.toMs(x.fixTime), valid: x.valid !== false }, map);
    if (r.stored) n++;
  }
  return { ok: true, msg: n + " position(s) updated from " + p.json.length + " reported", devices: d.json.length, updated: n };
}
module.exports = { idMap, store, pull };

};

/* ---- server/runtime.js ---- */
__def["server/runtime.js"] = function (module, exports, require) {
/* Schedules and database triggers for server.js (kept separate so they can be tested). */

/* cron: "every N minutes" or the five-field form "m h dom mon dow" (numbers or *), in a time zone */
function localParts(date, tz) {
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short" });
  const o = {}; f.formatToParts(date).forEach((p) => { o[p.type] = p.value; });
  return { minute: +o.minute, hour: +o.hour, dom: +o.day, mon: +o.month, dow: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(o.weekday) };
}
function cronMatches(expr, tz, date) {
  const m = /^every (\d+) minutes?$/.exec(String(expr).trim());
  if (m) return Math.floor(date.getTime() / 60000) % Number(m[1]) === 0;
  const f = String(expr).trim().split(/\s+/); if (f.length !== 5) return false;
  const p = localParts(date, tz || "UTC"), v = [p.minute, p.hour, p.dom, p.mon, p.dow];
  return f.every((x, i) => x === "*" || x.split(",").some((y) => Number(y) === v[i]));
}

/* database triggers. pattern like /withdrawals/{uid}/{id}. The part before the first {} is watched; every change is compared with the
   previous copy, and matching places that were created, changed or removed call the handler. The first copy is the starting point (no events). */
function expand(val, segs, params, out) {
  if (!segs.length) { out.push({ params, val }); return; }
  const s = segs[0];
  if (val === null || val === undefined || typeof val !== "object") return;
  if (/^\{.+\}$/.test(s)) { for (const k of Object.keys(val)) expand(val[k], segs.slice(1), Object.assign({}, params, { [s.slice(1, -1)]: k }), out); }
  else if (Object.prototype.hasOwnProperty.call(val, s)) expand(val[s], segs.slice(1), params, out);
}
const snap = (v, key, ref) => ({ val: () => (v === undefined ? null : v), exists: () => v !== null && v !== undefined, key, ref });
function diffEvents(prev, next, segsAfterRoot, ev) {
  const a = [], b = []; expand(prev, segsAfterRoot, {}, a); expand(next, segsAfterRoot, {}, b);
  const keyOf = (x) => JSON.stringify(Object.entries(x.params).sort());
  const am = new Map(a.map((x) => [keyOf(x), x])), bm = new Map(b.map((x) => [keyOf(x), x])), out = [];
  for (const k of new Set([...am.keys(), ...bm.keys()])) {
    const x = am.get(k), y = bm.get(k), before = x ? x.val : null, after = y ? y.val : null;
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    const created = before === null && after !== null, removed = before !== null && after === null, params = (y || x).params;
    if (ev === "create" && !created) continue; if (ev === "update" && (created || removed)) continue; if (ev === "delete" && !removed) continue;
    out.push({ params, before, after });
  }
  return out;
}
function watchDb(db, t, onError) {
  const segs = t.path.replace(/^\/+/, "").split("/"), i = segs.findIndex((s) => /^\{/.test(s)), rootSegs = i < 0 ? segs : segs.slice(0, i), rest = i < 0 ? [] : segs.slice(i);
  let prev, queue = Promise.resolve();
  const apply = (v) => {
    const next = v === undefined ? null : v;
    if (prev === undefined) { prev = next; return; }
    const evs = diffEvents(prev, next, rest, t.ev); prev = next;
    for (const e of evs) queue = queue.then(() => {
      const ctx = { params: e.params }, p = t.path.replace(/\{(.+?)\}/g, (m, k) => e.params[k]), key = p.split("/").pop(), ref = db.ref(p);
      if (t.ev === "create") return t.fn(snap(e.after, key, ref), ctx);
      if (t.ev === "delete") return t.fn(snap(e.before, key, ref), ctx);
      return t.fn({ before: snap(e.before, key, ref), after: snap(e.after, key, ref) }, ctx);
    }).catch(onError);
  };
  const ref = db.ref(rootSegs.join("/"));
  ref.on("value", (s) => apply(s.val()), (e) => onError(e));
  return { apply };
}
module.exports = { cronMatches, diffEvents, watchDb, expand };

};

/* ---- server/server.js ---- */
__def["server/server.js"] = function (module, exports, require) {
/* Arrival helper server. Runs the same helper files as the Cloud Functions, on any Node 20 host (for example Render's free plan).
   - every https function becomes  <address>/<functionName>
   - every schedule runs by the clock
   - every database trigger is driven by watching the database.
   Settings (environment variables on the host):
     FIREBASE_SERVICE_ACCOUNT   the whole service-account JSON text
     FIREBASE_DATABASE_URL      for example https://YOUR-PROJECT-default-rtdb.firebaseio.com
     OWNER_EMAIL                your admin login email
     HELPER_BASE_URL            this server's own public address, no slash at the end */
const http = require("http");
const path = require("path");

const admin = require("firebase-admin");
const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || "null");
if (!sa) { console.error("FIREBASE_SERVICE_ACCOUNT is not set"); process.exit(1); }
let dbUrl = "https://" + sa.project_id + "-default-rtdb.firebaseio.com";
try { const u = new URL(String(process.env.FIREBASE_DATABASE_URL || "").trim()); if (/^https?:$/.test(u.protocol) && /(firebaseio\.com|firebasedatabase\.app)$/.test(u.hostname)) dbUrl = u.origin; } catch (e) { /* use the default address */ }
if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(sa), databaseURL: dbUrl });
process.env.GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || sa.project_id;

const fns = require("../functions/index.js");
const { watchDb, cronMatches } = require("./runtime");
const db = admin.database();

const http_ = {}, crons = [], dbs = [];
for (const [name, f] of Object.entries(fns)) {
  if (!f || !f.__bw) continue;
  if (f.__bw === "http") http_[name] = f.fn; else if (f.__bw === "cron") crons.push({ name, ...f }); else if (f.__bw === "db") dbs.push({ name, ...f });
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []; let n = 0;
    req.on("data", (c) => { n += c.length; if (n > 2e6) { req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", () => resolve(Buffer.alloc(0)));
  });
}
function parseBody(raw, type) {
  const t = String(type || "").toLowerCase(), s = raw.toString("utf8");
  if (!s) return {};
  try {
    if (t.includes("json")) return JSON.parse(s);
    if (t.includes("x-www-form-urlencoded")) return Object.fromEntries(new URLSearchParams(s));
  } catch (e) { return {}; }
  try { return JSON.parse(s); } catch (e) { return {}; }
}

const server = http.createServer(async (rq, rs) => {
  const url = new URL(rq.url, "http://x"), name = url.pathname.replace(/^\/+|\/+$/g, "");
  if (name === "" || name === "healthz") { rs.writeHead(200, { "Content-Type": "text/plain" }); rs.end("Arrival helpers are running"); return; }
  const fn = Object.prototype.hasOwnProperty.call(http_, name) ? http_[name] : null;
  if (!fn) { rs.writeHead(404, { "Content-Type": "text/plain" }); rs.end("not found"); return; }
  const raw = await readBody(rq);
  const req = { method: rq.method, headers: rq.headers, rawBody: raw, body: parseBody(raw, rq.headers["content-type"]), query: Object.fromEntries(url.searchParams), path: url.pathname, ip: rq.socket.remoteAddress,
    get: (h) => rq.headers[String(h).toLowerCase()], header: (h) => rq.headers[String(h).toLowerCase()] };
  const out = { code: 200, headers: {} };
  const res = {
    status(c) { out.code = c; return res; },
    set(k, v) { out.headers[k] = v; return res; }, setHeader(k, v) { out.headers[k] = v; return res; }, header(k, v) { out.headers[k] = v; return res; },
    json(b) { out.headers["Content-Type"] = "application/json"; rs.writeHead(out.code, out.headers); rs.end(JSON.stringify(b)); return res; },
    send(b) { if (b !== undefined && typeof b === "object") return res.json(b); rs.writeHead(out.code, out.headers); rs.end(b === undefined ? "" : String(b)); return res; },
    end(b) { rs.writeHead(out.code, out.headers); rs.end(b); return res; },
    sendStatus(c) { out.code = c; return res.send(""); },
  };
  try { await fn(req, res); if (!rs.writableEnded) { rs.writeHead(out.code, out.headers); rs.end(); } }
  catch (e) { console.error(name, e); if (!rs.headersSent) { rs.writeHead(500, { "Content-Type": "application/json" }); rs.end('{"ok":false}'); } }
});

/* schedules: checked every 20 seconds, each runs at most once per matching minute */
const lastMin = {};
setInterval(() => {
  const now = new Date();
  for (const c of crons) {
    const key = Math.floor(now.getTime() / 60000);
    if (lastMin[c.name] === key || !cronMatches(c.expr, c.tz, now)) continue;
    lastMin[c.name] = key;
    Promise.resolve().then(() => c.fn({})).catch((e) => console.error("cron", c.name, e));
  }
}, 20000);

/* database triggers */
for (const t of dbs) watchDb(db, t, (e) => console.error("trigger", t.name, e));

const port = Number(process.env.PORT || 8080);
server.listen(port, () => console.log("Arrival helpers on port " + port + ": " + Object.keys(http_).length + " web addresses, " + crons.length + " schedules, " + dbs.length + " database triggers"));
module.exports = { server };

};

/* ---- shim/v1.js ---- */
__def["shim/v1.js"] = function (module, exports, require) {
/* Stand-in for "firebase-functions/v1". The helper files declare functions the usual way; here they are only recorded,
   and server.js then serves the web addresses, runs the schedules and watches the database for the triggers. */
function dbBuilder(path) {
  const mk = (ev) => (fn) => ({ __bw: "db", path, ev, fn });
  return { onCreate: mk("create"), onUpdate: mk("update"), onWrite: mk("write"), onDelete: mk("delete") };
}
function schedBuilder(expr) {
  const o = { tz: "UTC" };
  const b = { timeZone(z) { o.tz = z; return b; }, onRun: (fn) => ({ __bw: "cron", expr, tz: o.tz, fn }) };
  return b;
}
const builder = () => ({
  https: { onRequest: (fn) => ({ __bw: "http", fn }) },
  database: { ref: dbBuilder },
  pubsub: { schedule: schedBuilder },
  runWith: () => builder(),
  region: () => builder(),
});
module.exports = builder();

};

__req("main.js")("./server/server.js");
