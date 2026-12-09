'use strict';
// Derived HUD channels on the video grid. Smoothing is documented in
// docs/derivations.md. All inputs are on the Volt monotonic clock (ms) unless
// noted; outputs are arrays aligned with `monoGrid` (NaN = no data).

const S = require('../util/signal');

const G = 9.80665;

// GoPro GPS 2D speed rows the HUD can use (docs/derivations.md), as {t (video s), s (m/s)}:
// 1. a 2D/3D fix, a speed of 0..40 m/s and an altitude of -500..9000 m. A corrupt GPS row shows
//    in one or the other: a GoPro MAX wrote 15,466 m/s at 148 km up with fix 3 and DOP 1.8;
// 2. checked against the rows around it: at least 4 such rows within +-1 s. A camera with patchy
//    GPS writes sparse payloads (the same MAX: 0-15 rows a second instead of 18, a third of its
//    seconds none), so a row with fewer may use +-2.5 s instead, if at least 3 of the rows there come
//    from other payloads (more than 0.5 s away): one burst can't vouch for itself. That camera's
//    three rows of a half-second false lock read 118 to 161 km/h while its altitude climbed 500 m;
// 3. no spike: within 4 m/s (or 5 robust sigmas, if more) of the median of those rows (in +-2.5 s,
//    of the other payloads' rows). The first two rows after that camera's lock came back read
//    59 km/h among rows of 4 km/h.
const GOPRO_MAX_MPS = 40;
const GOPRO_SPARSE_S = 2.5, GOPRO_BURST_S = 0.5;
function goproSpeedSamples(g) {
  const t = [], s = [];
  if (!g || !g.t) return { t, s };
  for (let i = 0; i < g.t.length; i++) {
    const v = g.s2[i], alt = g.alt ? g.alt[i] : 0;
    if (g.fix[i] >= 2 && v >= 0 && v <= GOPRO_MAX_MPS && alt >= -500 && alt <= 9000) { t.push(g.t[i]); s.push(v); }
  }
  const near = (x, w) => {
    const med = S.median(w);
    const mad = S.median(w.map((y) => Math.abs(y - med)));
    return Math.abs(x - med) <= Math.max(4, 5 * 1.4826 * mad);
  };
  const keep = [];
  let lo = 0, hi = 0, slo = 0, shi = 0;
  for (let i = 0; i < t.length; i++) {
    while (t[lo] < t[i] - 1) lo++;
    while (hi < t.length && t[hi] <= t[i] + 1) hi++;
    while (t[slo] < t[i] - GOPRO_SPARSE_S) slo++;
    while (shi < t.length && t[shi] <= t[i] + GOPRO_SPARSE_S) shi++;
    if (hi - lo >= 4) {
      if (near(s[i], s.slice(lo, hi))) keep.push(i);
      continue;
    }
    if (shi - slo < 4) continue;
    const others = [];
    for (let k = slo; k < shi; k++) if (Math.abs(t[k] - t[i]) > GOPRO_BURST_S) others.push(s[k]);
    if (others.length >= 3 && near(s[i], others)) keep.push(i);
  }
  return { t: keep.map((i) => t[i]), s: keep.map((i) => s[i]) };
}

// GoPro GPS speed on the video grid (m/s, NaN = none) from the usable rows: local linear +-0.5 s
// through at least 3 rows; where a sparse payload leaves 1-2 rows within +-0.5 s, their mean; across
// a hole of up to 3 s (a payload with no rows), a straight line between the readings on either side,
// so the HUD shows "[no data]" only where the GPS is really out. Not a plain hold: the Dec 9 camera
// went from 6 to 29 km/h across a 2.6 s hole, and a hold read 6 the whole time and then jumped.
const GOPRO_BRIDGE_S = 3;
function goproSpeedTrack(rows, videoGrid) {
  const n = videoGrid.length;
  const out = Float64Array.from(S.localLinear(rows.t, rows.s, videoGrid, 0.5, 3).val);
  const { t, s } = rows;
  let lo = 0, hi = 0;
  for (let i = 0; i < n; i++) {
    const x = videoGrid[i];
    while (lo < t.length && t[lo] < x - 0.5) lo++;
    while (hi < t.length && t[hi] <= x + 0.5) hi++;
    if (Number.isFinite(out[i]) || hi <= lo) continue;
    let sum = 0;
    for (let k = lo; k < hi; k++) sum += s[k];
    out[i] = sum / (hi - lo);
  }
  return bridgeGaps(out, videoGrid, GOPRO_BRIDGE_S);
}

// Fill each run of NaN that has a value on both sides at most maxS apart (grid time) with a straight
// line between those two values. Never extrapolates. In place; returns a.
function bridgeGaps(a, grid, maxS) {
  let last = -1;
  for (let i = 0; i < a.length; i++) {
    if (!Number.isFinite(a[i])) continue;
    if (last >= 0 && i - last > 1 && grid[i] - grid[last] <= maxS + 1e-9) {
      for (let k = last + 1; k < i; k++) a[k] = a[last] + ((a[i] - a[last]) * (grid[k] - grid[last])) / (grid[i] - grid[last]);
    }
    last = i;
  }
  return a;
}

// Fused speed (m/s) with a per-sample source flag.
// 1. scooter dash speed (km/h at sensor update times), local-linear smoothed
//    over +-1.5 s, valid while the newest update is <= 2.5 s old. Across a gap of
//    2+ s between the ~1 Hz updates the +-1.5 s window can hold a single update;
//    there the last smoothed value is held (it used to drop to another source,
//    or to "[no data]", for 0.1-0.2 s);
// 2. GoPro GPS 2D speed (usable rows, goproSpeedSamples; goproSpeedTrack);
// 3. phone GPS speed (speed accuracy <= 1.5 m/s), interpolated across <= 2.5 s.
function fusedSpeed(volt, monoGrid, goproGps, videoGrid) {
  const n = monoGrid.length;
  const v = new Float64Array(n).fill(NaN);
  const src = new Array(n).fill(null);
  const sp = volt.scooter && volt.scooter.series.speed_kmh;
  if (sp && sp.t.length >= 2) {
    const ms = sp.v.map((x) => x / 3.6);
    const sm = S.localLinear(sp.t, ms, monoGrid, 1500, 2).val;
    const fresh = S.holdAt(sp.t, sp.t, monoGrid, 2500);
    const end = sp.t[sp.t.length - 1];
    let last = NaN;
    for (let i = 0; i < n; i++) {
      if (!(Number.isFinite(fresh[i]) && monoGrid[i] <= end + 1500)) { last = NaN; continue; }
      if (Number.isFinite(sm[i])) last = Math.max(0, sm[i]);
      if (Number.isFinite(last)) { v[i] = last; src[i] = 'scooter'; }
    }
  }
  if (goproGps && videoGrid) {
    const rows = goproSpeedSamples(goproGps);
    if (rows.t.length > 10) {
      const tr = goproSpeedTrack(rows, videoGrid);
      for (let i = 0; i < n; i++) if (src[i] === null && Number.isFinite(tr[i])) { v[i] = Math.max(0, tr[i]); src[i] = 'gopro-gps'; }
    }
  }
  const gps = volt.phone && volt.phone.gps;
  if (gps && gps.t.length > 2) {
    const t = [], s = [];
    for (let i = 0; i < gps.t.length; i++) if (Number.isFinite(gps.speed[i]) && !(gps.speedAcc[i] > 1.5)) { t.push(gps.t[i]); s.push(gps.speed[i]); }
    const it = S.interpAt(t, s, monoGrid, 2500);
    for (let i = 0; i < n; i++) if (src[i] === null && Number.isFinite(it[i])) { v[i] = Math.max(0, it[i]); src[i] = 'phone-gps'; }
  }
  return { mps: v, src };
}

// Power (W, + = draw, - = regen) and direction flag, interpolated between
// reports up to 2.5 s apart. Battery: step-hold up to 60 s.
function powerBattery(volt, monoGrid) {
  const n = monoGrid.length;
  const P = volt.power || { t: [], w: [], dir: [] };
  const w = S.interpAt(P.t, P.w, monoGrid, 2500);
  const dirRaw = S.holdAt(P.t, P.dir, monoGrid, 2500);
  const dir = new Array(n);
  for (let i = 0; i < n; i++) dir[i] = Number.isFinite(w[i]) ? (dirRaw[i] === 0 ? 0 : w[i] >= 0 ? 1 : -1) : null;
  const B = volt.scooter && volt.scooter.series.battery_percent;
  const bat = B ? S.holdAt(B.t, B.v, monoGrid, 60000) : new Float64Array(n).fill(NaN);
  return { w, dir, bat };
}

// Pressure (hPa) -> altitude (m), ISA hypsometric formula relative to p0.
function pressureAltitude(hPa, p0) {
  return 44330.77 * (1 - Math.pow(hPa / p0, 0.190263));
}

// Altitude and vertical rate. Candidates: raw phone pressure (ISA altitude,
// local linear +-8 s), the route's barometric relative altitude (+-8 s) and
// phone GPS altitude (+-5 s). Single-sample spikes (> 2 m off the line through
// both neighbours, baro only) are dropped. The candidate whose 1 Hz vertical
// rate is least rough (std of successive differences) wins: in a pocket at
// speed the barometer sees wind pressure, and GPS altitude is often smoother.
function vertical(volt, monoGrid, opts) {
  const cands = [];
  const pr = volt.phone && volt.phone.pressure;
  if (pr && pr.t.length > 10) {
    const p0 = S.median(pr.hPa);
    cands.push({ source: 'barometer', t: pr.t, h: despike(pr.t, pr.hPa.map((p) => pressureAltitude(p, p0))), half: 8000 });
  }
  if (volt.route && volt.route.relAlt.filter(Number.isFinite).length > 10) cands.push({ source: 'route-relative', t: volt.route.t, h: despike(volt.route.t, volt.route.relAlt), half: 8000 });
  const gps = volt.phone && volt.phone.gps;
  if (gps && gps.t.length > 10) {
    const h = gps.alt.map((a, i) => (gps.vAcc[i] > 20 ? NaN : a));
    const h0 = S.median(h);
    cands.push({ source: 'phone-gps', t: gps.t, h: h.map((x) => x - h0), half: 5000 });
  }
  const n = monoGrid.length;
  if (!cands.length) return { alt: new Float64Array(n).fill(NaN), vert: new Float64Array(n).fill(NaN), source: null, roughness: {} };
  const roughness = {};
  for (const c of cands) {
    const g = [];
    for (let m = c.t[0]; m <= c.t[c.t.length - 1]; m += 1000) g.push(m);
    const sl = S.localLinear(c.t, c.h, g, c.half, 3).slope;
    const d = [];
    for (let i = 1; i < sl.length; i++) if (Number.isFinite(sl[i]) && Number.isFinite(sl[i - 1])) d.push((sl[i] - sl[i - 1]) * 1000);
    c.rough = d.length > 5 ? S.std(d) : Infinity;
    roughness[c.source] = Math.round(c.rough * 1000) / 1000;
  }
  const forced = opts && opts.altitudeSource;
  const best = (forced && cands.find((c) => c.source === forced)) || cands.slice().sort((a, b) => a.rough - b.rough)[0];
  const ll = S.localLinear(best.t, best.h, monoGrid, best.half, 3);
  const lo = best.t[0], hi = best.t[best.t.length - 1];
  const alt = new Float64Array(n), vert = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const inside = monoGrid[i] >= lo - 1000 && monoGrid[i] <= hi + 1000;
    alt[i] = inside ? ll.val[i] : NaN;
    vert[i] = inside ? ll.slope[i] * 1000 : NaN; // m per ms -> m/s
  }
  return { alt, vert, source: best.source, roughness };
}

function despike(t, h) {
  const out = h.slice();
  for (let i = 1; i < h.length - 1; i++) {
    const dt = t[i + 1] - t[i - 1];
    const pred = dt > 0 ? h[i - 1] + ((h[i + 1] - h[i - 1]) * (t[i] - t[i - 1])) / dt : h[i];
    if (Math.abs(h[i] - pred) > 2) out[i] = NaN;
  }
  return out;
}

// Phone yaw rate about the world "up" axis from rotation-vector quaternions:
// q_rel = q[k+1] * q[k]^-1 (world-frame increment), omega = axis*angle/dt.
function yawRate(motion) {
  const t = [], w = [];
  if (!motion) return { t, w };
  const q = motion.quat;
  for (let i = 1; i < q.length; i++) {
    const a = q[i - 1], b = q[i];
    if (!(a.every(Number.isFinite) && b.every(Number.isFinite))) continue;
    const dt = (motion.t[i] - motion.t[i - 1]) / 1000;
    if (!(dt > 0 && dt < 0.25)) continue;
    // Android rotation vector: [x,y,z,w], device -> world (ENU)
    const [bx, by, bz, bw] = b, [ax, ay, az, aw] = a;
    // conj(a) = [-ax,-ay,-az,aw]; q_rel = b * conj(a)
    const rx = bw * -ax + bx * aw + by * -az - bz * -ay;
    const ry = bw * -ay - bx * -az + by * aw + bz * -ax;
    const rz = bw * -az + bx * -ay - by * -ax + bz * aw;
    let rw = bw * aw - bx * -ax - by * -ay - bz * -az;
    let sx = rx, sy = ry, sz = rz;
    if (rw < 0) { rw = -rw; sx = -sx; sy = -sy; sz = -sz; }
    const sinHalf = Math.hypot(sx, sy, sz);
    const ang = 2 * Math.atan2(sinHalf, rw);
    const wz = sinHalf > 1e-12 ? (sz / sinHalf) * (ang / dt) : 0;
    t.push((motion.t[i] + motion.t[i - 1]) / 2);
    w.push(wz);
  }
  return { t, w };
}

// Longitudinal g = d(speed)/dt (local linear, +-1 s); lateral g = v * yaw rate
// (yaw smoothed +-0.5 s), + = to the left (counter-clockwise turn).
// Jerk = |d a_vec / dt| over +-0.5 s on the smoothed g vector (m/s^3).
function gForces(speedMps, monoGrid, rateHz, motion) {
  const n = monoGrid.length;
  const valid = [], tv = [];
  for (let i = 0; i < n; i++) if (Number.isFinite(speedMps[i])) { tv.push(monoGrid[i]); valid.push(speedMps[i]); }
  const dv = S.localLinear(tv, valid, monoGrid, 1000, 5).slope; // m/s per ms
  const yr = yawRate(motion);
  const yaw = S.localLinear(yr.t, yr.w, monoGrid, 500, 4).val;
  const lon = new Float64Array(n), lat = new Float64Array(n), tot = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    lon[i] = Number.isFinite(speedMps[i]) ? (dv[i] * 1000) / G : NaN;
    lat[i] = Number.isFinite(speedMps[i]) && Number.isFinite(yaw[i]) ? (speedMps[i] * yaw[i]) / G : NaN;
    tot[i] = Number.isFinite(lon[i]) ? Math.hypot(lon[i], Number.isFinite(lat[i]) ? lat[i] : 0) : NaN;
  }
  const h = Math.max(1, Math.round(rateHz * 0.5));
  const jerk = new Float64Array(n);
  const tsec = Array.from(monoGrid, (m) => m / 1000);
  const jl = S.localLinear(tsec, Array.from(lon, (x) => x * G), tsec, h / rateHz, 3).slope;
  const jt = S.localLinear(tsec, Array.from(lat, (x) => x * G), tsec, h / rateHz, 3).slope;
  for (let i = 0; i < n; i++) jerk[i] = Number.isFinite(jl[i]) ? Math.hypot(jl[i], Number.isFinite(jt[i]) ? jt[i] : 0) : NaN;
  return { lon, lat, tot, jerk };
}

module.exports = { fusedSpeed, goproSpeedSamples, goproSpeedTrack, bridgeGaps, powerBattery, vertical, pressureAltitude, yawRate, gForces, G };
