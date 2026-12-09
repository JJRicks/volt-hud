'use strict';
// Node 17 smoke test for the core (CEP 12 ships Node 17.7): no node:test here.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const core = require('../core');
const { makeRide, gpmfPayload, makeMp4 } = require('../tools/fixtures/synth');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'volthud-smoke-'));
  const pay = [];
  for (let i = 0; i < 3; i++) pay.push(gpmfPayload({ accl: [[9.8, 0, 0], [9.8, 0, 0]], gps5: [[1, 2, 3, 4, 5]], gpsuMs: Date.UTC(2026, 10, 7) + i * 1001 }));
  const f = path.join(dir, 'GS010001.360');
  fs.writeFileSync(f, makeMp4(pay));
  const g = await core.gopro.loadGoPro([f]);
  assert.strictEqual(g.gpsTime.t.length, 3);

  const r = makeRide({ durationS: 200, rideS: 170, videoAtStartS: 10, seed: 5 });
  for (const k in r.files) fs.writeFileSync(path.join(dir, k), r.files[k]);
  const volt = core.volt.loadVolt(dir);
  const s = core.sync.syncRide(r.gopro, volt, {});
  assert.ok(Math.abs(s.rideStartVideoS - 10) < 0.05, 'sync ' + s.rideStartVideoS);
  // no GoPro GPS time: whole-ride search (FFT) and the manual anchor
  const ng = Object.assign({}, r.gopro, { gpsTime: { t: [], utc: [], fix: [], dop: [] } });
  const sn = core.sync.syncRide(ng, volt, {});
  assert.strictEqual(sn.mode, 'search');
  assert.ok(Number.isFinite(sn.rideStartVideoS) && typeof sn.summary === 'string');
  const sa = core.sync.syncRide(ng, volt, { anchorVideoS: 30 });
  assert.strictEqual(sa.mode, 'anchor');
  const tl = core.timeline.buildTimeline(r.gopro, volt, s, {});
  assert.strictEqual(tl.samples, 2000);
  const html = core.report.buildReport(r.gopro, volt, s, tl);
  const ride = { videos: [f], gopro: r.gopro, volt };
  const strip = core.strip.syncStrip(r.gopro, volt, s);
  assert.ok(strip.imu && strip.speed);
  const spec = core.hud.buildHudSpec(core.pipeline.makeTimeline(ride, core.pipeline.applyNudge(s, 100), { tz: 'America/Boise' }), { preset: 'strip', units: 'imperial' });
  assert.ok(spec.widgets.length === 8 && spec.keyCount > 0);
  assert.ok(html.length > 1000);

  // The one-file Everything export reads into the same structures as the older files of its ride.
  const evDir = path.join(__dirname, 'fixtures', 'everything');
  const evNames = fs.readdirSync(evDir);
  const evFile = path.join(evDir, evNames.find((n) => /-everything\.json$/.test(n)));
  const ev = core.volt.loadVolt(evFile);
  const old = core.volt.loadVolt(evNames.filter((n) => !/-everything\.json$/.test(n)).map((n) => path.join(evDir, n)));
  assert.deepStrictEqual(ev.scooter.series, old.scooter.series);
  assert.deepStrictEqual(ev.phone, old.phone);
  assert.deepStrictEqual(ev.motion, old.motion);
  assert.deepStrictEqual(ev.clock, old.clock);
  assert.deepStrictEqual(core.pipeline.expandVolt([evFile]).inputs, [evFile]);
  // Read by column name: an Everything file with its phone and motion columns reordered reads the same.
  const evDoc = JSON.parse(fs.readFileSync(evFile, 'utf8'));
  for (const t of [evDoc.phone.motion].concat(Object.keys(evDoc.phone.journal.events).map((k) => evDoc.phone.journal.events[k]))) {
    const at = t.columns.slice();
    t.columns = at.slice().reverse();
    t.rows = t.rows.map((r) => t.columns.map((k) => r[at.indexOf(k)]));
  }
  const moved = core.volt.readEverything(evDoc, 'moved.json');
  assert.deepStrictEqual(moved.phone, ev.phone);
  assert.deepStrictEqual(moved.motion, ev.motion);
  // GoPro GPS speed leaves out a corrupt row (fix 3, 15,000 m/s at 150 km up).
  const gg = { t: [], s2: [], alt: [], fix: [] };
  for (let i = 0; i < 40; i++) { gg.t.push(i / 10); gg.s2.push(i === 20 ? 15000.5 : 2); gg.alt.push(i === 20 ? 150000.25 : 100); gg.fix.push(3); }
  const gs = core.derive.goproSpeedSamples(gg);
  assert.ok(gs.t.length === 39 && Math.max.apply(null, gs.s) === 2);
  // Sparse payloads (1-3 rows a second, every third second none) are bridged; the HUD never blinks.
  const sg = { t: [], s2: [], alt: [], fix: [] };
  for (let k = 0; k < 30; k++) for (let j = 0; j < [2, 0, 3, 1][k % 4]; j++) { sg.t.push(k + j / 3); sg.s2.push(5); sg.alt.push(100); sg.fix.push(3); }
  const sr = core.derive.goproSpeedSamples(sg);
  assert.ok(sr.t.length >= sg.t.length - 1, sr.t.length + ' of ' + sg.t.length); // the very first row has too few others
  const grid = []; for (let i = 0; i <= 288; i++) grid.push(i / 10); // the last row is at 28.33 s
  assert.ok(Array.from(core.derive.goproSpeedTrack(sr, grid)).every((x) => x === 5));
  assert.deepStrictEqual(require('../core/hud/bake').steady([1, null, 1, 1, 1, 1, 1, 1, 1, 1, 1], 10, 1)[1], 1);
  console.log('core smoke OK on Node ' + process.version + ': sync error ' + ((s.rideStartVideoS - 10) * 1000).toFixed(1) + ' ms, ' + s.method);
})().catch((e) => { console.error(e); process.exit(1); });
