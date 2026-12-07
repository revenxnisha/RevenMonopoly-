import crypto from 'node:crypto';
import {
  COLOR_GROUPS,
  PLAYER_COLORS,
  BOARD_SPACES,
  CHANCE_CARDS,
  CHEST_CARDS,
  DEFAULT_ADVANCED_RULES,
  VALID_CURRENCIES
} from './boardData.mjs';

const MAX_PROCESSED_TX = 200;
const MAX_HISTORY_EVENTS = 150;

export function getDisconnectTimeoutMs() {
  const envVal = Number(process.env.MONOPOLY_DISCONNECT_MS);
  return Number.isFinite(envVal) && envVal >= 200 ? envVal : 60000;
}

export class EngineError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

function randomGameId() {
  return crypto.randomBytes(6).toString('base64url').replace(/[_-]/g, 'X');
}

function randomToken() {
  return crypto.randomBytes(24).toString('hex');
}

function safeTokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function shuffleCrypto(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function rollDie(testVal) {
  if (process.env.MONOPOLY_TEST_MODE === '1' && Number.isInteger(testVal) && testVal >= 1 && testVal <= 6) {
    return testVal;
  }
  return crypto.randomInt(1, 7);
}

function fmtMoney(state, amount) {
  const sym = (state && state.settings && state.settings.currency) || 'M$';
  return `${sym}${Number(amount || 0).toLocaleString('en-US')}`;
}

function logEvent(state, { playerId = null, action, category = 'system', details = '', cashDelta = null }) {
  const entry = {
    id: state.nextEventId++,
    turn: state.turnNumber,
    timestamp: new Date().toISOString(),
    playerId,
    action,
    category,
    details,
    cashDelta
  };
  state.history.push(entry);
  if (state.history.length > MAX_HISTORY_EVENTS) {
    state.history.splice(0, state.history.length - MAX_HISTORY_EVENTS);
  }
}

export function findSeatByToken(record, playerToken) {
  if (!record || !Array.isArray(record.seats) || !playerToken) return null;
  for (const s of record.seats) {
    if (s.playerToken && safeTokenEquals(s.playerToken, playerToken)) {
      return s;
    }
  }
  return null;
}

export function refreshPresence(record, now = Date.now()) {
  if (!record || !Array.isArray(record.seats)) return false;
  const timeoutMs = getDisconnectTimeoutMs();
  let changed = false;

  for (const s of record.seats) {
    if (s.joined && s.connected && s.lastSeenAt && (now - s.lastSeenAt > timeoutMs)) {
      s.connected = false;
      s.disconnectedAt = now;
      changed = true;
    }
  }

  // If current host is disconnected, promote the lowest-seatId connected player
  const hostSeat = record.seats.find(s => s.seatId === record.hostSeatId);
  if (!hostSeat || !hostSeat.joined || !hostSeat.connected) {
    const replacement = record.seats.find(s => s.joined && s.connected);
    if (replacement && replacement.seatId !== record.hostSeatId) {
      record.hostSeatId = replacement.seatId;
      changed = true;
      if (record.gameState) {
        logEvent(record.gameState, {
          playerId: replacement.seatId,
          action: 'Host Transferred',
          category: 'system',
          details: `${replacement.name} is now the room host.`
        });
      }
    }
  }

  return changed;
}

export function createRoom({ gameName, hostName, reservedNames = [], currency = 'M$', maxPlayers = 4, advancedRules = null }) {
  const cleanGameName = String(gameName || '').trim().slice(0, 60) || 'Online Monopoly Match';
  const cleanHostName = String(hostName || '').trim().slice(0, 32);
  if (!cleanHostName) {
    throw new EngineError('INVALID_NAME', 'Host name is required.', 400);
  }

  const count = Math.min(4, Math.max(2, Number(maxPlayers) || 4));
  const cur = VALID_CURRENCIES.includes(currency) ? currency : 'M$';
  const now = Date.now();
  const hostToken = randomToken();

  const seats = [];
  for (let i = 0; i < count; i++) {
    if (i === 0) {
      seats.push({
        seatId: 0,
        name: cleanHostName,
        reservedName: cleanHostName,
        color: PLAYER_COLORS[0],
        joined: true,
        connected: true,
        playerToken: hostToken,
        joinedAt: now,
        lastSeenAt: now,
        disconnectedAt: null
      });
    } else {
      const rName = String((reservedNames && reservedNames[i]) || '').trim().slice(0, 32) || null;
      seats.push({
        seatId: i,
        name: rName || '',
        reservedName: rName,
        color: PLAYER_COLORS[i],
        joined: false,
        connected: false,
        playerToken: null,
        joinedAt: null,
        lastSeenAt: null,
        disconnectedAt: null
      });
    }
  }

  const record = {
    gameId: randomGameId(),
    gameName: cleanGameName,
    status: 'waiting', // 'waiting' | 'playing' | 'ended'
    maxPlayers: count,
    currency: cur,
    advancedRules: { ...DEFAULT_ADVANCED_RULES, ...(advancedRules || {}) },
    hostSeatId: 0,
    version: 1,
    createdAt: now,
    updatedAt: now,
    seats,
    processedTxIds: [],
    gameState: null
  };

  return { record, playerToken: hostToken, seatId: 0 };
}

export function joinRoom(record, { playerName, preferredSeatId = null }) {
  if (!record) throw new EngineError('GAME_NOT_FOUND', 'Game not found.', 404);
  if (record.status !== 'waiting') {
    throw new EngineError('GAME_ALREADY_STARTED', 'This game has already started. Use your reconnect link/session if you were a player.', 409);
  }

  const cleanName = String(playerName || '').trim().slice(0, 32);
  if (!cleanName) {
    throw new EngineError('INVALID_NAME', 'Player name is required.', 400);
  }

  const unjoined = record.seats.filter(s => !s.joined);
  if (unjoined.length === 0) {
    throw new EngineError('GAME_FULL', 'GAME FULL: All 4 player seats are already taken.', 409);
  }

  // Prevent duplicate active player names
  if (record.seats.some(s => s.joined && s.name.toLowerCase() === cleanName.toLowerCase())) {
    throw new EngineError('DUPLICATE_NAME', `A player named "${cleanName}" has already joined this game.`, 409);
  }

  let targetSeat = null;
  if (preferredSeatId !== null && preferredSeatId !== undefined && preferredSeatId !== '') {
    const sid = Number(preferredSeatId);
    const seat = record.seats.find(s => s.seatId === sid);
    if (!seat) throw new EngineError('INVALID_SEAT', 'Selected seat does not exist.', 400);
    if (seat.joined) throw new EngineError('SEAT_TAKEN', `Seat ${sid + 1} is already taken.`, 409);
    if (seat.reservedName && seat.reservedName.toLowerCase() !== cleanName.toLowerCase()) {
      throw new EngineError('SEAT_RESERVED', `Seat ${sid + 1} is reserved for "${seat.reservedName}".`, 403);
    }
    targetSeat = seat;
  } else {
    // 1. Exact case-insensitive match on a reserved seat
    targetSeat = unjoined.find(s => s.reservedName && s.reservedName.toLowerCase() === cleanName.toLowerCase());
    // 2. Otherwise first open (unreserved) seat
    if (!targetSeat) {
      targetSeat = unjoined.find(s => !s.reservedName);
    }
    if (!targetSeat) {
      const names = unjoined.map(s => s.reservedName).filter(Boolean).join(', ');
      throw new EngineError('SEAT_RESERVED', `Remaining seats are reserved for: ${names}.`, 403);
    }
  }

  const now = Date.now();
  const token = randomToken();
  targetSeat.name = cleanName;
  targetSeat.joined = true;
  targetSeat.connected = true;
  targetSeat.playerToken = token;
  targetSeat.joinedAt = now;
  targetSeat.lastSeenAt = now;
  targetSeat.disconnectedAt = null;

  record.version += 1;
  record.updatedAt = now;

  return { record, playerToken: token, seatId: targetSeat.seatId };
}

export function reconnectRoom(record, { playerToken }) {
  if (!record) throw new EngineError('GAME_NOT_FOUND', 'Game not found.', 404);
  const seat = findSeatByToken(record, playerToken);
  if (!seat) {
    throw new EngineError('INVALID_TOKEN', 'Invalid or unauthorized player session token.', 403);
  }

  const now = Date.now();
  const wasDisconnected = !seat.connected;
  seat.connected = true;
  seat.lastSeenAt = now;
  seat.disconnectedAt = null;

  // If no host is connected, make this reconnecting seat host
  const curHost = record.seats.find(s => s.seatId === record.hostSeatId);
  if (!curHost || !curHost.connected) {
    record.hostSeatId = seat.seatId;
  }

  if (wasDisconnected) {
    record.version += 1;
    record.updatedAt = now;
    if (record.gameState) {
      logEvent(record.gameState, {
        playerId: seat.seatId,
        action: 'Player Reconnected',
        category: 'system',
        details: `${seat.name} reconnected to the game.`
      });
    }
  }

  return { record, seatId: seat.seatId };
}

export function disconnectRoom(record, { playerToken }) {
  if (!record) throw new EngineError('GAME_NOT_FOUND', 'Game not found.', 404);
  const seat = findSeatByToken(record, playerToken);
  if (!seat) throw new EngineError('UNAUTHORIZED', 'Invalid player token.', 403);

  const now = Date.now();
  seat.connected = false;
  seat.disconnectedAt = now;

  if (record.gameState) {
    logEvent(record.gameState, {
      playerId: seat.seatId,
      action: 'Player Disconnected',
      category: 'system',
      details: `${seat.name} disconnected. Their properties and cash are preserved.`
    });
  }

  // Transfer host if host disconnected
  if (record.hostSeatId === seat.seatId) {
    const nextHost = record.seats.find(s => s.joined && s.connected && s.seatId !== seat.seatId);
    if (nextHost) {
      record.hostSeatId = nextHost.seatId;
      if (record.gameState) {
        logEvent(record.gameState, {
          playerId: nextHost.seatId,
          action: 'Host Transferred',
          category: 'system',
          details: `${nextHost.name} became the new host.`
        });
      }
    }
  }

  record.version += 1;
  record.updatedAt = now;
  return { record, seatId: seat.seatId };
}

export function heartbeatRoom(record, { playerToken }) {
  if (!record) throw new EngineError('GAME_NOT_FOUND', 'Game not found.', 404);
  const seat = findSeatByToken(record, playerToken);
  if (!seat) throw new EngineError('UNAUTHORIZED', 'Invalid player token.', 403);

  const now = Date.now();
  let changed = false;
  if (!seat.connected) {
    seat.connected = true;
    seat.disconnectedAt = null;
    changed = true;
  }
  seat.lastSeenAt = now;
  if (refreshPresence(record, now)) {
    changed = true;
  }
  if (changed) {
    record.version += 1;
    record.updatedAt = now;
  }
  return { record, changed };
}

function buildInitialGameState(record, activeSeats, customDetails = null) {
  const players = activeSeats.map((s, idx) => ({
    id: idx,
    name: s.name,
    isAI: false,
    color: s.color,
    cash: 1500,
    position: 0,
    inJail: false,
    jailTurns: 0,
    goojfCards: [],
    bankrupt: false,
    stats: {
      rentEarned: 0,
      rentPaid: 0,
      auctionsWon: 0,
      tradesCompleted: 0,
      mortgageTransactions: 0,
      bankruptciesCaused: 0
    }
  }));

  const properties = {};
  for (const sp of BOARD_SPACES) {
    if (sp.type === 'property' || sp.type === 'railroad' || sp.type === 'utility') {
      properties[sp.index] = {
        ownerId: null,
        houses: 0,
        hotel: false,
        mortgaged: false
      };
    }
  }

  const gs = {
    version: 2,
    playerCount: players.length,
    phase: 'playing',
    paused: false,
    turnNumber: 1,
    roundNumber: 1,
    currentPlayerIndex: 0,
    turnState: 'WAITING_FOR_PLAYER',
    doublesCount: 0,
    hasRolledThisTurn: false,
    canRollAgain: false,
    lastDice: [1, 1],
    lastDiceTotal: 2,
    lastSpeedDie: null,
    pendingMrMonopolyMove: false,
    pendingTrade: null,
    lastTradeOutcome: null,
    tradeSeq: 0,
    moveSeq: 0,
    lastMovement: null,
    advancedRules: { ...DEFAULT_ADVANCED_RULES, ...(record.advancedRules || {}) },
    bank: { houses: 32, hotels: 12 },
    players,
    properties,
    chanceDeck: shuffleCrypto(CHANCE_CARDS.map(c => c.id)),
    chestDeck: shuffleCrypto(CHEST_CARDS.map(c => c.id)),
    activeModal: null,
    turnSequenceId: 1,
    aiActionCount: 0,
    pendingDebt: null,
    pendingCardQueue: [],
    pendingAuctionQueue: [],
    pendingTransferQueue: [],
    statusMessage: `${players[0].name}'s turn. Roll the dice to begin!`,
    winnerId: null,
    settings: {
      currency: record.currency || 'M$',
      sound: true,
      animations: true,
      aiDifficulty: 'medium'
    },
    history: [],
    nextEventId: 1
  };

  logEvent(gs, {
    playerId: null,
    action: 'Online Game Started',
    category: 'system',
    details: customDetails || `${players.length}-player online match "${record.gameName}" started: ${players.map(p => p.name).join(' → ')}`
  });
  for (const p of players) {
    logEvent(gs, {
      playerId: p.id,
      action: 'Initial Money Received',
      category: 'system',
      details: `${p.name} received ${fmtMoney(gs, 1500)} starting cash.`,
      cashDelta: 1500
    });
  }
  return gs;
}

export function startGame(record, { playerToken, withTurnSelection = false }) {
  if (!record) throw new EngineError('GAME_NOT_FOUND', 'Game not found.', 404);
  const seat = findSeatByToken(record, playerToken);
  if (!seat) throw new EngineError('UNAUTHORIZED', 'Invalid player token.', 403);
  if (seat.seatId !== record.hostSeatId) {
    throw new EngineError('NOT_HOST', 'Only the host can start the game.', 403);
  }
  if (record.status !== 'waiting') {
    throw new EngineError('ALREADY_STARTED', 'Game has already started.', 409);
  }

  const joinedSeats = record.seats.filter(s => s.joined);
  if (joinedSeats.length < 2) {
    throw new EngineError('NOT_ENOUGH_PLAYERS', 'At least 2 players must join before starting.', 400);
  }

  const activeSeats = joinedSeats.map((s, idx) => {
    s.seatId = idx;
    s.color = PLAYER_COLORS[idx];
    return s;
  });
  record.seats = activeSeats;
  record.hostSeatId = activeSeats.findIndex(s => s.playerToken && safeTokenEquals(s.playerToken, playerToken));
  if (record.hostSeatId < 0) record.hostSeatId = 0;

  if (withTurnSelection) {
    record.status = 'turn_selection';
    record.gameState = null;
    record.turnSelection = {
      entries: activeSeats.map((s, idx) => ({
        slot: idx,
        name: s.name,
        isAI: false,
        color: s.color,
        dice: null,
        total: null,
        tieDice: null,
        tieTotal: null,
        rank: null
      })),
      activeQueue: activeSeats.map((_, i) => i),
      queuePos: 0,
      isTieBreaker: false,
      finalOrder: null,
      lastDice: [1, 1],
      statusText: `${activeSeats[0].name} rolls first to determine the starting turn order!`
    };
    record.version += 1;
    record.updatedAt = Date.now();
    return { record };
  }

  record.status = 'playing';
  record.turnSelection = null;
  record.gameState = buildInitialGameState(record, activeSeats);
  record.version += 1;
  record.updatedAt = Date.now();
  return { record };
}

export function rollTurnSelection(record, { playerToken, _testDice = null }) {
  if (!record) throw new EngineError('GAME_NOT_FOUND', 'Game not found.', 404);
  const actorSeat = findSeatByToken(record, playerToken);
  if (!actorSeat) throw new EngineError('UNAUTHORIZED', 'Invalid player token.', 403);
  if (record.status !== 'turn_selection' || !record.turnSelection) {
    throw new EngineError('INVALID_STATE', 'Room is not in pre-game turn selection.', 409);
  }

  const now = Date.now();
  actorSeat.connected = true;
  actorSeat.lastSeenAt = now;
  actorSeat.disconnectedAt = null;

  const ts = record.turnSelection;
  if (ts.finalOrder) {
    throw new EngineError('TURN_ORDER_RESOLVED', 'Turn order is already decided. Waiting for host to start.', 409);
  }

  const activeSlot = ts.activeQueue[ts.queuePos];
  const entry = ts.entries[activeSlot];
  if (!entry || actorSeat.seatId !== activeSlot) {
    const activeName = entry ? entry.name : 'another player';
    throw new EngineError('NOT_YOUR_TURN', `It is ${activeName}'s turn to roll.`, 403);
  }

  const d1 = rollDie(_testDice && _testDice[0]);
  const d2 = rollDie(_testDice && _testDice[1]);
  const total = d1 + d2;
  ts.lastDice = [d1, d2];

  if (ts.isTieBreaker) {
    entry.tieDice = [d1, d2];
    entry.tieTotal = total;
  } else {
    entry.dice = [d1, d2];
    entry.total = total;
  }

  ts.queuePos += 1;
  if (ts.queuePos < ts.activeQueue.length) {
    const nextEntry = ts.entries[ts.activeQueue[ts.queuePos]];
    ts.statusText = `${entry.name} rolled ${d1} + ${d2} = ${total}. Now it's ${nextEntry.name}'s turn to roll!`;
  } else {
    const sorted = ts.entries.slice().sort((a, b) => {
      if (b.total !== a.total) return b.total - a.total;
      return (b.tieTotal || 0) - (a.tieTotal || 0);
    });
    const tiedSlots = [];
    for (let i = 0; i < sorted.length - 1; i++) {
      const a = sorted[i];
      const b = sorted[i + 1];
      if (a.total === b.total && (a.tieTotal || 0) === (b.tieTotal || 0)) {
        if (!tiedSlots.includes(a.slot)) tiedSlots.push(a.slot);
        if (!tiedSlots.includes(b.slot)) tiedSlots.push(b.slot);
      }
    }
    if (tiedSlots.length > 0) {
      ts.isTieBreaker = true;
      ts.activeQueue = tiedSlots;
      ts.queuePos = 0;
      tiedSlots.forEach(s => {
        ts.entries[s].tieDice = null;
        ts.entries[s].tieTotal = null;
      });
      const tiedNames = tiedSlots.map(s => ts.entries[s].name).join(' & ');
      ts.statusText = `Tie-Breaker Required! ${tiedNames} rolled the same total. Rolling tie-breaker now!`;
    } else {
      ts.finalOrder = sorted.map((e, idx) => ({ ...e, rank: idx + 1 }));
      ts.statusText = `${sorted[0].name} rolled highest (${sorted[0].total}) and will start the game!`;
    }
  }

  record.version += 1;
  record.updatedAt = now;
  return { record };
}

export function confirmTurnSelection(record, { playerToken }) {
  if (!record) throw new EngineError('GAME_NOT_FOUND', 'Game not found.', 404);
  const actorSeat = findSeatByToken(record, playerToken);
  if (!actorSeat) throw new EngineError('UNAUTHORIZED', 'Invalid player token.', 403);
  if (actorSeat.seatId !== record.hostSeatId) {
    throw new EngineError('NOT_HOST', 'Only the host can start the game.', 403);
  }
  if (record.status !== 'turn_selection' || !record.turnSelection) {
    throw new EngineError('INVALID_STATE', 'Room is not in pre-game turn selection.', 409);
  }
  const ts = record.turnSelection;
  if (!Array.isArray(ts.finalOrder) || ts.finalOrder.length !== record.seats.length) {
    throw new EngineError('TURN_ORDER_PENDING', 'All players must finish rolling before starting.', 409);
  }

  const hostToken = record.seats[record.hostSeatId]?.playerToken || playerToken;
  const reorderedSeats = ts.finalOrder.map((e, idx) => {
    const orig = record.seats[e.slot];
    return {
      ...orig,
      seatId: idx,
      color: PLAYER_COLORS[idx]
    };
  });
  record.seats = reorderedSeats;
  const newHostIdx = reorderedSeats.findIndex(s => s.playerToken && safeTokenEquals(s.playerToken, hostToken));
  record.hostSeatId = newHostIdx >= 0 ? newHostIdx : 0;

  const orderSummary = ts.finalOrder
    .map((e, i) => `#${i + 1} ${e.name} (${e.total}${e.tieTotal ? `, TB ${e.tieTotal}` : ''})`)
    .join(', ');

  record.gameState = buildInitialGameState(
    record,
    reorderedSeats,
    `${reorderedSeats.length}-player online match "${record.gameName}" started (Dice Order: ${orderSummary})`
  );
  record.status = 'playing';
  record.turnSelection = null;
  record.version += 1;
  record.updatedAt = Date.now();
  return { record };
}

/* =========================================================================
   MONOPOLY RULES HELPERS (SERVER-AUTHORITATIVE)
   ========================================================================= */

function getGroupSpaces(group) {
  return BOARD_SPACES.filter(sp => sp.type === 'property' && sp.group === group);
}

function ownsFullGroup(state, playerId, group) {
  const spaces = getGroupSpaces(group);
  return spaces.length > 0 && spaces.every(sp => state.properties[sp.index] && state.properties[sp.index].ownerId === playerId);
}

function groupHasAnyBuildings(state, group) {
  return getGroupSpaces(group).some(sp => {
    const p = state.properties[sp.index];
    return p && (p.houses > 0 || p.hotel);
  });
}

function groupHasAnyMortgaged(state, group) {
  return getGroupSpaces(group).some(sp => {
    const p = state.properties[sp.index];
    return p && p.mortgaged;
  });
}

function buildingLevel(prop) {
  return prop.hotel ? 5 : (prop.houses || 0);
}

function getUnmortgageCost(sp) {
  return sp.mortgage + Math.ceil(sp.mortgage / 10);
}

function calculateRent(state, spaceIdx, diceTotal, overrideMult = null) {
  const sp = BOARD_SPACES[spaceIdx];
  const prop = state.properties[spaceIdx];
  if (!sp || !prop || prop.ownerId === null || prop.mortgaged) return 0;

  if (sp.type === 'property') {
    if (prop.hotel) return sp.rents[5];
    if (prop.houses > 0) return sp.rents[prop.houses];
    const base = sp.rents[0];
    return ownsFullGroup(state, prop.ownerId, sp.group) ? base * 2 : base;
  }

  if (sp.type === 'railroad') {
    const ownedRR = BOARD_SPACES.filter(s => s.type === 'railroad' && state.properties[s.index].ownerId === prop.ownerId && !state.properties[s.index].mortgaged).length;
    const base = 25 * Math.pow(2, Math.max(0, ownedRR - 1));
    return overrideMult ? base * overrideMult : base;
  }

  if (sp.type === 'utility') {
    const ownedUtil = BOARD_SPACES.filter(s => s.type === 'utility' && state.properties[s.index].ownerId === prop.ownerId && !state.properties[s.index].mortgaged).length;
    const mult = overrideMult || (ownedUtil >= 2 ? 10 : 4);
    return diceTotal * mult;
  }

  return 0;
}

function chargePlayer(state, debtorId, creditorId, amount, reason) {
  const debtor = state.players[debtorId];
  if (!debtor || debtor.bankrupt || amount <= 0) return true;

  if (debtor.cash >= amount) {
    debtor.cash -= amount;
    if (creditorId !== 'bank' && state.players[creditorId]) {
      state.players[creditorId].cash += amount;
      state.players[creditorId].stats.rentEarned += amount;
      debtor.stats.rentPaid += amount;
    }
    logEvent(state, {
      playerId: debtorId,
      action: 'Payment',
      category: 'money',
      details: `${debtor.name} paid ${fmtMoney(state, amount)} (${reason}).`,
      cashDelta: -amount
    });
    return true;
  }

  state.pendingDebt = {
    debtorId,
    creditorId,
    amount,
    reason
  };
  state.statusMessage = `${debtor.name} owes ${fmtMoney(state, amount)} (${reason})! Raise funds or declare bankruptcy.`;
  logEvent(state, {
    playerId: debtorId,
    action: 'Insufficient Funds',
    category: 'money',
    details: `${debtor.name} owes ${fmtMoney(state, amount)} for ${reason} (cash: ${fmtMoney(state, debtor.cash)}).`
  });
  return false;
}

function recordMovement(state, { roomId, playerId, fromPos, toPos, steps, dice = null, passedGo = false, reason = 'dice', now = Date.now() }) {
  state.moveSeq = (state.moveSeq || 0) + 1;
  state.lastMovement = {
    eventId: `mv_${roomId || 'room'}_${state.moveSeq}_${now}`,
    roomId: roomId || null,
    playerId,
    fromPos,
    toPos,
    steps,
    dice: Array.isArray(dice) ? [dice[0], dice[1]] : null,
    passedGo: Boolean(passedGo),
    reason,
    timestamp: now
  };
}

function sendToJail(state, player) {
  const prevPos = player ? player.position : 0;
  player.position = 10;
  player.inJail = true;
  player.jailTurns = 0;
  recordMovement(state, { roomId: state.roomId || null, playerId: player.id, fromPos: prevPos, toPos: 10, steps: null, reason: 'jail' });
  state.doublesCount = 0;
  state.canRollAgain = false;
  state.hasRolledThisTurn = true;
  state.statusMessage = `${player.name} was sent to Jail!`;
  logEvent(state, {
    playerId: player.id,
    action: 'Sent to Jail',
    category: 'jail',
    details: `${player.name} was sent directly to Jail.`
  });
}

function checkWinner(record) {
  const state = record.gameState;
  const active = state.players.filter(p => !p.bankrupt);
  if (active.length === 1) {
    state.phase = 'ended';
    state.winnerId = active[0].id;
    state.activeModal = null;
    state.pendingDebt = null;
    state.statusMessage = `${active[0].name} wins the game!`;
    record.status = 'ended';
    logEvent(state, {
      playerId: active[0].id,
      action: 'Game Won',
      category: 'system',
      details: `${active[0].name} is the last player standing and wins the match!`
    });
    return true;
  }
  return false;
}

function drawCardFromDeck(state, deckType, player) {
  const deck = deckType === 'chance' ? state.chanceDeck : state.chestDeck;
  const catalog = deckType === 'chance' ? CHANCE_CARDS : CHEST_CARDS;
  if (deck.length === 0) {
    deck.push(...shuffleCrypto(catalog.map(c => c.id)));
  }
  const cardId = deck.shift();
  const card = catalog.find(c => c.id === cardId) || catalog[0];
  if (card.action !== 'goojf') {
    deck.push(cardId);
  }
  state.activeModal = {
    type: 'card',
    data: {
      deck: deckType,
      card,
      playerId: player.id
    }
  };
  state.statusMessage = `${player.name} drew a ${deckType === 'chance' ? 'Chance' : 'Community Chest'} card: ${card.title}`;
  logEvent(state, {
    playerId: player.id,
    action: deckType === 'chance' ? 'Chance Card' : 'Community Chest Card',
    category: 'card',
    details: `${player.name} drew "${card.title}" — ${card.text}`
  });
}

function handleLanding(state, player, diceTotal, specialRentMult = null) {
  const sp = BOARD_SPACES[player.position];
  if (!sp) return;

  if (sp.type === 'property' || sp.type === 'railroad' || sp.type === 'utility') {
    const prop = state.properties[sp.index];
    if (prop.ownerId === null) {
      state.activeModal = {
        type: 'buy',
        data: { spaceIndex: sp.index, playerId: player.id }
      };
      state.statusMessage = `${player.name} landed on ${sp.name} (${fmtMoney(state, sp.price)}). Buy or Decline (Auction)?`;
    } else if (prop.ownerId !== player.id) {
      if (prop.mortgaged) {
        state.statusMessage = `${player.name} landed on ${sp.name} (Mortgaged — no rent due).`;
      } else {
        const owner = state.players[prop.ownerId];
        if (state.advancedRules.noRentInJail && owner.inJail) {
          state.statusMessage = `${owner.name} is in Jail — no rent collected on ${sp.name}.`;
        } else {
          const rent = calculateRent(state, sp.index, diceTotal, specialRentMult);
          if (chargePlayer(state, player.id, owner.id, rent, `Rent at ${sp.name}`)) {
            state.statusMessage = `${player.name} paid ${fmtMoney(state, rent)} rent to ${owner.name} for ${sp.name}.`;
          }
        }
      }
    } else {
      state.statusMessage = `${player.name} landed on their own property (${sp.name}).`;
    }
    return;
  }

  if (sp.type === 'tax') {
    const taxAmt = Number(sp.taxAmount ?? sp.amount ?? 0);
    if (chargePlayer(state, player.id, 'bank', taxAmt, sp.name)) {
      state.statusMessage = `${player.name} paid ${fmtMoney(state, taxAmt)} for ${sp.name}.`;
    }
    return;
  }

  if (sp.type === 'gotojail') {
    sendToJail(state, player);
    return;
  }

  if (sp.type === 'chance') {
    drawCardFromDeck(state, 'chance', player);
    return;
  }

  if (sp.type === 'chest') {
    drawCardFromDeck(state, 'chest', player);
    return;
  }

  state.statusMessage = `${player.name} landed on ${sp.name}.`;
}

function startAuction(state, spaceIndex) {
  const activeBidders = state.players.filter(p => !p.bankrupt).map(p => p.id);
  const sp = BOARD_SPACES[spaceIndex];
  state.activeModal = {
    type: 'auction',
    data: {
      spaceIndex,
      highestBid: 0,
      highestBidderId: null,
      activeBidderIds: activeBidders,
      currentBidderIdx: 0,
      passedIds: []
    }
  };
  state.statusMessage = `Auction started for ${sp.name}! ${state.players[activeBidders[0]].name} to bid or pass.`;
  logEvent(state, {
    playerId: null,
    action: 'Auction Started',
    category: 'auction',
    details: `Auction began for ${sp.name}.`
  });
}

function finalizeAuction(state) {
  const auc = state.activeModal && state.activeModal.data;
  if (!auc) return;
  const sp = BOARD_SPACES[auc.spaceIndex];
  if (auc.highestBidderId !== null && auc.highestBid > 0) {
    const winner = state.players[auc.highestBidderId];
    winner.cash -= auc.highestBid;
    winner.stats.auctionsWon += 1;
    state.properties[auc.spaceIndex].ownerId = winner.id;
    state.statusMessage = `${winner.name} won the auction for ${sp.name} at ${fmtMoney(state, auc.highestBid)}!`;
    logEvent(state, {
      playerId: winner.id,
      action: 'Auction Won',
      category: 'auction',
      details: `${winner.name} bought ${sp.name} at auction for ${fmtMoney(state, auc.highestBid)}.`,
      cashDelta: -auc.highestBid
    });
  } else {
    state.statusMessage = `No bids placed for ${sp.name}; it remains unowned.`;
    logEvent(state, {
      playerId: null,
      action: 'Auction Unsold',
      category: 'auction',
      details: `${sp.name} received no bids and remains with the Bank.`
    });
  }
  state.activeModal = null;
  if (state.pendingAuctionQueue.length > 0) {
    const nextIdx = state.pendingAuctionQueue.shift();
    startAuction(state, nextIdx);
  }
}

function computeTurnState(state) {
  if (!state || state.phase === 'ended') return 'GAME_OVER';
  if (state.activeModal) {
    if (state.activeModal.type === 'buy') return 'PROPERTY_PURCHASE_PENDING';
    if (state.activeModal.type === 'auction') return 'AUCTION_PENDING';
    if (state.activeModal.type === 'card') return 'CARD_ACTION_PENDING';
  }
  if (state.pendingDebt) return 'PAYMENT_PENDING';
  if (state.hasRolledThisTurn && state.canRollAgain) return 'EXTRA_ROLL_AVAILABLE';
  if (state.hasRolledThisTurn && !state.canRollAgain) return 'TURN_COMPLETE';
  return 'WAITING_FOR_PLAYER';
}

function syncTurnState(state) {
  if (state) state.turnState = computeTurnState(state);
  return state ? state.turnState : 'GAME_OVER';
}

function advanceTurn(state) {
  const count = state.players.length;
  let next = (state.currentPlayerIndex + 1) % count;
  let guard = 0;
  while (state.players[next].bankrupt && guard < count) {
    next = (next + 1) % count;
    guard++;
  }
  if (next <= state.currentPlayerIndex) {
    state.roundNumber += 1;
  }
  state.currentPlayerIndex = next;
  state.turnNumber += 1;
  state.turnSequenceId += 1;
  state.doublesCount = 0;
  state.hasRolledThisTurn = false;
  state.canRollAgain = false;
  state.statusMessage = `${state.players[next].name}'s turn. Roll the dice!`;
  syncTurnState(state);
}

function executeCardEffect(state, player, card) {
  state.activeModal = null;

  if (card.action === 'receive') {
    player.cash += card.amount;
    state.statusMessage = `${player.name} received ${fmtMoney(state, card.amount)} (${card.title}).`;
    logEvent(state, { playerId: player.id, action: card.title, category: 'card', details: card.text, cashDelta: card.amount });
    return;
  }

  if (card.action === 'pay') {
    chargePlayer(state, player.id, 'bank', card.amount, card.title);
    return;
  }

  if (card.action === 'goojf') {
    player.goojfCards.push(card.id.startsWith('ch') ? 'chance' : 'chest');
    state.statusMessage = `${player.name} kept a Get Out of Jail Free card!`;
    return;
  }

  if (card.action === 'gotojail') {
    sendToJail(state, player);
    return;
  }

  if (card.action === 'move_to') {
    const prevPos = player.position;
    const passedGo = card.collectGo && card.target <= prevPos && prevPos !== 0;
    const forwardSteps = (card.target - prevPos + 40) % 40;
    player.position = card.target;
    recordMovement(state, { roomId: state.roomId || null, playerId: player.id, fromPos: prevPos, toPos: card.target, steps: forwardSteps, passedGo, reason: 'card' });
    if (passedGo || (card.collectGo && card.target === 0)) {
      player.cash += 200;
      logEvent(state, { playerId: player.id, action: 'Passed GO', category: 'money', details: `${player.name} collected ${fmtMoney(state, 200)} passing GO.`, cashDelta: 200 });
    }
    handleLanding(state, player, state.lastDiceTotal);
    return;
  }

  if (card.action === 'move_rel') {
    const prevPos = player.position;
    const nextPos = (prevPos + card.steps + 40) % 40;
    player.position = nextPos;
    recordMovement(state, { roomId: state.roomId || null, playerId: player.id, fromPos: prevPos, toPos: nextPos, steps: card.steps, passedGo: false, reason: 'card' });
    handleLanding(state, player, state.lastDiceTotal);
    return;
  }

  if (card.action === 'nearest_rr' || card.action === 'nearest_util') {
    const type = card.action === 'nearest_rr' ? 'railroad' : 'utility';
    let pos = player.position;
    let passedGo = false;
    for (let i = 1; i <= 40; i++) {
      const next = (pos + i) % 40;
      if (next === 0) passedGo = true;
      if (BOARD_SPACES[next].type === type) {
        player.position = next;
        recordMovement(state, { roomId: state.roomId || null, playerId: player.id, fromPos: pos, toPos: next, steps: i, passedGo, reason: 'card' });
        break;
      }
    }
    if (passedGo) {
      player.cash += 200;
      logEvent(state, { playerId: player.id, action: 'Passed GO', category: 'money', details: `${player.name} collected ${fmtMoney(state, 200)} passing GO.`, cashDelta: 200 });
    }
    handleLanding(state, player, state.lastDiceTotal, type === 'railroad' ? 2 : 10);
    return;
  }

  if (card.action === 'repairs') {
    let total = 0;
    for (const [idxStr, prop] of Object.entries(state.properties)) {
      if (prop.ownerId === player.id) {
        if (prop.hotel) total += card.hotelCost;
        else total += (prop.houses || 0) * card.houseCost;
      }
    }
    if (total > 0) {
      chargePlayer(state, player.id, 'bank', total, card.title);
    } else {
      state.statusMessage = `${player.name} has no buildings to repair.`;
    }
    return;
  }

  if (card.action === 'pay_each') {
    const others = state.players.filter(p => !p.bankrupt && p.id !== player.id);
    const total = others.length * card.amount;
    if (player.cash >= total) {
      player.cash -= total;
      for (const o of others) o.cash += card.amount;
      state.statusMessage = `${player.name} paid ${fmtMoney(state, card.amount)} to each player.`;
    } else {
      chargePlayer(state, player.id, 'bank', total, card.title);
    }
    return;
  }

  if (card.action === 'collect_each') {
    const others = state.players.filter(p => !p.bankrupt && p.id !== player.id);
    let collected = 0;
    for (const o of others) {
      const paid = Math.min(o.cash, card.amount);
      o.cash -= paid;
      player.cash += paid;
      collected += paid;
    }
    state.statusMessage = `${player.name} collected ${fmtMoney(state, collected)} from other players.`;
  }
}

/* =========================================================================
   MAIN AUTHORITATIVE ACTION DISPATCHER
   ========================================================================= */

export function applyAction(record, { playerToken, action, payload = {}, txId = null, expectedVersion = null }) {
  if (!record) throw new EngineError('GAME_NOT_FOUND', 'Game not found.', 404);

  const actorSeat = findSeatByToken(record, playerToken);
  if (!actorSeat) {
    throw new EngineError('UNAUTHORIZED', 'Invalid or missing player token.', 403);
  }

  // Idempotency check BEFORE version check so retried identical txIds succeed cleanly without double-execution
  if (txId && record.processedTxIds.includes(txId)) {
    return { record, duplicate: true, seatId: actorSeat.seatId };
  }

  // Optimistic concurrency check
  if (expectedVersion !== null && expectedVersion !== undefined && Number(expectedVersion) !== record.version) {
    throw new EngineError(
      'VERSION_CONFLICT',
      `State version mismatch (expected ${expectedVersion}, current ${record.version}). Refresh and retry.`,
      409,
      { currentVersion: record.version }
    );
  }

  if (record.status !== 'playing' || !record.gameState) {
    throw new EngineError('GAME_NOT_PLAYING', 'Game is not currently active.', 409);
  }

  const state = record.gameState;
  const actorId = actorSeat.seatId;
  const actor = state.players[actorId];
  if (!actor) throw new EngineError('UNAUTHORIZED', 'Player seat not found in game.', 403);

  const now = Date.now();
  actorSeat.connected = true;
  actorSeat.lastSeenAt = now;
  actorSeat.disconnectedAt = null;

  if (action === 'toggle_pause') {
    if (actorId !== record.hostSeatId) {
      throw new EngineError('NOT_HOST', 'Only the host can pause or resume the game.', 403);
    }
    state.paused = !state.paused;
    state.statusMessage = state.paused ? `Game paused by ${actor.name}.` : `Game resumed by ${actor.name}.`;
    logEvent(state, { playerId: actorId, action: state.paused ? 'Game Paused' : 'Game Resumed', category: 'system', details: state.statusMessage });
    return commitTx(record, txId, actorId, now);
  }

  if (state.paused) {
    throw new EngineError('GAME_PAUSED', 'The game is currently paused.', 409);
  }
  if (state.phase === 'ended') {
    throw new EngineError('GAME_ENDED', 'The game has already ended.', 409);
  }
  if (actor.bankrupt) {
    throw new EngineError('PLAYER_BANKRUPT', 'Bankrupt players cannot perform actions.', 403);
  }

  function assertAuthoritativeTurn() {
    const activePlayer = state.players[state.currentPlayerIndex];
    if (!activePlayer || state.currentPlayerIndex !== actorId || activePlayer.id !== actorId) {
      const activeName = activePlayer ? activePlayer.name : 'another player';
      throw new EngineError('NOT_YOUR_TURN', `It is ${activeName}'s turn.`, 403);
    }
    if (activePlayer.bankrupt) {
      throw new EngineError('PLAYER_BANKRUPT', 'Bankrupt players cannot take turns.', 403);
    }
  }

  switch (action) {
    case 'roll_dice': {
      assertAuthoritativeTurn();
      if (state.pendingDebt) throw new EngineError('PENDING_DEBT', 'Resolve pending debt before rolling.', 409);
      if (state.activeModal) throw new EngineError('MODAL_ACTIVE', 'Resolve the active prompt before rolling.', 409);
      if (state.hasRolledThisTurn && !state.canRollAgain) {
        throw new EngineError('ALREADY_ROLLED', 'You have already rolled this turn.', 409);
      }

      const d1 = rollDie(payload && payload._testDice && payload._testDice[0]);
      const d2 = rollDie(payload && payload._testDice && payload._testDice[1]);
      const total = d1 + d2;
      const isDoubles = d1 === d2;

      state.lastDice = [d1, d2];
      state.lastDiceTotal = total;
      state.hasRolledThisTurn = true;
      state.canRollAgain = false;

      logEvent(state, {
        playerId: actorId,
        action: 'Rolled Dice',
        category: 'turn',
        details: `${actor.name} rolled ${d1} + ${d2} = ${total}${isDoubles ? ' (DOUBLES!)' : ''}.`
      });

      if (actor.inJail) {
        if (isDoubles) {
          actor.inJail = false;
          actor.jailTurns = 0;
          const prevPos = actor.position;
          const nextPos = (prevPos + total) % 40;
          actor.position = nextPos;
          recordMovement(state, { roomId: record.gameId, playerId: actorId, fromPos: prevPos, toPos: nextPos, steps: total, dice: [d1, d2], passedGo: false, reason: 'dice', now });
          logEvent(state, { playerId: actorId, action: 'Escaped Jail', category: 'jail', details: `${actor.name} rolled doubles to leave Jail!` });
          handleLanding(state, actor, total);
        } else {
          actor.jailTurns += 1;
          if (actor.jailTurns >= 3) {
            actor.inJail = false;
            actor.jailTurns = 0;
            if (chargePlayer(state, actorId, 'bank', 50, 'Mandatory 3rd-turn Jail fine')) {
              const prevPos = actor.position;
              const nextPos = (prevPos + total) % 40;
              actor.position = nextPos;
              recordMovement(state, { roomId: record.gameId, playerId: actorId, fromPos: prevPos, toPos: nextPos, steps: total, dice: [d1, d2], passedGo: false, reason: 'dice', now });
              handleLanding(state, actor, total);
            }
          } else {
            state.statusMessage = `${actor.name} did not roll doubles and remains in Jail (attempt ${actor.jailTurns}/3).`;
          }
        }
        break;
      }

      if (isDoubles) {
        state.doublesCount += 1;
        if (state.doublesCount >= 3) {
          sendToJail(state, actor);
          break;
        }
        state.canRollAgain = true;
      } else {
        state.doublesCount = 0;
      }

      const oldPos = actor.position;
      const newPos = (oldPos + total) % 40;
      const passedGo = newPos < oldPos;
      actor.position = newPos;
      recordMovement(state, { roomId: record.gameId, playerId: actorId, fromPos: oldPos, toPos: newPos, steps: total, dice: [d1, d2], passedGo, reason: 'dice', now });
      if (passedGo) {
        actor.cash += 200;
        logEvent(state, {
          playerId: actorId,
          action: 'Passed GO',
          category: 'money',
          details: `${actor.name} passed GO and collected ${fmtMoney(state, 200)}.`,
          cashDelta: 200
        });
      }

      handleLanding(state, actor, total);
      break;
    }

    case 'pay_jail_fine': {
      assertAuthoritativeTurn();
      if (!actor.inJail) throw new EngineError('NOT_IN_JAIL', 'You are not in Jail.', 409);
      if (state.hasRolledThisTurn) throw new EngineError('ALREADY_ROLLED', 'Cannot pay Jail fine after rolling.', 409);
      if (actor.cash < 50) throw new EngineError('INSUFFICIENT_FUNDS', 'You need 50 to pay the Jail fine.', 400);

      actor.cash -= 50;
      actor.inJail = false;
      actor.jailTurns = 0;
      state.statusMessage = `${actor.name} paid ${fmtMoney(state, 50)} to leave Jail. Roll the dice!`;
      logEvent(state, { playerId: actorId, action: 'Paid Jail Fine', category: 'jail', details: `${actor.name} paid ${fmtMoney(state, 50)} to exit Jail.`, cashDelta: -50 });
      break;
    }

    case 'use_goojf': {
      assertAuthoritativeTurn();
      if (!actor.inJail) throw new EngineError('NOT_IN_JAIL', 'You are not in Jail.', 409);
      if (actor.goojfCards.length === 0) throw new EngineError('NO_CARD', 'You do not have a Get Out of Jail Free card.', 400);

      const deckType = actor.goojfCards.shift();
      if (deckType === 'chance') state.chanceDeck.push('ch7');
      else state.chestDeck.push('cc5');
      actor.inJail = false;
      actor.jailTurns = 0;
      state.statusMessage = `${actor.name} used a Get Out of Jail Free card! Roll the dice!`;
      logEvent(state, { playerId: actorId, action: 'Used Jail Free Card', category: 'jail', details: `${actor.name} used a Get Out of Jail Free card.` });
      break;
    }

    case 'buy_property': {
      if (payload && payload.gameId && String(payload.gameId) !== String(record.gameId)) {
        throw new EngineError('ROOM_MISMATCH', 'Action does not belong to this game room.', 403);
      }
      if (!state.activeModal || state.activeModal.type !== 'buy') {
        throw new EngineError('NO_BUY_OFFER', 'No property purchase is currently pending.', 409);
      }
      if (state.activeModal.data.playerId !== actorId || state.currentPlayerIndex !== actorId) {
        throw new EngineError('UNAUTHORIZED', 'Only the active player can buy this property.', 403);
      }
      const spaceIdx = state.activeModal.data.spaceIndex;
      if (payload && payload.spaceIndex !== undefined && Number(payload.spaceIndex) !== spaceIdx) {
        throw new EngineError('PROPERTY_MISMATCH', 'Property does not match the pending purchase prompt.', 409);
      }
      const sp = BOARD_SPACES[spaceIdx];
      const prop = state.properties[spaceIdx];
      if (!sp || (sp.type !== 'property' && sp.type !== 'railroad' && sp.type !== 'utility')) {
        throw new EngineError('NOT_PURCHASABLE', 'This space cannot be purchased.', 400);
      }
      if (!prop || prop.ownerId !== null) {
        throw new EngineError('ALREADY_OWNED', 'This property is already owned.', 409);
      }
      if (actor.cash < sp.price) {
        throw new EngineError('INSUFFICIENT_FUNDS', `Need ${fmtMoney(state, sp.price)} to buy ${sp.name}.`, 400);
      }
      actor.cash -= sp.price;
      prop.ownerId = actorId;
      state.activeModal = null;
      state.statusMessage = `${actor.name} bought ${sp.name} for ${fmtMoney(state, sp.price)}!`;
      logEvent(state, {
        playerId: actorId,
        action: 'Bought Property',
        category: 'property',
        details: `${actor.name} purchased ${sp.name} for ${fmtMoney(state, sp.price)}.`,
        cashDelta: -sp.price
      });
      break;
    }

    case 'decline_property': {
      if (payload && payload.gameId && String(payload.gameId) !== String(record.gameId)) {
        throw new EngineError('ROOM_MISMATCH', 'Action does not belong to this game room.', 403);
      }
      if (!state.activeModal || state.activeModal.type !== 'buy') {
        throw new EngineError('NO_BUY_OFFER', 'No property purchase is currently pending.', 409);
      }
      if (state.activeModal.data.playerId !== actorId || state.currentPlayerIndex !== actorId) {
        throw new EngineError('UNAUTHORIZED', 'Only the active player can decline this property.', 403);
      }
      const spaceIdx = state.activeModal.data.spaceIndex;
      if (payload && payload.spaceIndex !== undefined && Number(payload.spaceIndex) !== spaceIdx) {
        throw new EngineError('PROPERTY_MISMATCH', 'Property does not match the pending purchase prompt.', 409);
      }
      state.activeModal = null;
      if (state.advancedRules.auctionOnDecline !== false) {
        startAuction(state, spaceIdx);
      } else {
        state.statusMessage = `${actor.name} declined ${BOARD_SPACES[spaceIdx].name}.`;
      }
      break;
    }

    case 'auction_bid': {
      if (!state.activeModal || state.activeModal.type !== 'auction') {
        throw new EngineError('NO_AUCTION', 'No auction is active.', 409);
      }
      const auc = state.activeModal.data;
      const currentBidderId = auc.activeBidderIds[auc.currentBidderIdx];
      if (currentBidderId !== actorId) {
        throw new EngineError('NOT_YOUR_BID', `It is ${state.players[currentBidderId].name}'s turn to bid.`, 403);
      }
      const amount = Math.floor(Number(payload.amount));
      if (!Number.isFinite(amount) || amount <= auc.highestBid) {
        throw new EngineError('INVALID_BID', `Bid must be greater than ${fmtMoney(state, auc.highestBid)}.`, 400);
      }
      if (amount > actor.cash) {
        throw new EngineError('INSUFFICIENT_FUNDS', 'Bid exceeds your available cash.', 400);
      }

      auc.highestBid = amount;
      auc.highestBidderId = actorId;
      logEvent(state, {
        playerId: actorId,
        action: 'Auction Bid',
        category: 'auction',
        details: `${actor.name} bid ${fmtMoney(state, amount)} on ${BOARD_SPACES[auc.spaceIndex].name}.`
      });

      if (auc.activeBidderIds.length === 1) {
        finalizeAuction(state);
      } else {
        auc.currentBidderIdx = (auc.currentBidderIdx + 1) % auc.activeBidderIds.length;
        const nextBidder = state.players[auc.activeBidderIds[auc.currentBidderIdx]];
        state.statusMessage = `${actor.name} bid ${fmtMoney(state, amount)}. ${nextBidder.name} to bid or pass.`;
      }
      break;
    }

    case 'auction_pass': {
      if (!state.activeModal || state.activeModal.type !== 'auction') {
        throw new EngineError('NO_AUCTION', 'No auction is active.', 409);
      }
      const auc = state.activeModal.data;
      const currentBidderId = auc.activeBidderIds[auc.currentBidderIdx];
      if (currentBidderId !== actorId) {
        throw new EngineError('NOT_YOUR_BID', 'Not your turn to bid or pass.', 403);
      }

      auc.passedIds.push(actorId);
      auc.activeBidderIds.splice(auc.currentBidderIdx, 1);

      if (auc.activeBidderIds.length === 0) {
        finalizeAuction(state);
      } else if (auc.activeBidderIds.length === 1 && auc.highestBidderId === auc.activeBidderIds[0]) {
        finalizeAuction(state);
      } else {
        auc.currentBidderIdx = auc.currentBidderIdx % auc.activeBidderIds.length;
        const nextBidder = state.players[auc.activeBidderIds[auc.currentBidderIdx]];
        state.statusMessage = `${actor.name} passed. ${nextBidder.name} to bid or pass.`;
      }
      break;
    }

    case 'apply_card': {
      if (!state.activeModal || state.activeModal.type !== 'card') {
        throw new EngineError('NO_CARD', 'No card prompt is active.', 409);
      }
      if (state.activeModal.data.playerId !== actorId) {
        throw new EngineError('UNAUTHORIZED', 'Only the player who drew the card can apply it.', 403);
      }
      executeCardEffect(state, actor, state.activeModal.data.card);
      break;
    }

    case 'build': {
      const spaceIdx = Number(payload.spaceIndex);
      const sp = BOARD_SPACES[spaceIdx];
      const prop = state.properties[spaceIdx];
      if (!sp || sp.type !== 'property' || !prop) throw new EngineError('INVALID_PROPERTY', 'Cannot build on this space.', 400);
      if (prop.ownerId !== actorId) throw new EngineError('NOT_OWNER', 'You do not own this property.', 403);
      if (!ownsFullGroup(state, actorId, sp.group)) throw new EngineError('NO_MONOPOLY', 'You must own the entire color group to build.', 400);
      if (groupHasAnyMortgaged(state, sp.group)) throw new EngineError('GROUP_MORTGAGED', 'Cannot build while any property in this color group is mortgaged.', 400);
      if (prop.hotel) throw new EngineError('MAX_BUILT', 'Property already has a hotel.', 400);

      const groupLevels = getGroupSpaces(sp.group).map(s => buildingLevel(state.properties[s.index]));
      const minLvl = Math.min(...groupLevels);
      if (buildingLevel(prop) > minLvl) {
        throw new EngineError('UNEVEN_BUILD', 'Must build evenly across the color group.', 400);
      }
      if (actor.cash < sp.houseCost) {
        throw new EngineError('INSUFFICIENT_FUNDS', `Need ${fmtMoney(state, sp.houseCost)} to build.`, 400);
      }

      if (prop.houses === 4) {
        if (state.bank.hotels < 1) throw new EngineError('BANK_EMPTY', 'No hotels remaining in Bank.', 409);
        actor.cash -= sp.houseCost;
        prop.houses = 0;
        prop.hotel = true;
        state.bank.hotels -= 1;
        state.bank.houses += 4;
        logEvent(state, { playerId: actorId, action: 'Built Hotel', category: 'building', details: `${actor.name} built a hotel on ${sp.name}.`, cashDelta: -sp.houseCost });
      } else {
        if (state.bank.houses < 1) throw new EngineError('BANK_EMPTY', 'No houses remaining in Bank.', 409);
        actor.cash -= sp.houseCost;
        prop.houses += 1;
        state.bank.houses -= 1;
        logEvent(state, { playerId: actorId, action: 'Built House', category: 'building', details: `${actor.name} built house #${prop.houses} on ${sp.name}.`, cashDelta: -sp.houseCost });
      }
      state.statusMessage = `${actor.name} upgraded ${sp.name}.`;
      break;
    }

    case 'sell_building': {
      const spaceIdx = Number(payload.spaceIndex);
      const sp = BOARD_SPACES[spaceIdx];
      const prop = state.properties[spaceIdx];
      if (!sp || sp.type !== 'property' || !prop) throw new EngineError('INVALID_PROPERTY', 'Invalid property.', 400);
      if (prop.ownerId !== actorId) throw new EngineError('NOT_OWNER', 'You do not own this property.', 403);
      if (!prop.hotel && prop.houses <= 0) throw new EngineError('NO_BUILDINGS', 'No buildings to sell.', 400);

      const groupLevels = getGroupSpaces(sp.group).map(s => buildingLevel(state.properties[s.index]));
      const maxLvl = Math.max(...groupLevels);
      if (buildingLevel(prop) < maxLvl) {
        throw new EngineError('UNEVEN_SELL', 'Must sell buildings evenly across the color group.', 400);
      }

      const refund = Math.floor(sp.houseCost / 2);
      if (prop.hotel) {
        if (state.bank.houses < 4) throw new EngineError('BANK_EMPTY', 'Bank lacks 4 houses to downgrade hotel.', 409);
        prop.hotel = false;
        prop.houses = 4;
        state.bank.hotels += 1;
        state.bank.houses -= 4;
      } else {
        prop.houses -= 1;
        state.bank.houses += 1;
      }
      actor.cash += refund;
      logEvent(state, { playerId: actorId, action: 'Sold Building', category: 'building', details: `${actor.name} sold a building on ${sp.name} for ${fmtMoney(state, refund)}.`, cashDelta: refund });
      break;
    }

    case 'mortgage': {
      const spaceIdx = Number(payload.spaceIndex);
      const sp = BOARD_SPACES[spaceIdx];
      const prop = state.properties[spaceIdx];
      if (!sp || !prop) throw new EngineError('INVALID_PROPERTY', 'Invalid property.', 400);
      if (prop.ownerId !== actorId) throw new EngineError('NOT_OWNER', 'You do not own this property.', 403);
      if (prop.mortgaged) throw new EngineError('ALREADY_MORTGAGED', 'Property is already mortgaged.', 409);
      if (sp.type === 'property' && groupHasAnyBuildings(state, sp.group)) {
        throw new EngineError('HAS_BUILDINGS', 'Sell all buildings in this color group before mortgaging.', 400);
      }

      prop.mortgaged = true;
      actor.cash += sp.mortgage;
      actor.stats.mortgageTransactions += 1;
      state.statusMessage = `${actor.name} mortgaged ${sp.name} for ${fmtMoney(state, sp.mortgage)}.`;
      logEvent(state, { playerId: actorId, action: 'Mortgaged Property', category: 'mortgage', details: `${actor.name} mortgaged ${sp.name} (+${fmtMoney(state, sp.mortgage)}).`, cashDelta: sp.mortgage });
      break;
    }

    case 'unmortgage': {
      const spaceIdx = Number(payload.spaceIndex);
      const sp = BOARD_SPACES[spaceIdx];
      const prop = state.properties[spaceIdx];
      if (!sp || !prop) throw new EngineError('INVALID_PROPERTY', 'Invalid property.', 400);
      if (prop.ownerId !== actorId) throw new EngineError('NOT_OWNER', 'You do not own this property.', 403);
      if (!prop.mortgaged) throw new EngineError('NOT_MORTGAGED', 'Property is not mortgaged.', 409);

      const cost = getUnmortgageCost(sp);
      if (actor.cash < cost) {
        throw new EngineError('INSUFFICIENT_FUNDS', `Need ${fmtMoney(state, cost)} to unmortgage ${sp.name}.`, 400);
      }

      actor.cash -= cost;
      prop.mortgaged = false;
      actor.stats.mortgageTransactions += 1;
      state.statusMessage = `${actor.name} unmortgaged ${sp.name} for ${fmtMoney(state, cost)}.`;
      logEvent(state, { playerId: actorId, action: 'Unmortgaged Property', category: 'mortgage', details: `${actor.name} unmortgaged ${sp.name} (-${fmtMoney(state, cost)}).`, cashDelta: -cost });
      break;
    }

    case 'propose_trade': {
      if (state.pendingTrade) {
        throw new EngineError('TRADE_PENDING', 'Another trade proposal is already pending.', 409);
      }
      const toId = Number(payload.toId);
      const target = state.players[toId];
      if (!target || target.bankrupt || toId === actorId) {
        throw new EngineError('INVALID_RECIPIENT', 'Invalid trade partner.', 400);
      }

      const offerCash = Math.max(0, Math.floor(Number(payload.offerCash) || 0));
      const requestCash = Math.max(0, Math.floor(Number(payload.requestCash) || 0));
      const offerProps = Array.isArray(payload.offerProps) ? [...new Set(payload.offerProps.map(Number))] : [];
      const requestProps = Array.isArray(payload.requestProps) ? [...new Set(payload.requestProps.map(Number))] : [];

      if (offerCash === 0 && requestCash === 0 && offerProps.length === 0 && requestProps.length === 0) {
        throw new EngineError('EMPTY_TRADE', 'Trade must include cash or properties.', 400);
      }
      if (offerCash > actor.cash) throw new EngineError('INSUFFICIENT_FUNDS', 'You do not have enough cash for this trade.', 400);
      if (requestCash > target.cash) throw new EngineError('INSUFFICIENT_FUNDS', `${target.name} does not have enough cash.`, 400);

      for (const idx of offerProps) {
        const sp = BOARD_SPACES[idx];
        const prop = state.properties[idx];
        if (!prop || prop.ownerId !== actorId) throw new EngineError('NOT_OWNER', 'You do not own one of the offered properties.', 403);
        if (sp.type === 'property' && groupHasAnyBuildings(state, sp.group)) throw new EngineError('HAS_BUILDINGS', 'Cannot trade properties in a color group with buildings.', 400);
      }
      for (const idx of requestProps) {
        const sp = BOARD_SPACES[idx];
        const prop = state.properties[idx];
        if (!prop || prop.ownerId !== toId) throw new EngineError('NOT_OWNER', `${target.name} does not own one of the requested properties.`, 400);
        if (sp.type === 'property' && groupHasAnyBuildings(state, sp.group)) throw new EngineError('HAS_BUILDINGS', 'Cannot trade properties in a color group with buildings.', 400);
      }

      state.tradeSeq += 1;
      state.pendingTrade = {
        id: state.tradeSeq,
        offerId: `trade_${record.gameId}_${state.tradeSeq}_${now}`,
        gameId: record.gameId,
        fromId: actorId,
        toId,
        offerCash,
        requestCash,
        offerProps,
        requestProps,
        offerGoojf: 0,
        requestGoojf: 0,
        status: 'pending',
        createdAt: now
      };
      state.statusMessage = `${actor.name} proposed a trade to ${target.name}. Waiting for ${target.name} to respond.`;
      logEvent(state, { playerId: actorId, action: 'Trade Proposed', category: 'trade', details: `${actor.name} sent a trade offer to ${target.name}.` });
      break;
    }

    case 'accept_trade': {
      const tr = state.pendingTrade;
      if (!tr || tr.status !== 'pending') throw new EngineError('NO_TRADE', 'No pending trade to accept.', 409);
      if (payload && payload.offerId !== undefined && payload.offerId !== null && String(payload.offerId) !== String(tr.id) && String(payload.offerId) !== String(tr.offerId)) {
        throw new EngineError('STALE_TRADE_OFFER', 'This trade offer is no longer active.', 409);
      }
      if (tr.toId !== actorId) {
        throw new EngineError('UNAUTHORIZED_TRADE', 'Only the trade recipient can accept this offer.', 403);
      }
      const fromP = state.players[tr.fromId];
      const toP = state.players[tr.toId];
      if (!fromP || !toP || fromP.bankrupt || toP.bankrupt) {
        state.pendingTrade = null;
        throw new EngineError('INVALID_TRADE', 'Trade is no longer valid.', 409);
      }
      if (fromP.cash < tr.offerCash || toP.cash < tr.requestCash) {
        state.pendingTrade = null;
        throw new EngineError('INSUFFICIENT_FUNDS', 'Cash balances changed; trade cancelled.', 409);
      }
      for (const idx of tr.offerProps) {
        if (state.properties[idx].ownerId !== tr.fromId) {
          state.pendingTrade = null;
          throw new EngineError('OWNERSHIP_CHANGED', 'Property ownership changed; trade cancelled.', 409);
        }
      }
      for (const idx of tr.requestProps) {
        if (state.properties[idx].ownerId !== tr.toId) {
          state.pendingTrade = null;
          throw new EngineError('OWNERSHIP_CHANGED', 'Property ownership changed; trade cancelled.', 409);
        }
      }

      // Atomic transfer
      fromP.cash = fromP.cash - tr.offerCash + tr.requestCash;
      toP.cash = toP.cash - tr.requestCash + tr.offerCash;
      for (const idx of tr.offerProps) state.properties[idx].ownerId = tr.toId;
      for (const idx of tr.requestProps) state.properties[idx].ownerId = tr.fromId;
      fromP.stats.tradesCompleted += 1;
      toP.stats.tradesCompleted += 1;
      state.lastTradeOutcome = { offerId: tr.offerId || tr.id, fromId: tr.fromId, toId: tr.toId, status: 'accepted', byId: actorId, timestamp: now };
      state.pendingTrade = null;

      state.statusMessage = `${toP.name} accepted the trade with ${fromP.name}!`;
      logEvent(state, { playerId: actorId, action: 'Trade Accepted', category: 'trade', details: `${toP.name} accepted ${fromP.name}'s trade offer.` });
      break;
    }

    case 'reject_trade': {
      const tr = state.pendingTrade;
      if (!tr || tr.status !== 'pending') throw new EngineError('NO_TRADE', 'No pending trade.', 409);
      if (payload && payload.offerId !== undefined && payload.offerId !== null && String(payload.offerId) !== String(tr.id) && String(payload.offerId) !== String(tr.offerId)) {
        throw new EngineError('STALE_TRADE_OFFER', 'This trade offer is no longer active.', 409);
      }
      if (tr.toId !== actorId && tr.fromId !== actorId) {
        throw new EngineError('UNAUTHORIZED_TRADE', 'Only participants can reject or cancel this trade.', 403);
      }
      const outcomeStatus = tr.fromId === actorId ? 'cancelled' : 'declined';
      const actionLabel = tr.fromId === actorId ? 'Trade Cancelled' : 'Trade Declined';
      state.lastTradeOutcome = { offerId: tr.offerId || tr.id, fromId: tr.fromId, toId: tr.toId, status: outcomeStatus, byId: actorId, timestamp: now };
      state.pendingTrade = null;
      state.statusMessage = `${actor.name} ${tr.fromId === actorId ? 'cancelled' : 'declined'} the trade.`;
      logEvent(state, { playerId: actorId, action: actionLabel, category: 'trade', details: state.statusMessage });
      break;
    }

    case 'settle_debt': {
      const debt = state.pendingDebt;
      if (!debt) throw new EngineError('NO_DEBT', 'No pending debt.', 409);
      if (debt.debtorId !== actorId) throw new EngineError('UNAUTHORIZED', 'Only the debtor can settle this debt.', 403);
      if (actor.cash < debt.amount) throw new EngineError('INSUFFICIENT_FUNDS', `Need ${fmtMoney(state, debt.amount)} to settle debt.`, 400);

      actor.cash -= debt.amount;
      if (debt.creditorId !== 'bank' && state.players[debt.creditorId]) {
        state.players[debt.creditorId].cash += debt.amount;
        state.players[debt.creditorId].stats.rentEarned += debt.amount;
        actor.stats.rentPaid += debt.amount;
      }
      state.pendingDebt = null;
      state.statusMessage = `${actor.name} settled their ${fmtMoney(state, debt.amount)} debt!`;
      logEvent(state, { playerId: actorId, action: 'Debt Settled', category: 'money', details: `${actor.name} paid ${fmtMoney(state, debt.amount)} (${debt.reason}).`, cashDelta: -debt.amount });
      break;
    }

    case 'declare_bankruptcy': {
      const debt = state.pendingDebt;
      const isDebtor = debt && debt.debtorId === actorId;
      const isOwnTurn = !debt && state.currentPlayerIndex === actorId;
      if (!isDebtor && !isOwnTurn) {
        throw new EngineError('UNAUTHORIZED', 'You can only declare bankruptcy on your turn or when unable to pay a debt.', 403);
      }

      const creditorId = isDebtor ? debt.creditorId : 'bank';
      // Liquidate buildings first
      for (const [idxStr, prop] of Object.entries(state.properties)) {
        if (prop.ownerId === actorId) {
          const sp = BOARD_SPACES[Number(idxStr)];
          if (prop.hotel) {
            state.bank.hotels += 1;
            prop.hotel = false;
            actor.cash += Math.floor((sp.houseCost * 5) / 2);
          } else if (prop.houses > 0) {
            state.bank.houses += prop.houses;
            actor.cash += Math.floor((sp.houseCost * prop.houses) / 2);
            prop.houses = 0;
          }
        }
      }

      if (creditorId !== 'bank' && state.players[creditorId]) {
        const creditor = state.players[creditorId];
        creditor.cash += Math.max(0, actor.cash);
        creditor.stats.bankruptciesCaused += 1;
        for (const prop of Object.values(state.properties)) {
          if (prop.ownerId === actorId) prop.ownerId = creditorId;
        }
      } else {
        for (const prop of Object.values(state.properties)) {
          if (prop.ownerId === actorId) {
            prop.ownerId = null;
            prop.mortgaged = false;
          }
        }
      }

      actor.cash = 0;
      actor.bankrupt = true;
      state.pendingDebt = null;
      state.activeModal = null;
      logEvent(state, { playerId: actorId, action: 'Declared Bankruptcy', category: 'system', details: `${actor.name} declared bankruptcy.` });

      if (!checkWinner(record)) {
        if (state.currentPlayerIndex === actorId) {
          advanceTurn(state);
        }
      }
      break;
    }

    case 'end_turn': {
      assertAuthoritativeTurn();
      if (!state.hasRolledThisTurn) throw new EngineError('MUST_ROLL', 'Roll the dice before ending your turn.', 409);
      if (state.canRollAgain) throw new EngineError('MUST_ROLL_DOUBLES', 'You rolled doubles — roll again!', 409);
      if (state.activeModal) throw new EngineError('MODAL_ACTIVE', 'Resolve the active prompt before ending your turn.', 409);
      if (state.pendingDebt) throw new EngineError('PENDING_DEBT', 'Resolve pending debt before ending your turn.', 409);

      advanceTurn(state);
      break;
    }

    default:
      throw new EngineError('UNKNOWN_ACTION', `Unsupported action: ${action}`, 400);
  }

  return commitTx(record, txId, actorId, now);
}

function commitTx(record, txId, seatId, now) {
  if (record && record.gameState) {
    syncTurnState(record.gameState);
  }
  if (txId) {
    record.processedTxIds.push(txId);
    if (record.processedTxIds.length > MAX_PROCESSED_TX) {
      record.processedTxIds.splice(0, record.processedTxIds.length - MAX_PROCESSED_TX);
    }
  }
  record.version += 1;
  record.updatedAt = now;
  return { record, duplicate: false, seatId };
}

export function sanitizeRecordForClient(record, playerToken = null) {
  if (!record) return null;
  const mySeat = playerToken ? findSeatByToken(record, playerToken) : null;
  return {
    gameId: record.gameId,
    gameName: record.gameName,
    status: record.status,
    maxPlayers: record.maxPlayers,
    currency: record.currency,
    hostSeatId: record.hostSeatId,
    version: record.version,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    mySeatId: mySeat ? mySeat.seatId : null,
    seats: record.seats.map(s => ({
      seatId: s.seatId,
      name: s.name,
      reservedName: s.reservedName,
      color: s.color,
      joined: s.joined,
      connected: s.connected,
      lastSeenAt: s.lastSeenAt,
      disconnectedAt: s.disconnectedAt,
      isHost: s.seatId === record.hostSeatId
    })),
    advancedRules: record.advancedRules || DEFAULT_ADVANCED_RULES,
    turnSelection: record.status === 'turn_selection' ? (record.turnSelection || null) : null,
    gameState: record.gameState
  };
}
