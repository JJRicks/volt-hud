'use strict';
const test = require('node:test');
const assert = require('node:assert');
const V = require('../core/parse/volt');
const D = require('../core/derive/derive');
const S = require('../core/util/signal');
const { parseCsv } = require('../core/util/csv');
const { buildTimeline, nullRuns } = require('../core/timeline');

const HDR = 'schema_version,event,recorded_utc,wall_ms,monotonic_ms,frame,key,numeric,text,unit,source_command,sensor_updated_monotonic_ms,sensor_age_ms,current_direction,details';
function sensors(rows) { return [HDR].concat(rows.map((r) => r.join(','))).join('\n') + '\n'; }
function frame(f, m, entries) {
  const out = [['1', 'BEGIN', '', 0, m, f, '', entries.length, '', '', '', '', '', '', '']];
  for (const e of entries) out.push(['1', 'SENSOR', '', 0, m, f, e[0], e[1], '', '', e[2], e[3], '', '', '']);
  out.push(['1', 'COMMIT', '', 0, m, f, '', '', '', '', '', '', '', '', '']);
  return out;
}

test('CSV parser handles quotes, commas and CRLF', () => {
  assert.deepStrictEqual(parseCsv('a,"b,c","d""e"\r\n1,,3\n'), [['a', 'b,c', 'd"e'], ['1', '', '3']]);
});

test('sensor journal: committed frames only, dedupe by update time, V*A power with direction', () => {
  const rows = [['1', 'START', '', 1000, 100, '', 'p', '', '"Label, with comma"', '', '', '', '', 'POSITIVE_IS_DRAW', '']]
    .concat(frame(1, 1000, [['speed_kmh', 10, '146', 990], ['voltage_v', 50, '144', 995], ['current_a', 2, '144', 995]]))
    .concat(frame(2, 2000, [['speed_kmh', 10, '146', 990], ['voltage_v', 50, '144', 1995], ['current_a', -4, '144', 1995]]))
    .concat([['1', 'DIRECTION', '', 0, 2500, '', '', '', '', '', '', '', '', 'NEGATIVE_IS_DRAW', '']])
    .concat(frame(3, 3000, [['speed_kmh', 12, '146', 2990], ['voltage_v', 51, '144', 2995], ['current_a', -3, '144', 2995], ['current_a_other', 1, '144', 2995]]))
    // an uncommitted frame must be ignored
    .concat([['1', 'BEGIN', '', 0, 4000, 4, '', 1, '', '', '', '', '', '', ''], ['1', 'SENSOR', '', 0, 4000, 4, 'speed_kmh', 99, '', '', '146', 3990, '', '', '']]);
  const s = V.parseSensors(sensors(rows));
  assert.strictEqual(s.start.label, 'Label, with comma');
  assert.deepStrictEqual(s.series.speed_kmh.v, [10, 12]);
  assert.deepStrictEqual(s.directions.map((d) => d[1]), ['POSITIVE_IS_DRAW', 'NEGATIVE_IS_DRAW']);
  const p = V.powerSeries(s.series, s.directions);
  assert.deepStrictEqual(p.rawW, [100, -200, -153]);
  assert.deepStrictEqual(p.w, [100, -200, 153]); // after the flip, negative current is draw
  assert.deepStrictEqual(p.dir, [1, -1, 1]);
  const u = V.powerSeries(s.series, [[0, 'UNCONFIRMED']]);
  assert.deepStrictEqual(u.dir, [0, 0, 0]);
  assert.deepStrictEqual(u.w, [100, 200, 153]);
});

test('clock fit maps mono to UTC with slope and offset', () => {
  const m = [], u = [];
  for (let i = 0; i < 50; i++) { m.push(1e6 + i * 1000); u.push(1.79e12 + i * 1000.02 + (i === 20 ? 900 : 0)); }
  const c = V.fitClock(m, u, [], []);
  assert.ok(Math.abs(c.driftPpm - 20) < 0.5, c.driftPpm);
  assert.ok(Math.abs(V.monoToUtc(c, 1e6 + 10000) - (1.79e12 + 10000.2)) < 1);
});

test('derivations: vertical rate, longitudinal and lateral g, jerk on analytic curves', () => {
  const t = [], hPa = [];
  for (let i = 0; i <= 120; i++) { t.push(i * 1000); hPa.push(1013.25 * Math.pow(1 - (0.5 * i) / 44330.77, 1 / 0.190263)); } // climbs 0.5 m/s
  const grid = []; for (let m = 20000; m <= 100000; m += 100) grid.push(m);
  const vt = D.vertical({ phone: { pressure: { t, hPa }, gps: { t: [], alt: [], vAcc: [] } } }, grid);
  assert.strictEqual(vt.source, 'barometer');
  assert.ok(Math.abs(S.median(vt.vert) - 0.5) < 0.01, 'vert ' + S.median(vt.vert));

  // speed ramps at 2 m/s^2; yaw 0.2 rad/s about up => lat = v*0.2
  const mono = [], v = [];
  for (let i = 0; i < 300; i++) { mono.push(i * 100); v.push(5 + 0.2 * i * 0.1 * 10); }
  const q = [], mt = [];
  for (let i = 0; i < 600; i++) { const th = 0.2 * i * 0.05; mt.push(i * 50); q.push([0, 0, Math.sin(th / 2), Math.cos(th / 2)]); }
  const gf = D.gForces(Float64Array.from(v), Float64Array.from(mono), 10, { t: mt, quat: q });
  const k = 150;
  assert.ok(Math.abs(gf.lon[k] - 2 / D.G) < 0.005, 'lon ' + gf.lon[k]);
  assert.ok(Math.abs(gf.lat[k] - (v[k] * 0.2) / D.G) < 0.01, 'lat ' + gf.lat[k]);
  // jerk of a constant longitudinal accel + slowly growing lateral accel (v' * 0.2 = 0.4 m/s^3)
  assert.ok(Math.abs(gf.jerk[k] - 0.4) < 0.05, 'jerk ' + gf.jerk[k]);
});

test('nullRuns lists gaps in seconds', () => {
  assert.deepStrictEqual(nullRuns([null, null, 1, 2, null, 3], 10), [[0, 0.2], [0.4, 0.5]]);
});

test('timeline spans the whole .360 with nulls outside the ride', () => {
  const gopro = { durationS: 30, fps: 29.97, device: 'x', chapters: [{ file: 'GS010001.360', offsetS: 0, durationS: 30 }], gps: null };
  const sp = { t: [], v: [], cmd: [] }, vv = { t: [], v: [], cmd: [] }, aa = { t: [], v: [], cmd: [] }, bb = { t: [], v: [], cmd: [] };
  for (let i = 0; i <= 10; i++) { const m = 1e6 + i * 1000; sp.t.push(m); sp.v.push(18); vv.t.push(m); vv.v.push(50); aa.t.push(m); aa.v.push(2); bb.t.push(m); bb.v.push(80); }
  const series = { speed_kmh: sp, voltage_v: vv, current_a: aa, battery_percent: bb };
  const directions = [[1e6, 'POSITIVE_IS_DRAW']];
  const volt = { files: {}, start: { mono: 1e6, direction: 'POSITIVE_IS_DRAW' }, stop: { mono: 1e6 + 10000 }, scooter: { series, directions }, power: V.powerSeries(series, directions), clock: { utc0: 1.79e12, mono0: 1e6, slope: 1 } };
  const sync = { monoRefMs: 1e6, videoAtRefS: 5, slope: 1, stats: {}, notes: [], coarse: {} };
  const tl = buildTimeline(gopro, volt, sync, { rateHz: 10 });
  assert.strictEqual(tl.samples, 300);
  assert.strictEqual(tl.channels.speedKmh.length, 300);
  assert.strictEqual(tl.channels.speedKmh[0], null);
  assert.strictEqual(tl.channels.speedSrc[100], 'scooter');
  assert.ok(Math.abs(tl.channels.speedKmh[100] - 18) < 1e-6);
  assert.strictEqual(tl.channels.powerW[100], 100);
  assert.strictEqual(tl.channels.powerDir[100], 1);
  assert.strictEqual(tl.channels.powerW[200], null);
  assert.deepStrictEqual(tl.gaps.powerW, [[0, 5], [15.1, 30]]);
  assert.ok(!('lat' in tl.channels), 'coordinates are off by default');
});

// A GoPro GPS track at 10 Hz (video s): stopped, 0 -> 12 m/s at 1.2 m/s^2, 12 m/s, a 4 m/s^2 stop
// at 30 s, stopped; then the rows a flaky camera wrote (shapes from a real GoPro MAX, numbers made up
// here): corrupt rows with fix 3, a half-second false lock and in-range spikes. bad[t] = planted.
function flakyGps() {
  const g = { t: [], lat: [], lon: [], alt: [], s2: [], s3: [], fix: [], dop: [], src: 'GPS5' };
  const bad = new Set();
  const row = (t, s2, alt, fix, isBad) => {
    g.t.push(t); g.lat.push(0); g.lon.push(0); g.alt.push(alt); g.s2.push(s2); g.s3.push(Math.abs(s2)); g.fix.push(fix); g.dop.push(1.5);
    if (isBad) bad.add(t);
  };
  for (let i = 0; i <= 600; i++) {
    const t = Math.round(i) / 10;
    const clean = t < 10 ? 0 : t < 20 ? 1.2 * (t - 10) : t < 30 ? 12 : t < 33 ? 12 - 4 * (t - 30) : 0;
    const noisy = Math.max(0, clean + 0.1 * Math.sin(i));
    if (t === 5 || t === 5.1) row(t, 16, 100, 3, true); // first rows after a lock: 58 km/h among 0
    else if (t === 25) row(t, 30, 102.5, 3, true); // in range, but 18 m/s off its neighbours
    else if (t === 40.5 || t === 40.8) row(t, 15000.5, 150000.25, 3, true); // corrupt row, fix 3
    else if (t === 45) row(t, -1900000, -240000, 3, true);
    else if (t >= 50 && t < 55) {
      // lock lost; three rows of a false half-second lock in the middle, altitude climbing
      if (t === 52 || t === 52.3 || t === 52.6) row(t, t === 52 ? 33 : t === 52.3 ? 36 : 39, 100 + (t - 51.9) * 700, 3, true);
      else row(t, 0, -900, 0, false);
    } else row(t, noisy, 100 + 0.1 * t, 3, false);
  }
  return { g, bad };
}

test('GoPro GPS speed: corrupt rows, a false lock and spikes are left out; every clean row stays', () => {
  const { g, bad } = flakyGps();
  const c = D.goproSpeedSamples(g);
  const kept = new Set(c.t);
  for (const t of bad) assert.ok(!kept.has(t), 'planted bad row at ' + t + ' s was kept');
  const clean = g.t.filter((t, i) => g.fix[i] >= 2 && !bad.has(t));
  assert.deepStrictEqual(clean.filter((t) => !kept.has(t)), [], 'clean rows dropped (speeding up, the peak and the hard stop all stay)');
  assert.ok(Math.max.apply(null, c.s) < 12.2);
  assert.deepStrictEqual(D.goproSpeedSamples(null), { t: [], s: [] });
});

test('timeline: a corrupt GoPro GPS row before Volt starts does not reach speed, trip, max or the ring', () => {
  const { g } = flakyGps();
  const gopro = { durationS: 70, fps: 29.97, device: 'x', chapters: [{ file: 'GS010001.360', offsetS: 0, durationS: 70 }], gps: g };
  const sp = { t: [], v: [], cmd: [] };
  for (let i = 0; i <= 10; i++) { sp.t.push(1e6 + i * 1000); sp.v.push(18); sp.cmd.push('146'); }
  const volt = { files: {}, start: { mono: 1e6, direction: 'POSITIVE_IS_DRAW' }, stop: { mono: 1e6 + 10000 }, scooter: { series: { speed_kmh: sp }, directions: [[1e6, 'POSITIVE_IS_DRAW']] }, power: { t: [], w: [], dir: [] }, clock: { utc0: 1.79e12, mono0: 1e6, slope: 1 } };
  // Volt starts at 60 s of video: before that, only the GoPro has a speed (and the HUD shows [no data] for the rest).
  const sync = { monoRefMs: 1e6, videoAtRefS: 60, slope: 1, stats: {}, notes: [], coarse: {} };
  const tl = buildTimeline(gopro, volt, sync, { rateHz: 10 });
  const kmh = tl.channels.speedKmh;
  const max = Math.max.apply(null, kmh.filter((x) => x != null));
  assert.ok(max < 44, 'speed max ' + max + ' km/h');
  assert.strictEqual(tl.channels.speedSrc[405], 'gopro-gps');
  assert.ok(kmh[405] < 1, 'stopped at the corrupt row: ' + kmh[405]);
  assert.strictEqual(tl.channels.speedSrc[650], 'scooter');
  assert.strictEqual(tl.channels.powerW[405], null);
  const spec = require('../core/hud/spec').buildHudSpec(tl, { units: 'imperial' });
  const ring = spec.widgets.find((w) => w.id === 'speed').p.ringMax;
  assert.strictEqual(ring, 30, 'ring scale ' + ring + ' mph');
  assert.ok(Math.max.apply(null, spec.channels.vmax.keys.v) <= 27, 'running max ' + Math.max.apply(null, spec.channels.vmax.keys.v) + ' mph');
  assert.ok(Math.max.apply(null, spec.channels.trip.keys.v) < 0.25, 'trip ' + Math.max.apply(null, spec.channels.trip.keys.v) + ' mi');
});

// A patchy camera (shapes from the Dec 9 GoPro MAX, numbers made up here): 1 s payloads of 1-7 GPS
// rows spread over the payload, about a third of them with none, and an 8 s stretch without a fix.
// Clean speed (m/s): stopped, 0 -> 12 at 1.2 m/s^2, 12, a 4 m/s^2 stop, stopped, up to 8 m/s with
// the outage (45-53 s), slowing to 0 by 70 s. Planted bad rows as in flakyGps, here among sparse rows.
function sparseGps() {
  const g = { t: [], lat: [], lon: [], alt: [], s2: [], s3: [], fix: [], dop: [], src: 'GPS5' };
  const bad = new Set();
  const row = (t, s2, alt, fix, isBad) => {
    g.t.push(t); g.lat.push(0); g.lon.push(0); g.alt.push(alt); g.s2.push(s2); g.s3.push(Math.abs(s2)); g.fix.push(fix); g.dop.push(1.8);
    if (isBad) bad.add(t);
  };
  const clean = (t) => (t < 10 ? 0 : t < 20 ? 1.2 * (t - 10) : t < 30 ? 12 : t < 33 ? 12 - 4 * (t - 30) : t < 38 ? 0 : t < 44 ? (8 * (t - 38)) / 6 : t < 60 ? 8 : Math.max(0, 8 - 0.8 * (t - 60)));
  const counts = [3, 0, 5, 1, 0, 7, 2, 4, 0, 6, 1, 3, 0, 2, 5]; // rows per payload, repeating
  for (let k = 0; k < 80; k++) {
    const c = counts[k % counts.length];
    for (let j = 0; j < c; j++) {
      const t = Math.round((k + j / c) * 1000) / 1000;
      if (t >= 45 && t < 53) row(t, 0, -900, 0, false); // no fix
      else row(t, Math.max(0, clean(t) + 0.15 * Math.sin(7 * t)), 100 + 0.05 * t, 3, false);
    }
  }
  row(5.05, 16, 100, 3, true); row(5.15, 16.2, 100, 3, true); // first rows after a lock: 58 km/h among 0
  row(25.5, 15000.5, 150000.25, 3, true); // corrupt row, fix 3
  row(26.4, 30, 101.3, 3, true); // in range, but 18 m/s off the rows around it
  row(35.5, -1900000, -240000, 3, true);
  row(49.0, 33, 170, 3, true); row(49.3, 36, 380, 3, true); row(49.6, 39, 590, 3, true); // false lock in the outage
  const ix = g.t.map((t, i) => i).sort((a, b) => g.t[a] - g.t[b]);
  for (const k of Object.keys(g)) if (Array.isArray(g[k])) g[k] = ix.map((i) => g[k][i]);
  return { g, bad, clean };
}

test('GoPro GPS speed, sparse payloads: clean rows stay, planted bad rows still go', () => {
  const { g, bad } = sparseGps();
  const c = D.goproSpeedSamples(g);
  const kept = new Set(c.t);
  for (const t of bad) assert.ok(!kept.has(t), 'planted bad row at ' + t + ' s was kept');
  const clean = g.t.filter((t, i) => g.fix[i] >= 2 && !bad.has(t));
  assert.deepStrictEqual(clean.filter((t) => !kept.has(t)), [], 'clean rows dropped');
  assert.ok(Math.max.apply(null, c.s) < 12.2);
  // the dense rows of flakyGps are judged as before: all its planted rows still go
  const f = flakyGps(), fk = new Set(D.goproSpeedSamples(f.g).t);
  for (const t of f.bad) assert.ok(!fk.has(t), 'flakyGps bad row at ' + t + ' s was kept');
});

test('GoPro GPS speed track: sparse payloads and empty seconds are bridged, a real outage is not', () => {
  const { g } = sparseGps();
  const grid = Float64Array.from({ length: 800 }, (_, i) => i / 10);
  const tr = D.goproSpeedTrack(D.goproSpeedSamples(g), grid);
  const runs = nullRuns(S.round(tr, 2), 10);
  assert.strictEqual(runs.length, 2, JSON.stringify(runs));
  assert.ok(runs[0][0] >= 44 && runs[0][0] <= 45.5 && runs[0][1] >= 53 && runs[0][1] <= 54, 'outage ' + JSON.stringify(runs[0]));
  assert.ok(runs[1][0] >= 78, 'after the last row ' + JSON.stringify(runs[1]));
  // a hole of up to 3 s is bridged with a straight line, a longer one is not, and nothing is extrapolated
  const a = Float64Array.from([NaN, 1, NaN, NaN, 4, NaN, NaN, NaN, NaN, 3, NaN]);
  D.bridgeGaps(a, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 3);
  assert.deepStrictEqual(Array.from(a).map((x) => (Number.isFinite(x) ? x : null)), [null, 1, 2, 3, 4, null, null, null, null, 3, null]);
});

test('timeline + HUD: patchy GoPro GPS and 1 Hz scooter gaps never blink "[no data]"', () => {
  const { g, clean } = sparseGps();
  const gopro = { durationS: 100, fps: 29.97, device: 'x', chapters: [{ file: 'GS010001.360', offsetS: 0, durationS: 100 }], gps: g };
  // scooter about 1 Hz (1.08 s) from 75 s of video, with two 2.1 s gaps; phone GPS reads 2 m/s more
  const sp = { t: [], v: [], cmd: [] };
  let m = 1e6;
  for (let k = 0; k < 15; k++) { sp.t.push(m); sp.v.push(18); sp.cmd.push('146'); m += k === 4 || k === 9 ? 2112 : 1078; }
  const pg = { t: [], speed: [], speedAcc: [], alt: [], vAcc: [] };
  for (let k = 0; k <= 15; k++) { pg.t.push(1e6 + k * 1000); pg.speed.push(18 / 3.6 + 2); pg.speedAcc.push(0.5); pg.alt.push(100); pg.vAcc.push(3); }
  const stop = sp.t[sp.t.length - 1];
  const volt = { files: {}, start: { mono: 1e6, direction: 'POSITIVE_IS_DRAW' }, stop: { mono: stop }, scooter: { series: { speed_kmh: sp }, directions: [[1e6, 'POSITIVE_IS_DRAW']] }, power: { t: [], w: [], dir: [] }, phone: { gps: pg }, clock: { utc0: 1.79e12, mono0: 1e6, slope: 1 } };
  const sync = { monoRefMs: 1e6, videoAtRefS: 75, slope: 1, stats: {}, notes: [], coarse: {} };
  const tl = buildTimeline(gopro, volt, sync, { rateHz: 10 });
  const kmh = tl.channels.speedKmh, src = tl.channels.speedSrc;
  // no data only for the GPS outage and after the ride (the GoPro's rows end at 78 s, the ride at 92 s)
  assert.strictEqual(tl.gaps.speedKmh.length, 2, JSON.stringify(tl.gaps.speedKmh));
  assert.ok(tl.gaps.speedKmh[0][0] >= 44 && tl.gaps.speedKmh[0][1] <= 54, JSON.stringify(tl.gaps.speedKmh));
  assert.ok(tl.gaps.speedKmh[1][0] >= 92, JSON.stringify(tl.gaps.speedKmh));
  for (let i = 750; i < 750 + Math.floor((stop - 1e6) / 100); i++) assert.strictEqual(src[i], 'scooter', 'ride sample ' + i + ' ' + src[i]);
  for (let i = 0; i < 750; i++) if (kmh[i] != null) assert.ok(Math.abs(kmh[i] / 3.6 - clean(i / 10)) < 2.5, 'GoPro speed at ' + i / 10 + ' s: ' + kmh[i]);
  // HUD: "[no data]" for the outage and after the ride, nowhere else; every state of the speed
  // readout lasts at least 1 s
  const spec = require('../core/hud/spec').buildHudSpec(tl, { units: 'metric' });
  const ok = spec.channels.spd.ok;
  assert.deepStrictEqual(ok.v, [1, 0, 1, 0], JSON.stringify(ok));
  for (let k = 1; k < ok.t.length; k++) assert.ok(ok.t[k] - ok.t[k - 1] >= 1, 'state at ' + ok.t[k - 1] + ' s lasts ' + (ok.t[k] - ok.t[k - 1]) + ' s');
  assert.ok(Math.max.apply(null, spec.channels.vmax.keys.v) <= 44, 'running max ' + Math.max.apply(null, spec.channels.vmax.keys.v));
});
