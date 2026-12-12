import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const LOCAL_STORE_DIR = process.env.MONOPOLY_LOCAL_STORE_DIR || path.resolve(process.cwd(), '.monopoly-store');

// Per-key in-process mutex for local file-backed CAS so concurrent local HTTP requests
// serialize their check-and-swap atomically just like Netlify Blobs `onlyIfMatch`.
const localLocks = new Map();
async function withLocalKeyLock(key, fn) {
  const prev = localLocks.get(key) || Promise.resolve();
  let release;
  const next = new Promise(resolve => { release = resolve; });
  const tail = prev.then(() => next);
  localLocks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (localLocks.get(key) === tail) {
      localLocks.delete(key);
    }
  }
}

let blobsModPromise = null;
async function getNetlifyStore() {
  // Use Netlify Blobs automatically when running in Netlify Functions runtime
  if (!process.env.NETLIFY && !process.env.NETLIFY_BLOBS_CONTEXT) return null;
  if (!blobsModPromise) {
    blobsModPromise = import('@netlify/blobs').catch(() => null);
  }
  const mod = await blobsModPromise;
  if (!mod || typeof mod.getStore !== 'function') return null;
  return mod.getStore({ name: 'monopoly-games', consistency: 'strong' });
}

function sanitizeKey(gameId) {
  return String(gameId || '').replace(/[^a-zA-Z0-9_-]/g, '');
}

async function ensureLocalDir() {
  await fs.mkdir(LOCAL_STORE_DIR, { recursive: true });
}

function localFilePath(gameId) {
  return path.join(LOCAL_STORE_DIR, `${sanitizeKey(gameId)}.json`);
}

function computeEtag(jsonStr) {
  return crypto.createHash('sha256').update(jsonStr).digest('hex').slice(0, 24);
}

/**
 * Strongly consistent read returning { data, etag } or null if not found.
 */
export async function loadGameRecord(gameId) {
  const key = sanitizeKey(gameId);
  if (!key) return null;

  const netlifyStore = await getNetlifyStore();
  if (netlifyStore) {
    const res = await netlifyStore.getWithMetadata(key, { type: 'json' });
    if (!res || !res.data) return null;
    return { data: res.data, etag: res.etag };
  }

  return withLocalKeyLock(key, async () => {
    try {
      const raw = await fs.readFile(localFilePath(key), 'utf8');
      const data = JSON.parse(raw);
      return { data, etag: computeEtag(raw) };
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
  });
}

/**
 * Atomic Compare-And-Swap write.
 * - If expectedEtag is null, creates only if absent (onlyIfNew).
 * - If expectedEtag is provided, writes only if current ETag matches (onlyIfMatch).
 * Returns { ok: true, etag } or { ok: false, conflict: true }.
 */
export async function saveGameRecordCAS(gameId, data, expectedEtag = null) {
  const key = sanitizeKey(gameId);
  if (!key) throw new Error('Invalid gameId');

  const netlifyStore = await getNetlifyStore();
  if (netlifyStore) {
    const opts = expectedEtag ? { onlyIfMatch: expectedEtag } : { onlyIfNew: true };
    const result = await netlifyStore.setJSON(key, data, opts);
    if (result && result.modified === false) {
      return { ok: false, conflict: true };
    }
    return { ok: true, etag: (result && result.etag) || null };
  }

  return withLocalKeyLock(key, async () => {
    await ensureLocalDir();
    const target = localFilePath(key);
    let currentEtag = null;
    try {
      const curRaw = await fs.readFile(target, 'utf8');
      currentEtag = computeEtag(curRaw);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }

    if (expectedEtag === null && currentEtag !== null) {
      return { ok: false, conflict: true };
    }
    if (expectedEtag !== null && currentEtag !== expectedEtag) {
      return { ok: false, conflict: true };
    }

    const nextRaw = JSON.stringify(data);
    const tmpFile = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fs.writeFile(tmpFile, nextRaw, 'utf8');
    await fs.rename(tmpFile, target);
    return { ok: true, etag: computeEtag(nextRaw) };
  });
}


/**
 * Deletes a game record from Netlify Blobs or local store.
 */
export async function deleteGameRecord(gameId) {
  const key = sanitizeKey(gameId);
  if (!key) throw new Error('Invalid gameId');

  const netlifyStore = await getNetlifyStore();
  if (netlifyStore) {
    await netlifyStore.delete(key);
    return { ok: true };
  }

  return withLocalKeyLock(key, async () => {
    try {
      await fs.rm(localFilePath(key), { force: true });
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
    return { ok: true };
  });
}

const LOCAL_ADMIN_STORE_DIR = process.env.MONOPOLY_LOCAL_ADMIN_STORE_DIR || path.resolve(process.cwd(), '.monopoly-admin-store');

async function getNetlifyAdminStore() {
  if (!process.env.NETLIFY && !process.env.NETLIFY_BLOBS_CONTEXT) return null;
  if (!blobsModPromise) {
    blobsModPromise = import('@netlify/blobs').catch(() => null);
  }
  const mod = await blobsModPromise;
  if (!mod || typeof mod.getStore !== 'function') return null;
  return mod.getStore({ name: 'monopoly-admin-secure', consistency: 'strong' });
}

async function ensureLocalAdminDir() {
  await fs.mkdir(LOCAL_ADMIN_STORE_DIR, { recursive: true });
}

function localAdminFilePath(docKey) {
  return path.join(LOCAL_ADMIN_STORE_DIR, `${sanitizeKey(docKey)}.json`);
}

/**
 * Lists all active online game IDs from Netlify Blobs or local store.
 */
export async function listGameKeys(limit = 100) {
  const netlifyStore = await getNetlifyStore();
  if (netlifyStore && typeof netlifyStore.list === 'function') {
    const res = await netlifyStore.list();
    const blobs = Array.isArray(res && res.blobs) ? res.blobs : [];
    return blobs
      .map(b => b && b.key)
      .filter(k => typeof k === 'string' && k && !k.startsWith('_'))
      .slice(0, limit);
  }

  try {
    const entries = await fs.readdir(LOCAL_STORE_DIR);
    return entries
      .filter(f => f.endsWith('.json') && !f.startsWith('_'))
      .map(f => f.slice(0, -5))
      .slice(0, limit);
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
}

/**
 * Isolated read for Admin Console configuration, sessions, E2EE keys, and audit logs.
 */
export async function loadAdminRecord(docKey) {
  const key = sanitizeKey(docKey);
  if (!key) return null;

  const adminStore = await getNetlifyAdminStore();
  if (adminStore) {
    const res = await adminStore.getWithMetadata(key, { type: 'json' });
    return (res && res.data) ? res.data : null;
  }

  return withLocalKeyLock(`admin:${key}`, async () => {
    try {
      const raw = await fs.readFile(localAdminFilePath(key), 'utf8');
      return JSON.parse(raw);
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
  });
}

/**
 * Isolated write for Admin Console documents.
 */
export async function saveAdminRecord(docKey, data) {
  const key = sanitizeKey(docKey);
  if (!key) throw new Error('Invalid admin docKey');

  const adminStore = await getNetlifyAdminStore();
  if (adminStore) {
    await adminStore.setJSON(key, data);
    return { ok: true };
  }

  return withLocalKeyLock(`admin:${key}`, async () => {
    await ensureLocalAdminDir();
    const target = localAdminFilePath(key);
    const tmpFile = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fs.writeFile(tmpFile, JSON.stringify(data), 'utf8');
    await fs.rename(tmpFile, target);
    return { ok: true };
  });
}

export async function deleteAdminRecord(docKey) {
  const key = sanitizeKey(docKey);
  if (!key) return { ok: true };

  const adminStore = await getNetlifyAdminStore();
  if (adminStore) {
    await adminStore.delete(key);
    return { ok: true };
  }

  return withLocalKeyLock(`admin:${key}`, async () => {
    try {
      await fs.rm(localAdminFilePath(key), { force: true });
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
    return { ok: true };
  });
}
