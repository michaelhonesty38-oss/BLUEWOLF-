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
    if (a.status === "requested" && b.status === "accepted") out.push([b.riderId, "accepted", "Blue Wolf: a driver accepted your request and is on the way."]);
    if (a.status !== "arrived" && b.status === "arrived") out.push([b.riderId, "arrived", "Blue Wolf: your driver has arrived."]);
    if (a.status !== "done" && b.status === "done") out.push([b.riderId, "done", "Blue Wolf: your trip is complete. Thank you for riding."]);
  }
  if (b.driverId && a.status !== "cancelled" && b.status === "cancelled") out.push([b.driverId, "cancelled", "Blue Wolf: the customer cancelled this trip."]);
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
  const r = await sendSms(s.ownerPhone, "Blue Wolf SOS: someone pressed the SOS button. Open the admin page now.", s);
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
