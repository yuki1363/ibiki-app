import { SnoreDetector } from '../js/detector.js';
import { computeStats, tagEffects } from '../js/analysis.js';
import { makeSignal } from './synth.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';

function run(sig, sr = 48000, opts = {}) {
  const events = [];
  const d = new SnoreDetector({ sampleRate: sr, onEvent: (e) => events.push(e), ...opts });
  for (let i = 0; i < sig.length; i += 2048) d.process(sig.subarray(i, i + 2048));
  d.flush();
  return events;
}
const count = (ev, t) => ev.filter((e) => e.type === t).length;

test('周期的ないびきを検出する', () => {
  const items = [];
  for (let t = 5; t < 55; t += 4) items.push({ kind: 'snore', at: t, dur: 1.2, amp: 0.08 });
  const ev = run(makeSignal({ seconds: 60, items }));
  assert.ok(count(ev, 'snore') >= 11, `snore=${count(ev, 'snore')} ${JSON.stringify(ev.map(e=>[e.type,e.start|0,e.lowRatio?.toFixed(2),e.centroid|0]))}`);
});

test('44.1kHzでも検出する', () => {
  const items = [];
  for (let t = 5; t < 55; t += 5) items.push({ kind: 'snore', at: t, dur: 1.5, amp: 0.05, f0: 60 });
  const ev = run(makeSignal({ sr: 44100, seconds: 60, items }), 44100);
  assert.ok(count(ev, 'snore') >= 9, `snore=${count(ev, 'snore')}`);
});

test('会話風の音はいびきにしない', () => {
  const items = [];
  for (let t = 5; t < 55; t += 4) items.push({ kind: 'talk', at: t, dur: 1.5, amp: 0.08 });
  const ev = run(makeSignal({ seconds: 60, items }));
  assert.equal(count(ev, 'snore'), 0);
  assert.ok(count(ev, 'noise') >= 5);
});

test('単発の低い音はいびきにしない', () => {
  const items = [{ kind: 'snore', at: 10, dur: 1.0, amp: 0.08 }, { kind: 'snore', at: 40, dur: 1.0, amp: 0.08 }];
  const ev = run(makeSignal({ seconds: 60, items }));
  assert.equal(count(ev, 'snore'), 0);
  assert.equal(count(ev, 'noise'), 2);
});

test('静かな環境では何も検出しない', () => {
  const ev = run(makeSignal({ seconds: 60 }));
  assert.equal(ev.length, 0);
});

test('いびき後の長い無音を「呼吸の途切れ」として検出する', () => {
  const items = [];
  for (let t = 3; t < 25; t += 4) items.push({ kind: 'snore', at: t, dur: 1.2, amp: 0.08 });
  for (let t = 45; t < 70; t += 4) items.push({ kind: 'snore', at: t, dur: 1.2, amp: 0.08 });
  const ev = run(makeSignal({ seconds: 75, items }));
  const p = ev.filter((e) => e.type === 'pause');
  assert.equal(p.length, 1);
  assert.ok(p[0].duration > 15000 && p[0].duration < 25000, `pause=${p[0].duration}`);
});

test('強度は音量に応じて変わる', () => {
  const mk = (amp) => {
    const items = [];
    for (let t = 5; t < 40; t += 4) items.push({ kind: 'snore', at: t, dur: 1.2, amp });
    const ev = run(makeSignal({ seconds: 45, items })).filter((e) => e.type === 'snore');
    return Math.max(...ev.map((e) => e.level));
  };
  assert.ok(mk(0.02) < mk(0.5), `${mk(0.02)} vs ${mk(0.5)}`);
});

test('スコア集計', () => {
  const events = [];
  // 30分のうち前半10分間いびき（4秒毎, level2）
  for (let t = 0; t < 600000; t += 4000) events.push({ type: 'snore', start: t, end: t + 1000, level: 2, rel: 20 });
  const s = computeStats({ measureStart: 0, end: 30 * 60000, events });
  assert.equal(Math.round(s.snoreMin), 10);
  assert.equal(Math.round(s.snorePct), 33);
  assert.equal(s.score, 40); // 10分×2 / 0.5時間
  assert.equal(Math.round(s.longestSnoreMin), 10);
});

test('対策の効果比較', () => {
  const mk = (score, tags) => ({ tags, stats: { score, durationMin: 400 } });
  const r = tagEffects([mk(10, ['横向き']), mk(12, ['横向き']), mk(40, []), mk(30, ['飲酒'])]);
  const side = r.find((x) => x.tag === '横向き');
  assert.equal(side.nWith, 2);
  assert.ok(side.diffPct < 0);
});
