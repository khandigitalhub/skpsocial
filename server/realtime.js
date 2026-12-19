'use strict';
// Socket.IO realtime layer: authenticated sockets, per-user rooms, WebRTC call signaling relay,
// live-stream WebRTC signaling (creator → viewer mesh), notification push, server billing tick.
const db = require('./db');
const auth = require('./auth');
const notify = require('./notify');
const settings = require('./settings');
const { now } = require('./util');

let ioInstance = null;

function init(io) {
  ioInstance = io;
  io.use((socket, next) => {
    try {
      const cookies = auth.parseCookies({ headers: { cookie: socket.handshake.headers.cookie || '' } });
      const token = cookies[auth.COOKIE] || socket.handshake.auth && socket.handshake.auth.token;
      const user = token ? auth.userFromToken(token) : null;
      if (!user) return next(new Error('unauthorized'));
      if (user.status !== 'active') return next(new Error('account_suspended'));
      socket.user = user;
      next();
    } catch (e) { next(new Error('unauthorized')); }
  });

  io.on('connection', (socket) => {
    const user = socket.user;
    socket.join(`user:${user.id}`);
    db.run('UPDATE users SET last_seen_at=? WHERE id=?', [now(), user.id]).catch?.(() => {});
    try { db.run('UPDATE users SET last_seen_at=? WHERE id=?', [now(), user.id]); } catch {}

    // ---------- WebRTC call signaling (calls.js owns call state and billing) ----------
    socket.on('webrtc:signal', (payload = {}) => {
      const callId = String(payload.callId || '');
      const call = db.get('SELECT * FROM calls WHERE id=?', [callId]);
      if (!call) return;
      const me = user.id;
      let to = null;
      if (call.caller_id === me) to = call.callee_id;
      else if (call.callee_id === me) to = call.caller_id;
      if (!to) return;
      // Only relay while the call exists; attached (connected/ringing) peers exchange SDP/ICE.
      io.to(`user:${to}`).emit('webrtc:signal', { callId, from: me, data: payload.data || null });
    });

    // ---------- Chat typing indicator ----------
    socket.on('chat:typing', (payload = {}) => {
      const conv = db.get('SELECT * FROM conversations WHERE id=?', [String(payload.conversationId || '')]);
      if (!conv) return;
      const other = conv.user_a === user.id ? conv.user_b : (conv.user_b === user.id ? conv.user_a : null);
      if (other) io.to(`user:${other}`).emit('chat:typing', { conversationId: conv.id, from: user.id });
    });

    // ---------- Live stream rooms (WebRTC signaling relay, viewer presence) ----------
    const joinedLives = new Set();
    const leaveLive = (streamId) => {
      if (!joinedLives.has(streamId)) return;
      joinedLives.delete(streamId);
      socket.leave(`live:${streamId}`);
      const stream = db.get('SELECT * FROM live_streams WHERE id=?', [streamId]);
      if (!stream) return;
      db.run('DELETE FROM live_viewers WHERE stream_id=? AND user_id=?', [streamId, user.id]);
      if (stream.creator_id !== user.id) {
        const count = Math.max(0, (stream.viewer_count || 0) - 1);
        db.run('UPDATE live_streams SET viewer_count=? WHERE id=?', [count, streamId]);
        io.to(`live:${streamId}`).emit('live:viewers', { streamId, count });
        io.to(`live:${streamId}`).emit('live:viewer-left', { streamId, socketId: socket.id, userId: user.id });
      }
    };

    socket.on('live:watch', (payload = {}) => {
      const streamId = String(payload.streamId || '');
      const stream = db.get('SELECT * FROM live_streams WHERE id=?', [streamId]);
      if (!stream || stream.status !== 'live') { socket.emit('live:ended', { streamId, reason: 'not_live' }); return; }
      const other = stream.creator_id;
      if (other !== user.id && db.get('SELECT 1 AS x FROM blocks WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?)', [other, user.id, user.id, other])) {
        socket.emit('live:error', { streamId, error: 'You cannot join this live stream' });
        return;
      }
      socket.join(`live:${streamId}`);
      joinedLives.add(streamId);
      const ex = db.get('SELECT 1 AS x FROM live_viewers WHERE stream_id=? AND user_id=?', [streamId, user.id]);
      if (!ex) db.run('INSERT INTO live_viewers (stream_id, user_id, joined_at) VALUES (?,?,?)', [streamId, user.id, now()]);
      if (stream.creator_id !== user.id) {
        const count = (stream.viewer_count || 0) + 1;
        db.run('UPDATE live_streams SET viewer_count=?, peak_viewers=MAX(peak_viewers, ?) WHERE id=?', [count, count, streamId]);
        io.to(`live:${streamId}`).emit('live:viewers', { streamId, count });
        io.to(`live:${streamId}`).emit('live:viewer-joined', { streamId, socketId: socket.id, userId: user.id, username: user.username, avatarEmoji: user.avatar_emoji });
      }
      socket.emit('live:state', { streamId, creatorId: stream.creator_id, viewers: stream.viewer_count, sockets: 0 });
    });
    socket.on('live:leave', (payload = {}) => leaveLive(String(payload.streamId || '')));

    socket.on('live:signal', (payload = {}) => {
      const streamId = String(payload.streamId || '');
      if (!joinedLives.has(streamId)) return;
      const targetSocketId = String(payload.to || '');
      const target = io.sockets.sockets.get(targetSocketId);
      if (!target) return;
      if (!target.rooms.has(`live:${streamId}`)) return;
      target.emit('live:signal', { streamId, from: socket.id, userId: user.id, data: payload.data || null });
    });

    socket.on('disconnect', () => {
      for (const streamId of [...joinedLives]) leaveLive(streamId);
      const stream = db.get("SELECT id FROM live_streams WHERE creator_id=? AND status='live'", [user.id]);
      if (stream) {
        db.run("UPDATE live_streams SET status='ended', ended_at=?, ended_by=?, viewer_count=0 WHERE id=?", [now(), user.id, stream.id]);
        io.to(`live:${stream.id}`).emit('live:ended', { streamId: stream.id, reason: 'broadcaster_disconnected' });
      }
    });
  });

  // Push in-app notifications to the recipient's room instantly.
  notify.bus.on('notify', (row) => {
    io.to(`user:${row.user_id}`).emit('notification', row);
    if (row.type === 'Message') io.to(`user:${row.user_id}`).emit('message:new', row);
    if (row.type === 'Incoming Call') io.to(`user:${row.user_id}`).emit('call:incoming', row.data);
  });

  // Server-side billing + live duration enforcement tick.
  const calls = require('./routes/calls');
  let ticking = false;
  setInterval(() => {
    if (ticking) return;
    ticking = true;
    try { calls.billingTick(io); } catch (e) { console.error('[billing tick]', e.message); }
    try {
      const maxMin = Number((settings.get('live') || {}).maxDurationMin || 120);
      const cutoff = new Date(Date.now() - maxMin * 60_000).toISOString();
      for (const s of db.all("SELECT * FROM live_streams WHERE status='live' AND started_at < ?", [cutoff])) {
        db.run("UPDATE live_streams SET status='ended', ended_at=?, ended_by='system', viewer_count=0 WHERE id=?", [now(), s.id]);
        io.to(`live:${s.id}`).emit('live:ended', { streamId: s.id, reason: 'max_duration' });
        notify.notify(s.creator_id, 'Live', 'Live ended by system', `Your live stream reached the admin limit of ${maxMin} minutes.`, { streamId: s.id });
      }
      // Expire stale ringing calls (missed calls), never charging them.
      const ringSec = Number((settings.get('calls') || {}).ringTimeoutSec || 40);
      const ringCut = new Date(Date.now() - ringSec * 1000).toISOString();
      for (const c of db.all("SELECT * FROM calls WHERE status='ringing' AND started_at < ?", [ringCut])) {
        db.run("UPDATE calls SET status='missed', ended_at=? WHERE id=?", [now(), c.id]);
        io.to(`user:${c.caller_id}`).emit('call:update', { callId: c.id, status: 'missed' });
        io.to(`user:${c.callee_id}`).emit('call:update', { callId: c.id, status: 'missed' });
        notify.notify(c.callee_id, 'Missed Call', 'Missed call', `You missed a ${c.call_type} call.`, { callId: c.id });
      }
    } catch (e) { console.error('[live tick]', e.message); }
    ticking = false;
  }, 1000);

  return io;
}

function getIO() { return ioInstance; }
function emitToUser(userId, event, payload) { if (ioInstance) ioInstance.to(`user:${userId}`).emit(event, payload); }

module.exports = { init, getIO, emitToUser };
