import test from 'node:test';
import assert from 'node:assert/strict';
import '../js/core.js';
import '../js/schedule.js';

const { Monitor, alarmSamples, sensitivityToJump } = globalThis.SoundCore;
const { inWindow, backupDue } = globalThis.Schedule;

let seed = 1;
const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
const noise = (sr, secs, amp) => Float32Array.from({ length: Math.round(sr * secs) }, () => rand() * amp);

/** Decaying 220 Hz + noise thump, like knuckles on wood. */
function addKnock(buf, sr, at, amp) {
  for (let i = 0, n = sr * 0.12; i < n; i++) {
    const t = i / sr;
    buf[Math.round(at * sr) + i] += amp * Math.exp(-t / 0.025) * (0.7 * Math.sin(2 * Math.PI * 220 * t) + 0.3 * rand());
  }
}
/** Voice-like harmonics with a soft 60 ms onset. */
function addVoice(buf, sr, at, secs, amp) {
  for (let i = 0; i < secs * sr; i++) {
    const t = i / sr;
    let v = 0;
    for (let h = 1; h <= 12; h++) v += Math.sin(2 * Math.PI * 170 * h * t * (1 + 0.02 * Math.sin(5 * t))) / h;
    buf[Math.round(at * sr) + i] += amp * 0.4 * Math.min(1, t / 0.06) * v;
  }
}
function run(sr, buf, sensitivity = 60, setup = {}) {
  const events = [];
  let pos = 0;
  const m = new Monitor(sr, (e) => e.type !== 'level' && events.push({ ...e, t: pos / sr }));
  m.command({ enabled: true, jump: sensitivityToJump(sensitivity), ...setup });
  for (; pos < buf.length; pos += 128) m.process(buf.subarray(pos, pos + 128));
  return events;
}

for (const sr of [16000, 24000, 44100, 48000]) {
  test(`${sr} Hz: knock triggers within 60 ms`, () => {
    const b = noise(sr, 6, 0.002);
    addKnock(b, sr, 4, 0.2);
    const [e] = run(sr, b);
    assert.equal(e?.type, 'trigger');
    assert.ok(e.t >= 3.99 && e.t < 4.06, `at ${e.t}`);
  });
  test(`${sr} Hz: calling out triggers within 100 ms`, () => {
    const b = noise(sr, 6, 0.002);
    addVoice(b, sr, 4, 1, 0.1);
    const [e] = run(sr, b);
    assert.ok(e && e.t >= 3.99 && e.t < 4.1, `at ${e?.t}`);
  });
  test(`${sr} Hz: leak found when the mic hears the alarm, not otherwise`, () => {
    const loop = alarmSamples(sr);
    const b = noise(sr, 2, 0.003);
    for (let i = 0; i < sr; i++) b[sr / 2 + i] += 0.003 * loop[i % loop.length];
    const setup = { enabled: false, checkLeak: true };
    const leak = run(sr, b, 60, setup).find((e) => e.type === 'leak');
    assert.ok(leak && leak.t < 0.8, `at ${leak?.t}`);
    const other = noise(sr, 20, 0.003);
    for (let s = 1; s < 18; s += 2) { addVoice(other, sr, s, 1, 0.1); addKnock(other, sr, s + 1.4, 0.3); }
    assert.deepEqual(run(sr, other, 60, setup), []);
  });
}

test('steady loud fan never triggers, a knock over it does', () => {
  const sr = 48000;
  const b = noise(sr, 60, 0.05);
  assert.deepEqual(run(sr, b), []);
  assert.deepEqual(run(sr, b, 85), []);
  addKnock(b, sr, 50, 0.9);
  assert.equal(run(sr, b).length, 1);
});
test('fan slowly spinning up does not trigger', () => {
  const sr = 48000;
  const b = noise(sr, 40, 1);
  for (let i = 0; i < b.length; i++) b[i] *= 0.002 * 10 ** (Math.min(1, i / (30 * sr)) * 1.4);
  assert.deepEqual(run(sr, b), []);
});
test('quiet rustle ignored at default, caught at high sensitivity', () => {
  const sr = 48000;
  const b = noise(sr, 6, 0.0001);
  addKnock(b, sr, 4, 0.004);
  assert.equal(run(sr, b, 60).length, 0);
  assert.equal(run(sr, b, 95).length, 1);
});
test('disabled detector stays quiet; only one trigger until re-enabled', () => {
  const sr = 48000;
  const b = noise(sr, 8, 0.002);
  for (const t of [4, 4.3, 4.6]) addKnock(b, sr, t, 0.3);
  assert.equal(run(sr, b).length, 1);
  assert.equal(run(sr, b, 60, { enabled: false }).length, 0);
});

const at = (h, m, d = 5) => new Date(2027, 0, d, h, m);
test('active window, including across midnight', () => {
  assert.equal(inWindow(at(7, 54), '07:55', '10:00'), false);
  assert.equal(inWindow(at(7, 55), '07:55', '10:00'), true);
  assert.equal(inWindow(at(9, 59), '07:55', '10:00'), true);
  assert.equal(inWindow(at(10, 0), '07:55', '10:00'), false);
  assert.equal(inWindow(at(23, 0), '22:00', '06:00'), true);
  assert.equal(inWindow(at(12, 0), '22:00', '06:00'), false);
});
test('backup alarm rings once, on time, and never for a time already past', () => {
  const night = at(22, 0, 4).getTime();
  assert.equal(backupDue(at(8, 59), '09:00', night, 0), null);
  const due = backupDue(at(9, 0), '09:00', night, 0);
  assert.equal(due, at(9, 0).getTime());
  assert.equal(backupDue(at(9, 1), '09:00', night, due), null);
  assert.equal(backupDue(at(9, 5), '09:00', at(9, 2).getTime(), 0), null);
  assert.ok(backupDue(at(9, 7), '09:00', night, 0));
  assert.equal(backupDue(at(9, 11), '09:00', night, 0), null);
  assert.equal(backupDue(at(9, 0, 6), '09:00', night, due), at(9, 0, 6).getTime());
});
