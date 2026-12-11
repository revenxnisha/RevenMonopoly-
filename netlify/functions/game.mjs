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
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization'
};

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

export async function handleGameApi(method, urlObj, body = {}) {
  if (method === 'OPTIONS') {
    return { status: 204, body: null };
  }

  try {
    if (method === 'GET') {
      const gameId = urlObj.searchParams.get('gameId') || urlObj.searchParams.get('game') || '';
      const playerToken = urlObj.searchParams.get('playerToken') || '';
      const sinceVersionRaw = urlObj.searchParams.get('sinceVersion');
      const sinceVersion = sinceVersionRaw !== null && sinceVersionRaw !== '' ? Number(sinceVersionRaw) : null;

      if (!gameId) {
        return { status: 400, body: { ok: false, code: 'MISSING_GAME_ID', error: 'gameId query parameter is required.' } };
      }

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
      const op = String(body.op || '').trim();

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

      const gameId = String(body.gameId || '').trim();
      if (!gameId) {
        throw new EngineError('MISSING_GAME_ID', 'gameId is required.', 400);
      }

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
        error: err && err.message ? err.message : 'Unexpected server error.'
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
  const result = await handleGameApi(req.method, urlObj, body);
  if (result.status === 204) {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  return jsonResponse(result.status, result.body);
}
