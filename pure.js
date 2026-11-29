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

module.exports = { km, safeEq, signOk, BOX, geoBad, cleanPoint, parseTrail, cleanTrail, toMs, parseIngest, insurancePayload, policyFrom, monthRangeLagos };
