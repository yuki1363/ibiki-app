// いびき検出エンジン（DOM非依存・Node でもテスト可能）
//
// 方式の概要:
//  1. 約46msごとのフレームで音量(dBFS)とスペクトル特徴（低域比率・重心周波数）を算出
//  2. 周囲の静かな音量（ノイズフロア）を自動追従し、フロア＋しきい値を超えた区間を「音イベント」とする
//  3. 音イベントのうち「低周波中心・0.25〜3.5秒」の形をしたものを、いびき候補とする
//  4. いびき候補が呼吸周期（約1〜12秒間隔）で繰り返されたときだけ「いびき」と確定する
//     （単発の低い音＝寝返り・ドアなどは「その他の音」扱い）
//  5. 連続したいびきの後に10〜90秒の無音があり、再びいびきが始まった場合「呼吸の途切れの可能性」として記録
//
// ※医療機器ではありません。数値は目安です。

export const LEVEL_LABELS = ['静か', '軽い', '大きい', '非常に大きい'];
export const TYPE_LABELS = { snore: 'いびき', noise: 'その他の音', pause: '呼吸の途切れ?' };

// ノイズフロアからの相対dBで強度を判定
export function levelFromRel(rel) {
  if (rel >= 26) return 3;
  if (rel >= 16) return 2;
  return 1;
}

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k, b = a + half;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

export const DETECTOR_DEFAULTS = {
  sensitivity: 0.5,        // 0(鈍い)〜1(敏感)
  minFloorDb: -80,         // これより静かなフロアは -80 とみなす（デジタル無音対策）
  snoreMinMs: 250,
  snoreMaxMs: 3500,
  snoreMinLowRatio: 0.5,   // 50〜500Hz のエネルギー比率
  snoreMaxCentroid: 1000,  // Hz
  rhythmMinMs: 1000,       // 単発候補どうしをペアにする最短間隔
  rhythmMaxMs: 12000,      // 呼吸周期として認める最長間隔
  pauseMinMs: 10000,
  pauseMaxMs: 90000,
  pauseMinChain: 3,
  endSilenceMs: 300,
  maxEventMs: 15000,
};

export class SnoreDetector {
  constructor(opts = {}) {
    this.sr = opts.sampleRate || 48000;
    this.cfg = { ...DETECTOR_DEFAULTS, ...opts };
    this.onEvent = opts.onEvent || (() => {});
    this.onFrame = opts.onFrame || null;
    this.N = 2 ** Math.round(Math.log2(this.sr * 0.046));
    this.frameMs = (this.N / this.sr) * 1000;
    this.buf = new Float32Array(this.N);
    this.bufLen = 0;
    this.re = new Float32Array(this.N);
    this.im = new Float32Array(this.N);
    this.win = new Float32Array(this.N);
    for (let i = 0; i < this.N; i++) this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (this.N - 1));
    this.binHz = this.sr / this.N;
    this.sampleCount = 0;
    this.floor = null;
    this.calib = [];
    this.ev = null;
    this.above = 0;
    this.candStart = 0;
    this.belowMs = 0;
    this.pending = null;
    this.lastConfirmed = null;
    this.paused = false;
  }

  setSensitivity(s) { this.cfg.sensitivity = Math.min(1, Math.max(0, s)); }
  get thresholdDb() { return 12 - 8 * this.cfg.sensitivity; }
  get timeMs() { return (this.sampleCount / this.sr) * 1000; }

  process(samples) {
    let i = 0;
    while (i < samples.length) {
      const n = Math.min(this.N - this.bufLen, samples.length - i);
      this.buf.set(samples.subarray(i, i + n), this.bufLen);
      this.bufLen += n;
      i += n;
      this.sampleCount += n;
      if (this.bufLen === this.N) {
        this._frame();
        this.bufLen = 0;
      }
    }
  }

  _frame() {
    const { N, buf, re, im, win, cfg } = this;
    const tEnd = this.timeMs;
    const t0 = tEnd - this.frameMs;
    let sum = 0, mean = 0;
    for (let i = 0; i < N; i++) mean += buf[i];
    mean /= N;
    for (let i = 0; i < N; i++) {
      const v = buf[i] - mean; // DC除去
      sum += v * v;
      re[i] = v * win[i];
      im[i] = 0;
    }
    const rms = Math.sqrt(sum / N);
    const db = 20 * Math.log10(rms + 1e-10);
    fft(re, im);
    let total = 0, low = 0, cent = 0;
    const half = N >> 1;
    for (let k = 1; k < half; k++) {
      const f = k * this.binHz;
      if (f < 50 || f > 8000) continue;
      const p = re[k] * re[k] + im[k] * im[k];
      total += p;
      cent += f * p;
      if (f < 500) low += p;
    }
    const lowRatio = total > 0 ? low / total : 0;
    const centroid = total > 0 ? cent / total : 0;

    // 初期キャリブレーション（約1秒）
    if (this.floor === null) {
      this.calib.push(db);
      if (this.calib.length >= 20) {
        const s = [...this.calib].sort((a, b) => a - b);
        this.floor = Math.max(cfg.minFloorDb, s[Math.floor(s.length * 0.3)]);
      }
      this.onFrame && this.onFrame({ t: tEnd, db, floor: this.floor ?? db, rel: 0, active: false, calibrating: true });
      return;
    }

    const thr = this.floor + this.thresholdDb;

    if (this.paused) {
      this.onFrame && this.onFrame({ t: tEnd, db, floor: this.floor, rel: Math.max(0, db - this.floor), active: false });
      return;
    }

    if (!this.ev) {
      if (db > thr) {
        this.above++;
        if (this.above === 1) this.candStart = t0;
        if (this.above >= 2) {
          this.ev = { start: this.candStart, end: tEnd, peak: db, pSum: 0, n: 0, lowW: 0, centW: 0, w: 0 };
          this.belowMs = 0;
          this._accum(db, lowRatio, centroid);
        }
      } else {
        this.above = 0;
        this._updateFloor(db, false);
      }
    } else {
      const ev = this.ev;
      if (db > thr - 3) {
        this._accum(db, lowRatio, centroid);
        ev.end = tEnd;
        this.belowMs = 0;
      } else {
        this.belowMs += this.frameMs;
      }
      // 長時間続く音（扇風機・エアコン起動など）にはフロアを追従させる
      if (tEnd - ev.start > 6000) this._updateFloor(db, true);
      if (this.belowMs >= cfg.endSilenceMs || tEnd - ev.start >= cfg.maxEventMs) this._finish();
    }

    // 単発候補のタイムアウト
    if (this.pending && tEnd - this.pending.start > cfg.rhythmMaxMs) {
      this._emit(this.pending, 'noise');
      this.pending = null;
    }

    this.onFrame && this.onFrame({ t: tEnd, db, floor: this.floor, rel: Math.max(0, db - this.floor), active: !!this.ev, lowRatio, centroid });
  }

  _accum(db, lowRatio, centroid) {
    const ev = this.ev;
    const p = Math.pow(10, db / 10);
    ev.peak = Math.max(ev.peak, db);
    ev.pSum += p;
    ev.n++;
    ev.lowW += lowRatio * p;
    ev.centW += centroid * p;
    ev.w += p;
  }

  _updateFloor(db, inEvent) {
    const f = this.floor;
    const rate = inEvent ? 0.01 : db < f ? 0.1 : 0.003;
    this.floor = Math.max(this.cfg.minFloorDb, f + (db - f) * rate);
  }

  _finish() {
    const ev = this.ev;
    this.ev = null;
    this.above = 0;
    this.belowMs = 0;
    const cfg = this.cfg;
    const dur = ev.end - ev.start;
    if (dur < 200 || ev.n === 0) return; // クリック音などは無視
    const meanDb = 10 * Math.log10(ev.pSum / ev.n);
    const e = {
      start: ev.start,
      end: ev.end,
      duration: dur,
      peakDb: ev.peak,
      meanDb,
      floorDb: this.floor,
      rel: meanDb - this.floor,
      lowRatio: ev.w > 0 ? ev.lowW / ev.w : 0,
      centroid: ev.w > 0 ? ev.centW / ev.w : 0,
    };
    e.level = levelFromRel(e.rel);
    const snoreShape =
      dur >= cfg.snoreMinMs && dur <= cfg.snoreMaxMs &&
      e.lowRatio >= cfg.snoreMinLowRatio && e.centroid <= cfg.snoreMaxCentroid;
    if (!snoreShape) {
      this._emit(e, 'noise');
      return;
    }
    const L = this.lastConfirmed;
    if (L && e.start - L.start <= cfg.rhythmMaxMs) {
      this._confirm(e);
    } else if (this.pending && e.start - this.pending.start >= cfg.rhythmMinMs && e.start - this.pending.start <= cfg.rhythmMaxMs) {
      const p = this.pending;
      this.pending = null;
      this._confirm(p);
      this._confirm(e);
    } else {
      if (this.pending) this._emit(this.pending, 'noise');
      this.pending = e;
    }
  }

  _confirm(e) {
    const L = this.lastConfirmed;
    const cfg = this.cfg;
    if (L) {
      const gap = e.start - L.end;
      if (L.chain >= cfg.pauseMinChain && gap >= cfg.pauseMinMs && gap <= cfg.pauseMaxMs) {
        this.onEvent({ type: 'pause', start: L.end, end: e.start, duration: gap, level: 0, rel: 0 });
      }
      e.chain = e.start - L.start <= cfg.rhythmMaxMs ? L.chain + 1 : 1;
    } else {
      e.chain = 1;
    }
    this.lastConfirmed = { start: e.start, end: e.end, chain: e.chain };
    this._emit(e, 'snore');
  }

  _emit(e, type) {
    this.onEvent({ ...e, type });
  }

  // 測定終了時に保留中のイベントを確定させる
  flush() {
    if (this.ev) this._finish();
    if (this.pending) {
      this._emit(this.pending, 'noise');
      this.pending = null;
    }
  }
}
