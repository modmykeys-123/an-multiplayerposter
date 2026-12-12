const crypto = require('crypto');
const { CATEGORIES } = require('./wordService');

const PHASES = {
  LOBBY: 'LOBBY',
  ROLE_REVEAL: 'ROLE_REVEAL',
  CLUE_TURNS: 'CLUE_TURNS',
  DISCUSSION: 'DISCUSSION',
  VOTING: 'VOTING',
  IMPOSTER_GUESS: 'IMPOSTER_GUESS',
  ROUND_RESULT: 'ROUND_RESULT',
  MATCH_END: 'MATCH_END'
};

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // Excludes O/0, I/1
const ROLE_REVEAL_MS = 6000;
const IMPOSTER_GUESS_MS = 15000;
const ROUND_RESULT_MS = 9000;
const DEFAULT_RECONNECT_GRACE_MS = Number(process.env.RECONNECT_GRACE_MS || 30000);

function shuffle(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function normalizeGuess(text) {
  if (typeof text !== 'string') return '';
  return text
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]/g, '');
}

function sanitizeNickname(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'Nickname is required.' };
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  const chars = Array.from(trimmed);
  if (chars.length < 2) {
    return { ok: false, error: 'Nickname must be at least 2 characters.' };
  }
  if (chars.length > 12) {
    return { ok: false, error: 'Nickname must be 12 characters or fewer.' };
  }
  return { ok: true, nickname: trimmed };
}

function deduplicateNickname(baseNick, existingPlayers) {
  const used = new Set(existingPlayers.map((p) => p.nickname.toLowerCase()));
  if (!used.has(baseNick.toLowerCase())) return baseNick;

  let counter = 2;
  while (counter < 99) {
    const suffix = ` ${counter}`;
    const maxBaseLen = Math.max(1, 12 - Array.from(suffix).length);
    const truncatedBase = Array.from(baseNick).slice(0, maxBaseLen).join('').trimEnd();
    const candidate = `${truncatedBase}${suffix}`;
    if (!used.has(candidate.toLowerCase())) {
      return candidate;
    }
    counter += 1;
  }
  return `${Array.from(baseNick).slice(0, 8).join('')}_${Math.floor(Math.random() * 90 + 10)}`;
}

class RoomManager {
  constructor({ io, wordService, durations = {} }) {
    this.io = io;
    this.wordService = wordService;
    this.rooms = new Map(); // roomCode -> room
    this.socketToPlayer = new Map(); // socketId -> { roomCode, playerId }
    this.rateLimits = new Map(); // socketId -> { timestamps: number[] }
    this.durations = {
      roleRevealMs: durations.roleRevealMs ?? ROLE_REVEAL_MS,
      imposterGuessMs: durations.imposterGuessMs ?? IMPOSTER_GUESS_MS,
      roundResultMs: durations.roundResultMs ?? ROUND_RESULT_MS,
      reconnectGraceMs: durations.reconnectGraceMs ?? DEFAULT_RECONNECT_GRACE_MS
    };
  }

  checkRateLimit(socketId, limitPerWindow = 25, windowMs = 2000) {
    const now = Date.now();
    let entry = this.rateLimits.get(socketId);
    if (!entry) {
      entry = { timestamps: [] };
      this.rateLimits.set(socketId, entry);
    }
    entry.timestamps = entry.timestamps.filter((t) => now - t < windowMs);
    if (entry.timestamps.length >= limitPerWindow) {
      return false;
    }
    entry.timestamps.push(now);
    return true;
  }

  clearSocketRateLimit(socketId) {
    this.rateLimits.delete(socketId);
  }

  generateRoomCode() {
    for (let attempt = 0; attempt < 50; attempt++) {
      let code = '';
      for (let i = 0; i < 6; i++) {
        code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
      }
      if (!this.rooms.has(code)) return code;
    }
    return crypto.randomBytes(3).toString('hex').toUpperCase();
  }

  getMaxImposters(playerCount) {
    if (playerCount < 3) return 1;
    return Math.min(4, Math.max(1, playerCount - 2));
  }

  clearRoomTimers(room) {
    if (room.phaseTimer) {
      clearTimeout(room.phaseTimer);
      room.phaseTimer = null;
    }
    for (const player of room.players) {
      if (player.disconnectTimer) {
        clearTimeout(player.disconnectTimer);
        player.disconnectTimer = null;
      }
    }
  }

  deleteRoom(roomCode) {
    const room = this.rooms.get(roomCode);
    if (!room) return;
    this.clearRoomTimers(room);
    for (const player of room.players) {
      if (player.socketId) {
        this.socketToPlayer.delete(player.socketId);
      }
    }
    this.rooms.delete(roomCode);
    this.broadcastPublicRooms();
  }

  getPublicRoomsList() {
    const list = [];
    for (const room of this.rooms.values()) {
      if (!room.settings.isPublic) continue;
      const host = room.players.find((p) => p.id === room.hostId);
      list.push({
        roomCode: room.code,
        roomName: room.settings.roomName,
        hostName: host ? host.nickname : 'Host',
        playerCount: room.players.length,
        maxPlayers: 6,
        phase: room.phase,
        joinable: room.phase === PHASES.LOBBY && room.players.length < 6
      });
    }
    return list;
  }

  broadcastPublicRooms() {
    this.io.emit('publicRoomsUpdated', { rooms: this.getPublicRoomsList() });
  }

  getAllowedSpeakerIds(room) {
    const connectedIds = room.players.filter((p) => p.connected).map((p) => p.id);
    if (room.phase === PHASES.CLUE_TURNS) {
      const currentId = room.turnOrder[room.currentTurnIndex];
      return currentId && connectedIds.includes(currentId) ? [currentId] : [];
    }
    if (
      room.phase === PHASES.DISCUSSION ||
      room.phase === PHASES.VOTING ||
      room.phase === PHASES.IMPOSTER_GUESS ||
      room.phase === PHASES.ROUND_RESULT ||
      room.phase === PHASES.LOBBY ||
      room.phase === PHASES.MATCH_END
    ) {
      return connectedIds;
    }
    return [];
  }

  emitMicPermission(room) {
    const allowedSpeakerIds = this.getAllowedSpeakerIds(room);
    this.io.to(room.code).emit('micPermissionUpdate', {
      allowedSpeakerIds,
      phase: room.phase,
      serverNow: Date.now()
    });
  }

  sanitizeRoomState(room) {
    const connectedCount = room.players.filter((p) => p.connected).length;
    const maxImposters = this.getMaxImposters(room.players.length);
    const currentSpeakerId =
      room.phase === PHASES.CLUE_TURNS ? room.turnOrder[room.currentTurnIndex] || null : null;

    const votesCount = room.votes.size;
    const readyToVoteCount = room.readyToVoteIds.size;

    return {
      roomCode: room.code,
      phase: room.phase,
      hostId: room.hostId,
      currentRound: room.currentRound,
      totalRounds: room.settings.totalRounds,
      phaseEndsAt: room.phaseEndsAt,
      serverNow: Date.now(),
      maxImposters,
      canStart:
        room.phase === PHASES.LOBBY &&
        connectedCount >= 3 &&
        room.settings.imposterCount <= this.getMaxImposters(connectedCount),
      settings: {
        ...room.settings
      },
      players: room.players.map((p) => ({
        id: p.id,
        nickname: p.nickname,
        isHost: p.id === room.hostId,
        isReady: p.isReady,
        connected: p.connected,
        micOn: p.micOn,
        points: p.points,
        roundsAsImposter: p.roundsAsImposter,
        roundsWonAsImposter: p.roundsWonAsImposter,
        roundsWonAsCrew: p.roundsWonAsCrew,
        hasVoted: room.phase === PHASES.VOTING ? room.votes.has(p.id) : false,
        readyToVote: room.phase === PHASES.DISCUSSION ? room.readyToVoteIds.has(p.id) : false,
        typedClue: room.typedClues.get(p.id) || null
      })),
      turnOrder: room.phase === PHASES.CLUE_TURNS ? [...room.turnOrder] : [],
      currentTurnIndex: room.currentTurnIndex,
      currentSpeakerId,
      allowedSpeakerIds: this.getAllowedSpeakerIds(room),
      votesSubmittedCount: votesCount,
      readyToVoteCount,
      caughtImposterId:
        room.phase === PHASES.IMPOSTER_GUESS || room.phase === PHASES.ROUND_RESULT
          ? room.lastVotingOutcome?.caughtImposterId || null
          : null,
      lastVotingOutcome:
        room.phase === PHASES.IMPOSTER_GUESS || room.phase === PHASES.ROUND_RESULT
          ? room.lastVotingOutcome
          : null,
      lastRoundResult: room.phase === PHASES.ROUND_RESULT ? room.lastRoundResult : null,
      leaderboard: room.phase === PHASES.MATCH_END ? this.buildLeaderboard(room) : null
    };
  }

  broadcastRoomState(room) {
    this.io.to(room.code).emit('roomState', this.sanitizeRoomState(room));
  }

  buildPrivateRolePayload(room, player) {
    if (
      room.phase === PHASES.LOBBY ||
      room.phase === PHASES.MATCH_END ||
      !room.roundData
    ) {
      return null;
    }
    const isImposter = room.roundData.imposterIds.has(player.id);
    return {
      round: room.currentRound,
      totalRounds: room.settings.totalRounds,
      category: room.roundData.category,
      isImposter,
      secretWord: isImposter ? null : room.roundData.secretWord,
      imposterClue: isImposter && room.settings.imposterClue ? room.roundData.imposterClue : null
    };
  }

  sendPrivateRoles(room) {
    for (const player of room.players) {
      if (!player.connected || !player.socketId) continue;
      const payload = this.buildPrivateRolePayload(room, player);
      if (payload) {
        this.io.to(player.socketId).emit('privateRole', payload);
      }
    }
  }

  createRoom(socket, payload = {}) {
    if (this.socketToPlayer.has(socket.id)) {
      return { ok: false, error: 'You are already in a room. Leave it first.' };
    }

    const nickCheck = sanitizeNickname(payload.nickname);
    if (!nickCheck.ok) return nickCheck;

    const isPublic = payload.isPublic !== false;
    const rawName = typeof payload.roomName === 'string' ? payload.roomName.trim() : '';
    const roomName = (rawName || `${nickCheck.nickname}'s Room`).slice(0, 28);

    const code = this.generateRoomCode();
    const playerId = crypto.randomUUID();
    const playerToken = crypto.randomBytes(16).toString('hex');

    const hostPlayer = {
      id: playerId,
      token: playerToken,
      socketId: socket.id,
      nickname: nickCheck.nickname,
      isReady: true,
      connected: true,
      micOn: false,
      points: 0,
      roundsAsImposter: 0,
      roundsWonAsImposter: 0,
      roundsWonAsCrew: 0,
      disconnectTimer: null
    };

    const room = {
      code,
      hostId: playerId,
      phase: PHASES.LOBBY,
      currentRound: 0,
      phaseEndsAt: null,
      phaseTimer: null,
      isStartingRound: false,
      usedWords: new Set(),
      players: [hostPlayer],
      settings: {
        roomName,
        isPublic,
        imposterCount: 1,
        totalRounds: 5,
        category: 'Random',
        imposterClue: true,
        clueTimeSec: 20,
        discussionTimeSec: 90,
        votingTimeSec: 30
      },
      roundData: null,
      turnOrder: [],
      currentTurnIndex: 0,
      typedClues: new Map(),
      readyToVoteIds: new Set(),
      votes: new Map(), // voterId -> targetPlayerId
      confirmedVotes: new Set(),
      lastVotingOutcome: null,
      lastRoundResult: null
    };

    this.rooms.set(code, room);
    this.socketToPlayer.set(socket.id, { roomCode: code, playerId });
    socket.join(code);

    const state = this.sanitizeRoomState(room);
    this.broadcastPublicRooms();
    this.io.to(code).emit('roomState', state);

    return {
      ok: true,
      roomCode: code,
      playerId,
      playerToken,
      roomState: state
    };
  }

  joinRoom(socket, payload = {}) {
    if (this.socketToPlayer.has(socket.id)) {
      return { ok: false, error: 'You are already in a room. Leave it first.' };
    }

    const code = typeof payload.roomCode === 'string' ? payload.roomCode.trim().toUpperCase() : '';
    const room = this.rooms.get(code);
    if (!room) {
      return { ok: false, error: 'Room not found. Check the room code.' };
    }
    if (room.phase !== PHASES.LOBBY) {
      return { ok: false, error: 'Game has already started. Mid-game joining is disabled.' };
    }
    if (room.players.length >= 6) {
      return { ok: false, error: 'Room is full (6/6 players).' };
    }

    const nickCheck = sanitizeNickname(payload.nickname);
    if (!nickCheck.ok) return nickCheck;

    const uniqueNickname = deduplicateNickname(nickCheck.nickname, room.players);
    const playerId = crypto.randomUUID();
    const playerToken = crypto.randomBytes(16).toString('hex');

    const newPlayer = {
      id: playerId,
      token: playerToken,
      socketId: socket.id,
      nickname: uniqueNickname,
      isReady: false,
      connected: true,
      micOn: false,
      points: 0,
      roundsAsImposter: 0,
      roundsWonAsImposter: 0,
      roundsWonAsCrew: 0,
      disconnectTimer: null
    };

    room.players.push(newPlayer);
    this.socketToPlayer.set(socket.id, { roomCode: code, playerId });
    socket.join(code);

    const state = this.sanitizeRoomState(room);
    this.broadcastRoomState(room);
    this.broadcastPublicRooms();
    this.emitMicPermission(room);

    return {
      ok: true,
      roomCode: code,
      playerId,
      playerToken,
      roomState: state
    };
  }

  reconnectRoom(socket, payload = {}) {
    const code = typeof payload.roomCode === 'string' ? payload.roomCode.trim().toUpperCase() : '';
    const playerId = typeof payload.playerId === 'string' ? payload.playerId : '';
    const playerToken = typeof payload.playerToken === 'string' ? payload.playerToken : '';

    const room = this.rooms.get(code);
    if (!room) {
      return { ok: false, error: 'Room no longer exists.' };
    }

    const player = room.players.find((p) => p.id === playerId && p.token === playerToken);
    if (!player) {
      return { ok: false, error: 'Invalid session credentials for this room.' };
    }

    // Detach previous socket mapping if stale
    if (player.socketId && player.socketId !== socket.id) {
      this.socketToPlayer.delete(player.socketId);
    }
    if (player.disconnectTimer) {
      clearTimeout(player.disconnectTimer);
      player.disconnectTimer = null;
    }

    player.socketId = socket.id;
    player.connected = true;
    this.socketToPlayer.set(socket.id, { roomCode: code, playerId });
    socket.join(code);

    const privateRole = this.buildPrivateRolePayload(room, player);
    const state = this.sanitizeRoomState(room);

    this.broadcastRoomState(room);
    this.emitMicPermission(room);
    if (privateRole) {
      socket.emit('privateRole', privateRole);
    }
    this.io.to(code).emit('systemNotice', {
      type: 'info',
      message: `${player.nickname} reconnected.`
    });

    return {
      ok: true,
      roomCode: code,
      playerId,
      roomState: state,
      privateRole
    };
  }

  transferHostIfNeeded(room, departingPlayerId) {
    if (room.hostId !== departingPlayerId) return;
    const nextHost =
      room.players.find((p) => p.id !== departingPlayerId && p.connected) ||
      room.players.find((p) => p.id !== departingPlayerId);
    if (nextHost) {
      room.hostId = nextHost.id;
      this.io.to(room.code).emit('systemNotice', {
        type: 'info',
        message: `${nextHost.nickname} is now the host.`
      });
    }
  }

  enforceImposterSettingBounds(room) {
    const connectedCount = room.players.filter((p) => p.connected).length;
    const referenceCount = room.phase === PHASES.LOBBY ? room.players.length : connectedCount;
    const maxAllowed = this.getMaxImposters(referenceCount);
    if (room.settings.imposterCount > maxAllowed) {
      room.settings.imposterCount = maxAllowed;
      const host = room.players.find((p) => p.id === room.hostId);
      if (host?.socketId) {
        this.io.to(host.socketId).emit('settingsAdjusted', {
          imposterCount: maxAllowed,
          reason: `Imposter count reduced to ${maxAllowed} to keep at least 2 crew players.`
        });
      }
    }
  }

  leaveRoom(socket) {
    const mapping = this.socketToPlayer.get(socket.id);
    if (!mapping) return { ok: false, error: 'Not in a room.' };

    const { roomCode, playerId } = mapping;
    const room = this.rooms.get(roomCode);
    this.socketToPlayer.delete(socket.id);
    socket.leave(roomCode);

    if (!room) return { ok: true };

    const playerIdx = room.players.findIndex((p) => p.id === playerId);
    if (playerIdx === -1) return { ok: true };

    const [removed] = room.players.splice(playerIdx, 1);
    if (removed.disconnectTimer) {
      clearTimeout(removed.disconnectTimer);
      removed.disconnectTimer = null;
    }

    if (room.players.length === 0) {
      this.deleteRoom(roomCode);
      return { ok: true };
    }

    this.transferHostIfNeeded(room, playerId);
    this.enforceImposterSettingBounds(room);

    this.io.to(roomCode).emit('systemNotice', {
      type: 'info',
      message: `${removed.nickname} left the room.`
    });

    this.handlePlayerUnavailableInGame(room, playerId);
    if (this.rooms.has(roomCode)) {
      this.broadcastRoomState(room);
      this.broadcastPublicRooms();
      this.emitMicPermission(room);
    }

    return { ok: true };
  }

  handleDisconnect(socket) {
    this.clearSocketRateLimit(socket.id);
    const mapping = this.socketToPlayer.get(socket.id);
    if (!mapping) return;

    const { roomCode, playerId } = mapping;
    this.socketToPlayer.delete(socket.id);

    const room = this.rooms.get(roomCode);
    if (!room) return;

    const player = room.players.find((p) => p.id === playerId);
    if (!player) return;

    // Only mark disconnected if this socket is still the player's active socket
    if (player.socketId !== socket.id) return;

    player.connected = false;
    player.micOn = false;
    player.socketId = null;

    // Transfer host immediately so room never stalls
    this.transferHostIfNeeded(room, playerId);

    this.io.to(roomCode).emit('systemNotice', {
      type: 'warning',
      message: `${player.nickname} disconnected. Holding seat for 30s...`
    });

    if (room.phase !== PHASES.LOBBY && room.phase !== PHASES.MATCH_END) {
      this.handlePlayerUnavailableInGame(room, playerId);
    }

    if (this.rooms.has(roomCode)) {
      this.broadcastRoomState(room);
      this.emitMicPermission(room);
    }

    player.disconnectTimer = setTimeout(() => {
      player.disconnectTimer = null;
      const activeRoom = this.rooms.get(roomCode);
      if (!activeRoom) return;
      const target = activeRoom.players.find((p) => p.id === playerId);
      if (!target || target.connected) return;

      if (activeRoom.phase === PHASES.LOBBY || activeRoom.phase === PHASES.MATCH_END) {
        activeRoom.players = activeRoom.players.filter((p) => p.id !== playerId);
        if (activeRoom.players.length === 0) {
          this.deleteRoom(roomCode);
          return;
        }
        this.transferHostIfNeeded(activeRoom, playerId);
        this.enforceImposterSettingBounds(activeRoom);
        this.io.to(roomCode).emit('systemNotice', {
          type: 'info',
          message: `${target.nickname} was removed after disconnecting.`
        });
        this.broadcastRoomState(activeRoom);
        this.broadcastPublicRooms();
      }
    }, this.durations.reconnectGraceMs);
  }

  handlePlayerUnavailableInGame(room, playerId) {
    if (room.phase === PHASES.LOBBY || room.phase === PHASES.MATCH_END) {
      return;
    }

    const connectedPlayers = room.players.filter((p) => p.connected);
    if (connectedPlayers.length < 3) {
      this.abortMatchToLobby(
        room,
        'Fewer than 3 connected players remain. Match ended and returned to lobby.'
      );
      return;
    }

    // Check if all imposters are gone/disconnected mid-round
    if (
      room.roundData &&
      room.phase !== PHASES.ROUND_RESULT &&
      room.phase !== PHASES.IMPOSTER_GUESS
    ) {
      const connectedImposters = connectedPlayers.filter((p) =>
        room.roundData.imposterIds.has(p.id)
      );
      if (connectedImposters.length === 0) {
        this.endRoundNoPoints(room, 'All imposters disconnected. No points awarded this round.');
        return;
      }
    }

    if (room.phase === PHASES.CLUE_TURNS) {
      const activeSpeakerId = room.turnOrder[room.currentTurnIndex];
      if (activeSpeakerId === playerId) {
        this.advanceClueTurn(room);
      }
    } else if (room.phase === PHASES.DISCUSSION) {
      room.readyToVoteIds.delete(playerId);
      const allReady = connectedPlayers.every((p) => room.readyToVoteIds.has(p.id));
      if (allReady && connectedPlayers.length >= 3) {
        this.startVotingPhase(room);
      }
    } else if (room.phase === PHASES.VOTING) {
      const allConfirmed = connectedPlayers.every((p) => room.confirmedVotes.has(p.id));
      if (allConfirmed) {
        this.resolveVotingPhase(room);
      }
    } else if (room.phase === PHASES.IMPOSTER_GUESS) {
      if (room.lastVotingOutcome?.caughtImposterId === playerId) {
        this.resolveImposterGuess(room, null);
      }
    }
  }

  abortMatchToLobby(room, reason) {
    this.clearRoomTimers(room);
    room.phase = PHASES.LOBBY;
    room.currentRound = 0;
    room.phaseEndsAt = null;
    room.roundData = null;
    room.turnOrder = [];
    room.currentTurnIndex = 0;
    room.typedClues.clear();
    room.readyToVoteIds.clear();
    room.votes.clear();
    room.confirmedVotes.clear();
    room.lastVotingOutcome = null;
    room.lastRoundResult = null;
    room.usedWords.clear();
    // Remove disconnected players on match abort
    room.players = room.players.filter((p) => p.connected);
    if (room.players.length === 0) {
      this.deleteRoom(room.code);
      return;
    }
    if (!room.players.some((p) => p.id === room.hostId)) {
      room.hostId = room.players[0].id;
    }
    this.enforceImposterSettingBounds(room);

    this.io.to(room.code).emit('phaseChange', {
      phase: PHASES.LOBBY,
      round: 0,
      totalRounds: room.settings.totalRounds,
      phaseEndsAt: null,
      serverNow: Date.now(),
      message: reason
    });
    this.io.to(room.code).emit('systemNotice', { type: 'warning', message: reason });
    this.broadcastRoomState(room);
    this.broadcastPublicRooms();
    this.emitMicPermission(room);
  }

  getPlayerContext(socket) {
    const mapping = this.socketToPlayer.get(socket.id);
    if (!mapping) return null;
    const room = this.rooms.get(mapping.roomCode);
    if (!room) return null;
    const player = room.players.find((p) => p.id === mapping.playerId);
    if (!player) return null;
    return { room, player };
  }

  toggleReady(socket, payload = {}) {
    const ctx = this.getPlayerContext(socket);
    if (!ctx) return { ok: false, error: 'Not in a room.' };
    const { room, player } = ctx;
    if (room.phase !== PHASES.LOBBY) {
      return { ok: false, error: 'Can only change ready state in the lobby.' };
    }
    player.isReady = typeof payload.ready === 'boolean' ? payload.ready : !player.isReady;
    this.broadcastRoomState(room);
    return { ok: true, isReady: player.isReady };
  }

  updateSettings(socket, payload = {}) {
    const ctx = this.getPlayerContext(socket);
    if (!ctx) return { ok: false, error: 'Not in a room.' };
    const { room, player } = ctx;
    if (player.id !== room.hostId) {
      return { ok: false, error: 'Only the host can change room settings.' };
    }
    if (room.phase !== PHASES.LOBBY) {
      return { ok: false, error: 'Settings can only be changed in the lobby.' };
    }

    const next = { ...room.settings };

    if (typeof payload.roomName === 'string') {
      const cleaned = payload.roomName.trim().slice(0, 28);
      if (cleaned.length >= 2) next.roomName = cleaned;
    }
    if (typeof payload.isPublic === 'boolean') {
      next.isPublic = payload.isPublic;
    }
    if (payload.imposterCount !== undefined) {
      const count = Number(payload.imposterCount);
      const maxAllowed = this.getMaxImposters(room.players.length);
      if (!Number.isInteger(count) || count < 1 || count > 4) {
        return { ok: false, error: 'Imposter count must be between 1 and 4.' };
      }
      if (count > maxAllowed) {
        return {
          ok: false,
          error: `Max allowed imposters for ${room.players.length} players is ${maxAllowed}.`
        };
      }
      next.imposterCount = count;
    }
    if (payload.totalRounds !== undefined) {
      const rounds = Number(payload.totalRounds);
      if (!Number.isInteger(rounds) || rounds < 3 || rounds > 10) {
        return { ok: false, error: 'Total rounds must be between 3 and 10.' };
      }
      next.totalRounds = rounds;
    }
    if (typeof payload.category === 'string') {
      const validCats = ['Random', ...CATEGORIES];
      if (!validCats.includes(payload.category)) {
        return { ok: false, error: 'Invalid category.' };
      }
      next.category = payload.category;
    }
    if (typeof payload.imposterClue === 'boolean') {
      next.imposterClue = payload.imposterClue;
    }
    if (payload.clueTimeSec !== undefined) {
      const sec = Number(payload.clueTimeSec);
      if (!Number.isInteger(sec) || sec < 10 || sec > 60) {
        return { ok: false, error: 'Clue time must be 10-60 seconds.' };
      }
      next.clueTimeSec = sec;
    }
    if (payload.discussionTimeSec !== undefined) {
      const sec = Number(payload.discussionTimeSec);
      if (!Number.isInteger(sec) || sec < 30 || sec > 180) {
        return { ok: false, error: 'Discussion time must be 30-180 seconds.' };
      }
      next.discussionTimeSec = sec;
    }
    if (payload.votingTimeSec !== undefined) {
      const sec = Number(payload.votingTimeSec);
      if (!Number.isInteger(sec) || sec < 15 || sec > 60) {
        return { ok: false, error: 'Voting time must be 15-60 seconds.' };
      }
      next.votingTimeSec = sec;
    }

    room.settings = next;
    this.broadcastRoomState(room);
    this.broadcastPublicRooms();
    return { ok: true, settings: next };
  }

  async startGame(socket) {
    const ctx = this.getPlayerContext(socket);
    if (!ctx) return { ok: false, error: 'Not in a room.' };
    const { room, player } = ctx;

    if (player.id !== room.hostId) {
      return { ok: false, error: 'Only the host can start the game.' };
    }
    if (room.phase !== PHASES.LOBBY) {
      return { ok: false, error: 'Game has already started.' };
    }
    if (room.isStartingRound) {
      return { ok: false, error: 'Match is already starting.' };
    }

    // Remove disconnected ghost players before starting from lobby
    room.players = room.players.filter((p) => p.connected);
    if (room.players.length < 3) {
      this.broadcastRoomState(room);
      return { ok: false, error: 'At least 3 connected players are required to start.' };
    }

    this.enforceImposterSettingBounds(room);
    room.currentRound = 0;
    room.usedWords.clear();
    for (const p of room.players) {
      p.points = 0;
      p.roundsAsImposter = 0;
      p.roundsWonAsImposter = 0;
      p.roundsWonAsCrew = 0;
      p.isReady = false;
    }

    this.broadcastPublicRooms();
    return await this.beginNextRound(room);
  }

  async beginNextRound(room) {
    if (room.isStartingRound) return { ok: false, error: 'Round already initializing.' };
    room.isStartingRound = true;

    try {
      const connectedPlayers = room.players.filter((p) => p.connected);
      if (connectedPlayers.length < 3) {
        this.abortMatchToLobby(room, 'Not enough connected players to continue.');
        return { ok: false, error: 'Not enough connected players.' };
      }

      const nextRoundNumber = room.currentRound + 1;
      const wordResult = await this.wordService.pickWordAndClue({
        requestedCategory: room.settings.category,
        usedWords: room.usedWords,
        includeClue: room.settings.imposterClue
      });

      // Verify room still exists and hasn't been aborted during await
      if (!this.rooms.has(room.code)) {
        return { ok: false, error: 'Room closed.' };
      }

      const stillConnected = room.players.filter((p) => p.connected);
      if (stillConnected.length < 3) {
        this.abortMatchToLobby(room, 'Not enough connected players to continue.');
        return { ok: false, error: 'Not enough connected players.' };
      }

      this.clearRoomTimers(room);
      room.currentRound = nextRoundNumber;
      room.usedWords.add(wordResult.secretWord.toLowerCase());

      // Pick imposters randomly for THIS round among connected players
      const maxImposters = this.getMaxImposters(stillConnected.length);
      const imposterTotal = Math.min(room.settings.imposterCount, maxImposters);
      const shuffled = shuffle(stillConnected);
      const imposterIds = new Set(shuffled.slice(0, imposterTotal).map((p) => p.id));

      for (const p of stillConnected) {
        if (imposterIds.has(p.id)) {
          p.roundsAsImposter += 1;
        }
        p.micOn = false;
      }

      room.roundData = {
        category: wordResult.category,
        secretWord: wordResult.secretWord,
        imposterClue: wordResult.imposterClue,
        imposterIds,
        participantIds: new Set(stillConnected.map((p) => p.id))
      };
      room.turnOrder = [];
      room.currentTurnIndex = 0;
      room.typedClues.clear();
      room.readyToVoteIds.clear();
      room.votes.clear();
      room.confirmedVotes.clear();
      room.lastVotingOutcome = null;
      room.lastRoundResult = null;

      room.phase = PHASES.ROLE_REVEAL;
      room.phaseEndsAt = Date.now() + this.durations.roleRevealMs;

      this.sendPrivateRoles(room);
      this.io.to(room.code).emit('phaseChange', {
        phase: PHASES.ROLE_REVEAL,
        round: room.currentRound,
        totalRounds: room.settings.totalRounds,
        phaseEndsAt: room.phaseEndsAt,
        serverNow: Date.now()
      });
      this.broadcastRoomState(room);
      this.emitMicPermission(room);

      room.phaseTimer = setTimeout(() => {
        this.startClueTurnsPhase(room);
      }, this.durations.roleRevealMs);

      return { ok: true };
    } finally {
      room.isStartingRound = false;
    }
  }

  startClueTurnsPhase(room) {
    if (!this.rooms.has(room.code) || room.phase !== PHASES.ROLE_REVEAL) return;
    this.clearRoomTimers(room);

    const connected = room.players.filter((p) => p.connected);
    if (connected.length < 3) {
      this.abortMatchToLobby(room, 'Not enough connected players.');
      return;
    }

    room.phase = PHASES.CLUE_TURNS;
    room.turnOrder = shuffle(connected.map((p) => p.id));
    room.currentTurnIndex = 0;
    room.typedClues.clear();

    this.io.to(room.code).emit('phaseChange', {
      phase: PHASES.CLUE_TURNS,
      round: room.currentRound,
      totalRounds: room.settings.totalRounds,
      phaseEndsAt: null,
      serverNow: Date.now()
    });

    this.activateCurrentSpeakerTurn(room);
  }

  activateCurrentSpeakerTurn(room) {
    if (room.phaseTimer) {
      clearTimeout(room.phaseTimer);
      room.phaseTimer = null;
    }

    // Skip disconnected players automatically
    while (room.currentTurnIndex < room.turnOrder.length) {
      const candidateId = room.turnOrder[room.currentTurnIndex];
      const candidate = room.players.find((p) => p.id === candidateId && p.connected);
      if (candidate) {
        const turnMs = room.settings.clueTimeSec * 1000;
        room.phaseEndsAt = Date.now() + turnMs;

        // Server-enforced mic state: auto-enable current speaker, mute others
        for (const p of room.players) {
          p.micOn = p.id === candidate.id;
        }

        this.io.to(room.code).emit('turnStart', {
          speakerId: candidate.id,
          speakerName: candidate.nickname,
          turnIndex: room.currentTurnIndex,
          totalTurns: room.turnOrder.length,
          turnEndsAt: room.phaseEndsAt,
          serverNow: Date.now()
        });
        this.broadcastRoomState(room);
        this.emitMicPermission(room);

        room.phaseTimer = setTimeout(() => {
          this.advanceClueTurn(room);
        }, turnMs);
        return;
      }
      room.currentTurnIndex += 1;
    }

    // All turns complete -> Discussion
    this.startDiscussionPhase(room);
  }

  advanceClueTurn(room) {
    if (!this.rooms.has(room.code) || room.phase !== PHASES.CLUE_TURNS) return;
    if (room.phaseTimer) {
      clearTimeout(room.phaseTimer);
      room.phaseTimer = null;
    }

    const finishedSpeakerId = room.turnOrder[room.currentTurnIndex];
    const finishedPlayer = room.players.find((p) => p.id === finishedSpeakerId);
    if (finishedPlayer) {
      finishedPlayer.micOn = false;
    }

    this.io.to(room.code).emit('turnEnd', {
      speakerId: finishedSpeakerId,
      typedClue: room.typedClues.get(finishedSpeakerId) || null
    });

    room.currentTurnIndex += 1;
    this.activateCurrentSpeakerTurn(room);
  }

  doneTurn(socket) {
    const ctx = this.getPlayerContext(socket);
    if (!ctx) return { ok: false, error: 'Not in a room.' };
    const { room, player } = ctx;
    if (room.phase !== PHASES.CLUE_TURNS) {
      return { ok: false, error: 'Not currently in clue turns.' };
    }
    const activeId = room.turnOrder[room.currentTurnIndex];
    if (player.id !== activeId) {
      return { ok: false, error: 'It is not your speaking turn.' };
    }
    this.advanceClueTurn(room);
    return { ok: true };
  }

  submitTypedClue(socket, payload = {}) {
    const ctx = this.getPlayerContext(socket);
    if (!ctx) return { ok: false, error: 'Not in a room.' };
    const { room, player } = ctx;
    if (room.phase !== PHASES.CLUE_TURNS) {
      return { ok: false, error: 'Typed clues can only be sent during clue turns.' };
    }
    const activeId = room.turnOrder[room.currentTurnIndex];
    if (player.id !== activeId) {
      return { ok: false, error: 'Only the active speaker can send a typed clue.' };
    }
    const clue = typeof payload.clue === 'string' ? payload.clue.trim().slice(0, 24) : '';
    if (!clue) {
      return { ok: false, error: 'Clue cannot be empty.' };
    }
    room.typedClues.set(player.id, clue);
    this.broadcastRoomState(room);
    return { ok: true, clue };
  }

  startDiscussionPhase(room) {
    if (!this.rooms.has(room.code)) return;
    if (room.phaseTimer) {
      clearTimeout(room.phaseTimer);
      room.phaseTimer = null;
    }

    for (const p of room.players) {
      p.micOn = false;
    }

    room.phase = PHASES.DISCUSSION;
    room.readyToVoteIds.clear();
    const discussionMs = room.settings.discussionTimeSec * 1000;
    room.phaseEndsAt = Date.now() + discussionMs;

    this.io.to(room.code).emit('phaseChange', {
      phase: PHASES.DISCUSSION,
      round: room.currentRound,
      totalRounds: room.settings.totalRounds,
      phaseEndsAt: room.phaseEndsAt,
      serverNow: Date.now()
    });
    this.broadcastRoomState(room);
    this.emitMicPermission(room);

    room.phaseTimer = setTimeout(() => {
      this.startVotingPhase(room);
    }, discussionMs);
  }

  readyToVote(socket, payload = {}) {
    const ctx = this.getPlayerContext(socket);
    if (!ctx) return { ok: false, error: 'Not in a room.' };
    const { room, player } = ctx;
    if (room.phase !== PHASES.DISCUSSION) {
      return { ok: false, error: 'Ready to vote is only available during discussion.' };
    }
    const wantReady = typeof payload.ready === 'boolean' ? payload.ready : !room.readyToVoteIds.has(player.id);
    if (wantReady) {
      room.readyToVoteIds.add(player.id);
    } else {
      room.readyToVoteIds.delete(player.id);
    }

    this.broadcastRoomState(room);

    const connected = room.players.filter((p) => p.connected);
    if (connected.length >= 3 && connected.every((p) => room.readyToVoteIds.has(p.id))) {
      this.startVotingPhase(room);
    }
    return { ok: true, ready: wantReady };
  }

  skipToVoting(socket) {
    const ctx = this.getPlayerContext(socket);
    if (!ctx) return { ok: false, error: 'Not in a room.' };
    const { room, player } = ctx;
    if (player.id !== room.hostId) {
      return { ok: false, error: 'Only the host can skip to voting.' };
    }
    if (room.phase !== PHASES.DISCUSSION) {
      return { ok: false, error: 'Can only skip to voting during discussion.' };
    }
    this.startVotingPhase(room);
    return { ok: true };
  }

  startVotingPhase(room) {
    if (!this.rooms.has(room.code)) return;
    if (room.phaseTimer) {
      clearTimeout(room.phaseTimer);
      room.phaseTimer = null;
    }

    room.phase = PHASES.VOTING;
    room.votes.clear();
    room.confirmedVotes.clear();
    const votingMs = room.settings.votingTimeSec * 1000;
    room.phaseEndsAt = Date.now() + votingMs;

    this.io.to(room.code).emit('phaseChange', {
      phase: PHASES.VOTING,
      round: room.currentRound,
      totalRounds: room.settings.totalRounds,
      phaseEndsAt: room.phaseEndsAt,
      serverNow: Date.now()
    });
    this.broadcastRoomState(room);
    this.emitMicPermission(room);

    room.phaseTimer = setTimeout(() => {
      this.resolveVotingPhase(room);
    }, votingMs);
  }

  submitVote(socket, payload = {}) {
    const ctx = this.getPlayerContext(socket);
    if (!ctx) return { ok: false, error: 'Not in a room.' };
    const { room, player } = ctx;

    if (room.phase !== PHASES.VOTING) {
      return { ok: false, error: 'Voting is closed.' };
    }
    if (room.confirmedVotes.has(player.id)) {
      return { ok: false, error: 'Your vote is already confirmed and locked.' };
    }

    const targetId = typeof payload.targetPlayerId === 'string' ? payload.targetPlayerId : '';
    if (!targetId) {
      return { ok: false, error: 'Select a player to vote for.' };
    }
    if (targetId === player.id) {
      return { ok: false, error: 'You cannot vote for yourself.' };
    }

    const target = room.players.find((p) => p.id === targetId && p.connected);
    if (!target) {
      return { ok: false, error: 'You can only vote for an active connected player.' };
    }

    const confirm = payload.confirm !== false;
    room.votes.set(player.id, targetId);
    if (confirm) {
      room.confirmedVotes.add(player.id);
    }

    this.broadcastRoomState(room);

    const connected = room.players.filter((p) => p.connected);
    if (connected.every((p) => room.confirmedVotes.has(p.id))) {
      this.resolveVotingPhase(room);
    }

    return { ok: true, targetPlayerId: targetId, confirmed: confirm };
  }

  resolveVotingPhase(room) {
    if (!this.rooms.has(room.code) || room.phase !== PHASES.VOTING) return;
    if (room.phaseTimer) {
      clearTimeout(room.phaseTimer);
      room.phaseTimer = null;
    }

    // Tally only confirmed votes (or unconfirmed selected votes if timer ran out? Prompt: "cannot change after confirming, but can change before confirming... player who did not vote = abstain")
    // Count confirmed votes; if someone selected without confirming before timeout, count their latest selection only if they actually confirmed, OR count confirmedVotes.
    // Treating unconfirmed as abstain is clearest and enforces confirm action; let's count room.confirmedVotes!
    const voteCounts = {};
    const votesByVoter = {};
    for (const p of room.players) {
      voteCounts[p.id] = 0;
    }

    let totalVotesCast = 0;
    for (const voterId of room.confirmedVotes) {
      const voter = room.players.find((p) => p.id === voterId && p.connected);
      const targetId = room.votes.get(voterId);
      if (voter && targetId && voteCounts[targetId] !== undefined) {
        voteCounts[targetId] += 1;
        votesByVoter[voterId] = targetId;
        totalVotesCast += 1;
      }
    }

    let maxVotes = 0;
    for (const count of Object.values(voteCounts)) {
      if (count > maxVotes) maxVotes = count;
    }

    const topCandidates =
      maxVotes > 0
        ? Object.keys(voteCounts).filter((id) => voteCounts[id] === maxVotes)
        : [];

    const zeroVotes = totalVotesCast === 0;
    const isTie = topCandidates.length > 1;
    const ejectedPlayerId = !zeroVotes && !isTie && topCandidates.length === 1 ? topCandidates[0] : null;
    const ejectedPlayer = ejectedPlayerId
      ? room.players.find((p) => p.id === ejectedPlayerId) || null
      : null;

    const wasImposter = ejectedPlayerId ? room.roundData.imposterIds.has(ejectedPlayerId) : false;
    const caughtImposterId = wasImposter ? ejectedPlayerId : null;

    const outcome = {
      ejectedPlayerId,
      ejectedPlayerName: ejectedPlayer ? ejectedPlayer.nickname : null,
      wasImposter,
      caughtImposterId,
      isTie,
      zeroVotes,
      voteCounts,
      votesByVoter
    };
    room.lastVotingOutcome = outcome;

    this.io.to(room.code).emit('votingResult', outcome);

    if (caughtImposterId && ejectedPlayer && ejectedPlayer.connected) {
      room.phase = PHASES.IMPOSTER_GUESS;
      room.phaseEndsAt = Date.now() + this.durations.imposterGuessMs;

      this.io.to(room.code).emit('phaseChange', {
        phase: PHASES.IMPOSTER_GUESS,
        round: room.currentRound,
        totalRounds: room.settings.totalRounds,
        phaseEndsAt: room.phaseEndsAt,
        serverNow: Date.now(),
        message: `${ejectedPlayer.nickname} was caught! They have 15s for a final word guess.`
      });
      this.broadcastRoomState(room);
      this.emitMicPermission(room);

      room.phaseTimer = setTimeout(() => {
        this.resolveImposterGuess(room, null);
      }, this.durations.imposterGuessMs);
      return;
    }

    // No imposter caught (tie, zero votes, or innocent ejected) -> Imposters win round immediately
    this.finalizeRoundScoring(room, {
      imposterGuess: null,
      imposterGuessCorrect: false
    });
  }

  submitImposterGuess(socket, payload = {}) {
    const ctx = this.getPlayerContext(socket);
    if (!ctx) return { ok: false, error: 'Not in a room.' };
    const { room, player } = ctx;

    if (room.phase !== PHASES.IMPOSTER_GUESS) {
      return { ok: false, error: 'Not in imposter final guess phase.' };
    }
    if (room.lastVotingOutcome?.caughtImposterId !== player.id) {
      return { ok: false, error: 'Only the caught imposter can submit the final guess.' };
    }

    const guess = typeof payload.guess === 'string' ? payload.guess.trim().slice(0, 40) : '';
    if (!guess) {
      return { ok: false, error: 'Enter a word guess.' };
    }

    this.resolveImposterGuess(room, guess);
    return { ok: true };
  }

  resolveImposterGuess(room, guessText) {
    if (!this.rooms.has(room.code) || room.phase !== PHASES.IMPOSTER_GUESS) return;
    if (room.phaseTimer) {
      clearTimeout(room.phaseTimer);
      room.phaseTimer = null;
    }

    const normalizedGuess = normalizeGuess(guessText || '');
    const normalizedSecret = normalizeGuess(room.roundData.secretWord);
    const isCorrect = normalizedGuess.length > 0 && normalizedGuess === normalizedSecret;

    this.finalizeRoundScoring(room, {
      imposterGuess: guessText,
      imposterGuessCorrect: isCorrect
    });
  }

  finalizeRoundScoring(room, { imposterGuess, imposterGuessCorrect }) {
    const outcome = room.lastVotingOutcome;
    const imposterIds = room.roundData.imposterIds;
    const pointsDelta = {};
    for (const p of room.players) {
      pointsDelta[p.id] = 0;
    }

    let winner = 'IMPOSTER';
    let reason = '';

    if (outcome.caughtImposterId) {
      if (imposterGuessCorrect) {
        winner = 'IMPOSTER';
        reason = `${outcome.ejectedPlayerName} guessed the secret word "${room.roundData.secretWord}"! Imposters steal the round.`;
        for (const p of room.players) {
          if (!room.roundData.participantIds.has(p.id)) continue;
          if (imposterIds.has(p.id)) {
            let delta = 3;
            if (p.id === outcome.caughtImposterId) {
              delta += 1; // +1 extra for caught imposter guessing correctly
            }
            p.points += delta;
            p.roundsWonAsImposter += 1;
            pointsDelta[p.id] = delta;
          }
        }
      } else {
        winner = 'CREW';
        reason = imposterGuess
          ? `${outcome.ejectedPlayerName} was caught and guessed "${imposterGuess}" incorrectly. Crew wins!`
          : `${outcome.ejectedPlayerName} was caught! Crew wins the round.`;
        for (const p of room.players) {
          if (!room.roundData.participantIds.has(p.id)) continue;
          if (!imposterIds.has(p.id)) {
            let delta = 2;
            const votedTarget = outcome.votesByVoter[p.id];
            if (votedTarget && imposterIds.has(votedTarget)) {
              delta += 1; // +1 extra for crew who voted for an imposter
            }
            p.points += delta;
            p.roundsWonAsCrew += 1;
            pointsDelta[p.id] = delta;
          }
        }
      }
    } else {
      winner = 'IMPOSTER';
      const innocentEjected = Boolean(outcome.ejectedPlayerId && !outcome.wasImposter);
      if (innocentEjected) {
        reason = `Innocent crew member ${outcome.ejectedPlayerName} was ejected! Imposters win the round.`;
      } else if (outcome.isTie) {
        reason = 'Vote ended in a tie — nobody ejected. Imposters win the round!';
      } else {
        reason = 'Zero votes cast — nobody ejected. Imposters win the round!';
      }

      for (const p of room.players) {
        if (!room.roundData.participantIds.has(p.id)) continue;
        if (imposterIds.has(p.id)) {
          let delta = 3 + (innocentEjected ? 1 : 0);
          p.points += delta;
          p.roundsWonAsImposter += 1;
          pointsDelta[p.id] = delta;
        }
      }
    }

    this.enterRoundResultPhase(room, {
      round: room.currentRound,
      totalRounds: room.settings.totalRounds,
      winner,
      reason,
      secretWord: room.roundData.secretWord,
      category: room.roundData.category,
      imposterIds: Array.from(imposterIds),
      ejectedPlayerId: outcome.ejectedPlayerId,
      caughtImposterId: outcome.caughtImposterId,
      imposterGuess,
      imposterGuessCorrect,
      pointsDelta,
      noPoints: false
    });
  }

  endRoundNoPoints(room, reason) {
    if (!this.rooms.has(room.code)) return;
    if (room.phaseTimer) {
      clearTimeout(room.phaseTimer);
      room.phaseTimer = null;
    }

    const pointsDelta = {};
    for (const p of room.players) pointsDelta[p.id] = 0;

    if (!room.lastVotingOutcome) {
      room.lastVotingOutcome = {
        ejectedPlayerId: null,
        ejectedPlayerName: null,
        wasImposter: false,
        caughtImposterId: null,
        isTie: false,
        zeroVotes: true,
        voteCounts: {},
        votesByVoter: {}
      };
    }

    this.enterRoundResultPhase(room, {
      round: room.currentRound,
      totalRounds: room.settings.totalRounds,
      winner: 'NONE',
      reason,
      secretWord: room.roundData.secretWord,
      category: room.roundData.category,
      imposterIds: Array.from(room.roundData.imposterIds),
      ejectedPlayerId: null,
      caughtImposterId: null,
      imposterGuess: null,
      imposterGuessCorrect: false,
      pointsDelta,
      noPoints: true
    });
  }

  enterRoundResultPhase(room, roundResult) {
    if (room.phaseTimer) {
      clearTimeout(room.phaseTimer);
      room.phaseTimer = null;
    }

    room.phase = PHASES.ROUND_RESULT;
    room.lastRoundResult = roundResult;
    room.phaseEndsAt = Date.now() + this.durations.roundResultMs;

    this.io.to(room.code).emit('roundResult', roundResult);
    this.io.to(room.code).emit('phaseChange', {
      phase: PHASES.ROUND_RESULT,
      round: room.currentRound,
      totalRounds: room.settings.totalRounds,
      phaseEndsAt: room.phaseEndsAt,
      serverNow: Date.now()
    });
    this.broadcastRoomState(room);
    this.emitMicPermission(room);

    room.phaseTimer = setTimeout(() => {
      this.proceedAfterRoundResult(room);
    }, this.durations.roundResultMs);
  }

  nextRound(socket) {
    const ctx = this.getPlayerContext(socket);
    if (!ctx) return { ok: false, error: 'Not in a room.' };
    const { room, player } = ctx;
    if (player.id !== room.hostId) {
      return { ok: false, error: 'Only the host can advance to the next round.' };
    }
    if (room.phase !== PHASES.ROUND_RESULT) {
      return { ok: false, error: 'Not in round result phase.' };
    }
    this.proceedAfterRoundResult(room);
    return { ok: true };
  }

  proceedAfterRoundResult(room) {
    if (!this.rooms.has(room.code) || room.phase !== PHASES.ROUND_RESULT) return;
    if (room.phaseTimer) {
      clearTimeout(room.phaseTimer);
      room.phaseTimer = null;
    }

    if (room.currentRound >= room.settings.totalRounds) {
      this.enterMatchEndPhase(room);
    } else {
      this.beginNextRound(room);
    }
  }

  buildLeaderboard(room) {
    const sorted = [...room.players].sort((a, b) => {
      if (b.points !== a.points) return b.points - a.points;
      if (b.roundsWonAsImposter + b.roundsWonAsCrew !== a.roundsWonAsImposter + a.roundsWonAsCrew) {
        return b.roundsWonAsImposter + b.roundsWonAsCrew - (a.roundsWonAsImposter + a.roundsWonAsCrew);
      }
      return a.nickname.localeCompare(b.nickname);
    });

    let currentRank = 1;
    return sorted.map((p, idx) => {
      if (idx > 0 && p.points < sorted[idx - 1].points) {
        currentRank = idx + 1;
      }
      return {
        rank: currentRank,
        playerId: p.id,
        nickname: p.nickname,
        points: p.points,
        roundsAsImposter: p.roundsAsImposter,
        roundsWonAsImposter: p.roundsWonAsImposter,
        roundsWonAsCrew: p.roundsWonAsCrew,
        connected: p.connected
      };
    });
  }

  enterMatchEndPhase(room) {
    this.clearRoomTimers(room);
    room.phase = PHASES.MATCH_END;
    room.phaseEndsAt = null;
    const leaderboard = this.buildLeaderboard(room);

    this.io.to(room.code).emit('matchEnd', {
      leaderboard,
      roundsPlayed: room.currentRound
    });
    this.io.to(room.code).emit('phaseChange', {
      phase: PHASES.MATCH_END,
      round: room.currentRound,
      totalRounds: room.settings.totalRounds,
      phaseEndsAt: null,
      serverNow: Date.now()
    });
    this.broadcastRoomState(room);
    this.emitMicPermission(room);
  }

  playAgain(socket) {
    const ctx = this.getPlayerContext(socket);
    if (!ctx) return { ok: false, error: 'Not in a room.' };
    const { room, player } = ctx;
    if (player.id !== room.hostId) {
      return { ok: false, error: 'Only the host can start a rematch.' };
    }
    if (room.phase !== PHASES.MATCH_END) {
      return { ok: false, error: 'Match has not ended yet.' };
    }

    this.clearRoomTimers(room);
    room.phase = PHASES.LOBBY;
    room.currentRound = 0;
    room.phaseEndsAt = null;
    room.roundData = null;
    room.turnOrder = [];
    room.currentTurnIndex = 0;
    room.typedClues.clear();
    room.readyToVoteIds.clear();
    room.votes.clear();
    room.confirmedVotes.clear();
    room.lastVotingOutcome = null;
    room.lastRoundResult = null;
    room.usedWords.clear();

    // Keep connected players, drop disconnected ghosts, reset scores
    room.players = room.players.filter((p) => p.connected);
    if (room.players.length === 0) {
      this.deleteRoom(room.code);
      return { ok: true };
    }
    if (!room.players.some((p) => p.id === room.hostId)) {
      room.hostId = room.players[0].id;
    }

    for (const p of room.players) {
      p.points = 0;
      p.roundsAsImposter = 0;
      p.roundsWonAsImposter = 0;
      p.roundsWonAsCrew = 0;
      p.isReady = p.id === room.hostId;
      p.micOn = false;
    }
    this.enforceImposterSettingBounds(room);

    this.io.to(room.code).emit('phaseChange', {
      phase: PHASES.LOBBY,
      round: 0,
      totalRounds: room.settings.totalRounds,
      phaseEndsAt: null,
      serverNow: Date.now(),
      message: 'Returned to lobby for a rematch!'
    });
    this.broadcastRoomState(room);
    this.broadcastPublicRooms();
    this.emitMicPermission(room);
    return { ok: true };
  }

  setMicState(socket, payload = {}) {
    const ctx = this.getPlayerContext(socket);
    if (!ctx) return { ok: false, error: 'Not in a room.' };
    const { room, player } = ctx;
    const wantOn = Boolean(payload.micOn);

    if (room.phase === PHASES.CLUE_TURNS) {
      const activeId = room.turnOrder[room.currentTurnIndex];
      if (wantOn && player.id !== activeId) {
        return { ok: false, error: 'Only the active speaker can unmute during clue turns.' };
      }
    }

    if (room.phase === PHASES.ROLE_REVEAL && wantOn) {
      return { ok: false, error: 'Mics are muted during role reveal.' };
    }

    player.micOn = wantOn;
    this.broadcastRoomState(room);
    return { ok: true, micOn: player.micOn };
  }

  relayWebRtc(socket, eventName, payload = {}) {
    const ctx = this.getPlayerContext(socket);
    if (!ctx) return { ok: false, error: 'Not in a room.' };
    const { room, player } = ctx;

    const toPlayerId = typeof payload.toPlayerId === 'string' ? payload.toPlayerId : '';
    const target = room.players.find((p) => p.id === toPlayerId && p.connected && p.socketId);
    if (!target) {
      return { ok: false, error: 'Target peer not connected.' };
    }

    this.io.to(target.socketId).emit(eventName, {
      fromPlayerId: player.id,
      sdp: payload.sdp || null,
      candidate: payload.candidate || null
    });
    return { ok: true };
  }
}

module.exports = {
  RoomManager,
  PHASES,
  sanitizeNickname,
  deduplicateNickname,
  normalizeGuess
};
