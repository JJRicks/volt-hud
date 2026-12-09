'use strict';
// ride.volthud.json timeline + style -> HUD build spec for the ExtendScript comp builder
// (ae/jsx/build-comp.jsx). All data logic lives here (tested in Node); the builder only
// creates layers, bakes the given keys and writes the given expressions.

const B = require('./bake');
const { TOKENS, hexToRgb, accentRamp, normalizeStyle } = require('./style');
const { layoutWidgets } = require('./layout');

const KMH_TO_MPH = 0.621371192;
const NODATA_MIN_S = 1; // shortest data or "[no data]" state a widget shows (s)
const FONTS = { regular: 'SairaHUD-Regular', medium: 'SairaHUD-Medium', semibold: 'SairaHUD-SemiBold', bold: 'SairaHUD-Bold' };

// Minutes east of UTC for an IANA zone at a moment; falls back to this machine's zone.
function tzOffsetMin(tz, utcMs) {
  if (tz) {
    try {
      const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const p = {};
      for (const x of f.formatToParts(new Date(utcMs))) p[x.type] = x.value;
      const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
      return Math.round((asUtc - Math.floor(utcMs / 1000) * 1000) / 60000);
    } catch (e) { /* unknown zone: fall through */ }
  }
  return -new Date(utcMs).getTimezoneOffset();
}
function localZone() { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch (e) { return null; } }
function validZone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch (e) { return false; }
}

// The HUD clock's zone and where it came from. Precedence: an explicit zone (--tz, the style),
// then the ride's recorded zone (Everything export, timeZone.recorded), then this Mac's zone.
// An unknown zone id is skipped. source: 'explicit' | 'ride' | 'mac'.
function resolveClockZone(explicit, ride) {
  for (const z of [].concat(explicit)) if (validZone(z)) return { tz: z, source: 'explicit' };
  if (validZone(ride)) return { tz: ride, source: 'ride' };
  return { tz: localZone(), source: 'mac' };
}
// The zone a timeline + style resolve to (what buildHudSpec uses).
function clockZoneOf(tl, style, opts) {
  style = style || {}; opts = opts || {};
  const tlExplicit = tl && tl.tz && tl.tzSource !== 'ride' ? tl.tz : null; // older timelines: tz came only from --tz
  const ride = tl && tl.tz && tl.tzSource === 'ride' ? tl.tz : null;
  return resolveClockZone([style.tz, opts.tz, tlExplicit], ride);
}
// One short line for the panel and the CLI.
function clockZoneLabel(z) {
  const from = z.source === 'explicit' ? 'set by you' : z.source === 'ride' ? 'from the ride' : "this Mac's zone; the export has no time zone";
  return 'Clock: ' + (z.tz || 'this Mac') + ' (' + from + ')';
}

function chan(arr, rate, o) {
  o = o || {};
  const valid = arr.some(B.isNum);
  const out = { hold: !!o.hold, ok: B.okKeys(arr, rate), valid };
  if (!valid) { out.keys = { t: [0], v: [0] }; out.ok = { t: [0], v: [0] }; return out; }
  out.keys = o.hold ? B.steps(arr, rate, o.digits) : B.roundKeys(B.decimate(arr, rate, o.tol, o.maxSeg, o.zeroPins), o.digits == null ? 3 : o.digits);
  return out;
}

function firstValid(a) { for (let i = 0; i < a.length; i++) if (B.isNum(a[i])) return i; return -1; }
function lastValid(a) { for (let i = a.length - 1; i >= 0; i--) if (B.isNum(a[i])) return i; return -1; }

// The speed readout sits inside a 368 px ring with an 18 px stroke. Saira HUD Bold digits are
// tabular (0.62 em; the point is 0.30 em), so size the text once from the widest number this
// ride shows, keeping it about 280 px wide at most and the size steady through the video.
function speedValueSize(maxSpd, decimals) {
  const whole = String(Math.max(0, Math.round(B.isNum(maxSpd) ? maxSpd : 0))).length;
  const em = Math.max(2, whole) * 0.62 + (decimals > 0 ? 0.30 + decimals * 0.62 : 0);
  return Math.min(150, Math.floor(280 / em / 5) * 5);
}

function buildHudSpec(tl, styleIn, opts) {
  opts = opts || {};
  if (!tl || tl.format !== 'volthud-timeline') throw new Error('not a volthud timeline');
  const style = normalizeStyle(Object.assign({}, tl.style || {}, styleIn || {}));
  const rate = tl.rateHz, n = tl.samples, ch = tl.channels;
  const fps = tl.video.fps;
  const frames = Math.max(1, Math.round(tl.video.durationS * fps));
  const imperial = style.units === 'imperial';
  const kSpeed = imperial ? KMH_TO_MPH : 1;
  const warnings = [];
  const nul = () => new Array(n).fill(null);
  const raw = (k) => (Array.isArray(ch[k]) && ch[k].length === n ? ch[k] : nul());
  // What the widgets show: "[no data]" never blinks (B.steady: every state lasts at least 1 s).
  const get = (k) => (k === 'utcMs' ? raw(k) : B.steady(raw(k), rate, NODATA_MIN_S));

  // ---- channels (display units where the expression only formats) ----
  // A stopped scooter reads exactly 0 (see B.stoppedMask): zero the stopped samples before the
  // 0.5 s average, then again after it so the average can't smear moving samples back in.
  const kmh = get('speedKmh');
  const stopped = B.stoppedMask(kmh, rate, get('speedSrc'));
  const speedDisp = B.mapN(kmh, (x, i) => (stopped[i] ? 0 : x * kSpeed));
  const spd = B.mapN(B.maN(speedDisp, Math.round(0.25 * rate)), (x, i) => (stopped[i] ? 0 : x)); // 0.5 s centred
  const ring = B.springN(spd, 8, rate);
  const pw = get('powerW');
  const dir = get('powerDir');
  const pwDraw = Array.from(pw, (x, i) => (B.isNum(x) && dir[i] !== 0 && x > 0 ? x : null));
  const pwpk = B.runningMax(pwDraw);
  const vrt = B.mapN(get('vertMps'), (x) => (Math.abs(x) < 0.1 ? 0 : x));
  const jrk = B.easeN(B.mapN(get('jerk'), (x) => Math.min(Math.max(x, 0), 6)), 0.3, rate);
  const utc = get('utcMs');
  const i0 = firstValid(utc);
  const zone = clockZoneOf(tl, style, opts);
  const tz = zone.tz;
  let clk = nul(), baseDayMs = 0, tzOff = 0;
  if (i0 >= 0) {
    tzOff = tzOffsetMin(tz, utc[i0]);
    const local0 = utc[i0] + tzOff * 60000;
    baseDayMs = Math.floor(local0 / 86400000) * 86400000;
    clk = B.mapN(utc, (x) => (x + tzOff * 60000 - baseDayMs) / 1000);
  }
  // trip distance (cumulative), max speed so far
  const fs0 = firstValid(kmh);
  const trip = nul();
  let acc = 0;
  for (let i = 0; i < n; i++) { if (B.isNum(kmh[i])) acc += kmh[i] / 3.6 / rate / 1000; if (fs0 >= 0 && i >= fs0) trip[i] = acc * (imperial ? KMH_TO_MPH : 1); }
  const vmax = B.runningMax(B.mapN(spd, (x) => Math.round(x)));
  for (let i = 0; i < n; i++) if (trip[i] === null) vmax[i] = null;

  const C = {
    spd: chan(spd, rate, { tol: 0.05, digits: 2, zeroPins: true }),
    ring: chan(ring, rate, { tol: 0.1, digits: 2 }),
    pw: chan(pw, rate, { tol: 3, digits: 1 }),
    pwdir: chan(B.mapN(dir, (x) => x), rate, { hold: true, digits: 0 }),
    pwpk: chan(pwpk, rate, { hold: true, digits: 0 }),
    bat: chan(get('batteryPct'), rate, { hold: true, digits: 0 }),
    vrt: chan(vrt, rate, { tol: 0.005, digits: 3 }),
    grd: chan(get('gradePct'), rate, { tol: 0.2, digits: 1 }),
    glon: chan(get('gLon'), rate, { tol: 0.003, digits: 3 }),
    glat: chan(get('gLat'), rate, { tol: 0.003, digits: 3 }),
    gtot: chan(get('gTotal'), rate, { tol: 0.003, digits: 3 }),
    jrk: chan(jrk, rate, { tol: 0.03, digits: 2 }),
    clk: chan(clk, rate, { tol: 0.02, digits: 3, maxSeg: 100000 }),
    trip: chan(trip, rate, { tol: 0.002, digits: 4 }),
    vmax: chan(vmax, rate, { hold: true, digits: 0 }),
  };

  // ---- optional coordinates / mini-map (privacy: only with the explicit opt-in) ----
  const lat = get('lat'), lon = get('lon');
  const hasCoords = lat.some(B.isNum) && lon.some(B.isNum);
  let mapPath = null;
  if ((style.widgets.coords || style.widgets.map) && !hasCoords) warnings.push('Coordinates are on, but the timeline has no lat/lon (rebuild it with coordinates enabled). Those widgets show [no data].');
  if (style.widgets.coords) {
    C.lat = chan(lat, rate, { tol: 0.000002, digits: 6 });
    C.lon = chan(lon, rate, { tol: 0.000002, digits: 6 });
  }
  if (style.widgets.map) {
    const mx = nul(), my = nul(), mp = nul();
    if (hasCoords) {
      const idx = []; for (let i = 0; i < n; i++) if (B.isNum(lat[i]) && B.isNum(lon[i])) idx.push(i);
      let la0 = 0; idx.forEach((i) => { la0 += lat[i]; }); la0 /= idx.length;
      const kx = 111320 * Math.cos((la0 * Math.PI) / 180), ky = 110540;
      const P = idx.map((i) => [lon[i] * kx, -lat[i] * ky]); // metres, y down
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      P.forEach((p) => { x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); });
      const pad = 24, box = 300 - 2 * pad;
      const sc = box / Math.max(x1 - x0, y1 - y0, 1);
      const ox = pad + (box - (x1 - x0) * sc) / 2, oy = pad + (box - (y1 - y0) * sc) / 2;
      const toBox = (p) => [ox + (p[0] - x0) * sc, oy + (p[1] - y0) * sc];
      const simp = B.simplify(P, 2).map(toBox);
      mapPath = simp.map((p) => [Math.round(p[0] * 10) / 10, Math.round(p[1] * 10) / 10]);
      // progress = arc length along the simplified path of the nearest point (monotone)
      const cum = [0]; for (let k = 1; k < simp.length; k++) cum.push(cum[k - 1] + Math.hypot(simp[k][0] - simp[k - 1][0], simp[k][1] - simp[k - 1][1]));
      const total = cum[cum.length - 1] || 1;
      let seg = 0;
      for (const i of idx) {
        const q = toBox([lon[i] * kx, -lat[i] * ky]);
        let best = Infinity, bestS = cum[seg];
        for (let k = seg; k < Math.min(simp.length - 1, seg + 40); k++) {
          const a = simp[k], b = simp[k + 1], dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1e-9;
          const u = Math.max(0, Math.min(1, ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / L2));
          const d = Math.hypot(a[0] + u * dx - q[0], a[1] + u * dy - q[1]);
          if (d < best) { best = d; bestS = cum[k] + u * Math.sqrt(L2); if (k > seg) seg = k; }
        }
        mx[i] = q[0]; my[i] = q[1]; mp[i] = (100 * bestS) / total;
      }
    }
    C.mapx = chan(mx, rate, { tol: 0.3, digits: 1 });
    C.mapy = chan(my, rate, { tol: 0.3, digits: 1 });
    C.mapp = chan(B.runningMax(mp), rate, { tol: 0.05, digits: 2 });
  }

  // ---- widget parameters ----
  let maxSpd = 0, peak = 0, low = 0;
  for (let i = 0; i < n; i++) {
    if (B.isNum(spd[i]) && spd[i] > maxSpd) maxSpd = spd[i];
    if (B.isNum(pw[i]) && dir[i] !== 0) { if (pw[i] > peak) peak = pw[i]; if (pw[i] < low) low = pw[i]; }
  }
  const step = 250;
  const scaleDraw = Math.min(6000, Math.max(1000, Math.ceil(peak / step) * step));
  const scaleRegen = Math.min(3000, Math.max(500, Math.ceil(-low / step) * step));
  const tickEvery = scaleDraw > 3000 ? 1000 : 500;
  const ticksDraw = []; for (let w = tickEvery; w < scaleDraw; w += tickEvery) ticksDraw.push(w);
  const ride = tl.ride || {};
  const rideStart = B.isNum(ride.videoStartS) ? ride.videoStartS : fs0 >= 0 ? fs0 / rate : 0;
  const rideEnd = B.isNum(ride.videoEndS) ? ride.videoEndS : lastValid(kmh) >= 0 ? lastValid(kmh) / rate : tl.video.durationS;
  const lay = layoutWidgets(style);
  const P = {
    speed: { unit: imperial ? 'mph' : 'km/h', ringMax: Math.max(30, Math.ceil(maxSpd / 10) * 10), decimals: style.speedDecimals, valueSize: speedValueSize(maxSpd, style.speedDecimals) },
    power: { scaleDraw, scaleRegen, ticksDraw, ticksRegen: scaleRegen > 500 ? [500] : [] },
    battery: {},
    vertical: { unit: style.vertUnit },
    gmeter: { unit: style.gUnit, pxPerG: 220, trailS: 1.5 },
    jerk: { max: 3 },
    clock: { clock24: style.clock24, baseDayMs, tz, tzSource: zone.source, tzOffsetMin: tzOff },
    stats: { distUnit: imperial ? 'mi' : 'km', speedUnit: imperial ? 'mph' : 'km/h', rideStart: Math.round(rideStart * 1000) / 1000, rideEnd: Math.round(rideEnd * 1000) / 1000 },
    coords: {},
    map: { path: mapPath },
  };
  const widgets = Object.keys(lay.widgets).map((id) => Object.assign({ id }, lay.widgets[id], { p: P[id] }));

  const col = {};
  for (const k in TOKENS) col[k] = hexToRgb(TOKENS[k]);
  const ramp = accentRamp(style.accent);
  col.accent = ramp.accent; col.accentDeep = ramp.deep; col.accentHi = ramp.hi;
  // Small labels and units are drawn straight over video or over a translucent plate: near-text
  // brightness so they stay readable over bright frames (owner, Nov 8), and the "[no data]" grey is
  // lifted a little for the same reason (it still reads as greyed out).
  const mixRound = (a, b, k) => a.map((x, i) => Math.round((x + (b[i] - x) * k) * 1000) / 1000);
  col.label = mixRound(col.muted, col.text, 0.8);
  col.dim = mixRound(col.dim, col.text, 0.35);

  const base = (tl.video.files && tl.video.files[0] ? String(tl.video.files[0]).replace(/\.[^.]+$/, '') : 'ride');
  let keys = 0; for (const k in C) keys += C[k].keys.t.length + (C[k].ok ? C[k].ok.t.length : 0);
  return {
    format: 'volthud-hudspec', version: 1,
    comp: { name: style.compName || 'Volt HUD ' + base, width: style.comp[0], height: style.comp[1], fps, frames, durationS: tl.video.durationS },
    style, colors: col, fonts: FONTS, plate: style.plate, safe: lay.safe,
    rateHz: rate, channels: C, widgets, warnings, keyCount: keys,
    clock: { tz, tzSource: zone.source, tzOffsetMin: tzOff, label: clockZoneLabel(zone) },
    source: { files: tl.video.files, rideStartVideoS: ride.videoStartS, sync: tl.sync ? { confidence: tl.sync.confidence, nudge_ms: tl.sync.nudge_ms, method: tl.sync.method } : null },
  };
}

module.exports = { buildHudSpec, tzOffsetMin, resolveClockZone, clockZoneOf, clockZoneLabel, FONTS, KMH_TO_MPH, speedValueSize };
