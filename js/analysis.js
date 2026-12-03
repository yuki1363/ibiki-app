// 測定結果の集計（DOM非依存）
//
// いびきスコア（本アプリ独自の定義）:
//   30秒ごとの区間で「いびきが2回以上」あった区間を“いびき区間”とし、
//   区間の強度（軽い=1 / 大きい=2 / 非常に大きい=3）× 分数 を合計し、睡眠1時間あたりに換算した値。
//   一晩中「非常に大きい」いびきが続くと 180 になる。

export const BUCKET_MS = 30000;
export const TIMELINE_MS = 10000;

export function scoreCategory(score) {
  if (score < 10) return { key: 'quiet', label: '静か', color: '#3fb68b' };
  if (score < 25) return { key: 'mild', label: '軽度', color: '#f5c542' };
  if (score < 50) return { key: 'moderate', label: '中程度', color: '#f08a3c' };
  return { key: 'severe', label: '重度', color: '#e5484d' };
}

export function snoreBuckets(events, durationMs) {
  const n = Math.max(1, Math.ceil(durationMs / BUCKET_MS));
  const counts = new Array(n).fill(0);
  const lvSum = new Array(n).fill(0);
  for (const e of events) {
    if (e.type !== 'snore') continue;
    const i = Math.floor(e.start / BUCKET_MS);
    if (i < 0 || i >= n) continue;
    counts[i]++;
    lvSum[i] += e.level;
  }
  return counts.map((c, i) => (c >= 2 ? Math.min(3, Math.max(1, Math.round(lvSum[i] / c))) : 0));
}

export function computeStats(session) {
  const durationMs = Math.max(0, (session.end || 0) - (session.measureStart || session.start || 0));
  const events = session.events || [];
  const buckets = snoreBuckets(events, durationMs);
  const minByLevel = [0, 0, 0, 0];
  for (const b of buckets) minByLevel[b] += BUCKET_MS / 60000;
  const snoreMin = minByLevel[1] + minByLevel[2] + minByLevel[3];
  const durMin = durationMs / 60000;
  minByLevel[0] = Math.max(0, durMin - snoreMin);
  const hours = Math.max(durMin / 60, 0.5);
  const score = Math.round((minByLevel[1] * 1 + minByLevel[2] * 2 + minByLevel[3] * 3) / hours);

  // 最長連続いびき
  let longest = 0, cur = 0;
  for (const b of buckets) {
    if (b > 0) { cur++; longest = Math.max(longest, cur); } else cur = 0;
  }
  const snores = events.filter((e) => e.type === 'snore');
  const noises = events.filter((e) => e.type === 'noise');
  const pauses = events.filter((e) => e.type === 'pause');
  const peakRel = snores.reduce((m, e) => Math.max(m, e.rel), 0);
  return {
    durationMs,
    durationMin: durMin,
    snoreMin,
    snorePct: durMin > 0 ? (snoreMin / durMin) * 100 : 0,
    minByLevel,
    score,
    category: scoreCategory(score),
    snoreCount: snores.length,
    noiseCount: noises.length,
    pauseCount: pauses.length,
    longestSnoreMin: (longest * BUCKET_MS) / 60000,
    peakRel,
    buckets,
  };
}

// 要因・対策タグごとの効果比較
export function tagEffects(sessions) {
  const valid = sessions.filter((s) => s.stats && s.stats.durationMin >= 30);
  const tags = new Set();
  for (const s of valid) for (const t of s.tags || []) tags.add(t);
  const out = [];
  for (const t of tags) {
    const withT = valid.filter((s) => (s.tags || []).includes(t));
    const without = valid.filter((s) => !(s.tags || []).includes(t));
    const avg = (arr) => (arr.length ? arr.reduce((a, s) => a + s.stats.score, 0) / arr.length : null);
    const a = avg(withT), b = avg(without);
    out.push({
      tag: t,
      nWith: withT.length,
      nWithout: without.length,
      avgWith: a,
      avgWithout: b,
      diffPct: a !== null && b !== null && b > 0 ? ((a - b) / b) * 100 : null,
    });
  }
  return out.sort((x, y) => (x.diffPct ?? 0) - (y.diffPct ?? 0));
}

export function fmtDuration(ms) {
  const m = Math.round(ms / 60000);
  const h = Math.floor(m / 60);
  return h > 0 ? `${h}時間${m % 60}分` : `${m}分`;
}

export function fmtClock(ts) {
  const d = new Date(ts);
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function fmtDate(ts) {
  const d = new Date(ts);
  const w = '日月火水木金土'[d.getDay()];
  return `${d.getMonth() + 1}/${d.getDate()}(${w})`;
}
