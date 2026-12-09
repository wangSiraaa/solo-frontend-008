// Terminal runtime: the only surface that displays announcements.
//
// Invariants enforced here:
//  1. The board renders ONLY cards from a release whose `group` equals the
//     confirmed group AND whose bytes hash to the claimed manifest hash.
//  2. A group switch bumps an epoch synchronously, clears the board, and
//     persists the new confirmed group. Any in-flight fetch captured under an
//     older epoch (or for another group) is discarded, so a late old-group
//     package or an incomplete new-group package can never become displayable.
//  3. Offline reads come from IndexedDB and are re-verified on read.
//  4. Storage keeps verified releases only, latest per group, under a 2 MiB cap.
import {
  getMeta, setMeta, getLatestForGroup, putRelease, listReleases,
  deleteRelease, pruneOtherGroups,
} from '../shared/db.js';
import { renderCards } from '../shared/render.js';

const DEFAULT_GROUP = 'dining-a';
const STORE_CAP_BYTES = 2 * 1024 * 1024;

const els = {
  board: document.getElementById('board'),
  placeholder: document.getElementById('placeholder'),
  placeholderText: document.getElementById('placeholder-text'),
  groupSelect: document.getElementById('group-select'),
  switchBtn: document.getElementById('switch-btn'),
  refreshBtn: document.getElementById('refresh-btn'),
  confirmGroup: document.getElementById('confirm-group'),
  connectivity: document.getElementById('connectivity'),
  status: document.getElementById('status'),
  source: document.getElementById('source'),
};

const state = {
  epoch: 0,
  confirmedGroup: null,
  shown: null,        // { group, hash, version, cards, source }
  status: 'boot',
  switchStart: null,  // performance.now() at operator confirmation
  stats: {
    switchToReadableMs: null,
    downloads: [],              // { at, group, bytes, accepted }
    acceptedBytes: 0,
  },
};

// --- hashing ----------------------------------------------------------------
async function sha256Hex(bytesOrText) {
  const bytes = typeof bytesOrText === 'string'
    ? new TextEncoder().encode(bytesOrText)
    : new Uint8Array(bytesOrText);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

// --- rendering --------------------------------------------------------------
function clearBoard() {
  els.board.replaceChildren();
  els.board.hidden = true;
  els.placeholder.hidden = false;
}

function showPlaceholder(text, kind = 'waiting') {
  els.board.replaceChildren();
  els.board.hidden = true;
  els.placeholder.hidden = false;
  els.placeholder.dataset.kind = kind;
  els.placeholderText.textContent = text;
}

function showRelease(release, source) {
  if (!release || release.group !== state.confirmedGroup) {
    // Never display a release for another group.
    showPlaceholder(`已确认分组 ${state.confirmedGroup}，等待该组可用公告…`);
    return;
  }
  renderCards(els.board, release.cards);
  els.board.hidden = false;
  els.placeholder.hidden = true;
  state.shown = { ...release, source };

  if (state.switchStart != null && state.stats.switchToReadableMs == null) {
    state.stats.switchToReadableMs = Math.round(performance.now() - state.switchStart);
    state.switchStart = null;
  }
  els.source.textContent = `来源：${source === 'network' ? '在线下载' : '本地缓存'} · 版本 v${release.version}`;
  els.source.dataset.source = source;
}

function setStatus(status, detail) {
  state.status = status;
  const labels = {
    boot: '启动中', online: '在线', offline: '离线', waiting: '等待材料',
    refreshing: '同步中', error: '同步失败',
  };
  els.status.textContent = labels[status] || status;
  els.status.dataset.state = status;
  els.connectivity.textContent = navigator.onLine ? '网络已连接' : '网络已断开';
  els.connectivity.dataset.online = String(navigator.onLine);
  els.confirmGroup.textContent = state.confirmedGroup || '—';
  if (detail) els.status.title = detail; else els.status.removeAttribute('title');
}

// --- verification -----------------------------------------------------------
function validCardShape(card) {
  return card && typeof card.id === 'string' && typeof card.title === 'string' &&
    typeof card.body === 'string';
}

async function verifiedFromRecord(record) {
  if (!record || !record.text || !record.hash) return null;
  const recomputed = await sha256Hex(record.text);
  if (recomputed !== record.hash) return null;       // tampered/corrupted cache
  let pkg;
  try { pkg = JSON.parse(record.text); } catch { return null; }
  if (pkg.group !== record.group || pkg.version !== record.version) return null;
  if (!Array.isArray(pkg.cards) || !pkg.cards.every(validCardShape)) return null;
  return {
    group: pkg.group, version: pkg.version, hash: record.hash,
    publishedAt: pkg.publishedAt, cards: pkg.cards,
  };
}

async function verifiedFromBytes(bytes, manifest, expectedGroup) {
  // Hash the exact delivered bytes. The server hashes the same UTF-8 bytes,
  // so any truncation or substitution changes the digest.
  const raw = new Uint8Array(bytes);
  const recomputed = await sha256Hex(raw);
  if (recomputed !== manifest.hash) return null;     // incomplete/incorrect bytes
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(raw); }
  catch { return null; }
  let pkg;
  try { pkg = JSON.parse(text); } catch { return null; }
  if (pkg.group !== expectedGroup || manifest.group !== expectedGroup) return null;
  if (pkg.version !== manifest.version) return null;
  if (!Array.isArray(pkg.cards) || pkg.cards.length !== manifest.count) return null;
  if (!pkg.cards.every(validCardShape)) return null;
  return { text, release: {
    group: pkg.group, version: pkg.version, hash: recomputed,
    publishedAt: pkg.publishedAt, cards: pkg.cards,
  } };
}

// --- storage hygiene --------------------------------------------------------
async function enforceStoreCap() {
  const records = await listReleases();
  // Keep only the newest version per group.
  const newest = new Map();
  for (const rec of records) {
    const best = newest.get(rec.group);
    if (!best || rec.version > best.version) newest.set(rec.group, rec);
  }
  for (const rec of records) {
    if (newest.get(rec.group)?.id !== rec.id) await deleteRelease(rec.id);
  }

  // Global byte cap: evict least-recently used groups (never the confirmed one).
  let candidates = Array.from(newest.values());
  let total = candidates.reduce((s, r) => s + (r.size || 0), 0);
  if (total > STORE_CAP_BYTES) {
    const evictable = candidates
      .filter((r) => r.group !== state.confirmedGroup)
      .sort((a, b) => (a.fetchedAt || 0) - (b.fetchedAt || 0));
    for (const rec of evictable) {
      if (total <= STORE_CAP_BYTES) break;
      await deleteRelease(rec.id);
      total -= rec.size || 0;
    }
  }
}

// --- boot / refresh ---------------------------------------------------------
async function loadGroupSelection() {
  const stored = await getMeta('confirmedGroup');
  let group = stored;
  if (!group) {
    const res = await fetch('/api/groups').catch(() => null);
    const list = res && res.ok ? (await res.json()).groups : [];
    group = list[0]?.id || DEFAULT_GROUP;
    await setMeta('confirmedGroup', group);
  }
  return group;
}

function populateGroupSelect(groups) {
  els.groupSelect.replaceChildren();
  for (const g of groups) {
    const opt = document.createElement('option');
    opt.value = g.id;
    opt.textContent = g.name;
    if (g.id === state.confirmedGroup) opt.selected = true;
    els.groupSelect.appendChild(opt);
  }
}

async function refresh(reason = 'manual') {
  const myEpoch = state.epoch;
  const group = state.confirmedGroup;
  setStatus('refreshing', `正在同步分组 ${group}（${reason}）`);

  try {
    const manRes = await fetch(`/api/groups/${encodeURIComponent(group)}/release`,
      { cache: 'no-store' });
    if (state.epoch !== myEpoch || state.confirmedGroup !== group) return;

    if (!manRes.ok) throw new Error(`manifest ${manRes.status}`);
    const manifestBody = await manRes.json();
    if (state.epoch !== myEpoch || state.confirmedGroup !== group) return;

    const manifest = manifestBody.release;
    if (!manifest) {
      // Group has no approved release yet.
      if (!state.shown || state.shown.group !== group) {
        showPlaceholder(`分组 ${group} 暂无已批准公告，等待值班员批准后同步…`);
      }
      setStatus('waiting', '该分组暂无已批准公告');
      return;
    }
    if (manifest.group !== group) {
      // A stale manifest from another group must never be used.
      throw new Error('manifest group mismatch');
    }

    const pkgRes = await fetch(
      `/api/releases/${encodeURIComponent(group)}/${manifest.hash}`,
      { cache: 'no-store' });
    if (state.epoch !== myEpoch || state.confirmedGroup !== group) return;
    if (!pkgRes.ok) throw new Error(`package ${pkgRes.status}`);

    const bytes = await pkgRes.arrayBuffer();
    const downloaded = bytes.byteLength;
    state.stats.downloads.push({ at: Date.now(), group, bytes: downloaded, accepted: false });
    const last = state.stats.downloads[state.stats.downloads.length - 1];

    if (state.epoch !== myEpoch || state.confirmedGroup !== group) return;

    const verified = await verifiedFromBytes(bytes, manifest, group);
    if (!verified) {
      // Incomplete or mismatched package: reject, keep current display.
      throw new Error('package failed verification');
    }
    if (state.epoch !== myEpoch || state.confirmedGroup !== group) return;

    const existing = await getLatestForGroup(group);
    if (!existing || verified.release.version >= existing.version) {
      await putRelease({
        id: manifest.hash, group, version: verified.release.version,
        hash: manifest.hash, text: verified.text, size: downloaded,
        fetchedAt: Date.now(),
      });
      await enforceStoreCap();
    }
    if (state.epoch !== myEpoch || state.confirmedGroup !== group) return;

    last.accepted = true;
    state.stats.acceptedBytes += downloaded;
    showRelease(verified.release, 'network');
    setStatus('online');
  } catch (err) {
    if (state.epoch !== myEpoch || state.confirmedGroup !== group) return;
    const offline = !navigator.onLine;
    setStatus(offline ? 'offline' : 'error', String(err.message || err));
    if (!state.shown || state.shown.group !== group) {
      showPlaceholder(offline
        ? `当前离线，分组 ${group} 尚无完整公告包。恢复网络后将自动同步。`
        : `分组 ${group} 暂时无法获取完整公告包，正在等待重试。`,
        offline ? 'offline' : 'waiting');
    }
  }
}

async function boot() {
  setStatus('boot');
  state.confirmedGroup = await loadGroupSelection();
  setStatus('boot');

  // Try to show a cached, verified release immediately (works offline).
  const cached = await getLatestForGroup(state.confirmedGroup);
  const cachedRelease = cached ? await verifiedFromRecord(cached) : null;
  if (cached && !cachedRelease) {
    // Stored bytes no longer match their hash: evict so it cannot resurface.
    await deleteRelease(cached.id);
  }
  if (cachedRelease && cachedRelease.group === state.confirmedGroup) {
    showRelease(cachedRelease, 'cache');
  } else {
    showPlaceholder(`分组 ${state.confirmedGroup} 尚未下载完整公告包…`);
  }

  // Fetch group list for the operator selector, then refresh from network.
  let groups = null;
  try {
    const res = await fetch('/api/groups', { cache: 'no-store' });
    if (res.ok) groups = (await res.json()).groups;
  } catch { /* offline: selector falls back below */ }
  if (groups && groups.length) {
    populateGroupSelect(groups);
  } else {
    // Offline and no group list available: at least show the confirmed group.
    populateGroupSelect([{ id: state.confirmedGroup, name: state.confirmedGroup }]);
  }

  await refresh('boot');
}

// Operator-confirmed group switch. Synchronous board clear happens first.
async function confirmSwitch(newGroup) {
  if (!newGroup || newGroup === state.confirmedGroup) return;

  // 1) Invalidate all in-flight work and hide the old group immediately.
  state.epoch += 1;
  const myEpoch = state.epoch;
  state.confirmedGroup = newGroup;
  state.shown = null;
  state.switchStart = performance.now();
  state.stats.switchToReadableMs = null;
  clearBoard();
  showPlaceholder(`已确认切换到分组 ${newGroup}，等待该组材料…`);
  els.confirmGroup.textContent = newGroup;

  // 2) Persist the confirmed group so a reopened page shows only this group.
  await setMeta('confirmedGroup', newGroup);
  if (state.epoch !== myEpoch) return;

  // 3) A verified cached release for the new group may be shown immediately.
  const cached = await getLatestForGroup(newGroup);
  if (state.epoch !== myEpoch) return;
  const cachedRelease = cached ? await verifiedFromRecord(cached) : null;
  if (state.epoch !== myEpoch) return;
  if (cached && !cachedRelease) await deleteRelease(cached.id);
  if (state.epoch !== myEpoch) return;
  if (cachedRelease && cachedRelease.group === newGroup) {
    showRelease(cachedRelease, 'cache');
  }

  // 4) Old group data is no longer needed for display; drop it to keep only
  //    the confirmed group's material on disk.
  await pruneOtherGroups(newGroup);
  if (state.epoch !== myEpoch) return;

  await refresh('switch');
}

// --- events -----------------------------------------------------------------
els.switchBtn?.addEventListener('click', async () => {
  const target = els.groupSelect.value;
  if (target === state.confirmedGroup) return;
  await confirmSwitch(target);
});
els.refreshBtn?.addEventListener('click', () => refresh('manual'));

window.addEventListener('online', () => {
  setStatus('online', '网络已恢复，正在同步');
  refresh('online');
});
window.addEventListener('offline', () => {
  setStatus('offline', '网络已断开');
});

// Debug/automation surface for the scenario harness.
window.__terminal = {
  snapshot() {
    return {
      confirmedGroup: state.confirmedGroup,
      status: state.status,
      shown: state.shown && {
        group: state.shown.group, version: state.shown.version, hash: state.shown.hash,
        source: state.shown.source, cardIds: state.shown.cards.map((c) => c.id),
      },
      placeholder: els.placeholder.hidden ? null : els.placeholderText.textContent,
      stats: { ...state.stats, downloads: [...state.stats.downloads] },
    };
  },
  switchTo: (group) => confirmSwitch(group),
  refresh: (reason) => refresh(reason || 'manual'),
  async storedGroups() {
    const records = await listReleases();
    return records.map((r) => ({ group: r.group, version: r.version, size: r.size, hash: r.hash }));
  },
  async storageEstimate() {
    if (!navigator.storage?.estimate) return null;
    const e = await navigator.storage.estimate();
    return { usage: e.usage, quota: e.quota };
  },
};

// Register the shell service worker so the terminal can be reopened offline.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => { /* offline-only concern */ });
}

boot();
