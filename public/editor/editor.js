// Editor surface: pick a card, edit its draft, and preview the exact
// sanitized rendering the terminal will use. Saving only touches the draft;
// it never changes an already-approved snapshot.
import { renderCard } from '../shared/render.js';

const els = {
  cardSelect: document.getElementById('card-select'),
  title: document.getElementById('title-input'),
  body: document.getElementById('body-input'),
  save: document.getElementById('save-btn'),
  status: document.getElementById('editor-status'),
  preview: document.getElementById('preview'),
  badge: document.getElementById('preview-badge'),
};

let cards = [];
let current = null;

function setStatus(text, kind = '') {
  els.status.textContent = text;
  els.status.dataset.kind = kind;
}

function renderPreview() {
  const card = { id: current?.id, title: els.title.value, body: els.body.value };
  els.preview.replaceChildren(renderCard(card, { className: 'announcement-card preview-card' }));
  els.badge.textContent = '草稿（净化后预览）';
}

async function load() {
  setStatus('加载中…');
  const res = await fetch('/api/state', { cache: 'no-store' });
  const data = await res.json();
  cards = data.cards;
  els.cardSelect.replaceChildren();
  for (const card of cards) {
    const opt = document.createElement('option');
    opt.value = card.id;
    opt.textContent = `${card.group} · ${card.title || card.id}`;
    els.cardSelect.appendChild(opt);
  }
  select(cards[0]?.id);
  setStatus('已加载草稿', 'ok');
}

function select(id) {
  current = cards.find((c) => c.id === id) || null;
  if (!current) return;
  els.cardSelect.value = current.id;
  els.title.value = current.title;
  els.body.value = current.draftBody;
  renderPreview();
}

els.cardSelect.addEventListener('change', () => select(els.cardSelect.value));
els.title.addEventListener('input', renderPreview);
els.body.addEventListener('input', renderPreview);

els.save.addEventListener('click', async () => {
  if (!current) return;
  els.save.disabled = true;
  setStatus('保存中…');
  try {
    const res = await fetch('/api/draft', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cardId: current.id, title: els.title.value, body: els.body.value }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    // Keep local copy in sync so switching away/back preserves edits.
    current.title = els.title.value;
    current.draftBody = els.body.value;
    setStatus(`已保存草稿 · ${new Date().toLocaleTimeString()}`, 'ok');
  } catch (err) {
    setStatus(`保存失败：${err.message}`, 'error');
  } finally {
    els.save.disabled = false;
  }
});

load().catch((err) => setStatus(`加载失败：${err.message}`, 'error'));

// Automation/debug surface.
window.__editor = {
  select,
  setDraft(title, body) {
    els.title.value = title;
    els.body.value = body;
    renderPreview();
  },
  async save() { els.save.click(); await new Promise((r) => setTimeout(r, 60)); },
  current() { return current && { id: current.id, title: current.title, draftBody: current.draftBody }; },
  previewCard() { return els.preview.querySelector('.announcement-card'); },
};
