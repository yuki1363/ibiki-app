// 録音〜検出〜結果表示までの通し確認
// マイクの代わりに合成いびき音声（WAV）を流す MediaStream を getUserMedia として返す
// 実行: node tests/e2e-mic.cjs <合成音声.wav> [スクリーンショット保存先]
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const WAV = path.resolve(process.argv[2]);
const OUT = process.argv[3] || path.join(ROOT, 'tests', 'out');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, permissions: ['microphone'], ignoreHTTPSErrors: true });
  await ctx.route('https://app.test/**', (route) => {
    let p = new URL(route.request().url()).pathname;
    if (p === '/') p = '/index.html';
    const f = path.join(ROOT, p);
    if (!f.startsWith(ROOT) || !fs.existsSync(f)) return route.fulfill({ status: 404, body: '' });
    route.fulfill({ status: 200, contentType: TYPES[path.extname(f)] || 'application/octet-stream', body: fs.readFileSync(f) });
  });
  await ctx.route('https://app.test/__test.wav', (r) => r.fulfill({ status: 200, contentType: 'audio/wav', body: fs.readFileSync(WAV) }));
  await ctx.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const ac = new AudioContext({ sampleRate: 48000 });
      const buf = await ac.decodeAudioData(await (await fetch('/__test.wav')).arrayBuffer());
      const src = ac.createBufferSource();
      src.buffer = buf;
      const dst = ac.createMediaStreamDestination();
      src.connect(dst);
      src.start();
      return dst.stream;
    };
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto('https://app.test/');
  await page.click('#start');
  await page.waitForSelector('#sleep:not([hidden])', { timeout: 10000 });
  await page.waitForTimeout(62000);
  const info = await page.evaluate(() => ({ counts: window.__ibiki.rec.counts, ev: window.__ibiki.rec.session.events.map((e) => `${e.type}@${(e.start / 1000).toFixed(1)}s L${e.level} +${e.rel}`) }));
  await page.screenshot({ path: path.join(OUT, 'mic-sleep.png') });
  const box = await page.locator('#stop-btn').boundingBox();
  await page.mouse.move(box.x + 20, box.y + 10);
  await page.mouse.down(); await page.waitForTimeout(1500); await page.mouse.up();
  await page.waitForSelector('#night', { timeout: 10000 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(OUT, 'mic-result.png'), fullPage: true });
  const clips = await page.locator('#clips li[data-clip]').count();
  console.log(JSON.stringify({ ...info, clips, errors }, null, 1));
  await browser.close();
  if (errors.length || info.counts.snore === 0) process.exit(1);
})();
