// マイク入力（生の音声チャンクをコールバックへ渡す）
const WORKLET_SRC = `
class Tap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(2048); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) { this.port.postMessage(this.buf); this.buf = new Float32Array(2048); this.n = 0; }
      }
    }
    return true;
  }
}
registerProcessor('ibiki-tap', Tap);
`;

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.stream = null;
    this.node = null;
    this.onChunk = null;
    this.onInterrupted = null; // マイクが途切れたとき（画面ロック・電話など）
    this.workletReady = false;
  }

  // ユーザー操作（タップ）の中で同期的に呼ぶこと（iOS の自動再生制限対策）
  ensureContext() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC();
      this.ctx.onstatechange = () => {
        // iOS は電話・Siri などで 'interrupted' になる
        if (this.ctx.state !== 'running' && this.stream && this.onInterrupted) this.onInterrupted('context-' + this.ctx.state);
      };
    }
    if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
    return this.ctx;
  }

  get sampleRate() { return this.ctx ? this.ctx.sampleRate : 48000; }

  // マイクと音声処理が生きているか
  get alive() {
    const t = this.stream && this.stream.getAudioTracks()[0];
    return !!(t && t.readyState === 'live' && !t.muted && this.ctx && this.ctx.state === 'running');
  }

  async start(onChunk) {
    this.ensureContext();
    this.onChunk = onChunk;
    await this.openMic();
  }

  async openMic() {
    const ctx = this.ensureContext();
    try {
      // iOS 17+: 録音用の音声セッションにする
      if (navigator.audioSession) navigator.audioSession.type = 'record';
    } catch {}
    this.closeMic();
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        // いびきが消されないよう、ノイズ抑制・自動音量調整は切る
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
    });
    const track = this.stream.getAudioTracks()[0];
    if (track) {
      const notify = (why) => () => this.stream && this.stream.getAudioTracks()[0] === track && this.onInterrupted && this.onInterrupted(why);
      track.addEventListener('ended', notify('ended'));
      track.addEventListener('mute', notify('muted'));
    }
    const src = ctx.createMediaStreamSource(this.stream);
    const sink = ctx.createGain();
    sink.gain.value = 0;
    sink.connect(ctx.destination);
    let node;
    try {
      if (!this.workletReady) {
        const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'application/javascript' }));
        await ctx.audioWorklet.addModule(url);
        this.workletReady = true;
      }
      node = new AudioWorkletNode(ctx, 'ibiki-tap', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
      node.port.onmessage = (e) => this.onChunk && this.onChunk(e.data);
    } catch (err) {
      // 古いブラウザ向けフォールバック
      node = ctx.createScriptProcessor(2048, 1, 1);
      node.onaudioprocess = (e) => this.onChunk && this.onChunk(new Float32Array(e.inputBuffer.getChannelData(0)));
    }
    src.connect(node);
    node.connect(sink);
    this.src = src;
    this.node = node;
    this.sink = sink;
    if (ctx.state !== 'running') await ctx.resume();
  }

  // マイクを止める
  closeMic() {
    try { this.src && this.src.disconnect(); } catch {}
    try { this.node && this.node.disconnect(); } catch {}
    try { this.sink && this.sink.disconnect(); } catch {}
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = this.node = this.src = this.sink = null;
  }

  stop() {
    this.onChunk = null;
    this.closeMic();
    try { if (navigator.audioSession) navigator.audioSession.type = 'auto'; } catch {}
  }
}
