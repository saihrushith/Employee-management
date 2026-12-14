'use strict';
// Run with: node --test tests/
const test = require('node:test');
const assert = require('node:assert');
const A = require('../attention-core.js');

// 68-point stand-in: only the points the logic reads (jaw edges 0 and 16, nose tip 30).
const face = (noseX) => { const p = Array.from({ length: 68 }, () => ({ x: 100, y: 100 })); p[0] = { x: 60, y: 120 }; p[16] = { x: 140, y: 120 }; p[30] = { x: noseX, y: 110 }; return p; };

test('classifyFace: centred nose is facing, off-centre nose is turned', () => {
  assert.equal(A.classifyFace(face(100)), 'front');        // ratio 0.50
  assert.equal(A.classifyFace(face(108)), 'front');        // 0.60, slightly off-axis is still fine
  assert.equal(A.classifyFace(face(120)), 'side');         // 0.75
  assert.equal(A.classifyFace(face(72)), 'side');          // 0.15
  assert.equal(A.classifyFace(null), 'none');
  assert.equal(A.classifyFace(face(100).map((p) => ({ x: 50, y: p.y }))), 'none'); // degenerate width
});

// Feed `seconds` of one observation every 2 s starting at t0. Returns last result and next time.
const feed = (sm, obs, seconds, t0, log) => { let r, t = t0; for (let i = 0; i < seconds / 2; i++) { r = sm.step(obs, t); if (r.changed && log) log.push([t, r.state]); t += 2000; } return { r, t }; };

test('away: 15 s without a face raises it once, not earlier', () => {
  const sm = A.makeAttention({ away: 15, look: 20 }); const log = [];
  let x = feed(sm, 'front', 20, 0, log);
  assert.equal(sm.state, 'ok');
  x = feed(sm, 'none', 10, x.t, log);
  assert.equal(sm.state, 'ok', 'only 10 s so far');
  x = feed(sm, 'none', 12, x.t, log);
  assert.equal(sm.state, 'away');
  assert.deepEqual(log.map((l) => l[1]), ['away'], 'exactly one change event');
});

test('returning (two facing samples) clears it', () => {
  const sm = A.makeAttention({ away: 10, look: 10 }); const log = [];
  let x = feed(sm, 'none', 30, 0, log); assert.equal(sm.state, 'away');
  x = feed(sm, 'front', 2, x.t, log); assert.equal(sm.state, 'away', 'one facing sample is not enough');
  x = feed(sm, 'front', 2, x.t, log); assert.equal(sm.state, 'ok');
  assert.deepEqual(log.map((l) => l[1]), ['away', 'ok']);
});

test('looking away: a turned head for 20 s', () => {
  const sm = A.makeAttention({ away: 15, look: 20 });
  let x = feed(sm, 'front', 10, 0); x = feed(sm, 'side', 30, x.t);
  assert.equal(sm.state, 'looking_away');
});

test('turning away then leaving escalates to away', () => {
  const sm = A.makeAttention({ away: 15, look: 20 });
  let x = feed(sm, 'front', 10, 0); x = feed(sm, 'side', 24, x.t); assert.equal(sm.state, 'looking_away');
  x = feed(sm, 'none', 20, x.t); assert.equal(sm.state, 'away');
});

test('flickering detector (every other sample misses) never raises an alert', () => {
  const sm = A.makeAttention({ away: 15, look: 20 }); let t = 0, changed = 0;
  for (let i = 0; i < 120; i++) { if (sm.step(i % 2 ? 'none' : 'front', t).changed) changed++; t += 2000; }
  assert.equal(changed, 0); assert.equal(sm.state, 'ok');
});

test('a short glance away (5 s) is ignored', () => {
  const sm = A.makeAttention({ away: 15, look: 20 });
  let x = feed(sm, 'front', 20, 0); x = feed(sm, 'side', 6, x.t); x = feed(sm, 'front', 20, x.t);
  assert.equal(sm.state, 'ok');
});

test('reset clears state', () => {
  const sm = A.makeAttention({ away: 6, look: 6 }); feed(sm, 'none', 30, 0); assert.equal(sm.state, 'away');
  sm.reset(); assert.equal(sm.state, 'ok');
});

test('latch fires once after the hold time and re-arms after the condition clears', () => {
  const l = A.makeLatch(10000, 5000); let fired = 0;
  for (let t = 0; t <= 30000; t += 2000) if (l.step(true, t)) fired++;
  assert.equal(fired, 1);
  for (let t = 32000; t <= 40000; t += 2000) l.step(false, t);
  for (let t = 42000; t <= 60000; t += 2000) if (l.step(true, t)) fired++;
  assert.equal(fired, 2, 'fires again after being cleared');
});

test('frame statistics', () => {
  const a = new Float32Array([10, 20, 30]), b = new Float32Array([10, 22, 27]);
  assert.equal(A.meanLuma(a), 20);
  assert.ok(Math.abs(A.meanAbsDiff(a, b) - 5 / 3) < 1e-9);
  assert.equal(A.meanAbsDiff(a, new Float32Array([1])), null);
});

test('virtual camera labels are recognised, real ones are not', () => {
  for (const s of ['OBS Virtual Camera', 'ManyCam Virtual Webcam', 'Snap Camera', 'XSplit VCam', 'DroidCam Source 3']) assert.ok(A.VIRTUAL_CAM_RE.test(s), s);
  for (const s of ['Integrated Camera (04f2:b6ea)', 'HP Wide Vision HD Camera', 'Logitech C920 HD Pro Webcam', 'USB2.0 HD UVC WebCam']) assert.ok(!A.VIRTUAL_CAM_RE.test(s), s);
});

test('slow sampling (every 5 s on a weak computer) still detects away, and does not false-alarm', () => {
  const sm = A.makeAttention({ away: 15, look: 20 }); let t = 0;
  for (let i = 0; i < 6; i++) { sm.step('front', t); t += 5000; }
  for (let i = 0; i < 6; i++) sm.step('none', (t += 5000));
  assert.equal(sm.state, 'away');
  const s2 = A.makeAttention({ away: 15, look: 20 }); t = 0; let changed = 0;
  for (let i = 0; i < 40; i++) { if (s2.step(i % 2 ? 'none' : 'front', t).changed) changed++; t += 5000; }
  assert.equal(changed, 0);
});

test('head down while working is never "away"; away still clears when she is present again', () => {
  const sm = A.makeAttention({ away: 15, look: 20 });
  for (let t = 0; t < 120000; t += 2000) sm.step('down', t);
  assert.equal(sm.state, 'ok');
  for (let t = 120000; t < 160000; t += 2000) sm.step('none', t);
  assert.equal(sm.state, 'away');
  sm.step('down', 162000); sm.step('down', 164000);
  assert.equal(sm.state, 'ok', 'working with the head down counts as present');
});
