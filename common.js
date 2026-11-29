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
function baseUrl() { return "https://" + (process.env.FUNCTION_REGION || "us-central1") + "-" + (process.env.GCLOUD_PROJECT || "YOUR-PROJECT") + ".cloudfunctions.net"; }
module.exports = { admin, db, OWNER, conn, cfg, note, jf, e164, bearer, who, isOwner, cors, safeEq, km, addMonths, safeKey, baseUrl };
