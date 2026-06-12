/**
 * SONGO – Serveur multijoueur
 * npm install express ws
 * node server.js
 */

const express   = require('express');
const http      = require('http');
const WebSocket = require('ws');
const path      = require('path');
const crypto    = require('crypto');

const app    = express();
const server = http.createServer(app);
const wss    = new WebSocket.Server({ server });

app.use(express.json());
app.use(express.static(__dirname));

// Route principale → redirige vers le jeu en ligne
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'songo_online.html'));
});

// Route locale (2 joueurs même écran)
app.get('/local', (req, res) => {
  res.sendFile(path.join(__dirname, 'songo_local.html'));
});

// ── État global des salles ──
const rooms = {}; // roomId -> RoomState

function newBoard()   { return Array(14).fill(4); }
function uid()        { return crypto.randomBytes(4).toString('hex').toUpperCase(); }

function createRoom() {
  const id = uid();
  rooms[id] = {
    id,
    board:    newBoard(),
    captured: [0, 0],
    current:  1,          // 0=NORD, 1=SUD — SUD commence
    players:  [null, null], // sockets
    names:    ['Nord', 'Sud'],
    started:  false,
    over:     false,
  };
  return id;
}

// ── Logique du jeu ──
const ORDER = [7,8,9,10,11,12,13, 6,5,4,3,2,1,0];

function nextHole(idx) {
  const pos = ORDER.indexOf(idx);
  return ORDER[(pos + 1) % 14];
}

function applyMove(state, startIdx) {
  const { board, captured, current } = state;
  const owner = startIdx < 7 ? 0 : 1;
  if (owner !== current || board[startIdx] === 0) return { ok: false, err: 'Coup invalide' };

  let seeds = board[startIdx];
  board[startIdx] = 0;
  let cur = startIdx;

  while (seeds > 0) {
    cur = nextHole(cur);
    if (cur === startIdx) continue;
    board[cur]++;
    seeds--;
  }

  // Captures
  let capturedNow = 0;
  let captureIdx = cur;
  while (true) {
    const cOwner = captureIdx < 7 ? 0 : 1;
    if (cOwner === current) break;
    const c = board[captureIdx];
    if (c >= 2 && c <= 4) {
      captured[current] += c;
      capturedNow += c;
      board[captureIdx] = 0;
      // Remonte
      const pos = ORDER.indexOf(captureIdx);
      captureIdx = ORDER[(pos - 1 + 14) % 14];
    } else break;
  }

  // Fin de partie
  const nextPlayer = 1 - current;
  const nextRange  = nextPlayer === 0 ? board.slice(0,7) : board.slice(7,14);
  const gameOver   = nextRange.every(v => v === 0);

  if (gameOver) {
    captured[0] += board.slice(0,7).reduce((a,b)=>a+b,0);
    captured[1] += board.slice(7,14).reduce((a,b)=>a+b,0);
    board.fill(0);
    state.over = true;
  } else {
    state.current = nextPlayer;
  }

  return { ok: true, capturedNow, gameOver, winner: gameOver ? (captured[0]>captured[1]?0:captured[1]>captured[0]?1:-1) : null };
}

// ── WebSocket ──
wss.on('connection', (ws) => {
  ws.roomId   = null;
  ws.playerIdx = null;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    handleMessage(ws, msg);
  });

  ws.on('close', () => {
    if (!ws.roomId) return;
    const room = rooms[ws.roomId];
    if (!room) return;
    const other = room.players[1 - ws.playerIdx];
    if (other && other.readyState === WebSocket.OPEN) {
      other.send(JSON.stringify({ type: 'opponent_left' }));
    }
  });
});

function broadcast(room, msg) {
  room.players.forEach(ws => {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  });
}

function handleMessage(ws, msg) {
  switch (msg.type) {

    case 'create_room': {
      const roomId = createRoom();
      const room   = rooms[roomId];
      room.players[1] = ws; // SUD crée et attend
      room.names[1]   = msg.name || 'Joueur Sud';
      ws.roomId    = roomId;
      ws.playerIdx = 1;
      ws.send(JSON.stringify({ type: 'room_created', roomId, playerIdx: 1, name: room.names[1] }));
      break;
    }

    case 'join_room': {
      const room = rooms[msg.roomId];
      if (!room) { ws.send(JSON.stringify({ type: 'error', err: 'Salle introuvable' })); return; }
      if (room.players[0]) { ws.send(JSON.stringify({ type: 'error', err: 'Salle pleine' })); return; }
      room.players[0] = ws; // NORD rejoint
      room.names[0]   = msg.name || 'Joueur Nord';
      ws.roomId    = msg.roomId;
      ws.playerIdx = 0;
      room.started = true;

      broadcast(room, {
        type: 'game_start',
        board:    room.board,
        captured: room.captured,
        current:  room.current,
        names:    room.names,
      });
      break;
    }

    case 'move': {
      const room = rooms[ws.roomId];
      if (!room || !room.started || room.over) return;
      if (ws.playerIdx !== room.current) {
        ws.send(JSON.stringify({ type: 'error', err: "Ce n'est pas votre tour" }));
        return;
      }
      const result = applyMove(room, msg.holeIdx);
      if (!result.ok) { ws.send(JSON.stringify({ type: 'error', err: result.err })); return; }

      broadcast(room, {
        type:         'state_update',
        board:        room.board,
        captured:     room.captured,
        current:      room.current,
        lastMove:     msg.holeIdx,
        capturedNow:  result.capturedNow,
        gameOver:     result.gameOver,
        winner:       result.winner,
        names:        room.names,
      });
      break;
    }

    case 'ping':
      ws.send(JSON.stringify({ type: 'pong' }));
      break;
  }
}

// ── Route API REST (fallback Ajax polling) ──
app.post('/api/create', (req, res) => {
  const roomId = createRoom();
  res.json({ roomId });
});

app.get('/api/state/:roomId', (req, res) => {
  const room = rooms[req.params.roomId];
  if (!room) return res.status(404).json({ err: 'Salle introuvable' });
  res.json({ board: room.board, captured: room.captured, current: room.current, started: room.started, over: room.over, names: room.names });
});

app.post('/api/move/:roomId', (req, res) => {
  const room = rooms[req.params.roomId];
  if (!room) return res.status(404).json({ err: 'Salle introuvable' });
  const { playerIdx, holeIdx } = req.body;
  if (playerIdx !== room.current) return res.status(400).json({ err: "Pas votre tour" });
  const result = applyMove(room, holeIdx);
  if (!result.ok) return res.status(400).json({ err: result.err });
  res.json({ board: room.board, captured: room.captured, current: room.current, capturedNow: result.capturedNow, gameOver: result.gameOver, winner: result.winner });
});

// ── Démarrage ──
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🎮 Songo server → http://localhost:${PORT}`));
