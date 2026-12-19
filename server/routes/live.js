'use strict';
// Live streaming module. Media is transported peer-to-peer via WebRTC using the signaling relay in
// realtime.js (creator → each viewer); the server never fakes a player. Gifts and earnings go
// through the ledger (see social.js /gifts/send). Optional LiveKit SFU is used when configured.
const express = require('express');
const crypto = require('node:crypto');
const db = require('../db');
const auth = require('../auth');
const settings = require('../settings');
const notify = require('../notify');
const mod = require('../moderation');
const { uuid, now, clampStr, toInt, json, fail } = require('../util');

const r = express.Router();

function getIO() { try { return require('../realtime').getIO(); } catch { return null; } }

function decorateStream(s, viewerId) {
  const c = db.get('SELECT id, username, full_name, avatar_emoji, verified_creator, creator_level_id, privacy_show_location FROM users WHERE id=?', [s.creator_id]);
  return {
    id: s.id, title: s.title, category: s.category, status: s.status, streamKey: s.creator_id === viewerId ? s.stream_key : undefined,
    startedAt: s.started_at, endedAt: s.ended_at, viewerCount: s.viewer_count, peakViewers: s.peak_viewers,
    commentsCount: s.comments_count, giftsCoins: s.gifts_coins, earningsUsd: s.earnings_usd,
    creator: c ? { id: c.id, username: c.username, fullName: c.full_name, avatarEmoji: c.avatar_emoji, verified: Boolean(c.verified_creator) } : null,
    isMine: s.creator_id === viewerId
  };
}

r.get('/live/active', auth.requireAuth, (req, res) => {
  const rows = db.all("SELECT * FROM live_streams WHERE status='live' ORDER BY started_at DESC LIMIT 50");
  res.json({ streams: rows.map(s => decorateStream(s, req.user.id)) });
});

r.get('/live/mine', auth.requireAuth, (req, res) => {
  const rows = db.all('SELECT * FROM live_streams WHERE creator_id=? ORDER BY started_at DESC LIMIT 30', [req.user.id]);
  res.json({ streams: rows.map(s => decorateStream(s, req.user.id)) });
});

r.post('/live/start', auth.requireAuth, auth.requireCapability('canLive'), auth.featureGuard('live'), (req, res) => {
  const existing = db.get("SELECT * FROM live_streams WHERE creator_id=? AND status='live'", [req.user.id]);
  if (existing) fail(409, 'You already have an active live stream');
  const b = req.body || {};
  const title = clampStr(b.title, 100);
  if (!title) fail(400, 'Live title is required');
  const m = mod.scanText(title, { context: 'live_title', userId: req.user.id });
  if (m.blocked) fail(400, m.reason, 'moderation_blocked');
  const category = clampStr(b.category, 40) || 'General';
  const id = uuid();
  const streamKey = crypto.randomBytes(16).toString('hex');
  db.run('INSERT INTO live_streams (id, creator_id, title, category, status, stream_key, started_at, viewer_count, peak_viewers) VALUES (?,?,?,?,?,?,?,0,0)',
    [id, req.user.id, m.blocked ? title : title, category, 'live', streamKey, now()]);
  res.json({ ok: true, stream: decorateStream(db.get('SELECT * FROM live_streams WHERE id=?', [id]), req.user.id), iceServers: settings.get('calls').iceServers || null });
});

r.get('/live/:id', auth.requireAuth, (req, res) => {
  const s = db.get('SELECT * FROM live_streams WHERE id=?', [req.params.id]);
  if (!s) fail(404, 'Live stream not found');
  const comments = db.all('SELECT c.*, u.username, u.avatar_emoji, u.full_name FROM live_comments c JOIN users u ON u.id=c.user_id WHERE c.stream_id=? ORDER BY c.created_at DESC LIMIT 50', [s.id]).reverse()
    .map(c => ({ id: c.id, userId: c.user_id, username: c.username, fullName: c.full_name, avatarEmoji: c.avatar_emoji, body: c.body, createdAt: c.created_at }));
  res.json({ stream: decorateStream(s, req.user.id), comments });
});

r.post('/live/:id/comment', auth.requireAuth, auth.featureGuard('live'), (req, res) => {
  const s = db.get('SELECT * FROM live_streams WHERE id=?', [req.params.id]);
  if (!s) fail(404, 'Live stream not found');
  if (s.status !== 'live') fail(409, 'This live stream has ended');
  const body = clampStr((req.body || {}).body, 300);
  if (!body) fail(400, 'Write a comment first');
  if (db.get('SELECT 1 AS x FROM blocks WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?)', [s.creator_id, req.user.id, req.user.id, s.creator_id]) && s.creator_id !== req.user.id) fail(403, 'You cannot comment on this live stream');
  const m = mod.scanText(body, { context: 'live_comment', userId: req.user.id, contextId: s.id });
  if (m.blocked) fail(400, m.reason, 'moderation_blocked');
  const id = uuid();
  db.run('INSERT INTO live_comments (id, stream_id, user_id, body, created_at) VALUES (?,?,?,?,?)', [id, s.id, req.user.id, body, now()]);
  db.run('UPDATE live_streams SET comments_count=comments_count+1 WHERE id=?', [s.id]);
  const comment = { id, streamId: s.id, userId: req.user.id, username: req.user.username, fullName: req.user.full_name, avatarEmoji: req.user.avatar_emoji, body, createdAt: now() };
  const io = getIO();
  if (io) io.to(`live:${s.id}`).emit('live:comment', comment);
  res.json({ ok: true, comment, warning: m.reason || null });
});

r.post('/live/:id/end', auth.requireAuth, (req, res) => {
  const s = db.get('SELECT * FROM live_streams WHERE id=?', [req.params.id]);
  if (!s) fail(404, 'Live stream not found');
  if (s.creator_id !== req.user.id && req.user.role !== 'admin') fail(403, 'Not allowed');
  if (s.status !== 'live') return res.json({ ok: true, stream: decorateStream(s, req.user.id) });
  db.run("UPDATE live_streams SET status='ended', ended_at=?, ended_by=?, viewer_count=0 WHERE id=?", [now(), req.user.id, s.id]);
  const io = getIO();
  if (io) {
    io.to(`live:${s.id}`).emit('live:ended', { streamId: s.id, reason: s.creator_id === req.user.id ? 'ended_by_creator' : 'ended_by_admin' });
    io.socketsLeave(`live:${s.id}`);
  }
  const fresh = db.get('SELECT * FROM live_streams WHERE id=?', [s.id]);
  notify.notify(s.creator_id, 'Live', 'Live ended', `Your live "${s.title}" ended. Estimated earnings: $${Number(fresh.earnings_usd || 0).toFixed(2)}.`, { streamId: s.id });
  res.json({ ok: true, stream: decorateStream(fresh, req.user.id) });
});

r.get('/live/:id/viewers', auth.requireAuth, (req, res) => {
  const s = db.get('SELECT * FROM live_streams WHERE id=?', [req.params.id]);
  if (!s) fail(404, 'Live stream not found');
  const rows = db.all('SELECT lv.user_id AS userId, u.username, u.avatar_emoji, lv.joined_at FROM live_viewers lv JOIN users u ON u.id=lv.user_id WHERE lv.stream_id=? ORDER BY lv.joined_at DESC LIMIT 100', [s.id]);
  res.json({ viewers: rows });
});

module.exports = r;
