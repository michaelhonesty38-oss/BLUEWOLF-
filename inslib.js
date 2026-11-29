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
