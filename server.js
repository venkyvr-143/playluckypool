const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
});

const PORT = process.env.PORT || 3000;
const MIN_NUM = 11;
const MAX_NUM = 55;
const TOTAL_RANGE = 43;

const rooms = {};

function createRoom(roomName) {
  rooms[roomName] = {
    roomName,
    players: [],
    roomStake: null,
    pool: 0,
    currentTurn: 0,
    lastAction: null,
    roundActions: {},
    ledger: {},
    lastResult: 'Waiting for players...',
    started: false,
    round: 1,
    chat: [],
    typing: '',
  };
  return rooms[roomName];
}

function getRoom(roomName) {
  if (!roomName) roomName = 'main';
  if (!rooms[roomName]) return createRoom(roomName);
  return rooms[roomName];
}

app.use(express.static(path.join(__dirname, '..')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'index.html'));
});

function randomNum() {
  return Math.floor(Math.random() * (MAX_NUM - MIN_NUM + 1)) + MIN_NUM;
}

function assignNumbers() {
  let a = randomNum();
  let b = randomNum();
  while (b === a) b = randomNum();
  if (a > b) [a, b] = [b, a];
  return [a, b];
}

function setPlayerNumbers(player) {
  player.numbers = assignNumbers();
}

function nextTurn(room) {
  if (room.players.length === 0) {
    room.currentTurn = 0;
    return;
  }
  room.currentTurn = (room.currentTurn + 1) % room.players.length;
}

function markPlayerActed(room, playerId) {
  room.roundActions[playerId] = true;
}

function isRoundComplete(room) {
  return room.players.length > 0 && Object.keys(room.roundActions).length >= room.players.length;
}

function resetRound(room) {
  room.roundActions = {};
}

function resetAllNumbers(room) {
  room.players.forEach(setPlayerNumbers);
}

function advanceTurnAndMaybeRound(room, playerIndex) {
  markPlayerActed(room, room.players[playerIndex].id);

  if (isRoundComplete(room)) {
    room.round += 1;
    room.lastResult += ' Round complete. New numbers assigned for all players.';
    resetAllNumbers(room);
    resetRound(room);
    room.lastAction = null;
    room.currentTurn = (playerIndex + 1) % room.players.length;
    return;
  }

  nextTurn(room);
}

function computeRange(player) {
  const [a, b] = player.numbers;
  const mini = Math.min(a, b);
  const maxi = Math.max(a, b);
  return maxi - mini - 1;
}

function computeBetLimit(room, player) {
  const rng = computeRange(player);
  if (room.pool === 0) {
    return 30;
  }
  if (rng > TOTAL_RANGE / 2) {
    return Math.max(1, Math.floor(room.pool * 0.5));
  }
  return Math.max(1, room.pool);
}

function getRoomList() {
  return Object.values(rooms).map(r => ({
    roomName: r.roomName,
    players: r.players.length,
    started: r.started,
    round: r.round,
  }));
}

function broadcastRoomList() {
  io.emit('roomList', getRoomList());
}

function broadcastState(roomName) {
  const room = getRoom(roomName);
  const players = room.players;

  const state = {
    players: players.map(p => ({ id: p.id, name: p.name, numbers: p.numbers, score: p.score, stake: p.stake, lastBid: p.lastBid || 0, ready: p.ready || false })),
    pool: room.pool,
    roomStake: room.roomStake,
    currentTurn: players.length > 0 ? players[room.currentTurn]?.id : null,
    currentTurnName: players.length > 0 ? players[room.currentTurn]?.name : null,
    lastResult: room.lastResult,
    ledger: room.ledger,
    gameStarted: room.started,
    canPlay: room.started && players.length >= 2,
    readyCount: players.filter(p => p.ready).length,
    totalPlayers: players.length,
    roomName,
    round: room.round,
    chat: room.chat,
    typing: room.typing || '',
  };
  io.to(roomName).emit('gameState', state);
}

io.on('connection', socket => {
  console.log('new connection', socket.id);

  socket.on('join', payload => {
    if (!payload || typeof payload.name !== 'string') return;
    const roomName = String(payload.room || 'main').trim().slice(0, 20) || 'main';
    const room = getRoom(roomName);

    const name = payload.name.trim().slice(0, 20);
    const stake = Math.max(1, Math.floor(Number(payload.stake) || 10));

    if (room.players.find(p => p.name.toLowerCase() === name.toLowerCase())) {
      socket.emit('joinFailed', `Name '${name}' is already taken in this room`);
      return;
    }

    if (room.roomStake !== null && stake !== room.roomStake) {
      socket.emit('joinFailed', `Room stake is ${room.roomStake}; join with same amount`);
      return;
    }

    if (room.roomStake === null) room.roomStake = stake;

    const newPlayer = {
      id: socket.id,
      name,
      numbers: assignNumbers(),
      stake,
      lastBid: 0,
      ready: false,
    };

    room.players.push(newPlayer);
    room.ledger[newPlayer.name] = room.ledger[newPlayer.name] || 0;
    room.pool += stake;
    room.ledger[newPlayer.name] -= stake;
    room.lastResult = `${newPlayer.name} joined with entry stake ${stake}. Pool is ${room.pool}.`;

    if (room.players.length === 1) room.currentTurn = 0;

    socket.join(roomName);
    socket.roomName = roomName;

    broadcastState(roomName);
    broadcastRoomList();
  });

  socket.on('bet', amount => {
    const roomName = socket.roomName || 'main';
    const room = getRoom(roomName);
    if (!room.started) {
      room.lastResult = 'Game has not started yet. Ready up to begin.';
      broadcastState(roomName);
      return;
    }
    const playerIndex = room.players.findIndex(p => p.id === socket.id);
    if (playerIndex === -1 || playerIndex !== room.currentTurn) return;

    const player = room.players[playerIndex];
    const bet = Math.max(1, Math.floor(Number(amount) || 0));
    const betLimit = computeBetLimit(room, player);
    if (bet <= 0 || bet > betLimit) {
      room.lastResult = `${player.name}: invalid bet (max ${betLimit}).`;
      broadcastState(roomName);
      return;
    }

    player.lastBid = bet;
    const roll = randomNum();
    const [a, b] = player.numbers;
    const min = Math.min(a, b);
    const max = Math.max(a, b);
    const win = roll > min && roll < max;

    if (win) {
      const winAmount = Math.min(bet, room.pool);
      room.pool = Math.max(0, room.pool - winAmount);
      room.ledger[player.name] = (room.ledger[player.name] || 0) + winAmount;
      room.lastResult = `${player.name} BET ${bet} -> roll ${roll} is WIN! Won ${winAmount}. Remaining pool ${room.pool}.`;
      room.lastAction = 'win';

      io.to(roomName).emit('result', { msg: `🏆 ${player.name} WON ₹${winAmount}` });

      if (room.pool === 0) {
        room.started = false;
        room.lastResult += ' Pool reached 0. Game complete.';
        broadcastState(roomName);
        return;
      }
    } else {
      room.pool += bet;
      room.ledger[player.name] = (room.ledger[player.name] || 0) - bet;
      room.lastResult = `${player.name} BET ${bet} -> roll ${roll} LOSE. Pool now ${room.pool}.`;

      if (room.lastAction === 'skip') {
        resetAllNumbers(room);
        room.lastResult += ' Skip then loss: new numbers assigned for everyone.';
      }

      room.lastAction = 'lose';
    }

    advanceTurnAndMaybeRound(room, playerIndex);
    broadcastState(roomName);
  });

  socket.on('skip', () => {
    const roomName = socket.roomName || 'main';
    const room = getRoom(roomName);
    if (!room.started) {
      room.lastResult = 'Game has not started yet. Ready up to begin.';
      broadcastState(roomName);
      return;
    }
    const playerIndex = room.players.findIndex(p => p.id === socket.id);
    if (playerIndex === -1 || playerIndex !== room.currentTurn) return;

    room.lastAction = 'skip';
    room.lastResult = `${room.players[playerIndex].name} skipped their turn.`;

    advanceTurnAndMaybeRound(room, playerIndex);
    broadcastState(roomName);
  });

  socket.on('ready', () => {
    const roomName = socket.roomName || 'main';
    const room = getRoom(roomName);
    const player = room.players.find(p => p.id === socket.id);
    if (!player) return;
    player.ready = true;
    room.lastResult = `${player.name} is ready.`;

    const readyCount = room.players.filter(p => p.ready).length;
    if (room.players.length >= 2 && readyCount === room.players.length) {
      room.started = true;
      room.lastResult = 'All players ready. Game started!';
    }

    broadcastState(roomName);
    broadcastRoomList();
  });

  socket.on('typing', isTyping => {
    const roomName = socket.roomName || 'main';
    const room = getRoom(roomName);
    const player = room.players.find(p => p.id === socket.id);
    if (!player) return;
    room.typing = isTyping ? player.name : '';
    broadcastState(roomName);
  });

  socket.on('chat', message => {
    const roomName = socket.roomName || 'main';
    const room = getRoom(roomName);
    const player = room.players.find(p => p.id === socket.id);
    if (!player || !message || typeof message !== 'string') return;

    room.typing = '';
    room.chat.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2,8)}`,
      name: player.name,
      fromId: player.id,
      type:'text',
      message: message.trim().slice(0, 200),
      timestamp: new Date().toISOString(),
    });

    if (room.chat.length > 100) room.chat.shift();
    broadcastState(roomName);
  });

  socket.on('voice', dataUrl => {
    const roomName = socket.roomName || 'main';
    const room = getRoom(roomName);
    const player = room.players.find(p => p.id === socket.id);
    if (!player || !dataUrl || typeof dataUrl !== 'string') return;

    room.typing = '';
    room.chat.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2,8)}`,
      name: player.name,
      fromId: player.id,
      type:'voice',
      url: dataUrl,
      timestamp: new Date().toISOString(),
    });

    if (room.chat.length > 100) room.chat.shift();
    broadcastState(roomName);
  });

  socket.on('disconnect', () => {
    const roomName = socket.roomName || 'main';
    const room = getRoom(roomName);
    const idx = room.players.findIndex(p => p.id === socket.id);
    if (idx !== -1) {
      const lost = room.players.splice(idx, 1)[0];
      delete room.ledger[lost.name];
      room.lastResult = `${lost.name} left the game.`;
      if (room.players.length === 0) {
        delete rooms[roomName];
      } else if (room.currentTurn >= room.players.length) {
        room.currentTurn = 0;
      }
      broadcastState(roomName);
      broadcastRoomList();
    }
  });
});

server.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
