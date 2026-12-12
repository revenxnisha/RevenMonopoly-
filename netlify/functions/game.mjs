import { loadGameRecord, saveGameRecordCAS, deleteGameRecord } from './_lib/store.mjs';
import {
  EngineError,
  createRoom,
  joinRoom,
  reconnectRoom,
  disconnectRoom,
  heartbeatRoom,
  startGame,
  rollTurnSelection,
  confirmTurnSelection,
  updateRoomSettings,
  joinSpectator,
  leaveSpectator,
  sendChatMessage,
  sendQuickReaction,
  requestRematch,
  startRematch,
  applyAction,
  refreshPresence,
  findSeatByToken,
  sanitizeRecordForClient
} from './_lib/engine.mjs';

const MAX_CAS_RETRIES = 6;

const CORS_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store, no-cache, must-revalidate',
  'X-Content-Type-Options': 'nosniff',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization'
};

const GAME_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,39}$/;
const RATE_LIMIT_BUCKETS = new Map();

const OP_RATE_LIMITS = {
  create: { windowMs: 60_000, max: 20 },
  join: { windowMs: 15_000, max: 25 },
  join_spectator: { windowMs: 15_000, max: 25 },
  reconnect: { windowMs: 15_000, max: 35 },
  action: { windowMs: 10_000, max: 80 },
  chat: { windowMs: 10_000, max: 20 },
  reaction: { windowMs: 10_000, max: 25 }
};

export function extractClientKey(req) {
  try {
    const fwd = req && req.headers && typeof req.headers.get === 'function'
      ? (req.headers.get('x-nf-client-connection-ip') || req.headers.get('x-forwarded-for') || '')
      : '';
    const first = String(fwd).split(',')[0].trim();
    return first || 'local';
  } catch {
    return 'local';
  }
}

export function enforceApiRateLimit(clientKey, op, now = Date.now()) {
  if (typeof process !== 'undefined' && process.env && process.env.MONOPOLY_DISABLE_RATE_LIMIT === '1') {
    return;
  }
  const rule = OP_RATE_LIMITS[op];
  if (!rule) return;
  const bucketKey = `${clientKey}:${op}`;
  let arr = RATE_LIMIT_BUCKETS.get(bucketKey);
  if (!arr) {
    arr = [];
    RATE_LIMIT_BUCKETS.set(bucketKey, arr);
  }
  const cutoff = now - rule.windowMs;
  while (arr.length > 0 && arr[0] <= cutoff) arr.shift();
  if (arr.length >= rule.max) {
    throw new EngineError('RATE_LIMITED', 'Too many requests. Please slow down and try again.', 429);
  }
  arr.push(now);
  if (RATE_LIMIT_BUCKETS.size > 2000) {
    const firstKey = RATE_LIMIT_BUCKETS.keys().next().value;
    if (firstKey) RATE_LIMIT_BUCKETS.delete(firstKey);
  }
}

export function resetApiRateLimitsForTest() {
  RATE_LIMIT_BUCKETS.clear();
}

function assertValidGameId(gameId) {
  const clean = typeof gameId === 'string' ? gameId.trim() : '';
  if (!GAME_ID_PATTERN.test(clean)) {
    throw new EngineError('INVALID_GAME_ID', 'Invalid room code format.', 400);
  }
  return clean;
}

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: CORS_HEADERS
  });
}

async function mutateWithCAS(gameId, mutator) {
  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
    const loaded = await loadGameRecord(gameId);
    if (!loaded) {
      throw new EngineError('GAME_NOT_FOUND', 'Game not found.', 404);
    }
    const result = mutator(loaded.data);
    if (result.skipWrite) {
      return result;
    }
    const saved = await saveGameRecordCAS(gameId, result.record, loaded.etag);
    if (saved.ok) {
      return result;
    }
    // CAS conflict: loop and reload fresh state
  }
  throw new EngineError('CONCURRENCY_CONFLICT', 'High contention updating game state. Please retry.', 409);
}

export async function handleGameApi(method, urlObj, body = {}, clientKey = 'local') {
  if (method === 'OPTIONS') {
    return { status: 204, body: null };
  }

  try {
    if (method === 'GET') {
      const rawGameId = urlObj.searchParams.get('gameId') || urlObj.searchParams.get('game') || '';
      const playerToken = urlObj.searchParams.get('playerToken') || '';
      const sinceVersionRaw = urlObj.searchParams.get('sinceVersion');
      const sinceVersion = sinceVersionRaw !== null && sinceVersionRaw !== '' ? Number(sinceVersionRaw) : null;

      if (!rawGameId) {
        return { status: 400, body: { ok: false, code: 'MISSING_GAME_ID', error: 'gameId query parameter is required.' } };
      }
      const gameId = assertValidGameId(rawGameId);

      const loaded = await loadGameRecord(gameId);
      if (!loaded) {
        return { status: 404, body: { ok: false, code: 'GAME_NOT_FOUND', error: 'Game not found.' } };
      }

      // Check for timed-out players on read; persist if presence changed
      const presenceChanged = refreshPresence(loaded.data, Date.now());
      if (presenceChanged) {
        loaded.data.version += 1;
        loaded.data.updatedAt = Date.now();
        await saveGameRecordCAS(gameId, loaded.data, loaded.etag).catch(() => {});
      }

      if (sinceVersion !== null && Number.isFinite(sinceVersion) && loaded.data.version === sinceVersion) {
        return {
          status: 200,
          body: {
            ok: true,
            unchanged: true,
            version: loaded.data.version
          }
        };
      }

      return {
        status: 200,
        body: {
          ok: true,
          unchanged: false,
          room: sanitizeRecordForClient(loaded.data, playerToken)
        }
      };
    }

    if (method === 'POST') {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new EngineError('INVALID_BODY', 'Request body must be a JSON object.', 400);
      }
      const op = typeof body.op === 'string' ? body.op.trim() : '';
      if (!op) {
        throw new EngineError('MISSING_OP', 'Operation (op) is required.', 400);
      }
      enforceApiRateLimit(clientKey, op);

      if (op === 'create') {
        const { record, playerToken, seatId } = createRoom({
          gameName: body.gameName,
          hostName: body.hostName,
          reservedNames: body.reservedNames,
          currency: body.currency,
          maxPlayers: body.maxPlayers,
          advancedRules: body.advancedRules,
          roomSettings: body.roomSettings
        });
        const saved = await saveGameRecordCAS(record.gameId, record, null);
        if (!saved.ok) {
          throw new EngineError('CREATE_CONFLICT', 'Failed to allocate unique game ID. Please retry.', 409);
        }
        return {
          status: 201,
          body: {
            ok: true,
            gameId: record.gameId,
            seatId,
            playerToken,
            room: sanitizeRecordForClient(record, playerToken)
          }
        };
      }

      const rawGameId = typeof body.gameId === 'string' ? body.gameId.trim() : '';
      if (!rawGameId) {
        throw new EngineError('MISSING_GAME_ID', 'gameId is required.', 400);
      }
      const gameId = assertValidGameId(rawGameId);

      if (op === 'join') {
        const res = await mutateWithCAS(gameId, record => {
          const joined = joinRoom(record, {
            playerName: body.playerName,
            preferredSeatId: body.preferredSeatId
          });
          return { ...joined, skipWrite: false };
        });
        return {
          status: 200,
          body: {
            ok: true,
            gameId: res.record.gameId,
            seatId: res.seatId,
            playerToken: res.playerToken,
            room: sanitizeRecordForClient(res.record, res.playerToken)
          }
        };
      }

      if (op === 'reconnect') {
        const res = await mutateWithCAS(gameId, record => {
          const rec = reconnectRoom(record, { playerToken: body.playerToken });
          return { ...rec, skipWrite: false };
        });
        return {
          status: 200,
          body: {
            ok: true,
            gameId: res.record.gameId,
            seatId: res.seatId,
            room: sanitizeRecordForClient(res.record, body.playerToken)
          }
        };
      }

      if (op === 'disconnect') {
        const res = await mutateWithCAS(gameId, record => {
          const rec = disconnectRoom(record, { playerToken: body.playerToken });
          return { ...rec, skipWrite: false };
        });
        return {
          status: 200,
          body: {
            ok: true,
            seatId: res.seatId,
            room: sanitizeRecordForClient(res.record, body.playerToken)
          }
        };
      }

      if (op === 'heartbeat') {
        const res = await mutateWithCAS(gameId, record => {
          const hb = heartbeatRoom(record, { playerToken: body.playerToken });
          return { record: hb.record, skipWrite: !hb.changed };
        });
        return {
          status: 200,
          body: {
            ok: true,
            version: res.record.version,
            room: sanitizeRecordForClient(res.record, body.playerToken)
          }
        };
      }

      if (op === 'start') {
        const res = await mutateWithCAS(gameId, record => {
          const started = startGame(record, {
            playerToken: body.playerToken,
            withTurnSelection: Boolean(body.withTurnSelection)
          });
          return { ...started, skipWrite: false };
        });
        return {
          status: 200,
          body: {
            ok: true,
            room: sanitizeRecordForClient(res.record, body.playerToken)
          }
        };
      }

      if (op === 'turn_sel_roll') {
        const res = await mutateWithCAS(gameId, record => {
          const out = rollTurnSelection(record, {
            playerToken: body.playerToken,
            _testDice: body._testDice || null
          });
          return { ...out, skipWrite: false };
        });
        return {
          status: 200,
          body: {
            ok: true,
            room: sanitizeRecordForClient(res.record, body.playerToken)
          }
        };
      }

      if (op === 'turn_sel_confirm') {
        const res = await mutateWithCAS(gameId, record => {
          const out = confirmTurnSelection(record, {
            playerToken: body.playerToken
          });
          return { ...out, skipWrite: false };
        });
        return {
          status: 200,
          body: {
            ok: true,
            room: sanitizeRecordForClient(res.record, body.playerToken)
          }
        };
      }

      if (op === 'update_settings') {
        const res = await mutateWithCAS(gameId, record => {
          const out = updateRoomSettings(record, {
            playerToken: body.playerToken,
            settings: body.settings || {},
            advancedRules: body.advancedRules || null,
            maxPlayers: body.maxPlayers
          });
          return { ...out, skipWrite: false };
        });
        return { status: 200, body: { ok: true, room: sanitizeRecordForClient(res.record, body.playerToken) } };
      }

      if (op === 'join_spectator') {
        const res = await mutateWithCAS(gameId, record => {
          const out = joinSpectator(record, { spectatorName: body.spectatorName });
          return { ...out, skipWrite: false };
        });
        return {
          status: 200,
          body: {
            ok: true,
            gameId: res.record.gameId,
            spectatorToken: res.spectatorToken,
            spectatorId: res.spectatorId,
            room: sanitizeRecordForClient(res.record, res.spectatorToken)
          }
        };
      }

      if (op === 'leave_spectator') {
        const res = await mutateWithCAS(gameId, record => {
          const out = leaveSpectator(record, { spectatorToken: body.spectatorToken || body.playerToken });
          return { ...out, skipWrite: false };
        });
        return { status: 200, body: { ok: true } };
      }

      if (op === 'send_chat') {
        const res = await mutateWithCAS(gameId, record => {
          const out = sendChatMessage(record, { playerToken: body.playerToken, text: body.text });
          return { ...out, skipWrite: false };
        });
        return { status: 200, body: { ok: true, room: sanitizeRecordForClient(res.record, body.playerToken) } };
      }

      if (op === 'send_reaction') {
        const res = await mutateWithCAS(gameId, record => {
          const out = sendQuickReaction(record, { playerToken: body.playerToken, reaction: body.reaction });
          return { ...out, skipWrite: false };
        });
        return { status: 200, body: { ok: true, room: sanitizeRecordForClient(res.record, body.playerToken) } };
      }

      if (op === 'request_rematch') {
        const res = await mutateWithCAS(gameId, record => {
          const out = requestRematch(record, { playerToken: body.playerToken, ready: body.ready !== false });
          return { ...out, skipWrite: false };
        });
        return { status: 200, body: { ok: true, room: sanitizeRecordForClient(res.record, body.playerToken) } };
      }

      if (op === 'start_rematch') {
        const res = await mutateWithCAS(gameId, record => {
          const out = startRematch(record, { playerToken: body.playerToken });
          return { ...out, skipWrite: false };
        });
        return { status: 200, body: { ok: true, room: sanitizeRecordForClient(res.record, body.playerToken) } };
      }

      if (op === 'delete') {
        const loaded = await loadGameRecord(gameId);
        if (!loaded) {
          throw new EngineError('GAME_NOT_FOUND', 'Game not found.', 404);
        }
        const seat = findSeatByToken(loaded.data, body.playerToken);
        if (!seat) {
          throw new EngineError('UNAUTHORIZED', 'Invalid player token.', 403);
        }
        if (seat.seatId !== loaded.data.hostSeatId) {
          throw new EngineError('NOT_HOST', 'Only the host can permanently delete this online game room.', 403);
        }
        await deleteGameRecord(gameId);
        return {
          status: 200,
          body: { ok: true, deleted: true, gameId }
        };
      }

      if (op === 'remove_saved_entry') {
        const loaded = await loadGameRecord(gameId);
        if (!loaded) {
          return { status: 200, body: { ok: true, removed: true, gameId } };
        }
        const seat = findSeatByToken(loaded.data, body.playerToken);
        if (!seat) {
          throw new EngineError('UNAUTHORIZED', 'Invalid player token.', 403);
        }
        return {
          status: 200,
          body: { ok: true, removed: true, gameId }
        };
      }

      if (op === 'action') {
        const res = await mutateWithCAS(gameId, record => {
          const out = applyAction(record, {
            playerToken: body.playerToken,
            action: body.action,
            payload: body.payload || {},
            txId: body.txId || null,
            expectedVersion: body.expectedVersion
          });
          return { ...out, skipWrite: Boolean(out.duplicate) };
        });
        return {
          status: 200,
          body: {
            ok: true,
            duplicate: Boolean(res.duplicate),
            room: sanitizeRecordForClient(res.record, body.playerToken)
          }
        };
      }

      throw new EngineError('UNKNOWN_OP', `Unsupported operation: ${op}`, 400);
    }

    return { status: 405, body: { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Only GET and POST are supported.' } };
  } catch (err) {
    if (err instanceof EngineError) {
      return {
        status: err.status,
        body: {
          ok: false,
          code: err.code,
          error: err.message,
          ...(err.extra || {})
        }
      };
    }
    return {
      status: 500,
      body: {
        ok: false,
        code: 'INTERNAL_ERROR',
        error: 'Unexpected server error.'
      }
    };
  }
}

/**
 * Netlify Functions v2 default export
 */
export default async function handler(req) {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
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
  const result = await handleGameApi(req.method, urlObj, body, extractClientKey(req));
  if (result.status === 204) {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  return jsonResponse(result.status, result.body);
}
