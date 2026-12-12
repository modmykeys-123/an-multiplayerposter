const test = require('node:test');
const assert = require('node:assert/strict');
const { WordService } = require('../src/wordService');
const { RoomManager, PHASES, deduplicateNickname, normalizeGuess } = require('../src/roomManager');

function createMockIo() {
  const emitted = [];
  const toTarget = (roomOrSocket) => ({
    emit: (event, data) => {
      emitted.push({ target: roomOrSocket, event, data });
    }
  });
  return {
    emitted,
    emit: (event, data) => emitted.push({ target: 'ALL', event, data }),
    to: toTarget
  };
}

function createMockSocket(id) {
  const events = [];
  const joined = new Set();
  return {
    id,
    events,
    joined,
    join: (room) => joined.add(room),
    leave: (room) => joined.delete(room),
    emit: (event, data) => events.push({ event, data })
  };
}

test('WordService falls back cleanly when network fails and filters secret word from clue', async () => {
  const ws = new WordService({
    fetchImpl: async () => {
      throw new Error('Network offline');
    }
  });
  const pick = await ws.pickWordAndClue({
    requestedCategory: 'Food',
    usedWords: new Set(['pizza']),
    includeClue: true
  });
  assert.equal(pick.category, 'Food');
  assert.equal(pick.source, 'fallback');
  assert.notEqual(pick.secretWord.toLowerCase(), 'pizza');
  assert.ok(pick.secretWord.length >= 3 && pick.secretWord.length <= 12);
  assert.ok(pick.imposterClue.includes('Food'));
  assert.ok(!pick.imposterClue.toLowerCase().includes(pick.secretWord.toLowerCase()));
});

test('Room creation, duplicate nickname, max 6 players, imposter bounds, and full 3-round match with scoring', async () => {
  const io = createMockIo();
  const ws = new WordService({
    fetchImpl: async () => {
      throw new Error('offline');
    }
  });
  const rm = new RoomManager({
    io,
    wordService: ws,
    durations: { roleRevealMs: 20, imposterGuessMs: 30, roundResultMs: 30, reconnectGraceMs: 40 }
  });

  const s1 = createMockSocket('sock1');
  const s2 = createMockSocket('sock2');
  const s3 = createMockSocket('sock3');
  const s4 = createMockSocket('sock4');

  const createRes = rm.createRoom(s1, { nickname: 'Alex', roomName: 'Late Night', isPublic: true });
  assert.equal(createRes.ok, true);
  const code = createRes.roomCode;

  assert.equal(rm.getPublicRoomsList().length, 1);

  const join2 = rm.joinRoom(s2, { roomCode: code, nickname: 'Alex' });
  assert.equal(join2.ok, true);
  assert.equal(join2.roomState.players[1].nickname, 'Alex 2');

  // Cannot start with 2 players
  const startEarly = await rm.startGame(s1);
  assert.equal(startEarly.ok, false);

  const join3 = rm.joinRoom(s3, { roomCode: code, nickname: 'Sam' });
  const join4 = rm.joinRoom(s4, { roomCode: code, nickname: 'Maya' });
  assert.equal(join3.ok, true);
  assert.equal(join4.ok, true);

  // 4 players -> max imposters = 2, 3 is blocked
  assert.equal(rm.updateSettings(s1, { imposterCount: 3 }).ok, false);
  assert.equal(rm.updateSettings(s1, { imposterCount: 2, totalRounds: 3 }).ok, true);

  // If s4 leaves, 3 players remain -> imposterCount auto-clamped to 1
  rm.leaveRoom(s4);
  assert.equal(rm.rooms.get(code).settings.imposterCount, 1);

  // Rejoin s4, set 1 imposter and 3 rounds, start match
  const rejoin4 = rm.joinRoom(s4, { roomCode: code, nickname: 'Maya' });
  assert.equal(rejoin4.ok, true);
  assert.equal(rm.updateSettings(s1, { imposterCount: 1, totalRounds: 3 }).ok, true);

  const startOk = await rm.startGame(s1);
  assert.equal(startOk.ok, true);
  const room = rm.rooms.get(code);
  assert.equal(room.phase, PHASES.ROLE_REVEAL);

  // Verify imposter never received secretWord
  const imposterId = Array.from(room.roundData.imposterIds)[0];
  const imposterSocket = room.players.find((p) => p.id === imposterId).socketId;
  const imposterPrivateMsgs = io.emitted.filter(
    (e) => e.target === imposterSocket && e.event === 'privateRole'
  );
  assert.equal(imposterPrivateMsgs[0].data.isImposter, true);
  assert.equal(imposterPrivateMsgs[0].data.secretWord, null);

  // Verify broadcast roomState never contains secretWord
  const broadcasts = io.emitted.filter((e) => e.event === 'roomState');
  for (const b of broadcasts) {
    assert.equal('secretWord' in b.data, false);
  }

  // Wait for ROLE_REVEAL -> CLUE_TURNS
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(room.phase, PHASES.CLUE_TURNS);

  // Finish all 4 speaker turns
  const sockMap = {
    sock1: s1,
    sock2: s2,
    sock3: s3,
    sock4: s4
  };
  for (let i = 0; i < 4; i++) {
    const activeId = room.turnOrder[room.currentTurnIndex];
    const activePlayer = room.players.find((p) => p.id === activeId);
    assert.equal(rm.doneTurn(sockMap[activePlayer.socketId]).ok, true);
  }

  assert.equal(room.phase, PHASES.DISCUSSION);
  assert.equal(rm.skipToVoting(s1).ok, true);
  assert.equal(room.phase, PHASES.VOTING);

  // All crew vote for the imposter, imposter votes for someone else
  const crew = room.players.filter((p) => !room.roundData.imposterIds.has(p.id));
  const imposter = room.players.find((p) => p.id === imposterId);
  for (const c of crew) {
    assert.equal(
      rm.submitVote(sockMap[c.socketId], { targetPlayerId: imposter.id, confirm: true }).ok,
      true
    );
  }
  assert.equal(
    rm.submitVote(sockMap[imposter.socketId], { targetPlayerId: crew[0].id, confirm: true }).ok,
    true
  );

  // Imposter caught -> IMPOSTER_GUESS phase
  assert.equal(room.phase, PHASES.IMPOSTER_GUESS);
  assert.equal(
    rm.submitImposterGuess(sockMap[imposter.socketId], {
      guess: `  ${room.roundData.secretWord.toLowerCase()}! `
    }).ok,
    true
  );

  // Caught imposter guessed correctly -> imposter gets +3 + 1 = 4 pts
  assert.equal(room.phase, PHASES.ROUND_RESULT);
  assert.equal(room.lastRoundResult.winner, 'IMPOSTER');
  assert.equal(imposter.points, 4);
  assert.equal(normalizeGuess('  Pizza! '), 'pizza');
  assert.equal(deduplicateNickname('Sam', [{ nickname: 'sam' }]), 'Sam 2');

  rm.deleteRoom(code);
});

test('Room capacity limit rejects 7th player and private room stays hidden from public list', () => {
  const io = createMockIo();
  const ws = new WordService({ fetchImpl: async () => { throw new Error('offline'); } });
  const rm = new RoomManager({ io, wordService: ws });
  const sockets = Array.from({ length: 7 }, (_, i) => createMockSocket(`s${i}`));

  const res = rm.createRoom(sockets[0], { nickname: 'Host', isPublic: false });
  assert.equal(res.ok, true);
  assert.equal(rm.getPublicRoomsList().length, 0);

  for (let i = 1; i < 6; i++) {
    assert.equal(rm.joinRoom(sockets[i], { roomCode: res.roomCode, nickname: `P${i}` }).ok, true);
  }
  const seventh = rm.joinRoom(sockets[6], { roomCode: res.roomCode, nickname: 'Seventh' });
  assert.equal(seventh.ok, false);
  assert.match(seventh.error, /full/i);
  rm.deleteRoom(res.roomCode);
});
