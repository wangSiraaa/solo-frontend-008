// Report resource metrics for the demo, measured in real Chromium.
// Prints: cold-access script bytes, full-refresh read-back, persisted bytes,
// and switch→readable latency. Uses the same server as `npm start`.
import '../test/harness.mjs';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';

const PORT = Number(process.env.MEASURE_PORT || 4179);
const ORIGIN = `http://localhost:${PORT}`;

const server = spawn(process.execPath, ['server/server.mjs'], {
  env: { ...process.env, PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));

async function up() {
  for (let i = 0; i < 60; i += 1) {
    try { if ((await fetch(`${ORIGIN}/api/groups`)).ok) return; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('server did not start');
}

let browser;
try {
  await up();
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();

  let jsBytes = 0;
  page.on('response', async (res) => {
    if (/\.js(\?|$)/.test(res.url()) && res.url().startsWith(ORIGIN)) {
      const body = await res.body().catch(() => null);
      if (body) jsBytes += body.length;
    }
  });

  await page.goto(`${ORIGIN}/terminal.html`);
  await page.waitForFunction(() => window.__terminal?.snapshot().shown);
  const boot = await page.evaluate(() => window.__terminal.snapshot());
  const pkg = boot.stats.downloads.find((d) => d.accepted);
  const acceptedBytes = boot.stats.downloads
    .filter((d) => d.accepted).reduce((s, d) => s + d.bytes, 0);

  // Switch to measure latency + persisted delta.
  const beforeUsage = (await page.evaluate(() => window.__terminal.storageEstimate()))?.usage ?? 0;
  await page.evaluate(() => window.__terminal.switchTo('dining-b'));
  await page.waitForFunction(() => {
    const s = window.__terminal.snapshot();
    return s.shown && s.shown.group === 'dining-b';
  });
  const switched = await page.evaluate(() => window.__terminal.snapshot());
  const afterUsage = (await page.evaluate(() => window.__terminal.storageEstimate()))?.usage ?? 0;
  const stored = await page.evaluate(() => window.__terminal.storedGroups());

  const report = {
    'Cold-access script bytes': `${(jsBytes / 1024).toFixed(1)} KiB (limit 180 KiB)`,
    'Full package read back': `${acceptedBytes} bytes read (manifest ${pkg?.bytes ?? '?'})`,
    'Switch→readable': `${switched.stats.switchToReadableMs} ms`,
    'Switch reconnect extra bytes': `${switched.stats.downloads.filter((d) => !d.accepted).reduce((s, d) => s + d.bytes, 0)} bytes`,
    'Persisted store bytes': `${stored.reduce((s, r) => s + (r.size || 0), 0)} bytes (limit 2 MiB)`,
    'Storage usage delta': `${Math.max(0, afterUsage - beforeUsage)} bytes (limit 2 MiB)`,
  };
  for (const [k, v] of Object.entries(report)) console.log(`${k}: ${v}`);
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
}
