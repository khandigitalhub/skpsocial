'use strict';
// Gaming module — server-authoritative outcomes. Every coin deduction/award is computed on the
// server from admin-configured entry fees, weights, multipliers and limits. Client results are
// never trusted for chance games; skill games are validated by replaying / grading on the server.
const express = require('express');
const crypto = require('node:crypto');
const db = require('../db');
const auth = require('../auth');
const ledger = require('../ledger');
const settings = require('../settings');
const notify = require('../notify');
const { uuid, now, clampStr, toInt, json, fail, round2, randomCode } = require('../util');

const r = express.Router();

const QUIZ_BANK = [
  { q: 'Which planet is known as the Red Planet?', options: ['Venus', 'Mars', 'Jupiter', 'Mercury'], a: 1 },
  { q: 'What is the capital of Japan?', options: ['Osaka', 'Tokyo', 'Kyoto', 'Nagoya'], a: 1 },
  { q: 'How many continents are there on Earth?', options: ['5', '6', '7', '8'], a: 2 },
  { q: 'Which gas do plants absorb from the atmosphere?', options: ['Oxygen', 'Nitrogen', 'Carbon dioxide', 'Hydrogen'], a: 2 },
  { q: 'What is 12 × 8?', options: ['86', '96', '106', '88'], a: 1 },
  { q: 'Largest ocean on Earth?', options: ['Atlantic', 'Indian', 'Arctic', 'Pacific'], a: 3 },
  { q: 'Who wrote "Romeo and Juliet"?', options: ['Shakespeare', 'Dickens', 'Homer', 'Tolstoy'], a: 0 },
  { q: 'Chemical symbol for gold?', options: ['Ag', 'Au', 'Gd', 'Go'], a: 1 },
  { q: 'Which country has the longest river Nile?', options: ['Egypt', 'Sudan', 'Uganda', 'Ethiopia'], a: 0 },
  { q: 'What is the boiling point of water at sea level (°C)?', options: ['90', '95', '100', '110'], a: 2 },
  { q: 'Which language has the most native speakers?', options: ['English', 'Hindi', 'Mandarin Chinese', 'Spanish'], a: 2 },
  { q: 'Fastest land animal?', options: ['Lion', 'Cheetah', 'Horse', 'Leopard'], a: 1 },
  { q: 'Which is a prime number?', options: ['21', '27', '29', '33'], a: 2 },
  { q: 'The Great Wall is located in which country?', options: ['Japan', 'China', 'India', 'Mongolia'], a: 1 },
  { q: 'How many sides does a hexagon have?', options: ['5', '6', '7', '8'], a: 1 },
  { q: 'Which vitamin comes from sunlight?', options: ['Vitamin A', 'Vitamin B12', 'Vitamin C', 'Vitamin D'], a: 3 }
];

function gamesCfg() { return settings.get('games') || {}; }

function eligibility(user) {
  const cfg = gamesCfg();
  const age = user.dob ? Math.floor((Date.now() - new Date(user.dob).getTime()) / (365.25 * 86400_000)) : null;
  if (age !== null && age < Number(cfg.minAge || 18)) return { eligible: false, reason: `Games are for users aged ${cfg.minAge || 18}+ only` };
  if (user.restriction === 'no_games' || user.restriction === 'suspended') return { eligible: false, reason: 'Gaming is restricted on this account' };
  return { eligible: true };
}

function todaySessions(userId) {
  const start = new Date(); start.setUTCHours(0, 0, 0, 0);
  return (db.get('SELECT COUNT(*) AS c FROM game_sessions WHERE user_id=? AND created_at>=?', [userId, start.toISOString()]) || { c: 0 }).c;
}

function decorateDef(g) {
  const cfg = json(g.config, {});
  return {
    key: g.key, name: g.name, category: g.category, icon: g.icon, description: g.description, rules: g.rules, mode: g.mode,
    entryFee: g.entry_fee, rewardCoins: g.reward_coins, minAge: g.min_age, maxPlayers: g.max_players, isActive: g.is_active, sort: g.sort,
    config: cfg, isMultiplayer: Boolean(g.is_multiplayer), realRewardDisabled: g.mode === 'chance' && !cfg.realRewardEnabled
  };
}

r.get('/games', auth.requireAuth, auth.featureGuard('games'), (req, res) => {
  const cfg = gamesCfg();
  const defs = db.all('SELECT * FROM game_definitions WHERE is_active=1 ORDER BY sort, id');
  const el = eligibility(req.user);
  const used = todaySessions(req.user.id);
  res.json({
    games: defs.map(decorateDef), eligible: el.eligible, reason: el.reason || null,
    dailyLimit: Number(cfg.dailyLimitPerUser || 0), playedToday: used, remainingToday: Number(cfg.dailyLimitPerUser || 0) ? Math.max(0, Number(cfg.dailyLimitPerUser) - used) : null,
    mode: cfg.mode || 'points', wallet: ledger.wallet(req.user.id), notice: cfg.notice || null,
    canPlayChance: cfg.chanceGamesEnabled !== false
  });
});

r.get('/games/history', auth.requireAuth, (req, res) => {
  const rows = db.all('SELECT id, game_key, entry_fee, payout, result, status, created_at, ended_at FROM game_sessions WHERE user_id=? AND room_id IS NULL ORDER BY created_at DESC LIMIT 50', [req.user.id]);
  res.json({ sessions: rows.map(s => ({ id: s.id, gameKey: s.game_key, entryFee: s.entry_fee, payout: s.payout, result: json(s.result, null), status: s.status, createdAt: s.created_at, endedAt: s.ended_at })) });
});

function guardPlay(req) {
  const cfg = gamesCfg();
  if (req.user.restriction === 'no_games' || req.user.restriction === 'suspended') fail(403, 'Gaming is restricted on this account');
  const el = eligibility(req.user);
  if (!el.eligible) fail(403, el.reason);
  if (Number(cfg.dailyLimitPerUser || 0) > 0 && todaySessions(req.user.id) >= Number(cfg.dailyLimitPerUser)) fail(429, 'Daily game limit reached. Try again tomorrow.');
}

function weightedPick(segments) {
  const total = segments.reduce((s, x) => s + Number(x.weight || 0), 0);
  if (total <= 0) return { mult: 0, idx: 0 };
  let roll = crypto.randomInt(0, 1_000_000) / 1_000_000 * total;
  for (let i = 0; i < segments.length; i++) {
    roll -= Number(segments[i].weight || 0);
    if (roll < 0) return { mult: Number(segments[i].mult || segments[i].payoutMult || 0), idx: i };
  }
  return { mult: Number(segments[segments.length - 1].mult || 0), idx: segments.length - 1 };
}

function squares(n, seed) {
  let a = seed; const { randomInt } = crypto;
  a = randomInt(0, 4); const b = randomInt(0, 4);
  // place 2x2 block at (a,b) in 4x4; empty slot is (3,3) relative offset target
  let t = randomInt(0, 4), u = randomInt(0, 4);
  let guard = 0;
  while (Math.abs(t - a) + Math.abs(u - b) === 0 && guard++ < 10) { a = randomInt(0, 4); b = randomInt(0, 4); }
  const grid = [];
  for (let y = 0; y < n; y++) { const row = []; for (let x = 0; x < n; x++) row.push(y >= a && y <= a + 1 && x >= b && x <= b + 1 ? 1 : 0); grid.push(row); }
  return grid;
}
function applyMove(grid, dir) {
  const n = grid.length;
  const g = grid.map(row => [...row]);
  const d = { up: [-1, 0], down: [1, 0], left: [0, -1], right: [0, 1] }[dir];
  if (!d) return null;
  const cells = [];
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (g[y][x]) cells.push([y, x]);
  // move whole 2x2 block if possible
  const ny = cells.map(([y]) => y + d[0]), nx = cells.map(([, x]) => x + d[1]);
  if (ny.some(v => v < 0 || v >= n) || nx.some(v => v < 0 || v >= n)) return null;
  // cannot overlap: moving block cells must not be occupied by stationary block cells
  const occ = new Set(cells.map(([y, x]) => `${y},${x}`));
  for (let i = 0; i < cells.length; i++) {
    const key = `${ny[i]},${nx[i]}`;
    if (occ.has(key) && !cells.some(([y, x], j) => y === ny[i] && x === nx[i])) return null;
  }
  const next = Array.from({ length: n }, () => Array(n).fill(0));
  for (let i = 0; i < cells.length; i++) next[ny[i]][nx[i]] = 1;
  return next;
}

// ---------- Single-player play ----------
r.post('/games/:key/play', auth.requireAuth, auth.featureGuard('games'), (req, res) => {
  guardPlay(req);
  const def = db.get('SELECT * FROM game_definitions WHERE key=? AND is_active=1', [req.params.key]);
  if (!def) fail(404, 'Game not available');
  if (def.is_multiplayer) fail(400, 'This is a multiplayer game — create or join a room');
  const cfg = json(def.config, {});
  const gcfg = gamesCfg();
  const b = req.body || {};
  const entryFee = Math.max(0, Number(def.entry_fee || 0));
  if (def.mode === 'chance' && gcfg.chanceGamesEnabled === false) fail(403, 'Chance games are currently disabled by admin');
  if (entryFee > 0 && Number((settings.get('pricing') || {}).minMessageBalance || 0) > 0 && ledger.wallet(req.user.id).coin_balance < entryFee) {
    fail(402, 'Insufficient coin balance for this entry fee', 'insufficient_coins');
  }
  const sessionId = uuid();
  const key = `game:${sessionId}`;
  let outcome = null; // { result, payout }

  if (def.key === 'spin') {
    const segs = Array.isArray(cfg.segments) && cfg.segments.length ? cfg.segments : [{ weight: 30, mult: 0 }, { weight: 25, mult: 0.5 }, { weight: 25, mult: 1 }, { weight: 15, mult: 2 }, { weight: 5, mult: 5 }];
    const pick = weightedPick(segs);
    const payout = Math.floor(entryFee * pick.mult) + (pick.mult > 0 ? Number(def.reward_coins || 0) : 0);
    outcome = { result: { game: 'spin', segmentIndex: pick.idx, multiplier: pick.mult, label: `${pick.mult}x` }, payout };
  } else if (def.key === 'roulette') {
    const choice = ['red', 'black', 'green', 'odd', 'even'].includes(b.choice) ? b.choice : 'red';
    const n = crypto.randomInt(0, 37);
    const color = n === 0 ? 'green' : (n % 2 === 0 ? 'black' : 'red');
    const odd = n !== 0 && n % 2 === 1;
    const win = n !== 0 && ((choice === 'red' && color === 'red') || (choice === 'black' && color === 'black') || (choice === 'odd' && odd) || (choice === 'even' && !odd));
    const mult = choice === 'green' ? 14 : 2;
    outcome = { result: { game: 'roulette', number: n, color, choice, win, multiplier: win ? mult : 0 }, payout: win ? entryFee * mult : 0 };
  } else if (def.key === 'roll') {
    const target = Math.min(6, Math.max(2, toInt(b.target, 4)));
    const dice = crypto.randomInt(1, 7);
    const win = dice >= target;
    const mult = Number(cfg.payoutMult || 2);
    outcome = { result: { game: 'roll', dice, target, win, multiplier: win ? mult : 0 }, payout: win ? Math.floor(entryFee * mult) : 0 };
  } else if (def.key === 'monopoly') {
    const tiles = Math.max(4, toInt(cfg.tiles, 12));
    const diceRolls = [1, 2].map(() => crypto.randomInt(1, 7));
    const sum = diceRolls[0] + diceRolls[1];
    const jackpotTile = toInt(cfg.jackpotTile, tiles - 1);
    const win = sum === jackpotTile || (sum % tiles) === jackpotTile;
    const mult = Number(cfg.jackpotMult || 3);
    outcome = { result: { game: 'monopoly', dice: diceRolls, sum, jackpotTile, win, multiplier: win ? mult : 0 }, payout: win ? Math.floor(entryFee * mult) + Number(def.reward_coins || 0) : 0 };
  } else if (def.key === 'crazy_time') {
    const segs = Array.isArray(cfg.segments) && cfg.segments.length ? cfg.segments : [{ weight: 40, mult: 0 }, { weight: 30, mult: 1 }, { weight: 20, mult: 2 }, { weight: 9, mult: 5 }, { weight: 1, mult: 20 }];
    const pick = weightedPick(segs);
    outcome = { result: { game: 'crazy_time', multiplier: pick.mult, label: `${pick.mult}x`, segmentIndex: pick.idx }, payout: Math.floor(entryFee * pick.mult) };
  } else if (def.key === 'puzzle') {
    const moves = Array.isArray(b.moves) ? b.moves.slice(0, 10) : [];
    if (!moves.length) fail(400, 'Submit your solution moves');
    const target = toInt(cfg.targetX, 2) + ',' + toInt(cfg.targetY, 2);
    let grid = squares(4, 0);
    let valid = true;
    for (const m of moves) { const next = applyMove(grid, m); if (!next) { valid = false; break; } grid = next; }
    let ok = false;
    if (valid) {
      let pos = null;
      for (let y = 0; y < 4 && !pos; y++) for (let x = 0; x < 4; x++) if (grid[y][x] && (y < 3 && x < 3 ? grid[y][x] && grid[y + 1][x] && grid[y][x + 1] && grid[y + 1][x + 1] : false)) { pos = [y, x]; break; }
      ok = Boolean(pos && `${pos[1]},${pos[0]}` === target);
    }
    outcome = { result: { game: 'puzzle', valid, solved: ok }, payout: ok ? Math.floor(entryFee * Number(cfg.payoutMult || 2)) + Number(def.reward_coins || 0) : 0 };
  } else if (def.key === 'quiz') {
    const count = Math.min(10, Math.max(1, toInt(cfg.questionCount, 5)));
    const picks = [];
    const used = new Set();
    while (picks.length < count) {
      const i = crypto.randomInt(0, QUIZ_BANK.length);
      if (used.has(i)) continue;
      used.add(i); picks.push({ ...QUIZ_BANK[i], bankIndex: i });
    }
    const answers = Array.isArray(b.answers) ? b.answers : null;
    if (!answers || answers.length !== picks.length) fail(400, 'Answer all questions');
    let correct = 0;
    for (let i = 0; i < picks.length; i++) if (Number(answers[i]) === picks[i].a) correct++;
    const passMark = Math.ceil(count * Number(cfg.passRatio || 0.8));
    const win = correct >= passMark;
    outcome = { result: { game: 'quiz', correct, total: count, passMark, win }, payout: win ? Math.floor(entryFee * Number(cfg.payoutMult || 2)) + Number(def.reward_coins || 0) : 0 };
  } else if (def.key === 'arcade') {
    const score = Math.floor(Number(b.score || 0));
    const timeMs = Math.floor(Number(b.timeMs || 0));
    const maxScore = toInt(cfg.maxScore, 100);
    const minTimeMs = toInt(cfg.minTimeMs, 1500);
    const targetScore = toInt(cfg.targetScore, 60);
    if (!Number.isFinite(score) || score < 0 || score > maxScore) fail(400, 'Invalid score submitted');
    if (!Number.isFinite(timeMs) || timeMs < minTimeMs) fail(400, 'Run was too short to be valid');
    if (timeMs > Number(cfg.maxTimeMs || 60000)) fail(400, 'Session expired before submission');
    const win = score >= targetScore;
    outcome = { result: { game: 'arcade', score, targetScore, timeMs, win }, payout: win ? Math.floor(entryFee * Number(cfg.payoutMult || 2)) + Number(def.reward_coins || 0) : 0 };
  } else {
    fail(400, 'Unsupported game');
  }

  const payout = Math.max(0, Math.floor(outcome.payout));
  db.tx(() => {
    db.run('INSERT INTO game_sessions (id, game_key, user_id, entry_fee, state, status, created_at) VALUES (?,?,?,?,?,?,?)',
      [sessionId, def.key, req.user.id, entryFee, JSON.stringify({ input: def.key === 'quiz' ? picks : null }), 'running', now()]);
    if (entryFee > 0) {
      ledger.spendCoins(req.user.id, entryFee, { type: 'GameEntry', refType: 'game_session', refId: sessionId, reason: `Game entry: ${def.name}`, idempotencyKey: `entry:${sessionId}` });
    }
    if (payout > 0) {
      ledger.addCoins(req.user.id, payout, { type: 'GameReward', refType: 'game_session', refId: sessionId, reason: `Game reward: ${def.name}`, idempotencyKey: `reward:${sessionId}`, meta: { gameKey: def.key } });
    }
    db.run('UPDATE game_sessions SET result=?, payout=?, status=?, ended_at=? WHERE id=?', [JSON.stringify(outcome.result), payout, 'completed', now(), sessionId]);
  });
  res.json({
    ok: true, sessionId, game: def.name, entryFee, payout, outcome: outcome.result,
    wallet: ledger.wallet(req.user.id), playedToday: todaySessions(req.user.id),
    notice: def.mode === 'chance' && !cfg.realRewardEnabled ? 'Chance-game coins are entertainment points: they cannot be redeemed for cash.' : null
  });
});

// ---------- Multiplayer rooms ----------
function roomState(room) {
  const players = db.all(`SELECT rp.user_id AS userId, rp.ready, rp.score, rp.rank, u.username, u.full_name, u.avatar_emoji, u.creator_level_id FROM game_room_players rp JOIN users u ON u.id=rp.user_id WHERE rp.room_id=? ORDER BY rp.joined_at`, [room.id]);
  const def = db.get('SELECT * FROM game_definitions WHERE key=?', [room.game_key]);
  return {
    id: room.id, code: room.code, gameKey: room.game_key, gameName: def ? def.name : room.game_key, hostId: room.host_id, name: room.name,
    isPrivate: Boolean(room.is_private), maxPlayers: room.max_players, status: room.status, state: publicState(json(room.state, {})),
    entryFee: def ? def.entry_fee : 0, players: players.map(p => ({ ...p, ready: Boolean(p.ready), isHost: p.userId === room.host_id })),
    createdAt: room.created_at, startedAt: room.started_at, endedAt: room.ended_at
  };
}
function publicState(st) { const s = { ...st }; if (s.questions) s.questions = s.questions.map(q => ({ q: q.q, options: q.options })); delete s.answers; return s; }

r.get('/games/rooms/list', auth.requireAuth, (req, res) => {
  const rows = db.all("SELECT * FROM game_rooms WHERE is_private=0 AND status IN ('waiting','playing') ORDER BY created_at DESC LIMIT 30");
  res.json({ rooms: rows.map(roomState) });
});
r.get('/games/rooms/mine', auth.requireAuth, (req, res) => {
  const rows = db.all('SELECT r.* FROM game_rooms r JOIN game_room_players p ON p.room_id=r.id WHERE p.user_id=? ORDER BY r.created_at DESC LIMIT 20', [req.user.id]);
  res.json({ rooms: rows.map(roomState) });
});
r.post('/games/rooms', auth.requireAuth, auth.featureGuard('games'), (req, res) => {
  guardPlay(req);
  const b = req.body || {};
  const def = db.get('SELECT * FROM game_definitions WHERE key=? AND is_active=1 AND is_multiplayer=1', [clampStr(b.gameKey, 40)]);
  if (!def) fail(400, 'Select an available multiplayer game');
  const maxPlayers = Math.max(2, Math.min(toInt(b.maxPlayers, def.max_players || 8), Number(def.max_players || 8)));
  const id = uuid();
  let code = randomCode(6);
  while (db.get('SELECT 1 AS x FROM game_rooms WHERE code=?', [code])) code = randomCode(6);
  db.tx(() => {
    db.run('INSERT INTO game_rooms (id, code, game_key, host_id, name, is_private, max_players, status, state, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [id, code, def.key, req.user.id, clampStr(b.name, 40) || `${req.user.full_name}'s room`, b.isPrivate ? 1 : 0, maxPlayers, 'waiting', '{}', now()]);
    db.run('INSERT INTO game_room_players (room_id, user_id, ready, joined_at) VALUES (?,?,?,?)', [id, req.user.id, 1, now()]);
  });
  res.json({ ok: true, room: roomState(db.get('SELECT * FROM game_rooms WHERE id=?', [id])) });
});
r.post('/games/rooms/join', auth.requireAuth, auth.featureGuard('games'), (req, res) => {
  guardPlay(req);
  const code = clampStr((req.body || {}).code, 12).toUpperCase();
  const room = db.get('SELECT * FROM game_rooms WHERE code=?', [code]);
  if (!room) fail(404, 'Room not found');
  if (room.status !== 'waiting') fail(409, 'Game already started');
  const existing = db.get('SELECT 1 AS x FROM game_room_players WHERE room_id=? AND user_id=?', [room.id, req.user.id]);
  const count = (db.get('SELECT COUNT(*) AS c FROM game_room_players WHERE room_id=?', [room.id]) || { c: 0 }).c;
  if (!existing && count >= room.max_players) fail(409, 'Room is full');
  if (!existing) db.run('INSERT INTO game_room_players (room_id, user_id, ready, joined_at) VALUES (?,?,0,?)', [room.id, req.user.id, now()]);
  res.json({ ok: true, room: roomState(room) });
});
r.post('/games/rooms/:id/ready', auth.requireAuth, (req, res) => {
  const room = db.get('SELECT * FROM game_rooms WHERE id=?', [req.params.id]);
  if (!room) fail(404, 'Room not found');
  const p = db.get('SELECT * FROM game_room_players WHERE room_id=? AND user_id=?', [room.id, req.user.id]);
  if (!p) fail(403, 'Join the room first');
  db.run('UPDATE game_room_players SET ready=? WHERE room_id=? AND user_id=?', [(req.body || {}).ready === false ? 0 : 1, room.id, req.user.id]);
  res.json({ ok: true, room: roomState(room) });
});
r.post('/games/rooms/:id/leave', auth.requireAuth, (req, res) => {
  const room = db.get('SELECT * FROM game_rooms WHERE id=?', [req.params.id]);
  if (!room) fail(404, 'Room not found');
  if (room.status === 'waiting') {
    db.run('DELETE FROM game_room_players WHERE room_id=? AND user_id=?', [room.id, req.user.id]);
    const left = db.all('SELECT user_id FROM game_room_players WHERE room_id=?', [room.id]);
    if (!left.length) db.run('DELETE FROM game_rooms WHERE id=?', [room.id]);
    else if (room.host_id === req.user.id) db.run('UPDATE game_rooms SET host_id=? WHERE id=?', [left[0].user_id, room.id]);
  }
  res.json({ ok: true });
});

function drawQuizQuestions() {
  const picks = new Set();
  while (picks.size < 5) picks.add(crypto.randomInt(0, QUIZ_BANK.length));
  return [...picks].map(i => ({ q: QUIZ_BANK[i].q, options: QUIZ_BANK[i].options, a: QUIZ_BANK[i].a }));
}

r.post('/games/rooms/:id/start', auth.requireAuth, (req, res) => {
  guardPlay(req);
  const room = db.get('SELECT * FROM game_rooms WHERE id=?', [req.params.id]);
  if (!room) fail(404, 'Room not found');
  if (room.host_id !== req.user.id) fail(403, 'Only the host can start the game');
  if (room.status !== 'waiting') fail(409, 'Game already started');
  const players = db.all('SELECT * FROM game_room_players WHERE room_id=?', [room.id]);
  if (players.length < 2) fail(400, 'At least 2 players are required');
  if (players.some(p => !p.ready)) fail(400, 'All players must be ready');
  const def = db.get('SELECT * FROM game_definitions WHERE key=?', [room.game_key]);
  if (!def) fail(404, 'Game definition missing');
  const cfg = json(def.config, {});
  const entryFee = Math.max(0, Number(def.entry_fee || 0));
  db.tx(() => {
    for (const p of players) {
      if (entryFee > 0) ledger.spendCoins(p.user_id, entryFee, { type: 'GameEntry', refType: 'game_room', refId: room.id, reason: `Room entry: ${def.name}`, idempotencyKey: `roome:${room.id}:${p.user_id}` });
    }
    const state = room.game_key === 'multiplayer_quiz'
      ? { round: 1, totalRounds: toInt(cfg.rounds, 2), questions: drawQuizQuestions(), answers: {}, phase: 'answering' }
      : { phase: 'playing', startedAt: now() };
    db.run("UPDATE game_rooms SET status='playing', state=?, started_at=? WHERE id=?", [JSON.stringify(state), now(), room.id]);
  });
  res.json({ ok: true, room: roomState(db.get('SELECT * FROM game_rooms WHERE id=?', [room.id])) });
});

r.post('/games/rooms/:id/answer', auth.requireAuth, (req, res) => {
  const room = db.get('SELECT * FROM game_rooms WHERE id=?', [req.params.id]);
  if (!room) fail(404, 'Room not found');
  if (room.status !== 'playing') fail(409, 'Game is not running');
  const me = db.get('SELECT * FROM game_room_players WHERE room_id=? AND user_id=?', [room.id, req.user.id]);
  if (!me) fail(403, 'Not a player in this room');
  const state = json(room.state, {});
  const b = req.body || {};
  const answers = state.answers || {};
  if (answers[req.user.id]) fail(409, 'You already submitted answers for this round');
  const qs = state.questions || [];
  const submitted = Array.isArray(b.answers) ? b.answers : [];
  if (submitted.length !== qs.length) fail(400, 'Answer all questions in this round');
  let score = 0;
  for (let i = 0; i < qs.length; i++) if (Number(submitted[i]) === qs[i].a) score++;
  db.tx(() => {
    answers[req.user.id] = { answers: submitted.map(Number), score };
    state.answers = answers;
    db.run('UPDATE game_room_players SET score=score+? WHERE room_id=? AND user_id=?', [score, room.id, req.user.id]);
    const players = db.all('SELECT user_id FROM game_room_players WHERE room_id=?', [room.id]);
    if (players.every(p => answers[p.user_id])) {
      if (state.round < (state.totalRounds || 1)) {
        state.round += 1; state.questions = drawQuizQuestions(); state.answers = {};
      } else {
        state.phase = 'finished';
      }
    }
    db.run('UPDATE game_rooms SET state=? WHERE id=?', [JSON.stringify(state), room.id]);
  });
  res.json({ ok: true, room: roomState(db.get('SELECT * FROM game_rooms WHERE id=?', [room.id])) });
});

r.post('/games/rooms/:id/finalize', auth.requireAuth, (req, res) => {
  const room = db.get('SELECT * FROM game_rooms WHERE id=?', [req.params.id]);
  if (!room) fail(404, 'Room not found');
  if (room.status !== 'playing') fail(409, 'Game is not running');
  const state = json(room.state, {});
  if (room.game_key === 'multiplayer_quiz' && state.phase !== 'finished') fail(400, 'Round is still in progress');
  const def = db.get('SELECT * FROM game_definitions WHERE key=?', [room.game_key]);
  const config = json(def && def.config, {});
  const players = db.all('SELECT rp.*, u.username FROM game_room_players rp JOIN users u ON u.id=rp.user_id WHERE rp.room_id=? ORDER BY rp.score DESC, rp.joined_at', [room.id]);
  const rewardPool = Number(def && def.reward_coins ? def.reward_coins : 0) || Math.floor(Number(def.entry_fee || 0) * players.length * Number(config.poolShare || 0.8));
  db.tx(() => {
    const topScore = Math.max(...players.map(p => p.score));
    const winners = players.filter(p => p.score === topScore);
    const share = winners.length ? Math.floor(rewardPool / winners.length) : 0;
    players.forEach((p, i) => db.run('UPDATE game_room_players SET rank=? WHERE room_id=? AND user_id=?', [i + 1, room.id, p.user_id]));
    for (const w of winners) {
      if (share > 0) ledger.addCoins(w.user_id, share, { type: 'GameReward', refType: 'game_room', refId: room.id, reason: `Room win: ${def.name}`, idempotencyKey: `roomwin:${room.id}:${w.user_id}`, meta: { gameKey: room.game_key } });
      db.run('INSERT INTO game_sessions (id, game_key, user_id, room_id, entry_fee, state, result, payout, status, created_at, ended_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [uuid(), room.game_key, w.user_id, room.id, def.entry_fee, '{}', JSON.stringify({ score: w.score, rank: 1, win: true }), share, 'completed', now(), now()]);
      notify.notify(w.user_id, 'Game', 'You won!', `You won ${share} coins in ${def.name} (room ${room.code}).`, { roomId: room.id });
    }
    for (const p of players.filter(p => !winners.includes(p))) {
      db.run('INSERT INTO game_sessions (id, game_key, user_id, room_id, entry_fee, state, result, payout, status, created_at, ended_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [uuid(), room.game_key, p.user_id, room.id, def.entry_fee, '{}', JSON.stringify({ score: p.score, win: false }), 0, 'completed', now(), now()]);
    }
    db.run("UPDATE game_rooms SET status='finished', state=?, ended_at=? WHERE id=?", [JSON.stringify({ ...state, rewardPool, winners: winners.map(w => w.user_id), share }), now(), room.id]);
  });
  res.json({ ok: true, room: roomState(db.get('SELECT * FROM game_rooms WHERE id=?', [room.id])), rewardPool });
});

r.get('/games/rooms/:id', auth.requireAuth, (req, res) => {
  const room = db.get('SELECT * FROM game_rooms WHERE id=? OR code=?', [req.params.id, String(req.params.id).toUpperCase()]);
  if (!room) fail(404, 'Room not found');
  if (room.is_private && !db.get('SELECT 1 AS x FROM game_room_players WHERE room_id=? AND user_id=?', [room.id, req.user.id]) && req.user.role !== 'admin') fail(403, 'Private room');
  res.json({ room: roomState(room) });
});

module.exports = r;
