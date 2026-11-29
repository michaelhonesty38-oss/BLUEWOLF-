/* Automatic insurance purchase.
   Blue Wolf does not issue insurance. When a driver's prepaid plan starts or is extended (or a driver earns next month's cover by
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
