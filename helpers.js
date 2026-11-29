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
    const r2 = await sendSms(b.to, "Blue Wolf test message. Your SMS connection works.", s);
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
