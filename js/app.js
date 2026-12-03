import { SnoreDetector, LEVEL_LABELS, TYPE_LABELS } from './detector.js';
import { computeStats, tagEffects, fmtDuration, fmtClock, fmtDate, scoreCategory, TIMELINE_MS } from './analysis.js';
import { AudioEngine } from './audio.js';
import { ClipRing } from './ringbuffer.js';
import { encodeWav } from './wav.js';
import { db } from './db.js';
import { drawNight, drawTrend, levelBarHTML, COLORS } from './charts.js';

// ---------- 設定 ----------
const DEFAULT_FACTORS = ['飲酒', '疲れ', '鼻づまり・風邪', '遅い夕食', '喫煙', '薬・睡眠薬', '花粉・アレルギー', '仰向けで寝た'];
const DEFAULT_REMEDIES = ['横向き寝', 'マウスピース', '鼻腔拡張テープ', '口閉じテープ', '枕を変えた', '点鼻薬', '加湿器', '禁酒'];
const DEFAULT_SETTINGS = {
  sensitivity: 3, // 1〜5
  recordClips: true,
  maxClips: 100,
  keepNights: 14,
  startDelayMin: 0,
  factors: DEFAULT_FACTORS,
  remedies: DEFAULT_REMEDIES,
  lastTags: [],
};
function loadSettings() {
  try { return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem('ibiki-settings') || '{}') }; } catch { return { ...DEFAULT_SETTINGS }; }
}
let settings = loadSettings();
function saveSettings() { localStorage.setItem('ibiki-settings', JSON.stringify(settings)); }
const sensToValue = (s) => (s - 1) / 4; // 1..5 → 0..1

// ---------- ユーティリティ ----------
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function toast(msg, ms = 3000) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), ms);
}
const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const IS_STANDALONE = window.navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

const engine = new AudioEngine();

// ---------- 画面スリープ防止 ----------
let wakeLock = null;
async function lockScreen() {
  try {
    if ('wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    }
  } catch {}
}
function unlockScreen() { try { wakeLock && wakeLock.release(); } catch {} wakeLock = null; }

// ---------- 測定 ----------
class Recording {
  constructor() {
    this.session = {
      id: uid(),
      start: Date.now(),
      measureStart: null,
      end: null,
      status: 'recording',
      events: [],
      timeline: [],
      tags: [...settings.lastTags],
      notes: '',
      mood: 0,
      interruptions: [],
      sensitivity: settings.sensitivity,
    };
    this.delayUntil = performance.now() + settings.startDelayMin * 60000;
    this.det = null;
    this.ring = null;
    this.offset = 0;
    this.queue = [];
    this.clipIndex = [];
    this.lastSnoreClip = -Infinity;
    this.noiseClips = 0;
    this.pauseClips = 0;
    this.counts = { snore: 0, noise: 0, pause: 0 };
    this.lastFrame = null;
  }

  async start() {
    await engine.start((c) => this.onChunk(c));
    this.saveTimer = setInterval(() => this.checkpoint(), 60000);
    this.tick = setInterval(() => this.onTick(), 1000);
  }

  get waiting() { return !this.det; }

  onChunk(chunk) {
    const now = performance.now();
    if (now < this.delayUntil) return;
    if (!this.det) {
      this.session.measureStart = Date.now();
      this.t0 = now;
      this.ring = new ClipRing(engine.sampleRate, 120);
      this.det = new SnoreDetector({
        sampleRate: engine.sampleRate,
        sensitivity: sensToValue(settings.sensitivity),
        onEvent: (e) => this.onEvent(e),
        onFrame: (f) => this.onFrame(f),
      });
    }
    // 端末のスリープ等で音声が途切れた時間を検出し、実時間とずらさない
    const lag = now - this.t0 - this.det.timeMs - this.offset;
    if (lag > 3000) {
      this.session.interruptions.push({ at: Math.round(this.det.timeMs + this.offset), lostMs: Math.round(lag) });
      this.offset += lag;
    }
    this.ring.push(chunk);
    this.det.process(chunk);
    this.processQueue(false);
  }

  onFrame(f) {
    this.lastFrame = f;
    const i = Math.floor((f.t + this.offset) / TIMELINE_MS);
    const tl = this.session.timeline;
    while (tl.length <= i) tl.push(0);
    const rel = Math.round(f.rel * 10) / 10;
    if (rel > tl[i]) tl[i] = rel;
  }

  onEvent(e) {
    const off = this.offset;
    const ev = {
      type: e.type,
      start: Math.round(e.start + off),
      end: Math.round(e.end + off),
      duration: Math.round(e.duration),
      level: e.level,
      rel: Math.round((e.rel || 0) * 10) / 10,
    };
    if (e.lowRatio !== undefined) { ev.lowRatio = +e.lowRatio.toFixed(2); ev.centroid = Math.round(e.centroid); }
    this.session.events.push(ev);
    this.counts[e.type]++;

    if (!settings.recordClips) return;
    let pre = 1000, post = 1000, want = false;
    if (e.type === 'snore') {
      want = ev.start - this.lastSnoreClip >= 45000 || (e.level === 3 && ev.start - this.lastSnoreClip >= 10000);
      pre = 1500;
      if (want) this.lastSnoreClip = ev.start;
    } else if (e.type === 'noise') {
      want = this.noiseClips < 30 && e.duration >= 400;
      if (want) this.noiseClips++;
    } else if (e.type === 'pause') {
      want = this.pauseClips < 10;
      pre = 4000; post = 3000;
      if (want) this.pauseClips++;
    }
    if (want) this.queue.push({ a: e.start - pre, b: e.end + post, ev });
  }

  processQueue(force) {
    if (!this.queue.length) return;
    const now = this.ring.timeMs;
    const rest = [];
    for (const q of this.queue) {
      if (force || now >= q.b) this.saveClip(q);
      else rest.push(q);
    }
    this.queue = rest;
  }

  async saveClip(q) {
    const pcm = this.ring.slice(q.a, q.b);
    if (!pcm) return;
    const ev = q.ev;
    const clip = {
      id: uid(),
      sessionId: this.session.id,
      type: ev.type,
      start: ev.start,
      end: ev.end,
      level: ev.level,
      rel: ev.rel,
      duration: Math.round((pcm.length / this.ring.rate) * 1000),
      fav: false,
      blob: encodeWav(pcm, Math.round(this.ring.rate)),
    };
    // いびきの録音が上限を超えたら、一番小さいものと入れ替える
    if (ev.type === 'snore') {
      const snoreClips = this.clipIndex.filter((c) => c.type === 'snore');
      if (snoreClips.length >= settings.maxClips) {
        const min = snoreClips.reduce((m, c) => (c.rel < m.rel ? c : m));
        if (min.rel >= ev.rel) return;
        this.clipIndex = this.clipIndex.filter((c) => c !== min);
        db.deleteClip(min.id).catch(() => {});
      }
    }
    this.clipIndex.push({ id: clip.id, type: clip.type, rel: clip.rel });
    try { await db.putClip(clip); } catch (err) { console.warn('clip save failed', err); }
  }

  onTick() {
    if (sleepUI.visible) sleepUI.update(this);
    // マイクが止まっていたら（画面ロック・電話・Siri など）自動で再開を試みる
    if (!engine.alive && document.visibilityState === 'visible') recoverMic();
  }

  snapshot() {
    const s = { ...this.session, end: Date.now() };
    if (!s.measureStart) return null;
    s.stats = computeStats(s);
    return s;
  }

  async checkpoint() {
    const s = this.snapshot();
    if (s) await db.putSession(s).catch(() => {});
  }

  async stop() {
    clearInterval(this.saveTimer);
    clearInterval(this.tick);
    if (this.det) {
      this.det.flush();
      this.processQueue(true);
    }
    engine.stop();
    const s = this.snapshot();
    if (!s) return null;
    s.status = 'done';
    await db.putSession(s);
    await applyRetention();
    return s;
  }
}

async function applyRetention() {
  if (!settings.keepNights) return;
  const all = await db.allSessions();
  for (const s of all.slice(settings.keepNights)) {
    const clips = await db.clipsOf(s.id);
    for (const c of clips) if (!c.fav) await db.deleteClip(c.id);
  }
}

let rec = null;

// マイクの自動復旧
let recovering = false, lastRecoverTry = 0;
async function recoverMic(force = false) {
  if (!rec || recovering) return;
  if (!force && Date.now() - lastRecoverTry < 10000) return;
  recovering = true;
  lastRecoverTry = Date.now();
  try {
    engine.ensureContext();
    if (engine.ctx.state !== 'running') await engine.ctx.resume();
    const t = engine.stream && engine.stream.getAudioTracks()[0];
    if (!t || t.readyState !== 'live') await engine.openMic();
    sleepUI.showResume(!engine.alive);
  } catch (err) {
    console.warn('mic recover failed', err);
    sleepUI.showResume(true);
  } finally {
    recovering = false;
  }
}
engine.onInterrupted = () => { if (rec) sleepUI.update(rec); };

// ---------- 睡眠中の画面 ----------
const sleepUI = {
  get visible() { return !$('#sleep').hidden; },
  show() {
    $('#sleep').hidden = false;
    document.body.classList.add('sleeping');
    this.update(rec);
  },
  hide() {
    $('#sleep').hidden = true;
    document.body.classList.remove('sleeping');
    this.showResume(false);
  },
  showResume(on) { $('#sleep-resume').hidden = !on; },
  update(r) {
    if (!r) return;
    const now = new Date();
    $('#sleep-clock').textContent = `${now.getHours()}:${String(now.getMinutes()).padStart(2, '0')}`;
    let status;
    if (r.waiting) {
      const left = Math.max(0, Math.ceil((r.delayUntil - performance.now()) / 1000));
      status = `入眠待ち… あと ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} で測定開始`;
    } else if (r.det && r.det.floor === null) {
      status = '周囲の音を測定中…';
    } else {
      status = `測定中 ${fmtDuration(Date.now() - r.session.measureStart)} ・ いびき ${r.counts.snore}回`;
    }
    if (!engine.alive && !r.waiting) status = '⚠️ マイクが止まっています（再開を試みています）';
    $('#sleep-status').textContent = status;
    $('#sleep-warn').textContent = wakeLock ? '' : '画面の自動ロックを「なし」にしてください（設定 → 画面表示と明るさ → 自動ロック）';
    const f = r.lastFrame;
    const pct = f ? Math.min(100, (f.rel / 40) * 100) : 0;
    $('#sleep-meter span').style.width = pct + '%';
    $('#sleep-meter span').style.background = f && f.active ? COLORS[2] : COLORS.quiet;
  },
};

async function startRecording() {
  if (rec) return;
  // iOS対策: タップ中に AudioContext を作っておく
  engine.ensureContext();
  notifiedInterruptions = 0;
  rec = new Recording();
  try {
    await rec.start();
  } catch (err) {
    rec = null;
    engine.stop();
    console.error(err);
    toast(err && err.name === 'NotAllowedError' ? 'マイクの使用が許可されていません。ブラウザの設定で許可してください。' : 'マイクを開始できませんでした: ' + (err.message || err), 6000);
    return;
  }
  settings.lastTags = [...rec.session.tags];
  saveSettings();
  await lockScreen();
  sleepUI.show();
  navigator.storage && navigator.storage.persist && navigator.storage.persist().catch(() => {});
}

async function stopRecording() {
  if (!rec) return;
  const r = rec;
  rec = null;
  sleepUI.hide();
  unlockScreen();
  const s = await r.stop();
  if (!s) {
    toast('測定開始前に停止したため、記録はありません');
    render();
    return;
  }
  if (s.stats.durationMin < 1) toast('測定時間が短いため、結果は参考程度です');
  location.hash = `#/session/${s.id}?new=1`;
}

let notifiedInterruptions = 0;
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && rec) {
    await lockScreen();
    await recoverMic(true);
    setTimeout(() => {
      if (rec && rec.session.interruptions.length > notifiedInterruptions) {
        notifiedInterruptions = rec.session.interruptions.length;
        toast('画面が消えていた間は測定が止まっていました。自動ロックを「なし」にしてください', 6000);
      }
    }, 1500);
  }
});
window.addEventListener('beforeunload', (e) => {
  if (rec) { rec.checkpoint(); e.preventDefault(); e.returnValue = ''; }
});

// 長押しで停止
function setupHoldButton(btn, ms, onDone) {
  let timer = null;
  const cancel = () => { clearTimeout(timer); timer = null; btn.classList.remove('holding'); };
  btn.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    btn.classList.add('holding');
    btn.style.setProperty('--hold', ms + 'ms');
    timer = setTimeout(() => { cancel(); onDone(); }, ms);
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => btn.addEventListener(ev, cancel));
  btn.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') onDone(); });
}

// ---------- 画面描画 ----------
const view = () => $('#view');
function setTab(name) {
  document.querySelectorAll('nav.tabs a').forEach((a) => a.classList.toggle('active', a.dataset.tab === name));
}

function tagChips(selected, list, cls) {
  return list.map((t) => `<button type="button" class="chip ${cls} ${selected.includes(t) ? 'on' : ''}" data-tag="${esc(t)}">${esc(t)}</button>`).join('');
}

function bindChips(root, getSel, setSel) {
  root.querySelectorAll('.chip[data-tag]').forEach((b) =>
    b.addEventListener('click', () => {
      const t = b.dataset.tag;
      const sel = getSel();
      const next = sel.includes(t) ? sel.filter((x) => x !== t) : [...sel, t];
      setSel(next);
      b.classList.toggle('on', next.includes(t));
    })
  );
}

async function renderHome() {
  setTab('home');
  const sessions = await db.allSessions();
  const last = sessions.find((s) => s.stats);
  const sel = [...settings.lastTags];
  view().innerHTML = `
    ${IS_IOS && !IS_STANDALONE ? `
    <section class="card install">
      <h3>📲 まずホーム画面に追加してください</h3>
      <ol class="howto">
        <li>Safari の下にある <b>共有ボタン</b>（□に↑）をタップ</li>
        <li><b>「ホーム画面に追加」</b>→「追加」</li>
        <li>ホーム画面の「いびき測定」アイコンから開く</li>
      </ol>
      <p class="muted small">アプリのように全画面で使え、記録が自動で消されにくくなります。</p>
    </section>` : ''}
    <details class="card checklist" ${settings.checklistSeen ? '' : 'open'}>
      <summary>🌙 寝る前のチェック（iPhone）</summary>
      <ul class="howto">
        <li><b>自動ロックを「なし」</b>に：設定 → 画面表示と明るさ → 自動ロック（画面が消えると測定が止まります。朝に元へ戻してください）</li>
        <li><b>充電ケーブル</b>を挿す（一晩で電池を20〜40%ほど使う目安・不確か）</li>
        <li><b>集中モード「睡眠」</b>をオン（通知で起こされないように）</li>
        <li>枕元（顔から30cm〜1m）に、画面を上か下にして置く</li>
      </ul>
    </details>
    <section class="card hero">
      <h2>今夜のいびきを測定</h2>
      <p class="muted">スマホを枕元（顔から30cm〜1m）に置き、充電しながらお使いください。</p>
      <button id="start" class="big-btn">測定開始</button>
      <label class="row-label">開始を遅らせる（寝付くまで待つ）
          <select id="delay">
            ${[0, 5, 15, 30, 45, 60].map((m) => `<option value="${m}" ${settings.startDelayMin === m ? 'selected' : ''}>${m ? m + '分後' : 'すぐ'}</option>`).join('')}
          </select>
      </label>
    </section>
    <section class="card">
      <h3>今夜の要因 <small class="muted">（いびきに影響しそうなこと）</small></h3>
      <div class="chips" id="factors">${tagChips(sel, settings.factors, 'factor')}</div>
      <h3>試している対策</h3>
      <div class="chips" id="remedies">${tagChips(sel, settings.remedies, 'remedy')}</div>
      <p class="muted small">タグは結果画面からも変更できます。「分析」タブで対策の効果を比較できます。</p>
    </section>
    ${last ? `
    <section class="card link" data-href="#/session/${last.id}">
      <h3>前回の結果 <small class="muted">${fmtDate(last.start)}</small></h3>
      <div class="score-row">
        <div class="score-circle" style="--c:${last.stats.category.color}"><b>${last.stats.score}</b><small>${last.stats.category.label}</small></div>
        <div>いびき時間 <b>${Math.round(last.stats.snoreMin)}分</b>（${last.stats.snorePct.toFixed(0)}%）<br>測定時間 ${fmtDuration(last.stats.durationMs)}</div>
      </div>
    </section>` : `
    <section class="card">
      <h3>使い方</h3>
      <ol class="howto">
        <li>「測定開始」を押し、マイクを許可します。</li>
        <li>画面は暗い時計表示になります。<b>画面は閉じず</b>、そのまま枕元へ置いてください（iPhoneは画面ロックで測定が止まります）。</li>
        <li>起きたら「長押しで停止」。いびきスコア・録音・グラフが表示されます。</li>
      </ol>
    </section>`}
  `;
  const selected = () => settings.lastTags;
  bindChips(view(), selected, (n) => { settings.lastTags = n; saveSettings(); });
  $('#start').addEventListener('click', startRecording);
  const cl = view().querySelector('details.checklist');
  if (cl) cl.addEventListener('toggle', () => { if (!cl.open) { settings.checklistSeen = true; saveSettings(); } });
  $('#delay').addEventListener('change', (e) => { settings.startDelayMin = +e.target.value; saveSettings(); });
  view().querySelectorAll('[data-href]').forEach((el) => el.addEventListener('click', () => (location.hash = el.dataset.href)));
}

const player = new Audio();
let playingUrl = null;
function playBlob(blob) {
  if (playingUrl) URL.revokeObjectURL(playingUrl);
  playingUrl = URL.createObjectURL(blob);
  player.src = playingUrl;
  player.play().catch(() => toast('再生できませんでした'));
}

async function renderSession(id, isNew) {
  setTab('history');
  const s = await db.getSession(id);
  if (!s) { view().innerHTML = '<p class="card">記録が見つかりません</p>'; return; }
  if (!s.stats) s.stats = computeStats(s);
  let clips = await db.clipsOf(id);
  const st = s.stats;
  const cat = st.category;
  const lostMin = Math.round((s.interruptions || []).reduce((a, x) => a + x.lostMs, 0) / 60000);
  let filter = 'all';
  view().innerHTML = `
    ${isNew ? '<p class="banner">おはようございます！ 昨夜の結果です。</p>' : ''}
    <section class="card">
      <div class="title-row"><h2>${fmtDate(s.start)} の夜</h2><a href="#/history" class="muted">一覧へ</a></div>
      <p class="muted">${fmtClock(s.measureStart)} 〜 ${fmtClock(s.end)}（${fmtDuration(st.durationMs)}）${s.interrupted ? ' ・ 途中で終了' : ''}</p>
      <div class="score-row">
        <div class="score-circle big" style="--c:${cat.color}"><b>${st.score}</b><small>いびきスコア</small></div>
        <div>
          <div class="cat" style="color:${cat.color}">${cat.label}</div>
          <div>いびき時間 <b>${Math.round(st.snoreMin)}分</b>（睡眠の${st.snorePct.toFixed(0)}%）</div>
          <div class="muted small">最長連続 ${Math.round(st.longestSnoreMin)}分 ・ 検出 ${st.snoreCount}回</div>
        </div>
      </div>
      ${levelBarHTML(st.minByLevel)}
    </section>
    <section class="card">
      <h3>一晩の推移 <small class="muted">タップでその時刻の録音を再生</small></h3>
      <canvas id="night" class="chart"></canvas>
      <div class="legend-inline">
        <span><i style="background:${COLORS[1]}"></i>軽い</span><span><i style="background:${COLORS[2]}"></i>大きい</span>
        <span><i style="background:${COLORS[3]}"></i>非常に大きい</span><span><i style="background:${COLORS.noise}"></i>その他の音</span>
        <span><i style="background:${COLORS.pause}"></i>呼吸の途切れ?</span>
      </div>
    </section>
    <section class="card stats-grid">
      <div><b>${st.snoreCount}</b><small>いびき検出</small></div>
      <div><b>${st.noiseCount}</b><small>その他の音</small></div>
      <div><b>${st.pauseCount}</b><small>呼吸の途切れ?</small></div>
      <div><b>${Math.round(st.peakRel)}<small>dB</small></b><small>最大の大きさ※</small></div>
    </section>
    ${st.pauseCount > 0 ? `<p class="note">「呼吸の途切れ?」は、続いていたいびきが10秒以上止まり再開した回数です。睡眠時無呼吸の診断はできません。日中の強い眠気や、家族から呼吸が止まっていると指摘される場合は医療機関へご相談ください。</p>` : ''}
    ${lostMin > 0 ? `<p class="note warn">約${lostMin}分間、端末のスリープ等で測定できていない時間がありました。</p>` : ''}
    <section class="card">
      <div class="title-row"><h3>録音 <small class="muted" id="clip-count"></small></h3></div>
      <div class="seg" id="clip-filter">
        <button data-f="all" class="on">すべて</button><button data-f="snore">いびき</button><button data-f="noise">その他</button><button data-f="pause">途切れ</button><button data-f="fav">★</button>
      </div>
      <ul class="clips" id="clips"></ul>
    </section>
    <section class="card">
      <h3>要因・対策</h3>
      <div class="chips">${tagChips(s.tags || [], [...new Set([...settings.factors, ...(s.tags || []).filter((t) => !settings.remedies.includes(t))])], 'factor')}</div>
      <div class="chips" style="margin-top:8px">${tagChips(s.tags || [], settings.remedies, 'remedy')}</div>
      <h3>起床時の気分</h3>
      <div class="mood" id="mood">${['😫', '😕', '😐', '🙂', '😄'].map((m, i) => `<button data-m="${i + 1}" class="${s.mood === i + 1 ? 'on' : ''}">${m}</button>`).join('')}</div>
      <h3>メモ</h3>
      <textarea id="notes" rows="3" placeholder="例: 寝る前にお酒を2杯">${esc(s.notes)}</textarea>
    </section>
    <p class="muted small">※ dBは周囲の静かな音からの差（相対値）で、騒音計の値ではありません。スコアは本アプリ独自の目安です。</p>
    <button id="del-session" class="danger-btn">この記録を削除</button>
  `;
  const save = () => db.putSession(s);
  bindChips(view(), () => s.tags || [], (n) => { s.tags = n; save(); });
  view().querySelectorAll('#mood button').forEach((b) =>
    b.addEventListener('click', () => {
      s.mood = s.mood === +b.dataset.m ? 0 : +b.dataset.m;
      view().querySelectorAll('#mood button').forEach((x) => x.classList.toggle('on', +x.dataset.m === s.mood));
      save();
    })
  );
  $('#notes').addEventListener('change', (e) => { s.notes = e.target.value; save(); });
  $('#del-session').addEventListener('click', async () => {
    if (!confirm('この夜の記録と録音を削除しますか？')) return;
    await db.deleteSession(id);
    location.hash = '#/history';
  });

  const canvas = $('#night');
  let highlight = null;
  let toTime = () => 0;
  const redraw = () => { toTime = drawNight(canvas, s, { clips, highlight }); };
  redraw();
  window.onresize = redraw;
  canvas.addEventListener('click', (e) => {
    const t = toTime(e.clientX);
    if (!clips.length) return;
    const c = clips.reduce((m, c) => (Math.abs(c.start - t) < Math.abs(m.start - t) ? c : m));
    const durMs = s.end - s.measureStart;
    if (Math.abs(c.start - t) > Math.max(120000, durMs * 0.03)) { toast('近くに録音がありません'); return; }
    highlight = c.id;
    redraw();
    playBlob(c.blob);
    const li = document.querySelector(`[data-clip="${c.id}"]`);
    if (li) li.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  });

  const renderClips = () => {
    const list = clips.filter((c) => filter === 'all' || (filter === 'fav' ? c.fav : c.type === filter));
    $('#clip-count').textContent = `${clips.length}件`;
    $('#clips').innerHTML = list.length
      ? list
          .map((c) => {
            const color = c.type === 'snore' ? COLORS[c.level] : c.type === 'pause' ? COLORS.pause : COLORS.noise;
            const label = c.type === 'snore' ? `いびき（${LEVEL_LABELS[c.level]}）` : TYPE_LABELS[c.type];
            return `<li data-clip="${c.id}" class="${c.id === highlight ? 'hl' : ''}">
              <button class="play" data-act="play" aria-label="再生">▶</button>
              <div class="clip-info"><b style="color:${color}">${label}</b><small>${fmtClock(s.measureStart + c.start)} ・ ${(c.duration / 1000).toFixed(0)}秒${c.type === 'pause' ? '' : ` ・ +${Math.round(c.rel)}dB`}</small></div>
              <button data-act="fav" class="icon ${c.fav ? 'on' : ''}" aria-label="お気に入り">${c.fav ? '★' : '☆'}</button>
              <a data-act="dl" class="icon" aria-label="共有・保存" download="ibiki-${fmtDate(s.start).replace(/[^0-9]/g, '')}-${fmtClock(s.measureStart + c.start).replace(':', '')}.wav">⤓</a>
              <button data-act="del" class="icon" aria-label="削除">🗑</button>
            </li>`;
          })
          .join('')
      : `<li class="empty">${settings.recordClips ? '録音はありません' : '録音は設定でオフになっています'}</li>`;
    $('#clips').querySelectorAll('li[data-clip]').forEach((li) => {
      const c = clips.find((x) => x.id === li.dataset.clip);
      li.querySelector('[data-act=play]').onclick = () => { highlight = c.id; redraw(); playBlob(c.blob); renderClips(); };
      li.querySelector('[data-act=fav]').onclick = async () => { c.fav = !c.fav; await db.putClip(c); renderClips(); };
      const dl = li.querySelector('[data-act=dl]');
      dl.onclick = async (ev) => {
        // iPhone は共有シートで「ファイルに保存」やLINE等へ送れる
        const file = new File([c.blob], dl.getAttribute('download'), { type: 'audio/wav' });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          ev.preventDefault();
          try { await navigator.share({ files: [file], title: 'いびきの録音' }); } catch {}
          return;
        }
        dl.href = URL.createObjectURL(c.blob);
        setTimeout(() => URL.revokeObjectURL(dl.href), 10000);
      };
      li.querySelector('[data-act=del]').onclick = async () => {
        await db.deleteClip(c.id);
        clips = clips.filter((x) => x !== c);
        redraw();
        renderClips();
      };
    });
  };
  $('#clip-filter').querySelectorAll('button').forEach((b) =>
    b.addEventListener('click', () => {
      filter = b.dataset.f;
      $('#clip-filter').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
      renderClips();
    })
  );
  renderClips();
}

async function renderHistory() {
  setTab('history');
  const sessions = (await db.allSessions()).filter((s) => s.stats);
  const avg = (f) => (sessions.length ? sessions.slice(0, 7).reduce((a, s) => a + f(s), 0) / Math.min(7, sessions.length) : 0);
  view().innerHTML = `
    <section class="card">
      <h3>いびきスコアの推移 <small class="muted">直近30夜</small></h3>
      <canvas id="trend" class="chart"></canvas>
      ${sessions.length ? `<div class="stats-grid three">
        <div><b>${Math.round(avg((s) => s.stats.score))}</b><small>平均スコア(7夜)</small></div>
        <div><b>${Math.round(avg((s) => s.stats.snorePct))}%</b><small>平均いびき割合</small></div>
        <div><b>${sessions.length}</b><small>記録した夜</small></div>
      </div>` : ''}
    </section>
    <ul class="history">
      ${sessions.length ? sessions.map((s) => `
        <li data-href="#/session/${s.id}">
          <div class="score-circle sm" style="--c:${s.stats.category.color}"><b>${s.stats.score}</b></div>
          <div class="h-info"><b>${fmtDate(s.start)}</b> <span class="muted">${fmtClock(s.measureStart)}〜${fmtClock(s.end)}</span>
            <small>いびき ${Math.round(s.stats.snoreMin)}分（${s.stats.snorePct.toFixed(0)}%）・ ${fmtDuration(s.stats.durationMs)}${s.mood ? ' ・ ' + ['😫', '😕', '😐', '🙂', '😄'][s.mood - 1] : ''}</small>
            ${(s.tags || []).length ? `<div class="mini-tags">${s.tags.map((t) => `<span>${esc(t)}</span>`).join('')}</div>` : ''}
          </div>
          <span class="chev">›</span>
        </li>`).join('') : '<li class="empty card">まだ記録がありません。「測定」タブから始めましょう。</li>'}
    </ul>`;
  const draw = () => drawTrend($('#trend'), sessions);
  draw();
  window.onresize = draw;
  view().querySelectorAll('[data-href]').forEach((el) => el.addEventListener('click', () => (location.hash = el.dataset.href)));
}

async function renderAnalysis() {
  setTab('analysis');
  const sessions = (await db.allSessions()).filter((s) => s.stats);
  const effects = tagEffects(sessions);
  const remedySet = new Set(settings.remedies);
  const row = (x) => {
    let verdict = '<span class="muted">比較データ不足</span>';
    if (x.diffPct !== null && x.nWith >= 2 && x.nWithout >= 2) {
      const d = Math.round(x.diffPct);
      verdict = d < 0 ? `<b class="good">${d}%</b>` : `<b class="bad">+${d}%</b>`;
    } else if (x.diffPct !== null) {
      verdict = `<span class="muted">${x.diffPct < 0 ? '' : '+'}${Math.round(x.diffPct)}%（参考）</span>`;
    }
    return `<li><div><b>${esc(x.tag)}</b><small class="muted">あり ${x.nWith}夜：平均 ${x.avgWith === null ? '-' : Math.round(x.avgWith)} ／ なし ${x.nWithout}夜：平均 ${x.avgWithout === null ? '-' : Math.round(x.avgWithout)}</small></div>${verdict}</li>`;
  };
  const rem = effects.filter((x) => remedySet.has(x.tag));
  const fac = effects.filter((x) => !remedySet.has(x.tag));
  // 曜日別
  const byDow = Array.from({ length: 7 }, () => []);
  sessions.forEach((s) => byDow[new Date(s.start - 6 * 3600000).getDay()].push(s.stats.score));
  view().innerHTML = `
    <section class="card">
      <h3>対策の効果</h3>
      <p class="muted small">対策を「した夜」と「しなかった夜」の平均スコアを比べます（30分以上の記録が対象）。マイナスほど効果あり。</p>
      <ul class="effects">${rem.length ? rem.map(row).join('') : '<li class="empty">対策タグを付けた記録がまだありません</li>'}</ul>
    </section>
    <section class="card">
      <h3>要因の影響</h3>
      <p class="muted small">プラスほど、その要因がある夜にいびきが増えています。</p>
      <ul class="effects">${fac.length ? fac.slice().reverse().map(row).join('') : '<li class="empty">要因タグを付けた記録がまだありません</li>'}</ul>
    </section>
    <section class="card">
      <h3>曜日別の平均スコア</h3>
      <div class="dow">${byDow.map((arr, i) => {
        const v = arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : null;
        const c = v === null ? '#2a3150' : scoreCategory(v).color;
        return `<div><span style="background:${c};height:${v === null ? 4 : Math.min(100, 8 + v)}px"></span><b>${v ?? '-'}</b><small>${'日月火水木金土'[i]}</small></div>`;
      }).join('')}</div>
      <p class="muted small">※ 夜中0〜6時に始めた測定は前日の曜日として集計します。</p>
    </section>
    <p class="muted small">※ 記録数が少ないうちは偶然の差が大きく出ます。目安としてご覧ください。</p>
  `;
}

let micTest = null;
async function renderSettings() {
  setTab('settings');
  view().innerHTML = `
    <section class="card">
      <h3>検出</h3>
      <label class="row-label">感度 <b id="sens-v">${settings.sensitivity}</b>
        <input type="range" id="sens" min="1" max="5" step="1" value="${settings.sensitivity}">
        <span class="range-ends"><small>鈍い（大きないびきのみ）</small><small>敏感（小さな音も拾う）</small></span>
      </label>
      <div class="mic-test">
        <button id="mic-test-btn" class="sub-btn">マイクテスト</button>
        <div class="meter" id="mt-meter"><span></span></div>
        <small id="mt-status" class="muted">枕元に置いた状態で、検出されるか試せます</small>
      </div>
    </section>
    <section class="card">
      <h3>録音</h3>
      <label class="switch-row"><span>いびき・物音を録音する</span><input type="checkbox" id="rec-clips" ${settings.recordClips ? 'checked' : ''}></label>
      <label class="row-label">1晩に保存するいびき録音の上限
        <select id="max-clips">${[30, 60, 100, 200].map((n) => `<option ${settings.maxClips === n ? 'selected' : ''}>${n}</option>`).join('')}</select>
      </label>
      <label class="row-label">録音を残す期間（★を付けた録音は残ります）
        <select id="keep">${[[7, '直近7夜'], [14, '直近14夜'], [30, '直近30夜'], [0, '無期限']].map(([v, l]) => `<option value="${v}" ${settings.keepNights === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
      </label>
      <p class="muted small" id="storage-info"></p>
    </section>
    <section class="card">
      <h3>タグの編集</h3>
      <label class="row-label">要因（カンマ区切り）<textarea id="factors-edit" rows="2">${esc(settings.factors.join(', '))}</textarea></label>
      <label class="row-label">対策（カンマ区切り）<textarea id="remedies-edit" rows="2">${esc(settings.remedies.join(', '))}</textarea></label>
    </section>
    <section class="card">
      <h3>データ</h3>
      <p class="muted small">記録はすべてこの端末内（ブラウザ）にだけ保存され、外部に送信されません。</p>
      <div class="btn-row">
        <button id="export" class="sub-btn">書き出し(JSON)</button>
        <label class="sub-btn file">読み込み<input type="file" id="import" accept="application/json" hidden></label>
        <button id="wipe" class="danger-btn">すべて削除</button>
      </div>
    </section>
    <section class="card">
      <h3>うまく測定するコツ</h3>
      <ul class="howto">
        <li>充電ケーブルを挿し、画面は閉じずに置いてください（自動で暗い表示になり、スリープを防ぎます）。</li>
        <li>iPhoneは「ホーム画面に追加」して使うのがおすすめです。</li>
        <li>エアコン・扇風機など一定の音には自動で慣れますが、大きすぎると小さないびきを拾いにくくなります。</li>
        <li>同じ部屋の他の人のいびきも拾うことがあります。</li>
      </ul>
      <p class="muted small">本アプリは医療機器ではなく、診断を目的としたものではありません。</p>
    </section>
  `;
  $('#sens').addEventListener('input', (e) => {
    settings.sensitivity = +e.target.value;
    $('#sens-v').textContent = settings.sensitivity;
    saveSettings();
    if (micTest && micTest.det) micTest.det.setSensitivity(sensToValue(settings.sensitivity));
  });
  $('#rec-clips').addEventListener('change', (e) => { settings.recordClips = e.target.checked; saveSettings(); });
  $('#max-clips').addEventListener('change', (e) => { settings.maxClips = +e.target.value; saveSettings(); });
  $('#keep').addEventListener('change', (e) => { settings.keepNights = +e.target.value; saveSettings(); applyRetention(); });
  const parseList = (v) => [...new Set(v.split(/[,、，\n]/).map((x) => x.trim()).filter(Boolean))];
  $('#factors-edit').addEventListener('change', (e) => { settings.factors = parseList(e.target.value); saveSettings(); });
  $('#remedies-edit').addEventListener('change', (e) => { settings.remedies = parseList(e.target.value); saveSettings(); });
  if (navigator.storage && navigator.storage.estimate) {
    navigator.storage.estimate().then((x) => {
      const el = $('#storage-info');
      if (el) el.textContent = `使用中の容量: 約${(x.usage / 1048576).toFixed(1)}MB`;
    });
  }
  $('#export').addEventListener('click', async () => {
    const sessions = await db.allSessions();
    const blob = new Blob([JSON.stringify({ app: 'ibiki', version: 1, exportedAt: new Date().toISOString(), settings, sessions }, null, 1)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `ibiki-export-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  });
  $('#import').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      if (data.app !== 'ibiki' || !Array.isArray(data.sessions)) throw new Error('形式が違います');
      for (const s of data.sessions) if (s && s.id && s.start) await db.putSession(s);
      toast(`${data.sessions.length}件の記録を読み込みました（録音は含まれません）`);
    } catch (err) {
      toast('読み込みに失敗しました: ' + err.message);
    }
  });
  $('#wipe').addEventListener('click', async () => {
    if (!confirm('すべての記録と録音を削除します。よろしいですか？')) return;
    await db.clear();
    toast('削除しました');
  });
  $('#mic-test-btn').addEventListener('click', toggleMicTest);
}

async function toggleMicTest() {
  const btn = $('#mic-test-btn');
  if (micTest) { stopMicTest(); return; }
  if (rec) { toast('測定中はテストできません'); return; }
  engine.ensureContext();
  micTest = { det: null, last: '' };
  try {
    await engine.start((c) => micTest && micTest.det && micTest.det.process(c));
  } catch (err) {
    micTest = null;
    toast('マイクを開始できませんでした');
    return;
  }
  micTest.det = new SnoreDetector({
    sampleRate: engine.sampleRate,
    sensitivity: sensToValue(settings.sensitivity),
    onFrame: (f) => {
      const m = $('#mt-meter span');
      if (!m) return;
      m.style.width = Math.min(100, (f.rel / 40) * 100) + '%';
      m.style.background = f.active ? COLORS[2] : COLORS.quiet;
      const st = $('#mt-status');
      if (f.calibrating) st.textContent = '周囲の音を測定中…';
      else if (!micTest.last) st.textContent = `周囲の音 ${f.floor.toFixed(0)}dBFS ・ 音を待っています`;
    },
    onEvent: (e) => {
      const label = e.type === 'snore' ? `いびき（${LEVEL_LABELS[e.level]}）` : TYPE_LABELS[e.type];
      micTest.last = label;
      const st = $('#mt-status');
      if (st) st.textContent = `検出: ${label}  +${Math.round(e.rel || 0)}dB / ${(e.duration / 1000).toFixed(1)}秒`;
    },
  });
  btn.textContent = 'テスト停止';
  btn.classList.add('on');
}
function stopMicTest() {
  if (!micTest) return;
  micTest = null;
  engine.stop();
  const btn = $('#mic-test-btn');
  if (btn) { btn.textContent = 'マイクテスト'; btn.classList.remove('on'); }
}

// ---------- ルーティング ----------
async function render() {
  window.onresize = null;
  if (micTest && !location.hash.startsWith('#/settings')) stopMicTest();
  const h = location.hash || '#/home';
  const m = h.match(/^#\/session\/([^?]+)(\?new=1)?/);
  try {
    if (m) await renderSession(m[1], !!m[2]);
    else if (h.startsWith('#/history')) await renderHistory();
    else if (h.startsWith('#/analysis')) await renderAnalysis();
    else if (h.startsWith('#/settings')) await renderSettings();
    else await renderHome();
  } catch (err) {
    console.error(err);
    view().innerHTML = `<p class="card">表示エラー: ${esc(err.message)}</p>`;
  }
  window.scrollTo(0, 0);
}
window.addEventListener('hashchange', render);

// 前回、測定中にアプリが閉じられた記録を確定させる
async function recoverSessions() {
  const all = await db.allSessions();
  for (const s of all) {
    if (s.status === 'recording') {
      s.status = 'done';
      s.interrupted = true;
      s.stats = computeStats(s);
      await db.putSession(s);
    }
  }
}

async function init() {
  setupHoldButton($('#stop-btn'), 1200, stopRecording);
  $('#sleep-dim').addEventListener('click', () => $('#sleep').classList.toggle('dimmer'));
  $('#sleep-resume').addEventListener('click', () => recoverMic(true));
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    $('#compat').hidden = false;
  }
  await recoverSessions();
  await render();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

init();

// テスト用に公開
window.__ibiki = { get rec() { return rec; }, db, settings: () => settings };
