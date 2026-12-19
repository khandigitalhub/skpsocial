'use strict';
// In-app messaging: text + emoji only (no attachments, no external contact info), paid messaging
// charged server-side with idempotent ledger entries and creator revenue split.
const express = require('express');
const crypto = require('node:crypto');
const db = require('../db');
const auth = require('../auth');
const ledger = require('../ledger');
const settings = require('../settings');
const notify = require('../notify');
const mod = require('../moderation');
const { uuid, now, clampStr, json, fail, round2, sha256 } = require('../util');
const { activeSubscription } = require('./wallet');

const r = express.Router();

function otherUser(conv, me) {
  const id = conv.user_a === me ? conv.user_b : conv.user_a;
  return db.get('SELECT * FROM users WHERE id=?', [id]);
}
function isParticipant(conv, me) { return conv && (conv.user_a === me || conv.user_b === me); }
function pairKey(a, b) { const [x, y] = [a, b].sort(); return { x, y }; }
function isHidden(conv, me) { return conv.user_a === me ? conv.hidden_by_a : conv.hidden_by_b; }
function setHidden(conv, me, v) {
  if (conv.user_a === me) db.run('UPDATE conversations SET hidden_by_a=? WHERE id=?', [v ? 1 : 0, conv.id]);
  else db.run('UPDATE conversations SET hidden_by_b=? WHERE id=?', [v ? 1 : 0, conv.id]);
}
function blocked(a, b) { return Boolean(db.get('SELECT 1 AS x FROM blocks WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?)', [a, b, b, a])); }

function conversationSummary(conv, me) {
  const other = otherUser(conv, me);
  const last = db.get('SELECT id, sender_id, body, status, is_paid, coin_charge, created_at FROM messages WHERE conversation_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1', [conv.id]);
  const unread = (db.get('SELECT COUNT(*) AS c FROM messages WHERE conversation_id=? AND sender_id!=? AND status!=?', [conv.id, me, 'read']) || { c: 0 }).c;
  const u = other ? auth.publicUser(other) : null;
  return { id: conv.id, other: u, lastMessage: last || null, unread, last_message_at: conv.last_message_at || conv.created_at, blocked: other ? blocked(me, other.id) : false };
}

r.get('/conversations', auth.requireAuth, (req, res) => {
  const rows = db.all('SELECT * FROM conversations WHERE (user_a=? AND hidden_by_a=0) OR (user_b=? AND hidden_by_b=0) ORDER BY last_message_at DESC, created_at DESC LIMIT 100', [req.user.id, req.user.id]);
  res.json({ conversations: rows.map(c => conversationSummary(c, req.user.id)) });
});

r.post('/conversations', auth.requireAuth, auth.requireCapability('canMessage'), (req, res) => {
  const targetId = clampStr((req.body || {}).userId, 80);
  const target = db.get('SELECT * FROM users WHERE id=? AND status=?', [targetId, 'active']);
  if (!target || target.id === req.user.id) fail(400, 'Invalid user');
  if (!auth.can(target, 'canMessage')) fail(403, 'This user cannot receive messages');
  if (blocked(req.user.id, target.id)) fail(403, 'Messaging is not available with this user');
  const { x, y } = pairKey(req.user.id, target.id);
  let conv = db.get('SELECT * FROM conversations WHERE user_a=? AND user_b=?', [x, y]);
  if (!conv) {
    const id = uuid();
    db.run('INSERT INTO conversations (id, user_a, user_b, last_message_at, created_at) VALUES (?,?,?,?,?)', [id, x, y, now(), now()]);
    conv = db.get('SELECT * FROM conversations WHERE id=?', [id]);
  }
  setHidden(conv, req.user.id, false);
  conv = db.get('SELECT * FROM conversations WHERE id=?', [conv.id]);
  res.json({ conversation: conversationSummary(conv, req.user.id) });
});

r.get('/conversations/:id/messages', auth.requireAuth, (req, res) => {
  const conv = db.get('SELECT * FROM conversations WHERE id=?', [req.params.id]);
  if (!isParticipant(conv, req.user.id)) fail(404, 'Conversation not found');
  const rows = db.all('SELECT * FROM messages WHERE conversation_id=? ORDER BY created_at ASC, rowid ASC LIMIT 300', [conv.id]);
  // Mark delivered / read for the other side's messages
  const t = now();
  db.run("UPDATE messages SET status='read', read_at=COALESCE(read_at,?) WHERE conversation_id=? AND sender_id!=? AND status!='read'", [t, conv.id, req.user.id]);
  notify.bus.emit('messages:read', { conversationId: conv.id, readerId: req.user.id });
  res.json({ conversation: conversationSummary(db.get('SELECT * FROM conversations WHERE id=?', [conv.id]), req.user.id), messages: rows });
});

r.post('/conversations/:id/messages', auth.requireAuth, auth.requireCapability('canMessage'), auth.featureGuard('messaging'), (req, res) => {
  const conv = db.get('SELECT * FROM conversations WHERE id=?', [req.params.id]);
  if (!isParticipant(conv, req.user.id)) fail(404, 'Conversation not found');
  const other = otherUser(conv, req.user.id);
  if (!other || other.status !== 'active') fail(403, 'This user is no longer available');
  if (blocked(req.user.id, other.id)) fail(403, 'Messaging is not available with this user');
  const b = req.body || {};
  if (b.attachment || b.fileUrl || b.mediaUrl) fail(400, 'Attachments are not allowed in SKP chat — text and emoji only', 'attachments_forbidden');
  const body = clampStr(b.body, 2000);
  if (!body) fail(400, 'Message cannot be empty');
  const idem = b.idempotencyKey ? String(b.idempotencyKey).slice(0, 80) : uuid();
  const msgId = 'm_' + sha256(`${req.user.id}:${conv.id}:${idem}`).slice(0, 28);
  const existing = db.get('SELECT * FROM messages WHERE id=?', [msgId]);
  if (existing) return res.json({ duplicate: true, message: existing, wallet: ledger.wallet(req.user.id) });

  const scan = mod.scanText(body, { context: 'chat', userId: req.user.id, contextId: conv.id });
  if (scan.blocked) fail(400, scan.reason || 'Message blocked by SKP safety rules', 'moderation_blocked');

  const kycAge = settings.get('kyc') || {};
  void kycAge;
  const pricing = settings.get('pricing') || {};
  const pause = settings.get('moderation') || {};
  let coinCharge = 0, free = false;
  const paidEnabled = settings.featureEnabled('paidMessaging') && Number(pricing.messageCoinCharge) > 0;
  const payerIsMale = req.user.gender === 'male';
  const recipientEarns = other.gender === 'female' && auth.can(other, 'canEarn');
  if (paidEnabled && payerIsMale) {
    const sub = activeSubscription(req.user.id);
    const benefits = sub ? json((db.get('SELECT benefits FROM membership_plans WHERE id=?', [sub.plan_id]) || {}).benefits, {}) : {};
    const allowance = Number(benefits.freeMessages || 0);
    if (allowance > 0) {
      const day = new Date().toISOString().slice(0, 10);
      const used = db.get("SELECT free_messages_used AS u FROM membership_usage WHERE user_id=? AND plan_id=? AND day=?", [req.user.id, sub.plan_id, day]);
      if (!used || used.u < allowance) {
        if (used) db.run('UPDATE membership_usage SET free_messages_used=free_messages_used+1 WHERE user_id=? AND plan_id=? AND day=?', [req.user.id, sub.plan_id, day]);
        else db.run('INSERT INTO membership_usage (user_id, plan_id, day, free_messages_used) VALUES (?,?,?,1)', [req.user.id, sub.plan_id, day]);
        free = true;
      }
    }
    if (!free) {
      const disc = Number(benefits.discountPercent || 0);
      const base = Number(pricing.messageCoinCharge);
      coinCharge = Math.max(1, Math.ceil(base * (1 - disc / 100)));
      const w = ledger.wallet(req.user.id);
      if (w.coin_balance < coinCharge) fail(402, 'Insufficient coin balance to send this message', 'insufficient_coins');
      const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0);
      const todayCount = (db.get('SELECT COUNT(*) AS c FROM messages WHERE sender_id=? AND is_paid=1 AND created_at>=?', [req.user.id, todayStart.toISOString()]) || { c: 0 }).c;
      if (Number(pricing.maxMessagesPerDay) > 0 && todayCount >= Number(pricing.maxMessagesPerDay)) fail(429, 'Daily paid message limit reached');
    }
    if (!scan.matched.length && mod.scanText(body, { context: 'chat', userId: req.user.id, contextId: conv.id, skipExternal: true }).matched.length) {
      coinCharge = 0; free = true;
    }
  }
  const rate = Number(pricing.coinUsdRate || 0.01);
  let earn = { net: 0, commission: 0, gross: 0 };
  try {
    db.tx(() => {
      if (coinCharge > 0) {
        if (recipientEarns) {
          const gross = round2(coinCharge * rate);
          const commissionPercent = commissionFor(other, 'message');
          earn.gross = gross;
          earn.commission = round2(gross * commissionPercent / 100);
          earn.net = round2(gross - earn.commission);
        }
        ledger.spendCoins(req.user.id, coinCharge, {
          type: 'MessageCharge', refType: 'message', refId: msgId, reason: `Paid message to @${other.username}`, idempotencyKey: `msgcharge:${msgId}`,
          gross: earn.gross, commission: earn.commission, meta: { conversationId: conv.id }
        });
        if (recipientEarns && earn.net > 0) {
          ledger.earn(other.id, earn.gross, {
            source: 'message', type: 'MessageEarning', commissionPercent: commissionFor(other, 'message', true), refType: 'message', refId: msgId,
            reason: `Paid message from @${req.user.username}`, idempotencyKey: `msgearn:${msgId}`, meta: { conversationId: conv.id, senderId: req.user.id }
          });
        }
      }
      db.run('INSERT INTO messages (id, conversation_id, sender_id, body, status, is_paid, coin_charge, net_usd, commission_usd, created_at, delivered_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [msgId, conv.id, req.user.id, body, 'delivered', coinCharge > 0 ? 1 : 0, coinCharge, earn.net, earn.commission, now(), now()]);
      db.run('UPDATE conversations SET last_message_at=? WHERE id=?', [now(), conv.id]);
      setHidden(conv, other.id, false);
    });
  } catch (e) {
    if (e && e.code === 'insufficient_coins') fail(402, 'Insufficient coin balance to send this message', 'insufficient_coins');
    throw e;
  }
  const message = db.get('SELECT * FROM messages WHERE id=?', [msgId]);
  const sender = { id: req.user.id, username: req.user.username, fullName: req.user.full_name, avatarEmoji: req.user.avatar_emoji, avatarUrl: req.user.avatar_url };
  notify.bus.emit('message:new', { conversationId: conv.id, message: { ...message, sender } });
  if (!isHidden(db.get('SELECT * FROM conversations WHERE id=?', [conv.id]), other.id)) {
    notify.notify(other.id, 'Message', 'New message', `${req.user.full_name}: ${body.slice(0, 80)}`, { conversationId: conv.id });
  }
  res.json({ message: { ...message, sender }, warning: scan.reason || null, free, wallet: ledger.wallet(req.user.id) });
});

function commissionFor(creator, source, isEarn) {
  void isEarn;
  const c = settings.get('commission') || {};
  const lvl = creator.creator_level_id ? db.get('SELECT commission_percent FROM creator_levels WHERE id=?', [creator.creator_level_id]) : null;
  if (lvl) return Number(lvl.commission_percent);
  return Number(c[source] !== undefined ? c[source] : 30);
}

r.post('/conversations/:id/hide', auth.requireAuth, (req, res) => {
  const conv = db.get('SELECT * FROM conversations WHERE id=?', [req.params.id]);
  if (!isParticipant(conv, req.user.id)) fail(404, 'Conversation not found');
  setHidden(conv, req.user.id, true);
  res.json({ ok: true });
});

r.post('/conversations/:id/clear', auth.requireAuth, (req, res) => {
  const conv = db.get('SELECT * FROM conversations WHERE id=?', [req.params.id]);
  if (!isParticipant(conv, req.user.id)) fail(404, 'Conversation not found');
  db.run('DELETE FROM messages WHERE conversation_id=?', [conv.id]);
  res.json({ ok: true });
});

module.exports = r;
module.exports.commissionFor = commissionFor;
