/* Tracker helpers shared by the bridge and the connection test. */
const C = require("./common");
const P = require("./pure");

async function idMap() {
  const t = (await C.db.ref("trackers").get()).val() || {}, m = {};
  Object.keys(t).forEach((uid) => { if (t[uid] && t[uid].id) m[String(t[uid].id).trim().toLowerCase()] = uid; });
  return m;
}
/* Stores one position. Returns {stored, reason}. */
async function store(p, map) {
  if (!p || !p.id) return { stored: false, reason: "no id" };
  if (p.valid === false) return { stored: false, reason: "invalid fix" };
  if (P.geoBad(p)) return { stored: false, reason: P.geoBad(p) };
  const now = Date.now(), t = Number.isFinite(p.t) ? p.t : now;
  if (t > now + 120000 || now - t > 600000) return { stored: false, reason: "old or future time" };
  const uid = map[String(p.id).trim().toLowerCase()];
  if (!uid) return { stored: false, reason: "unknown tracker id" };
  const ref = C.db.ref("trackerLive/" + uid), cur = (await ref.get()).val();
  if (cur && cur.t >= t) return { stored: false, reason: "not newer" };
  await ref.set({ lat: Math.round(p.lat * 1e5) / 1e5, lng: Math.round(p.lng * 1e5) / 1e5, t, speed: Math.max(0, Math.round(Number(p.speed) || 0)) });
  return { stored: true, uid };
}

async function pull() {
  const c = await C.conn("tracker");
  if (!c.serverUrl || !c.apiToken) return { ok: false, msg: "server address or API token not saved" };
  const base = String(c.serverUrl).trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(base)) return { ok: false, msg: "server address must start with http:// or https://" };
  const h = { headers: { Authorization: "Bearer " + c.apiToken, Accept: "application/json" } };
  const [d, p] = await Promise.all([C.jf(base + "/api/devices", h), C.jf(base + "/api/positions", h)]);
  if (!d.ok || !p.ok || !Array.isArray(d.json) || !Array.isArray(p.json)) return { ok: false, msg: "Traccar answered " + d.status + "/" + p.status + " (check the address and token)" };
  const uniq = {}; d.json.forEach((x) => { uniq[x.id] = x.uniqueId; });
  const map = await idMap(); let n = 0;
  for (const x of p.json) {
    const r = await store({ id: uniq[x.deviceId], lat: Number(x.latitude), lng: Number(x.longitude), speed: (Number(x.speed) || 0) * 1.852, t: P.toMs(x.fixTime), valid: x.valid !== false }, map);
    if (r.stored) n++;
  }
  return { ok: true, msg: n + " position(s) updated from " + p.json.length + " reported", devices: d.json.length, updated: n };
}
module.exports = { idMap, store, pull };
