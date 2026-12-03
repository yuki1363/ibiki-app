// ブラウザでの表示確認（サーバー不要: Playwright がファイルを直接返す）
// 実行: node tests/e2e-smoke.cjs [スクリーンショット保存先]
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = process.argv[2] || path.join(ROOT, 'tests', 'out');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.route('http://app.test/**', (route) => {
    let p = new URL(route.request().url()).pathname;
    if (p === '/') p = '/index.html';
    const f = path.join(ROOT, p);
    if (!f.startsWith(ROOT) || !fs.existsSync(f)) return route.fulfill({ status: 404, body: 'not found' });
    route.fulfill({ status: 200, contentType: TYPES[path.extname(f)] || 'application/octet-stream', body: fs.readFileSync(f) });
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));

  await page.goto('http://app.test/');
  await page.waitForSelector('#start');

  // 合成した測定データを保存し、結果・履歴・分析画面を確認する
  await page.evaluate(async () => {
    const { computeStats } = await import('/js/analysis.js');
    const { encodeWav } = await import('/js/wav.js');
    const db = window.__ibiki.db;
    const day = 86400000;
    const base = new Date(); base.setHours(23, 10, 0, 0);
    for (let n = 0; n < 8; n++) {
      const measureStart = base.getTime() - (n + 1) * day;
      const dur = 7 * 3600000;
      const events = [];
      const timeline = [];
      const intensity = n % 2 ? 1 : 3; // 偶数夜は大きめ
      for (let t = 3600000; t < dur; t += 4000) {
        const inBurst = (t / 60000) % (n % 2 ? 90 : 40) < 15;
        if (!inBurst) continue;
        const level = Math.min(3, 1 + ((t / 1000) % intensity));
        events.push({ type: 'snore', start: t, end: t + 1200, duration: 1200, level, rel: 10 + level * 7 });
      }
      events.push({ type: 'noise', start: 2 * 3600000, end: 2 * 3600000 + 1500, duration: 1500, level: 2, rel: 18 });
      events.push({ type: 'pause', start: 3600000 + 30000, end: 3600000 + 48000, duration: 18000, level: 0, rel: 0 });
      for (let i = 0; i < dur / 10000; i++) timeline.push(3 + (i % 7));
      for (const e of events) { const i = Math.floor(e.start / 10000); timeline[i] = Math.max(timeline[i], e.rel); }
      const s = { id: 'demo' + n, start: measureStart, measureStart, end: measureStart + dur, status: 'done', events, timeline,
        tags: n % 2 ? ['横向き寝'] : ['飲酒'], notes: '', mood: 3, interruptions: [] };
      s.stats = computeStats(s);
      await db.putSession(s);
      if (n === 0) {
        const pcm = new Int16Array(11025 * 3);
        for (let i = 0; i < pcm.length; i++) pcm[i] = Math.sin(i / 20) * 8000;
        for (const e of events.filter((e) => e.type !== 'snore' || e.start % 60000 < 4000).slice(0, 12)) {
          await db.putClip({ id: 'c' + e.start, sessionId: s.id, type: e.type, start: e.start, end: e.end, level: e.level, rel: e.rel, duration: 3000, fav: false, blob: encodeWav(pcm, 11025) });
        }
      }
    }
  });

  const shots = [['home', '#/home'], ['result', '#/session/demo0'], ['history', '#/history'], ['analysis', '#/analysis'], ['settings', '#/settings']];
  for (const [name, hash] of shots) {
    await page.goto('http://app.test/' + hash);
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(OUT, name + '.png'), fullPage: true });
  }
  // 結果画面: クリップ再生・グラフのタップ・お気に入り
  await page.goto('http://app.test/#/session/demo0');
  await page.waitForSelector('#clips li[data-clip]');
  const nClips = await page.locator('#clips li[data-clip]').count();
  await page.locator('#clips [data-act=fav]').first().click();
  await page.locator('#night').click({ position: { x: 120, y: 90 } });
  const score = await page.locator('.score-circle.big b').textContent();
  // 睡眠画面の見た目
  await page.evaluate(() => { document.querySelector('#sleep').hidden = false; document.querySelector('#sleep-clock').textContent = '2:14'; document.querySelector('#sleep-status').textContent = '測定中 3時間4分 ・ いびき 132回'; });
  await page.screenshot({ path: path.join(OUT, 'sleep.png') });

  console.log(JSON.stringify({ clips: nClips, score, errors }, null, 1));
  await browser.close();
  if (errors.length || nClips === 0) process.exit(1);
})();
