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
