/* Vehicle tracker bridge (Traccar).
   Two ways in, both end in /trackerLive/<driver>, which the admin and staff pages already read:
   1) trackerIngest: your Traccar server pushes every position to this web address (needs the "bridge password" from admin Setup).
   2) trackerPull: every 2 minutes Blue Wolf asks your Traccar server for the latest positions (needs the server address and API token).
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
