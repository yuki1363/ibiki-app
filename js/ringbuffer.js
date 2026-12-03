// 録音クリップ切り出し用のリングバッファ（間引きして低サンプルレートで保持）
export class ClipRing {
  constructor(inputRate, seconds = 120) {
    this.factor = Math.max(1, Math.floor(inputRate / 11000));
    this.rate = inputRate / this.factor;
    this.size = Math.ceil(this.rate * seconds);
    this.data = new Int16Array(this.size);
    this.written = 0; // 書き込み済み（間引き後）サンプル総数
    this.acc = 0; this.accN = 0;
  }
  push(samples) {
    const f = this.factor;
    for (let i = 0; i < samples.length; i++) {
      this.acc += samples[i];
      if (++this.accN === f) {
        const v = Math.max(-1, Math.min(1, this.acc / f));
        this.data[this.written % this.size] = v * 32767;
        this.written++;
        this.acc = 0; this.accN = 0;
      }
    }
  }
  get timeMs() { return (this.written / this.rate) * 1000; }
  // 指定区間（ms）を取り出す。古すぎる部分は切り詰める
  slice(startMs, endMs) {
    let a = Math.floor((startMs / 1000) * this.rate);
    let b = Math.floor((endMs / 1000) * this.rate);
    a = Math.max(a, this.written - this.size, 0);
    b = Math.min(b, this.written);
    if (b <= a) return null;
    const out = new Int16Array(b - a);
    for (let i = a; i < b; i++) out[i - a] = this.data[i % this.size];
    return out;
  }
}
