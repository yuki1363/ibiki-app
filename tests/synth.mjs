// テスト用の合成音（いびき・会話風・物音・背景ノイズ）
export function rng(seed = 1) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

export function makeSignal({ sr = 48000, seconds = 60, seed = 1, background = 0.002, items = [] }) {
  const r = rng(seed);
  const out = new Float32Array(sr * seconds);
  for (let i = 0; i < out.length; i++) out[i] = (r() * 2 - 1) * background;
  for (const it of items) {
    const s0 = Math.floor(it.at * sr), n = Math.floor(it.dur * sr);
    let lp = 0;
    for (let i = 0; i < n && s0 + i < out.length; i++) {
      const t = i / sr;
      const env = Math.sin(Math.PI * (i / n)) ** 0.7;
      let v = 0;
      if (it.kind === 'snore') {
        // 低い基本周波数のパルス列＋低域ノイズ（いびき風）
        const f0 = it.f0 || 90;
        const ph = (t * f0) % 1;
        v = (ph < 0.15 ? 1 : -0.1) * 0.6;
        lp += ((r() * 2 - 1) - lp) * 0.05;
        v += lp * 2;
      } else if (it.kind === 'talk') {
        // 会話風: 高めの基本周波数＋高域フォルマント、音節ごとの断続
        const syl = Math.sin(2 * Math.PI * 4 * t) > -0.2 ? 1 : 0.05;
        v = syl * (0.3 * Math.sin(2 * Math.PI * 180 * t) + 0.4 * Math.sin(2 * Math.PI * 1200 * t) + 0.4 * Math.sin(2 * Math.PI * 2500 * t) + 0.2 * (r() * 2 - 1));
      } else if (it.kind === 'thud') {
        v = (r() * 2 - 1);
      }
      out[s0 + i] += v * env * it.amp;
    }
  }
  return out;
}
