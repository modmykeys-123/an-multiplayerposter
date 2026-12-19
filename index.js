const http = require('http');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');
const { WordService } = require('./wordService');
const { RoomManager } = require('./roomManager');

function createImposterServer(options = {}) {
  const app = express();
  const corsOrigin = process.env.CORS_ORIGIN || '*';
  app.use(cors({ origin: corsOrigin }));
  app.use(express.json());

  const httpServer = http.createServer(app);
  const io = new Server(httpServer, {
    cors: {
      origin: corsOrigin,
      methods: ['GET', 'POST']
    },
    pingInterval: 10000,
    pingTimeout: 20000
  });

  const wordService = options.wordService || new WordService();
  const roomManager = new RoomManager({
    io,
    wordService,
    durations: options.durations
  });

  const startedAt = Date.now();

  // Debug view: open <server>/debug in a browser to see the rooms (no room codes are shown).
  app.get('/debug', (_req, res) => {
    const rooms = [...roomManager.rooms.values()].map((room) => ({
      isPublic: !!(room.settings && room.settings.isPublic),
      phase: room.phase,
      round: room.currentRound,
      players: room.players.map((p) => ({ name: p.nickname, connected: p.connected, mic: !!p.micOn }))
    }));
    res.json({
      status: 'ok',
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      roomCount: rooms.length,
      rooms
    });
  });

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      rooms: roomManager.rooms.size,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      serverNow: Date.now()
    });
  });

  app.get('/public-rooms', (_req, res) => {
    res.json({ rooms: roomManager.getPublicRoomsList() });
  });

  const safeHandler = (socket, handler) => async (payload, ack) => {
    const respond = typeof ack === 'function' ? ack : () => {};
    if (!roomManager.checkRateLimit(socket.id)) {
      const err = { ok: false, error: 'Too many requests. Please slow down.' };
      respond(err);
      socket.emit('error', err);
      return;
    }
    try {
      const result = await handler(payload || {});
      respond(result);
      if (result && result.ok === false && typeof ack !== 'function') {
        socket.emit('error', { message: result.error });
      }
    } catch (err) {
      const failure = { ok: false, error: err?.message || 'Internal server error.' };
      respond(failure);
      socket.emit('error', { message: failure.error });
    }
  };

  io.on('connection', (socket) => {
    socket.on(
      'listPublicRooms',
      safeHandler(socket, () => ({
        ok: true,
        rooms: roomManager.getPublicRoomsList()
      }))
    );

    socket.on('createRoom', safeHandler(socket, (payload) => roomManager.createRoom(socket, payload)));
    socket.on('joinRoom', safeHandler(socket, (payload) => roomManager.joinRoom(socket, payload)));
    socket.on('reconnectRoom', safeHandler(socket, (payload) => roomManager.reconnectRoom(socket, payload)));
    socket.on('leaveRoom', safeHandler(socket, () => roomManager.leaveRoom(socket)));
    socket.on('toggleReady', safeHandler(socket, (payload) => roomManager.toggleReady(socket, payload)));
    socket.on('updateSettings', safeHandler(socket, (payload) => roomManager.updateSettings(socket, payload)));
    socket.on('startGame', safeHandler(socket, () => roomManager.startGame(socket)));
    socket.on('doneTurn', safeHandler(socket, () => roomManager.doneTurn(socket)));
    socket.on('typedClue', safeHandler(socket, (payload) => roomManager.submitTypedClue(socket, payload)));
    socket.on('readyToVote', safeHandler(socket, (payload) => roomManager.readyToVote(socket, payload)));
    socket.on('skipToVoting', safeHandler(socket, () => roomManager.skipToVoting(socket)));
    socket.on('submitVote', safeHandler(socket, (payload) => roomManager.submitVote(socket, payload)));
    socket.on('imposterGuess', safeHandler(socket, (payload) => roomManager.submitImposterGuess(socket, payload)));
    socket.on('nextRound', safeHandler(socket, () => roomManager.nextRound(socket)));
    socket.on('playAgain', safeHandler(socket, () => roomManager.playAgain(socket)));
    socket.on('setMicState', safeHandler(socket, (payload) => roomManager.setMicState(socket, payload)));

    socket.on('webrtcOffer', safeHandler(socket, (payload) => roomManager.relayWebRtc(socket, 'webrtcOffer', payload)));
    socket.on('webrtcAnswer', safeHandler(socket, (payload) => roomManager.relayWebRtc(socket, 'webrtcAnswer', payload)));
    socket.on('webrtcIce', safeHandler(socket, (payload) => roomManager.relayWebRtc(socket, 'webrtcIce', payload)));

    socket.on('disconnect', () => {
      roomManager.handleDisconnect(socket);
    });
  });

  return { app, httpServer, io, roomManager, wordService };
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3000);
  const { httpServer } = createImposterServer();
  httpServer.listen(port, '0.0.0.0', () => {
    console.log(`IMPOSTER server listening on port ${port}`);
  });
}

module.exports = { createImposterServer };
