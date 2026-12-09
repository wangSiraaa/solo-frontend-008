// Reviewer surface: choose a specific batch of cards and approve them.
// Approval freezes each selected card's current draft into an immutable
// approved snapshot and publishes a new content-addressed release for the
// group. Drafts edited later never alter the approved text.
import { renderCard, cleanTitle } from '../shared/render.js';

const els = {
  groupFilter: document.getElementById('group-filter'),
  queue: document.getElementById('queue'),
  selectAll: document.getElementById('select-all'),
  approve: document.getElementById('approve-btn'),
  status: document.getElementById('reviewer-status'),
  preview: document.getElementById('preview'),
  badge: document.getElementById('preview-badge'),
};

let groups = [];
let cards = [];
let filterGroup = null;
const selected = new Set();
let previewId = null;

function setStatus(text, kind = '') {
  els.status.textContent = text;
  els.status.dataset.kind = kind;
}

function cardsForGroup(groupId) {
  return cards.filter((c) => c.group === groupId);
}

function renderQueue() {
  els.queue.replaceChildren();
  const list = cardsForGroup(filterGroup);
  if (!list.length) {
    const li = document.createElement('li');
    li.className = 'queue-empty';
    li.textContent = '该分组暂无公告卡。';
    els.queue.appendChild(li);
    updateToolbar();
    return;
  }
  for (const card of list) {
    const li = document.createElement('li');
    li.className = 'queue-item';
    li.dataset.cardId = card.id;

    const check = document.createElement('input');
    check.type = 'checkbox';
    check.className = 'queue-check';
    check.checked = selected.has(card.id);
    check.setAttribute('aria-label', `选择 ${card.title || card.id}`);
    check.addEventListener('change', () => {
      if (check.checked) selected.add(card.id); else selected.delete(card.id);
      li.classList.toggle('selected', check.checked);
      updateToolbar();
    });

    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'queue-main';
    main.addEventListener('click', () => { previewId = card.id; renderPreview(); });

    const title = document.createElement('span');
    title.className = 'queue-title';
    title.textContent = cleanTitle(card.title) || card.id;
    const meta = document.createElement('span');
    meta.className = 'queue-meta';
    meta.textContent = card.approved
      ? `已批准 · ${new Date(card.approved.approvedAt).toLocaleTimeString()}`
      : '草稿未批准';

    main.append(title, meta);
    li.append(check, main);
    if (card.approved) li.classList.add('approved');
    els.queue.appendChild(li);
  }
  updateToolbar();
}

function updateToolbar() {
  const list = cardsForGroup(filterGroup);
  const allChecked = list.length > 0 && list.every((c) => selected.has(c.id));
  els.selectAll.checked = allChecked;
  els.selectAll.indeterminate = !allChecked && list.some((c) => selected.has(c.id));
  els.approve.disabled = selected.size === 0;
  els.badge.textContent = `${selected.size} 张已选`;
}

function renderPreview() {
  const card = cards.find((c) => c.id === previewId);
  if (!card) {
    els.preview.replaceChildren();
    els.preview.textContent = '选择左侧公告查看净化后的审批预览。';
    return;
  }
  els.preview.replaceChildren(renderCard(
    { id: card.id, title: card.title, body: card.draftBody },
    { className: 'announcement-card preview-card' }));
  els.badge.textContent = `预览 · ${selected.size} 张已选`;
}

async function load() {
  const res = await fetch('/api/state', { cache: 'no-store' });
  const data = await res.json();
  groups = data.groups;
  cards = data.cards;

  els.groupFilter.replaceChildren();
  for (const g of groups) {
    const opt = document.createElement('option');
    opt.value = g.id;
    opt.textContent = g.name;
    els.groupFilter.appendChild(opt);
  }
  filterGroup = groups[0]?.id || null;
  els.groupFilter.value = filterGroup;
  renderQueue();
  renderPreview();
}

els.groupFilter.addEventListener('change', () => {
  filterGroup = els.groupFilter.value;
  // Selections are per-group; starting a new group starts a fresh batch.
  selected.clear();
  renderQueue();
  renderPreview();
});

els.selectAll.addEventListener('change', () => {
  const list = cardsForGroup(filterGroup);
  if (els.selectAll.checked) for (const c of list) selected.add(c.id);
  else selected.clear();
  renderQueue();
  renderPreview();
});

els.approve.addEventListener('click', async () => {
  if (!selected.size) return;
  els.approve.disabled = true;
  setStatus('正在批准…');
  try {
    const res = await fetch('/api/approve', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ group: filterGroup, cardIds: Array.from(selected) }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (data.release) {
      setStatus(`已批准 ${selected.size} 张，发布版本 v${data.release.version}（${data.release.count} 张 · ${(data.release.bytes / 1024).toFixed(1)} KiB）`, 'ok');
    } else {
      setStatus('已批准，但该组暂无可用公告。', 'ok');
    }
    // Reload approval states from server truth.
    const state = await (await fetch('/api/state', { cache: 'no-store' })).json();
    cards = state.cards;
    renderQueue();
    renderPreview();
  } catch (err) {
    setStatus(`批准失败：${err.message}`, 'error');
  } finally {
    els.approve.disabled = selected.size === 0;
  }
});

load().catch((err) => setStatus(`加载失败：${err.message}`, 'error'));

window.__reviewer = {
  selectGroup(id) {
    els.groupFilter.value = id;
    els.groupFilter.dispatchEvent(new Event('change'));
  },
  selectCard(id) {
    const check = els.queue.querySelector(`[data-card-id="${id}"] .queue-check`);
    if (check && !check.checked) { check.checked = true; check.dispatchEvent(new Event('change')); }
  },
  clearSelection() {
    els.selectAll.checked = false;
    els.selectAll.dispatchEvent(new Event('change'));
  },
  async approve() {
    els.approve.click();
    await new Promise((r) => setTimeout(r, 120));
  },
  selectedIds() { return Array.from(selected); },
  previewCard() { return els.preview.querySelector('.announcement-card'); },
  async reload() { await load(); },
};
