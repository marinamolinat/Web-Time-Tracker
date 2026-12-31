// Session store — IndexedDB persistence for individual browsing sessions.
//
// One record per contiguous tracking run:
// {
//   id:         string  // session ID (crypto.randomUUID)
//   profileId:  string  // stable local profile ID (future sync)
//   domain:     string  // tracked domain only — never full URLs or page content
//   startMs:    number  // session start, UTC epoch milliseconds
//   endMs:      number  // session end, UTC epoch milliseconds (null while open)
//   lastSeenMs: number  // last heartbeat while the record was open. Used to
//                       // bound the end time of sessions orphaned by service-
//                       // worker suspension.
//   open:       number  // 1 while in progress, 0 once closed (indexed)
// }

const DB_NAME = 'web-time-tracker';
const DB_VERSION = 1;
const STORE = 'sessions';

let _dbPromise = null;
let _dbFactory = null;

function openDb() {
  if (_dbPromise && _dbFactory === indexedDB) return _dbPromise;
  _dbFactory = indexedDB;
  _dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'id' });
        store.createIndex('by_startMs', 'startMs', { unique: false });
        store.createIndex('by_domain', 'domain', { unique: false });
        store.createIndex('by_open', 'open', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      _dbPromise = null;
      _dbFactory = null;
      reject(req.error);
    };
  });
  return _dbPromise;
}

function requestToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withStore(mode, fn) {
  const db = await openDb();
  const tx = db.transaction(STORE, mode);
  const result = await fn(tx.objectStore(STORE));
  await new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  return result;
}

/**
 * Inserts or replaces a session record.
 */
function putSession(record) {
  return withStore('readwrite', (store) => requestToPromise(store.put(record)));
}

/**
 * Returns all currently-open session records (should be at most one in
 * practice, but a crash between writes could leave more).
 */
function getOpenSessions() {
  return withStore('readonly', (store) => requestToPromise(store.index('by_open').getAll(1)));
}

/**
 * Returns every recorded session, ordered by start time.
 */
async function getAllSessions() {
  const all = await withStore('readonly', (store) => requestToPromise(store.getAll()));
  return all.sort((a, b) => a.startMs - b.startMs);
}

/**
 * Updates an open session's lastSeenMs heartbeat timestamp.
 * No-op if the session does not exist or is already closed.
 */
function touchSession(id, lastSeenMs) {
  return withStore('readwrite', async (store) => {
    const rec = await requestToPromise(store.get(id));
    if (rec && rec.open === 1 && lastSeenMs > (rec.lastSeenMs || 0)) {
      rec.lastSeenMs = lastSeenMs;
      await requestToPromise(store.put(rec));
    }
  });
}

/**
 * Closes a session record with the given end timestamp.
 * Merges with the stored record (or `fallback` if the create never landed).
 * Zero- or negative-length sessions are deleted rather than stored.
 */
function closeSession(id, endMs, fallback = {}) {
  return withStore('readwrite', async (store) => {
    const existing = await requestToPromise(store.get(id));
    const rec = { ...fallback, ...(existing || {}), id, endMs, open: 0 };
    if (!rec.domain || !rec.startMs || endMs <= rec.startMs) {
      if (existing) await requestToPromise(store.delete(id));
      return null;
    }
    await requestToPromise(store.put(rec));
    return rec;
  });
}

export { putSession, getOpenSessions, getAllSessions, touchSession, closeSession };

export function clearSessions() {
  return withStore('readwrite', store => requestToPromise(store.clear()));
}
