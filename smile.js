/* Smile ID helpers for Blue Wolf. Add to functions/index.js:   Object.assign(exports, require("./smile"));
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
