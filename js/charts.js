// Canvas グラフ描画
import { TIMELINE_MS, fmtClock, fmtDate, scoreCategory } from './analysis.js';

export const COLORS = {
  quiet: '#3a4a7a',
  1: '#f5c542',
  2: '#f08a3c',
  3: '#e5484d',
  noise: '#8b8fa3',
  pause: '#4cc9f0',
  grid: 'rgba(255,255,255,0.08)',
  text: '#9aa3bd',
};

function setup(canvas, height) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || canvas.parentElement.clientWidth || 320;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(height * dpr);
  canvas.style.height = height + 'px';
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, height);
  return { g, w, h: height };
}

// 一晩のタイムライン: 棒の高さ = 周囲からの音量差、色 = いびきの強度
export function drawNight(canvas, session, { clips = [], highlight = null } = {}) {
  const { g, w, h } = setup(canvas, 180);
  const pad = { l: 8, r: 8, t: 14, b: 22 };
  const durMs = Math.max(TIMELINE_MS, session.end - session.measureStart);
  const x = (ms) => pad.l + (ms / durMs) * (w - pad.l - pad.r);
  const plotH = h - pad.t - pad.b;
  const maxRel = 40;
  const y = (rel) => pad.t + plotH - (Math.min(maxRel, Math.max(0, rel)) / maxRel) * plotH;

  // 時刻グリッド
  g.font = '11px system-ui, sans-serif';
  g.fillStyle = COLORS.text;
  g.strokeStyle = COLORS.grid;
  const startDate = new Date(session.measureStart);
  const firstHour = new Date(startDate);
  firstHour.setMinutes(0, 0, 0);
  firstHour.setHours(firstHour.getHours() + 1);
  const totalH = durMs / 3600000;
  const step = totalH > 8 ? 2 : 1;
  for (let t = firstHour.getTime(); t < session.measureStart + durMs; t += 3600000 * step) {
    const px = x(t - session.measureStart);
    g.beginPath(); g.moveTo(px, pad.t); g.lineTo(px, h - pad.b); g.stroke();
    // 両端の時刻ラベルと重ならないものだけ表示
    if (px > pad.l + 44 && px < w - pad.r - 44) g.fillText(`${new Date(t).getHours()}時`, px - 8, h - 6);
  }

  // いびきレベル（10秒単位）
  const tl = session.timeline || [];
  const lv = new Array(tl.length).fill(0);
  const isNoise = new Array(tl.length).fill(false);
  for (const e of session.events || []) {
    const a = Math.floor(e.start / TIMELINE_MS), b = Math.floor(e.end / TIMELINE_MS);
    for (let i = a; i <= b && i < tl.length; i++) {
      if (i < 0) continue;
      if (e.type === 'snore') lv[i] = Math.max(lv[i], e.level);
      if (e.type === 'noise') isNoise[i] = true;
    }
  }
  const bw = Math.max(1, (w - pad.l - pad.r) / Math.max(tl.length, 1));
  for (let i = 0; i < tl.length; i++) {
    const rel = tl[i] || 0;
    if (rel <= 0.5) continue;
    g.fillStyle = lv[i] ? COLORS[lv[i]] : isNoise[i] ? COLORS.noise : COLORS.quiet;
    const top = y(rel);
    g.fillRect(x(i * TIMELINE_MS), top, Math.max(1, bw - (bw > 3 ? 1 : 0)), pad.t + plotH - top);
  }

  // 呼吸の途切れ
  for (const e of session.events || []) {
    if (e.type !== 'pause') continue;
    g.fillStyle = 'rgba(76,201,240,0.18)';
    g.fillRect(x(e.start), pad.t, Math.max(2, x(e.end) - x(e.start)), plotH);
  }

  // 録音のある位置
  for (const c of clips) {
    const px = x(c.start);
    g.fillStyle = c.id === highlight ? '#ffffff' : c.type === 'snore' ? COLORS[c.level] : c.type === 'pause' ? COLORS.pause : COLORS.noise;
    g.beginPath(); g.arc(px, pad.t - 6, c.id === highlight ? 4 : 2.5, 0, Math.PI * 2); g.fill();
  }

  g.fillStyle = COLORS.text;
  g.fillText(fmtClock(session.measureStart), pad.l, h - 6 + 0);
  const endLabel = fmtClock(session.end);
  g.fillText(endLabel, w - pad.r - g.measureText(endLabel).width, h - 6);

  // タップ位置 → 時刻(ms)
  return (clientX) => {
    const r = canvas.getBoundingClientRect();
    const px = clientX - r.left;
    return ((px - pad.l) / (w - pad.l - pad.r)) * durMs;
  };
}

// 日別スコアの推移
export function drawTrend(canvas, sessions) {
  const { g, w, h } = setup(canvas, 160);
  const list = sessions.filter((s) => s.stats).slice(0, 30).reverse();
  const pad = { l: 28, r: 8, t: 10, b: 22 };
  g.font = '11px system-ui, sans-serif';
  if (!list.length) {
    g.fillStyle = COLORS.text;
    g.fillText('まだデータがありません', w / 2 - 60, h / 2);
    return;
  }
  const max = Math.max(50, ...list.map((s) => s.stats.score));
  const plotH = h - pad.t - pad.b;
  g.strokeStyle = COLORS.grid; g.fillStyle = COLORS.text;
  for (const v of [0, 10, 25, 50, 100, 150]) {
    if (v > max) continue;
    const yy = pad.t + plotH - (v / max) * plotH;
    g.beginPath(); g.moveTo(pad.l, yy); g.lineTo(w - pad.r, yy); g.stroke();
    g.fillText(String(v), 2, yy + 4);
  }
  const bw = (w - pad.l - pad.r) / list.length;
  list.forEach((s, i) => {
    const v = s.stats.score;
    const bh = Math.max(2, (v / max) * plotH);
    g.fillStyle = scoreCategory(v).color;
    g.fillRect(pad.l + i * bw + bw * 0.15, pad.t + plotH - bh, bw * 0.7, bh);
  });
  g.fillStyle = COLORS.text;
  const first = fmtDate(list[0].start), last = fmtDate(list[list.length - 1].start);
  g.fillText(first, pad.l, h - 6);
  g.fillText(last, w - pad.r - g.measureText(last).width, h - 6);
}

// 強度の内訳（横積み上げバー）
export function levelBarHTML(minByLevel) {
  const total = minByLevel.reduce((a, b) => a + b, 0) || 1;
  const parts = [
    { c: COLORS.quiet, v: minByLevel[0], l: '静か' },
    { c: COLORS[1], v: minByLevel[1], l: '軽い' },
    { c: COLORS[2], v: minByLevel[2], l: '大きい' },
    { c: COLORS[3], v: minByLevel[3], l: '非常に大きい' },
  ];
  const bar = parts.map((p) => `<span style="flex:${p.v};background:${p.c}"></span>`).join('');
  const legend = parts
    .map((p) => `<li><i style="background:${p.c}"></i>${p.l}<b>${Math.round(p.v)}分</b><small>${Math.round((p.v / total) * 100)}%</small></li>`)
    .join('');
  return `<div class="stackbar">${bar}</div><ul class="legend">${legend}</ul>`;
}
