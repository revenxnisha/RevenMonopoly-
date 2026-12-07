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
