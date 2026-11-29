/* Paystack server checks.
   1) paystackWebhook: Paystack calls this after every card payment. We check its signature, ask Paystack again whether the
      payment really succeeded (and for how much), and only then switch on the driver's prepaid plan.
   2) paystackVerify: the app calls this right after the card page closes, so the plan switches on at once.
   Uses the Secret key saved in admin Setup > Paystack. Money is never moved by this file. */
const functions = require("firebase-functions/v1");
const C = require("./lib/common");
const { signOk } = require("./lib/pure");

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
