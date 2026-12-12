import crypto from 'node:crypto';
import {
  listGameKeys,
  loadGameRecord,
  saveGameRecordCAS,
  deleteGameRecord,
  loadAdminRecord,
  saveAdminRecord
} from './_lib/store.mjs';

const subtle = crypto.webcrypto.subtle;

// One-way salted scrypt hash (overrideable via Netlify env var ADMIN_PASSWORD_HASH).
// Never store or expose plaintext credentials in source code or API responses.
const DEFAULT_ADMIN_SCRYPT_HASH =
  'scrypt$16384$8$1$d9ba252d5c59b8f4057c5279af383f5a$38706c30f9a5cf9ba0c958f48e2b2834f43eebb6c18e44fae0607c361c623987f99815f1e33583f0efa15361d0c17578e2cf68b6455af84e0f80fc6319e05556';

const E2EE_INFO = 'reven-monopoly-admin-e2ee-v1';
const E2EE_CIPHER_LABEL = 'ECDH-P256-HKDF-SHA256-AES-256-GCM';
const SESSION_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const E2EE_KEY_TTL_MS = 20 * 60 * 1000; // 20 minutes
const MAX_FAILED_LOGINS = 5;
const LOCKOUT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

const ADMIN_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store, no-cache, must-revalidate, private',
  'Pragma': 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

export const DEFAULT_ADMIN_CONFIG = {
  maintenanceMode: false,
  maintenanceMessage: 'Reven Monopoly is undergoing brief scheduled maintenance. Please check back shortly.',
  announcement: {
    enabled: false,
    text: '',
    tone: 'info' // 'info' | 'success' | 'warning'
  },
  adsterraEnabled: true,
  features: {
    onlineMultiplayer: true,
    allowNewRooms: true,
    spectatorMode: true,
    chatAndReactions: true,
    mysteryEvents: true,
    customEventCards: true
  },
  economy: {
    defaultStartingCash: 1500,
    defaultGoSalary: 200,
    maxRoomPlayers: 4
  },
  customEvents: [],
  blockedNames: [],
  updatedAt: null
};

class AdminError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: ADMIN_HEADERS
  });
}

function b64Encode(buf) {
  return Buffer.from(buf).toString('base64');
}

function b64Decode(str) {
  return new Uint8Array(Buffer.from(String(str || ''), 'base64'));
}

function sanitizeText(str, maxLen = 200) {
  return String(str ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

function getSessionSecret() {
  if (process.env.ADMIN_SESSION_SECRET && process.env.ADMIN_SESSION_SECRET.length >= 16) {
    return process.env.ADMIN_SESSION_SECRET;
  }
  const hashSource = process.env.ADMIN_PASSWORD_HASH || DEFAULT_ADMIN_SCRYPT_HASH;
  return crypto.createHash('sha256').update(`reven-session-kdf:${hashSource}`).digest('hex');
}

function verifyPasswordScrypt(candidate) {
  if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 128) {
    return false;
  }
  const stored = (process.env.ADMIN_PASSWORD_HASH || DEFAULT_ADMIN_SCRYPT_HASH).trim();
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  const salt = parts[4];
  const expectedHex = parts[5];
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p) || !salt || !expectedHex) {
    return false;
  }
  const derived = crypto.scryptSync(candidate, salt, expectedHex.length / 2, { N, r, p });
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function signSessionToken(sessionId, expiresAt) {
  const payload = `${sessionId}.${expiresAt}`;
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySessionSignature(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [sessionId, expStr, sig] = parts;
  const expiresAt = Number(expStr);
  if (!sessionId || !Number.isFinite(expiresAt) || Date.now() > expiresAt) return null;
  const expected = crypto.createHmac('sha256', getSessionSecret()).update(`${sessionId}.${expStr}`).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return { sessionId, expiresAt };
}

export async function getAdminSiteConfig() {
  const stored = await loadAdminRecord('site_config');
  if (!stored || typeof stored !== 'object') {
    return JSON.parse(JSON.stringify(DEFAULT_ADMIN_CONFIG));
  }
  return {
    ...DEFAULT_ADMIN_CONFIG,
    ...stored,
    announcement: { ...DEFAULT_ADMIN_CONFIG.announcement, ...(stored.announcement || {}) },
    features: { ...DEFAULT_ADMIN_CONFIG.features, ...(stored.features || {}) },
    economy: { ...DEFAULT_ADMIN_CONFIG.economy, ...(stored.economy || {}) },
    customEvents: Array.isArray(stored.customEvents) ? stored.customEvents : [],
    blockedNames: Array.isArray(stored.blockedNames) ? stored.blockedNames : []
  };
}

async function appendAuditLog(entry) {
  const doc = (await loadAdminRecord('audit_logs')) || { logs: [] };
  const logs = Array.isArray(doc.logs) ? doc.logs : [];
  logs.unshift({
    id: crypto.randomBytes(6).toString('hex'),
    at: Date.now(),
    action: sanitizeText(entry.action, 60),
    status: sanitizeText(entry.status || 'ok', 20),
    detail: sanitizeText(entry.detail || '', 240),
    client: sanitizeText(entry.client || 'unknown', 64)
  });
  if (logs.length > 200) logs.length = 200;
  await saveAdminRecord('audit_logs', { logs });
}

async function checkAndRecordLoginRateLimit(clientKey, isFailure = false, reset = false) {
  const doc = (await loadAdminRecord('login_limits')) || { buckets: {} };
  const buckets = doc.buckets && typeof doc.buckets === 'object' ? doc.buckets : {};
  const now = Date.now();
  const key = sanitizeText(clientKey || 'local', 64) || 'local';

  if (reset) {
    delete buckets[key];
    await saveAdminRecord('login_limits', { buckets });
    return;
  }

  const prev = Array.isArray(buckets[key]) ? buckets[key].filter(ts => now - ts < LOCKOUT_WINDOW_MS) : [];
  if (!isFailure && prev.length >= MAX_FAILED_LOGINS) {
    throw new AdminError('LOCKED_OUT', 'Too many failed login attempts. Please try again later.', 429);
  }
  if (isFailure) {
    prev.push(now);
    buckets[key] = prev;
    await saveAdminRecord('login_limits', { buckets });
  }
}

async function createE2EEHandshakeKey() {
  const kp = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const publicJwk = await subtle.exportKey('jwk', kp.publicKey);
  const privateJwk = await subtle.exportKey('jwk', kp.privateKey);
  const keyId = `k_${crypto.randomBytes(12).toString('hex')}`;
  const now = Date.now();

  const doc = (await loadAdminRecord('e2ee_keys')) || { keys: {} };
  const keys = doc.keys && typeof doc.keys === 'object' ? doc.keys : {};
  // Prune expired keys
  for (const [k, v] of Object.entries(keys)) {
    if (!v || !v.expiresAt || v.expiresAt < now) delete keys[k];
  }
  keys[keyId] = { publicJwk, privateJwk, createdAt: now, expiresAt: now + E2EE_KEY_TTL_MS };
  await saveAdminRecord('e2ee_keys', { keys });

  return { keyId, serverPublicKeyJwk: publicJwk, cipher: E2EE_CIPHER_LABEL, expiresAt: now + E2EE_KEY_TTL_MS };
}

async function deriveAesKey(serverPrivateJwk, clientPublicKeyJwk, keyId) {
  const serverPriv = await subtle.importKey('jwk', serverPrivateJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const clientPub = await subtle.importKey('jwk', clientPublicKeyJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const sharedBits = await subtle.deriveBits({ name: 'ECDH', public: clientPub }, serverPriv, 256);
  const hkdfBase = await subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new TextEncoder().encode(String(keyId)),
      info: new TextEncoder().encode(E2EE_INFO)
    },
    hkdfBase,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptPayload(aesKey, obj) {
  const iv = crypto.randomBytes(12);
  const plain = new TextEncoder().encode(JSON.stringify(obj));
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, plain);
  return {
    iv: b64Encode(iv),
    ciphertext: b64Encode(ct),
    cipher: E2EE_CIPHER_LABEL
  };
}

async function decryptPayload(aesKey, ivB64, ctB64) {
  const iv = b64Decode(ivB64);
  const ct = b64Decode(ctB64);
  if (iv.length !== 12 || ct.length < 16) {
    throw new AdminError('INVALID_ENVELOPE', 'Malformed encrypted payload.', 400);
  }
  try {
    const plainBuf = await subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, ct);
    const parsed = JSON.parse(new TextDecoder().decode(plainBuf));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new AdminError('INVALID_PAYLOAD', 'Decrypted payload must be a JSON object.', 400);
    }
    return parsed;
  } catch (err) {
    if (err instanceof AdminError) throw err;
    throw new AdminError('DECRYPTION_FAILED', 'End-to-end decryption failed. Refresh handshake and retry.', 400);
  }
}

async function assertValidSession(sessionToken) {
  const verified = verifySessionSignature(sessionToken);
  if (!verified) {
    throw new AdminError('UNAUTHORIZED', 'Admin session invalid or expired. Please log in again.', 401);
  }
  const doc = (await loadAdminRecord('sessions')) || { active: {} };
  const active = doc.active && typeof doc.active === 'object' ? doc.active : {};
  const rec = active[verified.sessionId];
  if (!rec || rec.revoked || Date.now() > rec.expiresAt) {
    throw new AdminError('UNAUTHORIZED', 'Admin session has been logged out or expired.', 401);
  }
  return { sessionId: verified.sessionId, expiresAt: rec.expiresAt };
}

async function createAdminSession(clientKey) {
  const sessionId = `adm_${crypto.randomBytes(16).toString('hex')}`;
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  const doc = (await loadAdminRecord('sessions')) || { active: {} };
  const active = doc.active && typeof doc.active === 'object' ? doc.active : {};
  // Prune expired sessions
  for (const [sid, info] of Object.entries(active)) {
    if (!info || info.revoked || info.expiresAt < now) delete active[sid];
  }
  active[sessionId] = { createdAt: now, expiresAt, client: sanitizeText(clientKey, 64), revoked: false };
  await saveAdminRecord('sessions', { active });
  return { sessionId, expiresAt, sessionToken: signSessionToken(sessionId, expiresAt) };
}

async function revokeSession(sessionId) {
  const doc = (await loadAdminRecord('sessions')) || { active: {} };
  const active = doc.active && typeof doc.active === 'object' ? doc.active : {};
  delete active[sessionId];
  await saveAdminRecord('sessions', { active });
}

async function listActiveRoomsSummary() {
  const keys = await listGameKeys(80);
  const rooms = [];
  for (const gameId of keys) {
    try {
      const loaded = await loadGameRecord(gameId);
      if (!loaded || !loaded.data) continue;
      const r = loaded.data;
      const joinedSeats = Array.isArray(r.seats) ? r.seats.filter(s => s.joined) : [];
      rooms.push({
        gameId: r.gameId || gameId,
        gameName: sanitizeText(r.gameName || 'Monopoly Room', 60),
        status: r.status || 'lobby',
        paused: Boolean(r.gameState && r.gameState.paused),
        playersJoined: joinedSeats.length,
        maxPlayers: r.maxPlayers || 4,
        playerNames: joinedSeats.map(s => sanitizeText(s.name, 24)),
        spectatorsCount: Array.isArray(r.spectators) ? r.spectators.length : 0,
        version: r.version || 0,
        turnNumber: r.gameState ? (r.gameState.turnNumber || 0) : 0,
        updatedAt: r.updatedAt || r.createdAt || null
      });
    } catch {
      // skip corrupt room file
    }
  }
  rooms.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return rooms;
}

async function executeAdminCommand(payload, clientKey) {
  const op = typeof payload.op === 'string' ? payload.op.trim() : '';
  if (!op) throw new AdminError('MISSING_OP', 'Admin operation is required.', 400);

  if (op === 'login') {
    await checkAndRecordLoginRateLimit(clientKey, false, false);
    const ok = verifyPasswordScrypt(payload.password);
    if (!ok) {
      await checkAndRecordLoginRateLimit(clientKey, true, false);
      await appendAuditLog({ action: 'ADMIN_LOGIN_FAILED', status: 'denied', detail: 'Invalid admin credentials', client: clientKey });
      throw new AdminError('INVALID_CREDENTIALS', 'Invalid admin password.', 401);
    }
    await checkAndRecordLoginRateLimit(clientKey, false, true);
    const session = await createAdminSession(clientKey);
    await appendAuditLog({ action: 'ADMIN_LOGIN', status: 'ok', detail: 'Encrypted admin session established', client: clientKey });
    const config = await getAdminSiteConfig();
    const rooms = await listActiveRoomsSummary();
    return {
      ok: true,
      sessionToken: session.sessionToken,
      expiresAt: session.expiresAt,
      cipher: E2EE_CIPHER_LABEL,
      config,
      roomsCount: rooms.length
    };
  }

  // All remaining operations require a valid, non-revoked admin session
  const session = await assertValidSession(payload.sessionToken);

  if (op === 'logout') {
    await revokeSession(session.sessionId);
    await appendAuditLog({ action: 'ADMIN_LOGOUT', status: 'ok', detail: 'Admin session terminated', client: clientKey });
    return { ok: true, loggedOut: true };
  }

  if (op === 'get_dashboard') {
    const config = await getAdminSiteConfig();
    const rooms = await listActiveRoomsSummary();
    const auditDoc = (await loadAdminRecord('audit_logs')) || { logs: [] };
    const sessDoc = (await loadAdminRecord('sessions')) || { active: {} };
    const activeSessionsCount = Object.values(sessDoc.active || {}).filter(s => s && !s.revoked && s.expiresAt > Date.now()).length;
    return {
      ok: true,
      cipher: E2EE_CIPHER_LABEL,
      sessionExpiresAt: session.expiresAt,
      activeSessionsCount,
      config,
      rooms,
      auditLogs: (auditDoc.logs || []).slice(0, 60)
    };
  }

  if (op === 'update_config') {
    const cur = await getAdminSiteConfig();
    const patch = payload.config && typeof payload.config === 'object' ? payload.config : {};
    const next = {
      ...cur,
      maintenanceMode: typeof patch.maintenanceMode === 'boolean' ? patch.maintenanceMode : cur.maintenanceMode,
      maintenanceMessage: patch.maintenanceMessage !== undefined ? sanitizeText(patch.maintenanceMessage, 240) : cur.maintenanceMessage,
      adsterraEnabled: typeof patch.adsterraEnabled === 'boolean' ? patch.adsterraEnabled : cur.adsterraEnabled,
      announcement: {
        enabled: patch.announcement && typeof patch.announcement.enabled === 'boolean' ? patch.announcement.enabled : cur.announcement.enabled,
        text: patch.announcement && patch.announcement.text !== undefined ? sanitizeText(patch.announcement.text, 220) : cur.announcement.text,
        tone: patch.announcement && ['info', 'success', 'warning'].includes(patch.announcement.tone) ? patch.announcement.tone : cur.announcement.tone
      },
      features: {
        onlineMultiplayer: patch.features && typeof patch.features.onlineMultiplayer === 'boolean' ? patch.features.onlineMultiplayer : cur.features.onlineMultiplayer,
        allowNewRooms: patch.features && typeof patch.features.allowNewRooms === 'boolean' ? patch.features.allowNewRooms : cur.features.allowNewRooms,
        spectatorMode: patch.features && typeof patch.features.spectatorMode === 'boolean' ? patch.features.spectatorMode : cur.features.spectatorMode,
        chatAndReactions: patch.features && typeof patch.features.chatAndReactions === 'boolean' ? patch.features.chatAndReactions : cur.features.chatAndReactions,
        mysteryEvents: patch.features && typeof patch.features.mysteryEvents === 'boolean' ? patch.features.mysteryEvents : cur.features.mysteryEvents,
        customEventCards: patch.features && typeof patch.features.customEventCards === 'boolean' ? patch.features.customEventCards : cur.features.customEventCards
      },
      economy: {
        defaultStartingCash: patch.economy && Number.isInteger(Number(patch.economy.defaultStartingCash))
          ? Math.min(10000, Math.max(200, Number(patch.economy.defaultStartingCash)))
          : cur.economy.defaultStartingCash,
        defaultGoSalary: patch.economy && Number.isInteger(Number(patch.economy.defaultGoSalary))
          ? Math.min(2000, Math.max(50, Number(patch.economy.defaultGoSalary)))
          : cur.economy.defaultGoSalary,
        maxRoomPlayers: patch.economy && Number.isInteger(Number(patch.economy.maxRoomPlayers))
          ? Math.min(4, Math.max(2, Number(patch.economy.maxRoomPlayers)))
          : cur.economy.maxRoomPlayers
      },
      blockedNames: Array.isArray(patch.blockedNames)
        ? [...new Set(patch.blockedNames.map(x => sanitizeText(x, 30).toLowerCase()).filter(Boolean))].slice(0, 100)
        : cur.blockedNames,
      updatedAt: Date.now()
    };
    await saveAdminRecord('site_config', next);
    await appendAuditLog({ action: 'UPDATE_CONFIG', status: 'ok', detail: `Updated site configuration (maintenance=${next.maintenanceMode}, ads=${next.adsterraEnabled})`, client: clientKey });
    return { ok: true, config: next };
  }

  if (op === 'add_custom_event') {
    const cur = await getAdminSiteConfig();
    const title = sanitizeText(payload.title, 60);
    const text = sanitizeText(payload.text, 180);
    const kind = ['gain', 'pay', 'all_gain', 'all_pay'].includes(payload.kind) ? payload.kind : 'gain';
    const amount = Math.min(2000, Math.max(10, Math.floor(Number(payload.amount) || 100)));
    if (!title || !text) throw new AdminError('INVALID_EVENT', 'Event title and description are required.', 400);
    const ev = {
      id: `adm_ev_${crypto.randomBytes(4).toString('hex')}`,
      title,
      text,
      kind,
      amount,
      createdAt: Date.now()
    };
    cur.customEvents = [ev, ...(cur.customEvents || [])].slice(0, 40);
    cur.updatedAt = Date.now();
    await saveAdminRecord('site_config', cur);
    await appendAuditLog({ action: 'ADD_CUSTOM_EVENT', status: 'ok', detail: `Added custom event "${title}"`, client: clientKey });
    return { ok: true, config: cur, event: ev };
  }

  if (op === 'delete_custom_event') {
    const cur = await getAdminSiteConfig();
    const eventId = sanitizeText(payload.eventId, 40);
    cur.customEvents = (cur.customEvents || []).filter(e => e.id !== eventId);
    cur.updatedAt = Date.now();
    await saveAdminRecord('site_config', cur);
    await appendAuditLog({ action: 'DELETE_CUSTOM_EVENT', status: 'ok', detail: `Deleted custom event ${eventId}`, client: clientKey });
    return { ok: true, config: cur };
  }

  if (op === 'list_rooms') {
    const rooms = await listActiveRoomsSummary();
    return { ok: true, rooms };
  }

  if (op === 'room_action') {
    const gameId = sanitizeText(payload.gameId, 40);
    const roomOp = sanitizeText(payload.roomOp, 24);
    if (!gameId || !/^[a-zA-Z0-9_-]{4,40}$/.test(gameId)) {
      throw new AdminError('INVALID_GAME_ID', 'Invalid room ID.', 400);
    }
    if (roomOp === 'delete') {
      await deleteGameRecord(gameId);
      await appendAuditLog({ action: 'ADMIN_DELETE_ROOM', status: 'ok', detail: `Deleted room ${gameId}`, client: clientKey });
      return { ok: true, rooms: await listActiveRoomsSummary() };
    }
    const loaded = await loadGameRecord(gameId);
    if (!loaded || !loaded.data) throw new AdminError('GAME_NOT_FOUND', 'Room not found.', 404);
    const record = loaded.data;
    if (roomOp === 'pause' || roomOp === 'resume') {
      if (!record.gameState) throw new AdminError('ROOM_NOT_PLAYING', 'Room has not started yet.', 409);
      record.gameState.paused = roomOp === 'pause';
      record.gameState.statusMessage = roomOp === 'pause' ? 'Game paused by Administrator.' : 'Game resumed by Administrator.';
      record.version = (record.version || 0) + 1;
      record.updatedAt = Date.now();
      await saveGameRecordCAS(gameId, record, loaded.etag);
      await appendAuditLog({ action: `ADMIN_${roomOp.toUpperCase()}_ROOM`, status: 'ok', detail: `${roomOp} room ${gameId}`, client: clientKey });
      return { ok: true, rooms: await listActiveRoomsSummary() };
    }
    if (roomOp === 'broadcast') {
      const msg = sanitizeText(payload.message, 180);
      if (!msg) throw new AdminError('EMPTY_MESSAGE', 'Broadcast message is required.', 400);
      if (!Array.isArray(record.chatMessages)) record.chatMessages = [];
      record.chatMessages.push({
        id: `adm_msg_${Date.now()}`,
        seatId: -1,
        senderName: '🛡️ Admin',
        text: msg,
        at: Date.now()
      });
      if (record.chatMessages.length > 80) record.chatMessages = record.chatMessages.slice(-80);
      record.version = (record.version || 0) + 1;
      record.updatedAt = Date.now();
      await saveGameRecordCAS(gameId, record, loaded.etag);
      await appendAuditLog({ action: 'ADMIN_BROADCAST_ROOM', status: 'ok', detail: `Broadcast to room ${gameId}`, client: clientKey });
      return { ok: true, rooms: await listActiveRoomsSummary() };
    }
    throw new AdminError('UNKNOWN_ROOM_OP', 'Unsupported room action.', 400);
  }

  if (op === 'get_audit_logs') {
    const auditDoc = (await loadAdminRecord('audit_logs')) || { logs: [] };
    return { ok: true, auditLogs: (auditDoc.logs || []).slice(0, 100) };
  }

  if (op === 'revoke_all_sessions') {
    await saveAdminRecord('sessions', { active: {} });
    await saveAdminRecord('e2ee_keys', { keys: {} });
    await appendAuditLog({ action: 'REVOKE_ALL_SESSIONS', status: 'ok', detail: 'Revoked all admin sessions and rotated E2EE keys', client: clientKey });
    return { ok: true, revokedAll: true };
  }

  if (op === 'clear_lockouts') {
    await saveAdminRecord('login_limits', { buckets: {} });
    await appendAuditLog({ action: 'CLEAR_LOCKOUTS', status: 'ok', detail: 'Cleared login rate-limit lockouts', client: clientKey });
    return { ok: true };
  }

  throw new AdminError('UNKNOWN_OP', 'Unknown admin operation.', 400);
}

export async function handleAdminApi(method, urlObj, body = {}, clientKey = 'local') {
  if (method === 'OPTIONS') {
    return { status: 204, body: null };
  }

  try {
    if (method === 'GET') {
      const op = (urlObj.searchParams.get('op') || 'public_config').trim();
      if (op === 'public_config') {
        const config = await getAdminSiteConfig();
        return {
          status: 200,
          body: {
            ok: true,
            config: {
              maintenanceMode: config.maintenanceMode,
              maintenanceMessage: config.maintenanceMessage,
              announcement: config.announcement,
              adsterraEnabled: config.adsterraEnabled,
              features: config.features,
              economy: config.economy,
              customEvents: config.customEvents,
              blockedNames: config.blockedNames
            }
          }
        };
      }
      throw new AdminError('METHOD_NOT_ALLOWED', 'Unsupported GET operation.', 405);
    }

    if (method === 'POST') {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new AdminError('INVALID_BODY', 'Request body must be a JSON object.', 400);
      }
      const op = typeof body.op === 'string' ? body.op.trim() : '';

      if (op === 'handshake') {
        const hs = await createE2EEHandshakeKey();
        return { status: 200, body: { ok: true, ...hs } };
      }

      if (op === 'e2ee') {
        const keyId = sanitizeText(body.keyId, 60);
        const clientPublicKeyJwk = body.clientPublicKeyJwk;
        if (!keyId || !clientPublicKeyJwk || typeof clientPublicKeyJwk !== 'object') {
          throw new AdminError('INVALID_HANDSHAKE', 'Valid keyId and clientPublicKeyJwk are required.', 400);
        }
        const doc = (await loadAdminRecord('e2ee_keys')) || { keys: {} };
        const keyEntry = doc.keys && doc.keys[keyId];
        if (!keyEntry || !keyEntry.privateJwk || keyEntry.expiresAt < Date.now()) {
          throw new AdminError('HANDSHAKE_EXPIRED', 'Encryption handshake expired. Please retry.', 401);
        }
        const aesKey = await deriveAesKey(keyEntry.privateJwk, clientPublicKeyJwk, keyId);
        const decrypted = await decryptPayload(aesKey, body.iv, body.ciphertext);

        try {
          const result = await executeAdminCommand(decrypted, clientKey);
          const encrypted = await encryptPayload(aesKey, result);
          return { status: 200, body: { ok: true, e2ee: true, ...encrypted } };
        } catch (cmdErr) {
          const status = cmdErr instanceof AdminError ? cmdErr.status : 500;
          const errPayload = {
            ok: false,
            code: cmdErr instanceof AdminError ? cmdErr.code : 'INTERNAL_ERROR',
            error: cmdErr instanceof AdminError ? cmdErr.message : 'Unexpected server error.'
          };
          const encryptedErr = await encryptPayload(aesKey, errPayload);
          return { status, body: { ok: false, e2ee: true, ...encryptedErr } };
        }
      }

      throw new AdminError('ENCRYPTION_REQUIRED', 'All admin operations require end-to-end encryption.', 403);
    }

    throw new AdminError('METHOD_NOT_ALLOWED', 'Method not allowed.', 405);
  } catch (err) {
    if (err instanceof AdminError) {
      return {
        status: err.status,
        body: { ok: false, code: err.code, error: err.message }
      };
    }
    return {
      status: 500,
      body: { ok: false, code: 'INTERNAL_ERROR', error: 'Unexpected server error.' }
    };
  }
}

export default async function handler(req) {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: ADMIN_HEADERS });
  }
  const urlObj = new URL(req.url);
  let body = {};
  if (req.method === 'POST') {
    try {
      body = await req.json();
    } catch {
      return jsonResponse(400, { ok: false, code: 'INVALID_JSON', error: 'Request body must be valid JSON.' });
    }
  }
  const fwd = req.headers.get('x-nf-client-connection-ip') || req.headers.get('x-forwarded-for') || '';
  const clientKey = String(fwd).split(',')[0].trim() || 'local';
  const result = await handleAdminApi(req.method, urlObj, body, clientKey);
  if (result.status === 204) {
    return new Response(null, { status: 204, headers: ADMIN_HEADERS });
  }
  return jsonResponse(result.status, result.body);
}
