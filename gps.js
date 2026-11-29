/* GPS cleaning. Phones and trackers sometimes report a point in the sea, at 0,0, or a jump of hundreds of kilometres.
   - driverLive -> driverLiveClean: only believable points are kept; bad ones are counted in /gpsFlags/<driver>.
   - availableDrivers: a driver whose point is at 0,0 or outside Nigeria is taken off the customer's list.
   - tracker vs phone: if the vehicle tracker and the driver's phone are far apart, /gpsFlags/<driver>/tracker is raised.
   - finished trips: /gpsChecks/<trip> holds the raw and cleaned distance and the number of impossible jumps.
   Nothing here changes a fare, a price or any money. The admin page shows the flags. */
const functions = require("firebase-functions/v1");
const C = require("./lib/common");
const P = require("./lib/pure");

async function compareTracker(uid) {
  const s = await C.cfg(), limitKm = (Number(s.gpsMismatchM) || 800) / 1000;
  const [tl, dl] = await Promise.all([C.db.ref("trackerLive/" + uid).get(), C.db.ref("driverLiveClean/" + uid).get()]);
  const t = tl.val(), d = dl.val(), ref = C.db.ref("gpsFlags/" + uid + "/tracker");
  if (!t || !d || Math.abs(t.t - d.t) > 180000) return;
  const dist = P.km(t, d);
  if (dist > limitKm) await ref.set({ km: Math.round(dist * 100) / 100, t: Math.max(t.t, d.t) }); else await ref.remove();
}

exports.onDriverLive = functions.database.ref("/driverLive/{uid}").onWrite(async (change, ctx) => {
  const uid = ctx.params.uid, after = change.after.val();
  if (!after) { await C.db.ref("driverLiveClean/" + uid).remove(); return null; }
  const s = await C.cfg(); if (s.gpsCleaning === false) return null;
  const clean = C.db.ref("driverLiveClean/" + uid), prev = (await clean.get()).val();
  const r = P.cleanPoint(prev, after, { maxKmh: Number(s.gpsMaxKmh) || 160 });
  if (r.ok && !r.still) await clean.set({ lat: after.lat, lng: after.lng, t: after.t });
  else if (!r.ok && r.reason !== "old") {
    const f = C.db.ref("gpsFlags/" + uid + "/bad");
    await f.transaction((v) => ({ reason: r.reason, t: Date.now(), n: ((v && v.n) || 0) + 1 }));
  }
  if (r.ok) await compareTracker(uid);
  return null;
});

exports.onTrackerLive = functions.database.ref("/trackerLive/{uid}").onWrite(async (change, ctx) => {
  if (!change.after.exists()) { await C.db.ref("gpsFlags/" + ctx.params.uid + "/tracker").remove(); return null; }
  await compareTracker(ctx.params.uid);
  return null;
});

exports.onAvailableDriver = functions.database.ref("/availableDrivers/{uid}").onWrite(async (change) => {
  const a = change.after.val(); if (!a) return null;
  const s = await C.cfg(); if (s.gpsCleaning === false) return null;
  if (P.geoBad(a)) { await change.after.ref.remove(); await C.db.ref("gpsFlags/" + change.after.key + "/bad").set({ reason: P.geoBad(a), t: Date.now(), n: 1 }); }
  return null;
});

exports.onTripGps = functions.database.ref("/orders/{id}").onUpdate(async (change, ctx) => {
  const a = change.before.val() || {}, b = change.after.val() || {};
  if (a.status === "done" || b.status !== "done" || !b.driverId) return null;
  const s = await C.cfg(); if (s.gpsCleaning === false) return null;
  const tr = (await C.db.ref("trails/" + ctx.params.id + "/driver").get()).val();
  if (!tr) { await C.db.ref("gpsChecks/" + ctx.params.id).set({ points: 0, ok: null, note: "no trail", t: Date.now(), driverId: b.driverId }); return null; }
  const r = P.cleanTrail(P.parseTrail(Object.keys(tr).sort().map((k) => tr[k])), { maxKmh: Number(s.gpsMaxKmh) || 160 });
  await C.db.ref("gpsChecks/" + ctx.params.id).set(Object.assign({ ok: r.jumps <= 3 && r.cleanKm > 0, t: Date.now(), driverId: b.driverId }, r));
  return null;
});
