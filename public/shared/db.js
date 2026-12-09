// Minimal IndexedDB layer for the terminal.
//
// Only VERIFIED releases are ever stored: the terminal hashes the exact bytes
// against the manifest before calling putRelease(). Storage policy keeps a
// single group's latest verified release, so a previous group can never be
// resurrected after an operator confirms a switch.

const DB_NAME = 'meal-terminal';
const DB_VERSION = 1;
const META = 'meta';
const RELEASES = 'releases';

let dbPromise = null;

export function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(META)) {
        db.createObjectStore(META, { keyPath: 'k' });
      }
      if (!db.objectStoreNames.contains(RELEASES)) {
        const store = db.createObjectStore(RELEASES, { keyPath: 'id' });
        store.createIndex('group', 'group', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(storeName, mode, run) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, mode);
    const store = transaction.objectStore(storeName);
    let result;
    try { result = run(store); } catch (err) { reject(err); return; }
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  }));
}

function wrap(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function getMeta(key) {
  return tx(META, 'readonly', (store) => {
    const req = store.get(key);
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result ? req.result.v : undefined);
      req.onerror = () => reject(req.error);
    });
  });
}

export function setMeta(key, value) {
  return tx(META, 'readwrite', (store) => store.put({ k: key, v: value }));
}

export async function getLatestForGroup(group) {
  const records = await tx(RELEASES, 'readonly', (store) =>
    wrap(store.index('group').getAll(group)));
  if (!records || !records.length) return null;
  return records.reduce((best, r) => (r.version > best.version ? r : best), records[0]);
}

export function putRelease(record) {
  return tx(RELEASES, 'readwrite', (store) => store.put(record));
}

export function deleteRelease(id) {
  return tx(RELEASES, 'readwrite', (store) => store.delete(id));
}

// Delete every stored release whose group is not `keepGroup`.
export async function pruneOtherGroups(keepGroup) {
  const records = await tx(RELEASES, 'readonly', (store) => wrap(store.getAll()));
  const stale = records.filter((r) => r.group !== keepGroup);
  for (const record of stale) await deleteRelease(record.id);
  return stale.length;
}

export async function listReleases() {
  return tx(RELEASES, 'readonly', (store) => wrap(store.getAll()));
}
