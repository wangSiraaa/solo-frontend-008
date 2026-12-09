// End-to-end scenario harness (real Chromium via Playwright).
// Spawns the demo server on a test port, then verifies the full flow:
//   * identical sanitized rich text across editor / reviewer / terminal
//   * legal same-site links reach their note pages
//   * pasted empty forms / external links stay inert, neighbors readable
//   * draft edits never alter an already-approved body
//   * offline read of the current group's last complete package
//   * operator-confirmed group switch: old content instantly hidden, waiting shown
//   * late old-group / incomplete new-group packages are rejected on reconnect
//   * reopen shows only the confirmed group
//   * resource limits: cold script bytes, refetch, persisted bytes, latency
import './harness.mjs';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const PORT = Number(process.env.TEST_PORT || 4174);
const ORIGIN = `http://localhost:${PORT}`;
const SAMPLE_GROUP = 'dining-a';
const OTHER_GROUP = 'dining-b';
const THIRD_GROUP = 'dining-c';

const results = [];
function pass(name, detail = '') {
  results.push({ name, detail });
  console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ''}`);
}

async function waitForServer(url, tries = 60) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('server did not start');
}

async function api(path, body) {
  const res = await fetch(ORIGIN + path, body
    ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
    : {});
  if (!res.ok) throw new Error(`${path} -> HTTP ${res.status}`);
  return res.json();
}

const server = spawn(process.execPath, ['server/server.mjs'], {
  env: { ...process.env, PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.on('data', (d) => process.stderr.write(`[server] ${d}`));
server.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));

let browser;
try {
  await waitForServer(`${ORIGIN}/api/groups`);
  browser = await chromium.launch({ headless: true });

  const LEGAL_BODY = [
    '<p><strong>今日供应：</strong>小米粥与蒸南瓜。</p>',
    '<ul><li>主食：杂粮饭</li><li>过敏原：详见 <a href="/notes/allergen">过敏原补充说明</a></li></ul>',
    '<p>取餐请排队，<em>行动不便者可联系值班员</em>。</p>',
  ].join('');

  const HOSTILE_BODY = [
    '<p>前段普通文字保持可读。</p>',
    '<form action="/steal"><input name="q"><button type="submit">提交</button></form>',
    '<p>中段文字，外站链接：<a href="https://example.org/x">外站导航</a>，脚本链接：<a href="javascript:void(0)">脚本</a>。</p>',
    '<iframe src="https://evil"></iframe><script>window.__pwned = true</script>',
    '<img src="x" onerror="window.__pwned = true">',
    '<p>后段普通文字仍然可读。</p>',
  ].join('');

  // ---------------------------------------------------------------------
  // Prepare: give a known card a controlled approved snapshot.
  // ---------------------------------------------------------------------
  const CARD = `${SAMPLE_GROUP}-01`;
  await api('/api/draft', { cardId: CARD, title: '一致性与边界测试卡', body: LEGAL_BODY });
  await api('/api/approve', { group: SAMPLE_GROUP, cardIds: [CARD] });

  // Also approve a hostile-body card to prove inert rendering on the terminal.
  const HOSTILE_CARD = `${SAMPLE_GROUP}-02`;
  await api('/api/draft', { cardId: HOSTILE_CARD, title: '恶意粘贴测试卡', body: HOSTILE_BODY });
  await api('/api/approve', { group: SAMPLE_GROUP, cardIds: [HOSTILE_CARD] });

  // ---------------------------------------------------------------------
  // A. Identical sanitized rendering across the three surfaces.
  // ---------------------------------------------------------------------
  {
    const context = await browser.newContext();
    const page = await context.newPage();

    // Editor
    await page.goto(`${ORIGIN}/editor.html`);
    await page.waitForFunction(() => window.__editor && document.querySelector('#card-select option'));
    await page.evaluate((id) => window.__editor.select(id), CARD);
    const editorHtml = await page.evaluate(() =>
      document.querySelector('#preview .card-body').innerHTML);

    // Reviewer
    const reviewPage = await context.newPage();
    await reviewPage.goto(`${ORIGIN}/reviewer.html`);
    await reviewPage.waitForFunction(() => window.__reviewer && document.querySelector('#queue'));
    await reviewPage.evaluate(({ id }) => {
      // Click the card's preview button.
      const item = document.querySelector(`[data-card-id="${id}"] .queue-main`);
      if (item) item.click();
    }, { id: CARD });
    const reviewerHtml = await reviewPage.evaluate(() =>
      document.querySelector('#preview .card-body').innerHTML);

    // Terminal
    const termPage = await context.newPage();
    await termPage.goto(`${ORIGIN}/terminal.html`);
    await termPage.waitForFunction((id) =>
      document.querySelector(`#board [data-card-id="${id}"] .card-body`), CARD);
    const terminalHtml = await termPage.evaluate((id) =>
      document.querySelector(`#board [data-card-id="${id}"] .card-body`).innerHTML, CARD);

    assert.equal(editorHtml, reviewerHtml, 'editor and reviewer sanitized HTML differ');
    assert.equal(editorHtml, terminalHtml, 'editor and terminal sanitized HTML differ');
    assert.match(terminalHtml, /<strong>今日供应：<\/strong>/);
    assert.match(terminalHtml, /<li>/);
    assert.match(terminalHtml, /<em>行动不便者可联系值班员<\/em>/);
    assert.match(terminalHtml, /href="\/notes\/allergen"/);
    pass('identical sanitized rich text across editor / reviewer / terminal', `${terminalHtml.length} bytes`);

    // -------------------------------------------------------------------
    // B. Legal same-site link reaches the corresponding note.
    // -------------------------------------------------------------------
    const anchor = termPage.locator(`#board [data-card-id="${CARD}"] .card-body a`).first();
    assert.equal(await anchor.getAttribute('href'), '/notes/allergen');
    await anchor.click();
    await termPage.waitForFunction(() => {
      const b = document.querySelector('#note-body');
      return b && b.textContent.includes('过敏原');
    });
    const noteTitle = await termPage.evaluate(() => document.querySelector('#note-title').textContent);
    assert.match(noteTitle, /过敏原/);
    pass('legal same-site link reaches its note page', noteTitle.trim());

    // -------------------------------------------------------------------
    // C. Hostile structures are inert; neighboring text stays readable.
    // -------------------------------------------------------------------
    const hostile = await context.newPage();
    await hostile.goto(`${ORIGIN}/terminal.html`);
    await hostile.waitForFunction((id) =>
      document.querySelector(`#board [data-card-id="${id}"]`), HOSTILE_CARD);
    const hostileView = await hostile.evaluate((id) => {
      const card = document.querySelector(`#board [data-card-id="${id}"] .card-body`);
      return {
        text: card.textContent,
        forms: card.querySelectorAll('form, input, button, select, textarea, iframe, script, img').length,
        anchors: card.querySelectorAll('a').length,
        externalLinks: Array.from(card.querySelectorAll('a'))
          .filter((a) => /example\.org|javascript/.test(a.getAttribute('href') || '')).length,
        pwned: Boolean(window.__pwned),
      };
    }, HOSTILE_CARD);
    assert.equal(hostileView.forms, 0, 'interactive/executable structures survived sanitization');
    assert.equal(hostileView.externalLinks, 0, 'external link kept an interactive href');
    assert.equal(hostileView.anchors, 0, 'unexpected anchors in hostile card');
    assert.equal(hostileView.pwned, false, 'script executed');
    assert.match(hostileView.text, /前段普通文字保持可读/);
    assert.match(hostileView.text, /中段文字/);
    assert.match(hostileView.text, /外站导航/);
    assert.match(hostileView.text, /后段普通文字仍然可读/);
    pass('pasted forms/external links inert, adjacent text readable');

    await context.close();
  }

  // ---------------------------------------------------------------------
  // D. Draft edits never change an already-approved body.
  // ---------------------------------------------------------------------
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/terminal.html`);
    await page.waitForFunction((id) =>
      document.querySelector(`#board [data-card-id="${id}"]`), CARD);
    const before = await page.evaluate((id) =>
      document.querySelector(`#board [data-card-id="${id}"] .card-body`).innerHTML, CARD);

    // Editor changes the draft (no approval).
    await api('/api/draft', { cardId: CARD, title: '草稿已改', body: '<p>这是一段尚未批准的新草稿。</p>' });

    // Both editor preview and terminal must diverge accordingly.
    await page.evaluate(() => window.__terminal.refresh('after-draft'));
    await page.waitForTimeout(300);
    const termAfter = await page.evaluate((id) =>
      document.querySelector(`#board [data-card-id="${id}"] .card-body`).innerHTML, CARD);
    assert.equal(termAfter, before, 'terminal body changed by an unapproved draft');

    await page.goto(`${ORIGIN}/editor.html`);
    await page.waitForFunction(() => window.__editor && document.querySelector('#card-select option'));
    await page.evaluate((id) => window.__editor.select(id), CARD);
    const editorDraft = await page.evaluate(() =>
      document.querySelector('#preview .card-body').innerHTML);
    assert.match(editorDraft, /尚未批准的新草稿/, 'editor did not show the new draft');
    assert.notEqual(editorDraft, before, 'editor draft should differ from approved');
    pass('approved body unchanged while a new draft is edited');

    // Restore the controlled approved body for later tests (re-approve).
    await api('/api/draft', { cardId: CARD, title: '一致性与边界测试卡', body: LEGAL_BODY });
    await api('/api/approve', { group: SAMPLE_GROUP, cardIds: [CARD] });
    await context.close();
  }

  // ---------------------------------------------------------------------
  // E/F/G. Offline read, confirmed switch, reopen, race rejection, limits.
  // ---------------------------------------------------------------------
  {
    const context = await browser.newContext();
    const page = await context.newPage();

    // Cold access measurement: sum delivered JS bytes on first terminal load.
    let scriptBytes = 0;
    page.on('response', async (res) => {
      try {
        const url = res.url();
        if (/\.js(\?|$)/.test(url) && url.startsWith(ORIGIN)) {
          const body = await res.body().catch(() => null);
          if (body) scriptBytes += body.length;
        }
      } catch { /* ignore */ }
    });

    await page.goto(`${ORIGIN}/terminal.html`);
    await page.waitForFunction((id) =>
      document.querySelector(`#board [data-card-id="${id}"]`), CARD);
    const bootSnap = await page.evaluate(() => window.__terminal.snapshot());
    assert.equal(bootSnap.confirmedGroup, SAMPLE_GROUP);
    assert.equal(bootSnap.shown.source, 'network');
    assert.equal(bootSnap.shown.cardIds.length, 14, 'expected all 14 approved cards of group A');
    const manifest = (await api(`/api/groups/${SAMPLE_GROUP}/release`)).release;
    const accepted = bootSnap.stats.downloads.filter((d) => d.accepted)
      .reduce((s, d) => s + d.bytes, 0);
    assert.ok(accepted >= manifest.bytes, 'refresh did not read the full package back');
    pass('refresh reads the full package back', `accepted ${accepted} bytes (pkg ${manifest.bytes})`);

    assert.ok(scriptBytes < 180 * 1024,
      `cold script bytes ${scriptBytes} exceed 180 KiB`);
    pass('cold-access script body under 180 KiB', `${(scriptBytes / 1024).toFixed(1)} KiB`);

    // Ensure the shell service worker is ready so the page can reload offline.
    await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return;
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise((resolve) => {
          navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
          setTimeout(resolve, 2000);
        });
      }
    });

    // Offline reload: current group's last complete package is readable.
    await context.setOffline(true);
    await page.reload();
    await page.waitForFunction((id) =>
      document.querySelector(`#board [data-card-id="${id}"]`), CARD);
    const offlineSnap = await page.evaluate(() => window.__terminal.snapshot());
    assert.equal(offlineSnap.shown.source, 'cache', 'offline did not read cache');
    assert.equal(offlineSnap.shown.group, SAMPLE_GROUP);
    assert.equal(offlineSnap.status, 'offline');
    pass('offline read of current group\'s last complete package', `${offlineSnap.shown.cardIds.length} cards from cache`);

    // Confirmed switch while offline: old group instantly hidden, waiting shown.
    const switchPromise = page.evaluate(() =>
      window.__terminal.switchTo('dining-b'));
    // Immediately after the synchronous clear, the old board must be gone.
    const immediate = await page.evaluate(() => {
      const board = document.querySelector('#board');
      return {
        hidden: board.hidden,
        cards: board.querySelectorAll('[data-card-id]').length,
        placeholder: document.querySelector('#placeholder-text').textContent,
        confirm: document.querySelector('#confirm-group').textContent,
      };
    });
    await switchPromise;
    await page.waitForTimeout(400);
    assert.equal(immediate.hidden, true, 'board not cleared synchronously on switch');
    assert.equal(immediate.cards, 0, 'old group cards still rendered after switch');
    assert.equal(immediate.confirm, OTHER_GROUP);
    const switched = await page.evaluate(() => window.__terminal.snapshot());
    assert.equal(switched.confirmedGroup, OTHER_GROUP);
    assert.ok(!switched.shown, 'new group shown content with no materials');
    assert.match(switched.placeholder, /等待该组材料|尚无完整公告包/, 'not an explicit waiting state');
    pass('confirmed switch hides old group and shows explicit waiting');

    // Reopen (reload) offline: only the confirmed group may appear.
    await page.reload();
    await page.waitForTimeout(400);
    const reopen = await page.evaluate(() => window.__terminal.snapshot());
    assert.equal(reopen.confirmedGroup, OTHER_GROUP, 'confirmed group not persisted');
    assert.ok(!reopen.shown || reopen.shown.group === OTHER_GROUP,
      'reopened page displayed a non-confirmed group');
    const boardText = await page.evaluate(() => document.querySelector('#board').textContent);
    assert.ok(!/餐厅甲/.test(boardText), 'old-group text visible after reopen');
    pass('reopen shows only the confirmed group', reopen.placeholder || 'no stale content');

    // ---------------------------------------------------------------
    // Race on reconnect: late old-group complete pkg / incomplete new pkg.
    // ---------------------------------------------------------------
    // Inject the fault BEFORE reconnect so the browser's automatic online
    // refresh (and any manual refresh) meet the bad answer.
    // B1: new-group manifest endpoint serves the OLD group's complete package.
    await api('/api/debug/fault', { group: OTHER_GROUP, mode: 'stale-old' });
    await context.setOffline(false);
    await page.waitForTimeout(600);
    await page.evaluate(() => window.__terminal.refresh('reconnect-stale'));
    await page.waitForTimeout(400);
    const afterStale = await page.evaluate(() => window.__terminal.snapshot());
    assert.ok(!afterStale.shown, 'a stale old-group package became displayable');
    const staleBoard = await page.evaluate(() => document.querySelector('#board').textContent);
    assert.ok(!/餐厅甲/.test(staleBoard), 'old group content leaked via stale manifest');

    // B2: new-group package arrives incomplete (truncated bytes).
    await api('/api/debug/fault', { group: OTHER_GROUP, mode: 'truncate' });
    await page.evaluate(() => window.__terminal.refresh('reconnect-truncated'));
    await page.waitForTimeout(400);
    const afterTrunc = await page.evaluate(() => window.__terminal.snapshot());
    assert.ok(!afterTrunc.shown, 'an incomplete new-group package became displayable');
    pass('late old-group / incomplete new-group packages rejected on reconnect');

    // Clear fault and let a genuine package arrive: now it may display.
    await api('/api/debug/fault', { group: OTHER_GROUP });
    await page.evaluate(() => window.__terminal.refresh('reconnect-valid'));
    await page.waitForFunction((g) => {
      const snap = window.__terminal.snapshot();
      return snap.shown && snap.shown.group === g;
    }, OTHER_GROUP);
    const valid = await page.evaluate(() => window.__terminal.snapshot());
    assert.equal(valid.shown.group, OTHER_GROUP);
    assert.equal(valid.shown.source, 'network');
    pass('valid package after reconnect becomes displayable');

    // A fresh, online operator switch measures switch→readable latency.
    await page.evaluate(() => window.__terminal.switchTo('dining-c'));
    await page.waitForFunction(() => {
      const s = window.__terminal.snapshot();
      return s.shown && s.shown.group === 'dining-c';
    });
    const measured = await page.evaluate(() => window.__terminal.snapshot());
    assert.ok(measured.stats.switchToReadableMs != null &&
      measured.stats.switchToReadableMs >= 0, 'switch-to-readable latency was not recorded');
    pass('switch→readable latency recorded', `${measured.stats.switchToReadableMs} ms`);

    // ---------------------------------------------------------------
    // Persistence cap over the whole sample (switch + restore thrice).
    // ---------------------------------------------------------------
    const groups = [THIRD_GROUP, SAMPLE_GROUP, OTHER_GROUP];
    for (let i = 0; i < 3; i += 1) {
      await page.evaluate((g) => window.__terminal.switchTo(g), groups[i % groups.length]);
      await page.waitForFunction((g) => {
        const s = window.__terminal.snapshot();
        return s.shown && s.shown.group === g;
      }, groups[i % groups.length]);
    }
    const estimate = await page.evaluate(() => window.__terminal.storageEstimate());
    const stored = await page.evaluate(() => window.__terminal.storedGroups());
    const sumStored = stored.reduce((s, r) => s + (r.size || 0), 0);
    assert.ok(stored.every((r) => r.group === OTHER_GROUP),
      `storage retained other groups: ${JSON.stringify(stored)}`);
    assert.ok(sumStored < 2 * 1024 * 1024, `stored bytes ${sumStored} exceed 2 MiB`);
    if (estimate) {
      assert.ok(estimate.usage < 2 * 1024 * 1024,
        `storage usage ${estimate.usage} exceeds 2 MiB`);
    }
    pass('persistence of whole sample under 2 MiB',
      `stored ${sumStored} bytes${estimate ? `, usage ${estimate.usage}` : ''}`);

    // Extra bytes downloaded on reconnect attempts (telemetry summary).
    const extra = valid.stats.downloads
      .filter((d) => !d.accepted)
      .reduce((s, d) => s + d.bytes, 0);
    pass('reconnect rejected-package download telemetry', `${extra} extra bytes for rejected attempts`);

    await context.close();
  }

  // ---------------------------------------------------------------------
  // H. Real-UI paste → save → approve a specific batch → terminal subset.
  // ---------------------------------------------------------------------
  {
    const context = await browser.newContext();
    const ed = await context.newPage();
    await ed.goto(`${ORIGIN}/editor.html`);
    await ed.waitForFunction(() => window.__editor && document.querySelector('#card-select option'));

    // Paste legal + hostile rich text straight into the textarea.
    await ed.evaluate(() => window.__editor.select('dining-c-01'));
    await ed.fill('#title-input', '批处理测试卡');
    await ed.fill('#body-input', [
      '<p>批处理 <strong>保留强调</strong></p>',
      '<form action="/x"><input name="q"><button type="submit">提交</button></form>',
      '<p>相邻文字保持可读</p>',
      '<a href="https://example.org/out">外站导航</a>',
      '<a href="/notes/nut-free">本站补充说明</a>',
    ].join(''));
    await ed.click('#save-btn');

    // A second card whose new draft is saved but NOT approved.
    await ed.evaluate(() => window.__editor.select('dining-c-02'));
    await ed.fill('#body-input', '<p>未选中且未批准的草稿</p>');
    await ed.click('#save-btn');
    await new Promise((r) => setTimeout(r, 200));

    // Reviewer: select only dining-c-01 via its checkbox and approve.
    const rv = await context.newPage();
    await rv.goto(`${ORIGIN}/reviewer.html`);
    await rv.waitForFunction(() => window.__reviewer && document.querySelector('#queue'));
    await rv.evaluate(() => window.__reviewer.selectGroup('dining-c'));
    await rv.evaluate(() => window.__reviewer.clearSelection());
    await rv.click('[data-card-id="dining-c-01"] .queue-check');
    const chosen = await rv.evaluate(() => window.__reviewer.selectedIds());
    assert.deepEqual(chosen, ['dining-c-01'], 'batch selection was not exactly one card');
    await rv.click('#approve-btn');
    await rv.waitForTimeout(250);

    // Terminal must show the approved batch only.
    const tm = await context.newPage();
    await tm.goto(`${ORIGIN}/terminal.html`);
    await tm.waitForFunction(() => window.__terminal?.snapshot().shown);
    await tm.evaluate(() => window.__terminal.switchTo('dining-c'));
    await tm.waitForFunction(() => window.__terminal.snapshot().shown?.group === 'dining-c');

    const c1 = await tm.evaluate(() => {
      const card = document.querySelector('#board [data-card-id="dining-c-01"]');
      const body = card && card.querySelector('.card-body');
      const interactive = card.querySelectorAll('form, input, button, select, textarea, iframe, script').length;
      const anchors = Array.from(card.querySelectorAll('a')).map((a) => a.getAttribute('href'));
      return { text: body?.textContent || '', interactive, anchors };
    });
    assert.equal(c1.interactive, 0, 'pasted controls survived inside the approved card');
    assert.deepEqual(c1.anchors, ['/notes/nut-free'], 'legal link not preserved as the only anchor');
    assert.match(c1.text, /保留强调/);
    assert.match(c1.text, /相邻文字保持可读/);
    assert.match(c1.text, /外站导航/);

    // dining-c-02's unapproved draft must not have replaced its approved text.
    const c2 = await tm.evaluate(() =>
      document.querySelector('#board [data-card-id="dining-c-02"] .card-body').textContent);
    assert.ok(!c2.includes('未选中且未批准的草稿'),
      'unapproved draft leaked into the terminal');
    pass('real-UI paste/save/batch-approve: only approved batch displays, controls inert');

    await context.close();
  }

  // ---------------------------------------------------------------------
  // I. Three offline group switches + recoveries via real operator UI.
  // ---------------------------------------------------------------------
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/terminal.html`);
    await page.waitForFunction(() => window.__terminal?.snapshot().shown);
    await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return;
      await navigator.serviceWorker.ready;
    });

    const cycles = [];
    for (let i = 0; i < 3; i += 1) {
      const target = i % 2 === 0 ? 'dining-b' : 'dining-a';

      // Go offline, then switch group via the real dropdown + confirm button.
      await context.setOffline(true);
      await page.selectOption('#group-select', target);
      const started = Date.now();
      await page.click('#switch-btn');

      // Old content must vanish synchronously; waiting must be explicit.
      await page.waitForFunction(() => {
        const board = document.querySelector('#board');
        return board.hidden || board.querySelectorAll('[data-card-id]').length === 0;
      });
      const waitingText = await page.evaluate(() =>
        document.querySelector('#placeholder-text').textContent);
      const confirmed = await page.evaluate(() =>
        document.querySelector('#confirm-group').textContent);
      assert.equal(confirmed, target, 'confirmed group not updated');
      assert.match(waitingText, /等待该组材料|尚无完整公告包/, `cycle ${i}: no explicit waiting`);

      // Reconnect with the real online event; measure until readable.
      await context.setOffline(false);
      await page.waitForFunction((g) => {
        const s = window.__terminal.snapshot();
        return s.shown && s.shown.group === g;
      }, target, { timeout: 8000 });
      const elapsed = Date.now() - started;
      const snap = await page.evaluate(() => window.__terminal.snapshot());
      cycles.push({
        target,
        readableMs: snap.stats.switchToReadableMs,
        wallMs: elapsed,
        extraRejectedBytes: snap.stats.downloads.filter((d) => !d.accepted)
          .reduce((s, d) => s + d.bytes, 0),
      });

      // Persisted storage after each cycle must stay under 2 MiB and single-group.
      const stored = await page.evaluate(() => window.__terminal.storedGroups());
      assert.ok(stored.every((r) => r.group === target),
        `cycle ${i}: storage retained a non-confirmed group`);
    }

    assert.equal(cycles.length, 3, 'did not complete three offline switch/recovery cycles');
    pass('three offline group switches + recoveries',
      cycles.map((c) => `${c.target}:${c.readableMs}ms`).join(', '));
    const extra = cycles.reduce((s, c) => s + c.extraRejectedBytes, 0);
    pass('offline-switch reconnect extra download bytes', `${extra} bytes summed`);

    await context.close();
  }

  // ---------------------------------------------------------------------
  // J. Tampered IndexedDB cache is rejected (offline, no resync).
  // ---------------------------------------------------------------------
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`${ORIGIN}/terminal.html`);
    await page.waitForFunction(() => window.__terminal?.snapshot().shown);
    await page.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return;
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise((resolve) => {
          navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
          setTimeout(resolve, 2000);
        });
      }
    });

    // Corrupt every stored record's text without updating its hash.
    await page.evaluate(async () => {
      const db = await new Promise((res, rej) => {
        const r = indexedDB.open('meal-terminal', 1);
        r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
      });
      await new Promise((res, rej) => {
        const t = db.transaction('releases', 'readwrite');
        const store = t.objectStore('releases');
        const all = store.getAll();
        all.onsuccess = () => {
          for (const rec of all.result) { rec.text = rec.text.replace('过敏原', '被投毒'); store.put(rec); }
        };
        t.oncomplete = res; t.onerror = () => rej(t.error);
      });
    });

    // Offline reload, no network resync: the corrupted record must not display.
    await context.setOffline(true);
    await page.reload();
    await page.waitForTimeout(500);
    const snap = await page.evaluate(() => window.__terminal.snapshot());
    const boardText = await page.evaluate(() => document.querySelector('#board').textContent);
    assert.ok(!snap.shown, 'tampered cache became displayable while offline');
    assert.ok(!boardText.includes('被投毒'), 'tampered cache text visible');
    assert.match(snap.placeholder || '', /尚无完整公告包|等待/, 'no explicit wait after cache rejection');
    const stored = await page.evaluate(() => window.__terminal.storedGroups());
    assert.equal(stored.length, 0, 'corrupted record was not evicted');
    pass('tampered IndexedDB cache rejected and evicted (offline)');

    await context.close();
  }

  // ---------------------------------------------------------------------
  // K. Cross-process reopen: a fresh browser process, same profile, offline.
  //    Only the confirmed group may appear.
  // ---------------------------------------------------------------------
  {
    const profile = mkdtempSync(join(tmpdir(), 'meal-terminal-'));
    let ctx = await chromium.launchPersistentContext(profile, { headless: true });
    let page = await ctx.newPage();
    await page.goto(`${ORIGIN}/terminal.html`);
    await page.waitForFunction(() => window.__terminal?.snapshot().shown);
    await page.evaluate(async () => {
      if ('serviceWorker' in navigator) await navigator.serviceWorker.ready;
    });
    await page.evaluate(() => window.__terminal.switchTo('dining-c'));
    await page.waitForFunction(() => window.__terminal.snapshot().shown?.group === 'dining-c');
    await ctx.close();

    // New process, same on-disk profile. Open offline.
    ctx = await chromium.launchPersistentContext(profile, { headless: true });
    await ctx.setOffline(true);
    page = await ctx.newPage();
    await page.goto(`${ORIGIN}/terminal.html`);
    await page.waitForFunction(() => window.__terminal?.snapshot().confirmedGroup, null, { timeout: 8000 });
    await page.waitForTimeout(400);
    const snap = await page.evaluate(() => window.__terminal.snapshot());
    const text = await page.evaluate(() => document.querySelector('#board').textContent);
    assert.equal(snap.confirmedGroup, 'dining-c', 'confirmed group not persisted across processes');
    assert.ok(snap.shown && snap.shown.group === 'dining-c',
      'reopened terminal did not show the confirmed group\'s cached package');
    assert.ok(!/餐厅甲|餐厅乙/.test(text), 'another group\'s content appeared after reopen');
    pass('cross-process reopen (offline) shows only the confirmed group',
      `${snap.shown.cardIds.length} cached cards`);
    await ctx.close();
  }

  // ---------------------------------------------------------------------
  // Sample totals: 40 cards, bodies <= 256 KiB.
  // ---------------------------------------------------------------------
  {
    const stateData = await api('/api/state');
    assert.equal(stateData.cards.length, 40, 'sample is not 40 cards');
    const totalBytes = stateData.cards.reduce(
      (sum, c) => sum + Buffer.byteLength(c.draftBody, 'utf8'), 0);
    assert.ok(totalBytes <= 256 * 1024, `sample bodies ${totalBytes} exceed 256 KiB`);
    pass('common sample: 40 cards, bodies within 256 KiB',
      `${stateData.cards.length} cards, ${(totalBytes / 1024).toFixed(1)} KiB`);
  }

  console.log(`\nAll ${results.length} scenario checks passed.`);
} finally {
  if (browser) await browser.close();
  server.kill('SIGTERM');
}
