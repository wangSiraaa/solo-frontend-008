// Local demo server for the community meal station terminal announcement flow.
// No external dependencies. Run with: node server/server.mjs
//
// Data model
//   groups   : physical meal-station groups ("dining-a" …)
//   cards    : announcement cards, each with a mutable draft and an IMMUTABLE
//              approved snapshot. Approving freezes the current draft; later
//              draft edits never touch the approved snapshot.
//   releases : immutable, content-addressed packages of a group's approved
//              cards. The terminal only ever displays a verified release that
//              belongs to its confirmed group.
//   notes    : same-site supplemental note pages targeted by legal links.

import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC = join(ROOT, 'public');
const PORT = Number(process.env.PORT || 4173);

const GROUPS = [
  { id: 'dining-a', name: '餐厅甲 · 早餐站' },
  { id: 'dining-b', name: '餐厅乙 · 午餐站' },
  { id: 'dining-c', name: '餐厅丙 · 晚餐站' },
];

const NOTES = {
  allergen: {
    title: '过敏原补充说明',
    body: '<p>本站每份餐点均标注主要过敏原。若您对<strong>花生、坚果、乳制品或麸质</strong>过敏，请在取餐前告知值班员。</p><ul><li>花生：独立操作台处理</li><li>乳制品：部分汤品含奶油</li><li>麸质：主食区提供无麸质选项</li></ul>',
  },
  'nut-free': {
    title: '无坚果窗口说明',
    body: '<p>无坚果窗口位于取餐线东侧，使用独立器具。请向值班员确认当日菜单。</p>',
  },
  dairy: {
    title: '乳制品提示',
    body: '<p>今日汤品含乳制品。需要替代餐点时，请到<em>补充说明台</em>咨询。</p>',
  },
  gluten: {
    title: '麸质与主食',
    body: '<p>主食区每日提供至少一种无麸质选项，标识为绿色标签。</p>',
  },
  'late-menu': {
    title: '晚间菜单调整',
    body: '<p>晚餐站菜单如临时调整，将在本页更新。<br>请以终端显示的最新公告为准。</p>',
  },
};

// --- sample data ------------------------------------------------------------
function fill(text, times) {
  return Array.from({ length: times }, (_, i) => `${text}·${i + 1}`).join(' ');
}

// Build a deterministic, allowed rich-text body (~6 KiB before hostile bits).
function richBody(index, groupName, noteSlug) {
  const menu = [
    '热小米粥与蒸南瓜', '杂粮饭配时令青菜', '番茄鸡蛋汤面', '烤鸡胸与藜麦沙拉',
    '红豆薏米粥', '清蒸鱼配西兰花', '素炒三丝', '牛肉萝卜炖汤', '无麸质玉米饼',
  ][index % 9];
  return [
    `<p><strong>今日供应：</strong>${menu}。${fill('本餐由社区志愿者当日现做，取餐请排队并保持通道畅通', 3)}</p>`,
    `<p>供应时段 ${index % 2 ? '11:30–13:30' : '07:00–09:00'}，${fill('数量有限，先到先取，行动不便者可联系值班员协助', 3)}</p>`,
    '<ul>',
    `<li>主食：${fill('杂粮饭、蒸南瓜、玉米', 2)}</li>`,
    `<li>菜品：${fill('时令蔬菜、豆制品、当日汤品', 2)}</li>`,
    `<li>过敏原：详见<a href="/notes/${noteSlug}">过敏原补充说明</a>，${fill('如有疑问请咨询现场值班员', 2)}</li>`,
    '</ul>',
    `<p>${fill('如需特殊餐食或替代选项，请提前告知值班员，我们会尽力安排', 4)}</p>`,
    `<p><em>说明：</em>${fill('本公告由编排员发布并经值班员批准，仅在本站当前分组内展示', 3)}</p>`,
    // Hostile structures that real editors may paste alongside ordinary text.
    '<p>相邻文字保留：</p>',
    '<form action="/submit"><input name="q" /><button type="submit">提交</button></form>',
    '<p>外站链接示例：<a href="https://example.org/outside">外站导航</a>，<a href="javascript:alert(1)">脚本链接</a>。</p>',
    '<img src="x" onerror="alert(1)">',
    '<script>window.__pwned = true</script>',
    `<p>本站补充说明入口：<a href="/notes/${noteSlug}">查看说明</a></p>`,
    `<p>${fill('餐站公告正文内容用于演示分组审批与离线交接', 6)}</p>`,
  ].join('');
}

function seed() {
  const cards = [];
  let n = 0;
  const per = [14, 13, 13]; // 40 cards total
  GROUPS.forEach((group, gi) => {
    const noteSlugs = Object.keys(NOTES);
    for (let k = 0; k < per[gi]; k += 1) {
      n += 1;
      const title = `${group.name.split(' · ')[0]}公告 ${k + 1}`;
      const noteSlug = noteSlugs[(gi + k) % noteSlugs.length];
      const body = richBody(n, group.name, noteSlug);
      cards.push({
        id: `${group.id}-${String(k + 1).padStart(2, '0')}`,
        group: group.id,
        order: k,
        draft: { title, body },
        approved: null,
      });
    }
  });
  return cards;
}

const state = {
  groups: GROUPS,
  cards: seed(),
  notes: NOTES,
  releases: new Map(), // group -> Map(hash -> {manifest, text})
  current: new Map(),  // group -> hash of latest release
  faults: new Map(),   // group -> 'truncate' | 'stale-old'
};

const totalBodyBytes = state.cards.reduce(
  (sum, c) => sum + Buffer.byteLength(c.draft.body, 'utf8'), 0);
if (totalBodyBytes > 256 * 1024) {
  throw new Error(`sample bodies exceed 256 KiB: ${totalBodyBytes} bytes`);
}
console.log(`[seed] ${state.cards.length} cards, body bytes=${totalBodyBytes} (${(totalBodyBytes / 1024).toFixed(1)} KiB)`);

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function approvedCardsFor(groupId) {
  return state.cards
    .filter((c) => c.group === groupId && c.approved)
    .sort((a, b) => a.order - b.order)
    .map((c) => ({ id: c.id, title: c.approved.title, body: c.approved.body }));
}

// Publish a new immutable release for a group from its current approved cards.
// Approving a batch first freezes the selected drafts into approved snapshots.
function publish(groupId, batchCardIds) {
  const batch = new Set(batchCardIds);
  const now = new Date().toISOString();
  for (const card of state.cards) {
    if (card.group !== groupId || !batch.has(card.id)) continue;
    card.approved = {
      title: card.draft.title,
      body: card.draft.body,
      approvedAt: now,
    };
  }

  const cards = approvedCardsFor(groupId);
  if (!cards.length) {
    state.current.delete(groupId);
    return null;
  }

  const previousHash = state.current.get(groupId);
  const previous = previousHash ? state.releases.get(groupId).get(previousHash) : null;
  const version = (previous ? previous.manifest.version : 0) + 1;

  // Canonical package text: deterministic key order, no whitespace.
  const pkg = { group: groupId, version, publishedAt: now, cards };
  const text = JSON.stringify(pkg);
  const hash = sha256(text);
  if (!state.releases.has(groupId)) state.releases.set(groupId, new Map());
  const manifest = {
    group: groupId, version, hash, count: cards.length,
    bytes: Buffer.byteLength(text, 'utf8'),
  };
  state.releases.get(groupId).set(hash, { manifest, text });
  state.current.set(groupId, hash);
  return manifest;
}

// Seed: approve every card in every group so the demo has material immediately.
for (const group of GROUPS) {
  publish(group.id, state.cards.filter((c) => c.group === group.id).map((c) => c.id));
}

// --- helpers ----------------------------------------------------------------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) { reject(new Error('payload too large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

async function serveStatic(res, urlPath) {
  let rel = urlPath === '/' || urlPath === '' ? '/index.html' : urlPath;
  if (rel.includes('\0')) { res.writeHead(400); res.end('bad path'); return; }
  const safe = normalize(rel).replace(/^(\/|\.\.)+/, '');
  if (safe.split(sep).includes('..')) { res.writeHead(400); res.end('bad path'); return; }
  const file = join(PUBLIC, safe);
  try {
    const data = await readFile(file);
    res.writeHead(200, {
      'content-type': MIME[extname(file)] || 'application/octet-stream',
      'content-length': data.length,
      'cache-control': 'no-cache',
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
}

function findGroup(id) {
  return state.groups.find((g) => g.id === id) || null;
}

// --- request handling -------------------------------------------------------
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    const path = url.pathname;

    // --- read APIs ---
    if (req.method === 'GET' && path === '/api/groups') {
      return sendJson(res, 200, { groups: state.groups });
    }

    if (req.method === 'GET' && path === '/api/state') {
      const group = url.searchParams.get('group');
      const cards = state.cards
        .filter((c) => !group || c.group === group)
        .map((c) => ({
          id: c.id, group: c.group, order: c.order,
          title: c.draft.title, draftBody: c.draft.body,
          approved: c.approved ? { title: c.approved.title, body: c.approved.body, approvedAt: c.approved.approvedAt } : null,
        }));
      const releases = {};
      for (const g of state.groups) {
        const hash = state.current.get(g.id);
        releases[g.id] = hash ? state.releases.get(g.id).get(hash).manifest : null;
      }
      return sendJson(res, 200, { groups: state.groups, cards, releases });
    }

    // Manifest describing the latest release for a group.
    const manifestMatch = path.match(/^\/api\/groups\/([a-z0-9-]+)\/release$/);
    if (req.method === 'GET' && manifestMatch) {
      const groupId = manifestMatch[1];
      if (!findGroup(groupId)) return sendJson(res, 404, { error: 'unknown group' });

      if (state.faults.get(groupId) === 'stale-old') {
        // Simulate a late answer that actually belongs to a different group.
        const other = state.groups.find((g) => g.id !== groupId);
        const hash = state.current.get(other.id);
        if (hash) {
          const m = state.releases.get(other.id).get(hash).manifest;
          return sendJson(res, 200, { release: m }); // wrong group field on purpose
        }
      }

      const hash = state.current.get(groupId);
      if (!hash) return sendJson(res, 200, { release: null });
      return sendJson(res, 200, { release: state.releases.get(groupId).get(hash).manifest });
    }

    // Full immutable package, content-addressed. The terminal must hash the
    // exact bytes and compare with the claimed hash + expected group.
    const pkgMatch = path.match(/^\/api\/releases\/([a-z0-9-]+)\/([0-9a-f]{64})$/);
    if (req.method === 'GET' && pkgMatch) {
      const [, groupId, hash] = pkgMatch;
      const bucket = state.releases.get(groupId);
      const release = bucket && bucket.get(hash);
      if (!release) return sendJson(res, 404, { error: 'unknown release' });
      let text = release.text;
      if (state.faults.get(groupId) === 'truncate') {
        // Simulate an incomplete transfer: fewer bytes, claimed hash unchanged.
        text = text.slice(0, Math.floor(text.length / 2));
      }
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(text, 'utf8'),
        'cache-control': 'no-store',
        'x-release-group': groupId,
        'x-release-hash': hash,
      });
      return res.end(text);
    }

    // --- write APIs ---
    if (req.method === 'POST' && path === '/api/draft') {
      const body = await readBody(req);
      const card = state.cards.find((c) => c.id === body.cardId);
      if (!card) return sendJson(res, 404, { error: 'unknown card' });
      if (typeof body.title === 'string') card.draft.title = body.title;
      if (typeof body.body === 'string') card.draft.body = body.body;
      // Draft edits only touch drafts; approved snapshots stay frozen.
      return sendJson(res, 200, { ok: true, cardId: card.id });
    }

    if (req.method === 'POST' && path === '/api/approve') {
      const body = await readBody(req);
      const groupId = body.group;
      if (!findGroup(groupId)) return sendJson(res, 400, { error: 'unknown group' });
      const ids = Array.isArray(body.cardIds) ? body.cardIds : [];
      const manifest = publish(groupId, ids);
      if (!manifest) return sendJson(res, 200, { release: null, approved: 0 });
      return sendJson(res, 200, { release: manifest });
    }

    // --- demo-only fault injection (used by the scenario tests) ---
    if (req.method === 'POST' && path === '/api/debug/fault') {
      const body = await readBody(req);
      if (body.mode == null) state.faults.delete(body.group);
      else state.faults.set(body.group, body.mode);
      return sendJson(res, 200, { ok: true });
    }

    // --- note pages (same-site supplemental notes) ---
    const noteMatch = path.match(/^\/notes\/([a-z0-9-]+)$/);
    if (req.method === 'GET' && noteMatch) {
      const slug = noteMatch[1];
      const note = state.notes[slug];
      if (!note) {
        res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
        return res.end('<!doctype html><title>未找到</title><p>未找到该说明。</p>');
      }
      const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(note.title)}</title><link rel="stylesheet" href="/styles.css"></head>
<body class="note-page"><main class="note-shell">
<a class="back-link" href="/terminal.html">← 返回终端</a>
<h1 id="note-title">${escapeHtml(note.title)}</h1>
<div id="note-body" class="rich-text" data-note-slug="${slug}"></div>
<script type="module" src="/shared/note.js"></script>
</main></body></html>`;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', 'content-length': Buffer.byteLength(html) });
      return res.end(html);
    }
    // Raw note content for the note page renderer.
    if (req.method === 'GET' && path.startsWith('/api/note/')) {
      const slug = path.slice('/api/note/'.length);
      const note = state.notes[slug];
      if (!note) return sendJson(res, 404, { error: 'unknown note' });
      return sendJson(res, 200, note);
    }

    if (req.method === 'GET') return serveStatic(res, path);
    sendJson(res, 405, { error: 'method not allowed' });
  } catch (err) {
    console.error('[server]', err);
    if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
  }
});

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

server.listen(PORT, () => {
  console.log(`Meal station demo listening on http://localhost:${PORT}`);
});
