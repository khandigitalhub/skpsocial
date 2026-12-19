'use strict';
// Audio / Video calls: WebRTC signaling runs over Socket.IO (see realtime.js); billing is
// server-side, per connected second, idempotent, never charged for failed connections.
const express = require('express');
const db = require('../db');
const auth = require('../auth');
const ledger = require('../ledger');
const settings = require('../settings');
const notify = require('../notify');
const { uuid, now, json, fail, round2 } = require('../util');
const { activeSubscription } = require('./wallet');
const { commissionFor } = require('./messaging');

const r = express.Router();
const RING_SECS = () => Number((settings.get('calls') || {}).ringTimeoutSec || 40);

function decorate(c, me) {
  const otherId = c.caller_id === me ? c.callee_id : c.caller_id;
  return { ...c, other: auth.publicUser(db.get('SELECT * FROM users WHERE id=?', [otherId])), role: c.caller_id === me ? 'caller' : 'callee' };
}

r.get('/calls/history', auth.requireAuth, (req, res) => {
  const rows = db.all('SELECT * FROM calls WHERE caller_id=? OR callee_id=? ORDER BY COALESCE(ended_at, connected_at, started_at) DESC LIMIT 100', [req.user.id, req.user.id]);
  res.json({ calls: rows.map(c => decorate(c, req.user.id)) });
});

r.get('/calls/:id', auth.requireAuth, (req, res) => {
  const c = db.get('SELECT * FROM calls WHERE id=?', [req.params.id]);
  if (!c || (c.caller_id !== req.user.id && c.callee_id !== req.user.id)) fail(404, 'Call not found');
  res.json({ call: decorate(c, req.user.id), wallet: ledger.wallet(req.user.id) });
});

r.post('/calls', auth.requireAuth, auth.requireCapability('canCall'), (req, res) => {
  const b = req.body || {};
  const type = b.type === 'video' ? 'video' : b.type === 'audio' ? 'audio' : null;
  if (!type) fail(400, 'Call type must be audio or video');
  if (!settings.featureEnabled(type === 'video' ? 'videoCalls' : 'audioCalls')) fail(403, `${type === 'video' ? 'Video' : 'Audio'} calling is currently disabled by admin`);
  const callee = db.get('SELECT * FROM users WHERE id=? AND status=?', [String(b.calleeId || ''), 'active']);
  if (!callee || callee.id === req.user.id) fail(400, 'Invalid call recipient');
  if (req.user.gender !== 'male') fail(403, 'Only Male accounts can start paid calls');
  if (callee.gender !== 'female' || !auth.can(callee, 'canEarn')) fail(403, 'This user cannot receive paid calls');
  if (db.get('SELECT 1 AS x FROM blocks WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?)', [req.user.id, callee.id, callee.id, req.user.id])) fail(403, 'This user is unavailable');
  const active = db.get("SELECT * FROM calls WHERE (caller_id=? OR callee_id=?) AND status IN ('ringing','connected')", [req.user.id, req.user.id]);
  if (active) fail(409, 'You already have an active call');
  const busy = db.get("SELECT * FROM calls WHERE (caller_id=? OR callee_id=?) AND status IN ('ringing','connected')", [callee.id, callee.id]);
  if (busy) fail(409, 'The recipient is busy on another call', 'busy');

  const pricing = settings.get('pricing') || {};
  const sub = activeSubscription(req.user.id);
  const benefits = sub ? json((db.get('SELECT benefits FROM membership_plans WHERE id=?', [sub.plan_id]) || {}).benefits, {}) : {};
  const disc = Number(benefits.discountPercent || 0);
  const baseRate = Number(type === 'video' ? pricing.videoCallCoinsPerSecond : pricing.audioCallCoinsPerSecond);
  const rate = Math.max(1, Math.ceil(baseRate * (1 - disc / 100)));
  // Free call seconds allowance from the active membership (used first, per day)
  let freeSeconds = 0;
  const allowance = Number(benefits.freeCallSeconds || 0);
  if (allowance > 0) {
    const day = new Date().toISOString().slice(0, 10);
    const used = db.get('SELECT free_call_seconds_used AS u FROM membership_usage WHERE user_id=? AND plan_id=? AND day=?', [req.user.id, sub.plan_id, day]);
    const remaining = Math.max(0, allowance - (used ? used.u : 0));
    freeSeconds = remaining;
    if (remaining > 0) {
      if (used) db.run('UPDATE membership_usage SET free_call_seconds_used=free_call_seconds_used+? WHERE user_id=? AND plan_id=? AND day=?', [Math.min(remaining, 1), req.user.id, sub.plan_id, day]);
      else db.run('INSERT INTO membership_usage (user_id, plan_id, day, free_call_seconds_used) VALUES (?,?,?,?)', [req.user.id, sub.plan_id, day, Math.min(remaining, 1)]);
      freeSeconds = Math.max(0, remaining - 1);
    }
  }
  const minBalance = Number((settings.get('calls') || {}).minBalanceToStart || 1);
  const w = ledger.wallet(req.user.id);
  if (freeSeconds <= 0 && w.coin_balance < Math.max(minBalance, rate)) fail(402, 'Insufficient coin balance to start a call', 'insufficient_coins');

  const id = uuid();
  db.run(`INSERT INTO calls (id, caller_id, callee_id, type, status, rate_coins_per_sec, free_seconds, started_at, billing_note) VALUES (?,?,?,?,?,?,?,?,?)`,
    [id, req.user.id, callee.id, type, 'ringing', rate, freeSeconds, now(), `Base rate ${baseRate}/s, discount ${disc}%, free seconds ${freeSeconds}`]);
  const call = db.get('SELECT * FROM calls WHERE id=?', [id]);
  notify.bus.emit('call:incoming', { call: decorate(call, callee.id), caller: auth.publicUser(req.user) });
  notify.bus.emit('call:update', { call: decorate(call, req.user.id) });
  notify.notify(callee.id, 'Call', `Incoming ${type} call`, `${req.user.full_name} is calling you`, { callId: id });
  res.json({ call: decorate(call, req.user.id), iceServers: require('./social').__turnConfig ? require('./social').__turnConfig() : undefined });
});

function ownCall(id, me) {
  const c = db.get('SELECT * FROM calls WHERE id=?', [id]);
  if (!c || (c.caller_id !== me && c.callee_id !== me)) fail(404, 'Call not found');
  return c;
}

r.post('/calls/:id/accept', auth.requireAuth, (req, res) => {
  const c = ownCall(req.params.id, req.user.id);
  if (c.callee_id !== req.user.id) fail(403, 'Only the recipient can accept');
  if (c.status !== 'ringing') fail(409, `Call is ${c.status}`);
  if (Date.now() - new Date(c.started_at).getTime() > RING_SECS() * 1000) {
    db.run("UPDATE calls SET status='missed', ended_at=? WHERE id=?", [now(), c.id]);
    fail(410, 'Call timed out');
  }
  db.run("UPDATE calls SET status='connected', connected_at=? WHERE id=?", [now(), c.id]);
  const call = db.get('SELECT * FROM calls WHERE id=?', [c.id]);
  db.run('INSERT INTO call_events (call_id, event, meta, created_at) VALUES (?,?,?,?)', [call.id, 'connected', '{}', now()]);
  notify.bus.emit('call:update', { call: decorate(call, call.caller_id) });
  notify.bus.emit('call:update', { call: decorate(call, call.callee_id) });
  res.json({ call: decorate(call, req.user.id) });
});

r.post('/calls/:id/reject', auth.requireAuth, (req, res) => {
  const c = ownCall(req.params.id, req.user.id);
  if (c.status !== 'ringing') fail(409, `Call is ${c.status}`);
  db.run("UPDATE calls SET status='rejected', ended_at=? WHERE id=?", [now(), c.id]);
  const call = db.get('SELECT * FROM calls WHERE id=?', [c.id]);
  notify.bus.emit('call:update', { call: decorate(call, call.caller_id) });
  if (c.caller_id !== req.user.id) notify.notify(c.caller_id, 'Call', 'Call rejected', 'Your call was declined.', { callId: c.id });
  res.json({ ok: true });
});

r.post('/calls/:id/cancel', auth.requireAuth, (req, res) => {
  const c = ownCall(req.params.id, req.user.id);
  if (c.status !== 'ringing') fail(409, `Call is ${c.status}`);
  db.run("UPDATE calls SET status='cancelled', ended_at=? WHERE id=?", [now(), c.id]);
  const call = db.get('SELECT * FROM calls WHERE id=?', [c.id]);
  const other = c.caller_id === req.user.id ? c.callee_id : c.caller_id;
  notify.bus.emit('call:update', { call: decorate(call, other) });
  res.json({ ok: true });
});

// Charge one connected call up to its current elapsed second. Idempotent per second count.
function billCall(call, io, { forceEnd = false } = {}) {
  const cfg = settings.get('calls') || {};
  const elapsed = Math.max(0, Math.floor((Date.now() - new Date(call.connected_at).getTime()) / 1000));
  const maxSec = Number(cfg.maxCallMinutes || 60) * 60;
  const target = Math.min(elapsed, maxSec);
  const delta = target - call.charged_seconds;
  let coinsCharged = 0, net = 0, commission = 0, statusEnd = null;
  if (delta > 0) {
    const freeUsed = Math.max(0, Math.min(delta, (call.free_seconds || 0) - call.charged_seconds));
    const paidSec = delta - freeUsed;
    if (paidSec > 0) {
      coinsCharged = Math.ceil(call.rate_coins_per_sec * paidSec);
      const rateUsd = Number(settings.get('pricing').coinUsdRate || 0.01);
      const gross = round2(coinsCharged * rateUsd);
      const callee = db.get('SELECT * FROM users WHERE id=?', [call.callee_id]);
      const cPercent = callee ? commissionFor(callee, call.type === 'video' ? 'videoCall' : 'audioCall') : 30;
      commission = round2(gross * cPercent / 100);
      net = round2(gross - commission);
      try {
        ledger.spendCoins(call.caller_id, coinsCharged, {
          type: call.type === 'video' ? 'VideoCallCharge' : 'AudioCallCharge', refType: 'call', refId: call.id,
          reason: `${call.type === 'video' ? 'Video' : 'Audio'} call ${paidSec}s @ ${call.rate_coins_per_sec} coins/s`,
          idempotencyKey: `call:${call.id}:sec:${target}`, gross, commission, meta: { paidSec, freeUsed }
        });
      } catch (e) {
        if (e && e.code === 'insufficient_coins') statusEnd = 'ended_insufficient';
        else throw e;
      }
    }
    if (!statusEnd && calleeExists(call.callee_id) && net > 0) {
      const callee = db.get('SELECT * FROM users WHERE id=?', [call.callee_id]);
      ledger.earn(call.callee_id, round2(net + commission), {
        source: call.type === 'video' ? 'videoCall' : 'audioCall', type: call.type === 'video' ? 'VideoCallEarning' : 'AudioCallEarning',
        commissionPercent: commissionFor(callee, call.type === 'video' ? 'videoCall' : 'audioCall'), refType: 'call', refId: call.id,
        reason: `${call.type === 'video' ? 'Video' : 'Audio'} call earnings (${paidSec}s)`, idempotencyKey: `call:${call.id}:earn:${target}`, meta: { callId: call.id, paidSec }
      });
    }
    // Optional admin-configured compensation for free (membership) call seconds
    const mem = settings.get('membership') || {};
    if (freeUsed > 0 && mem.creatorCompensationEnabled && calleeExists(call.callee_id)) {
      const compGross = round2(freeUsed * call.rate_coins_per_sec * Number((settings.get('pricing') || {}).coinUsdRate || 0.01) * Number(mem.creatorCompensationPercent || 0) / 100);
      if (compGross > 0) {
        const callee = db.get('SELECT * FROM users WHERE id=?', [call.callee_id]);
        const earnRow = ledger.earn(call.callee_id, compGross, {
          source: 'audioCall', type: 'CreatorReward', commissionPercent: commissionFor(callee, 'audioCall'), refType: 'call', refId: call.id,
          reason: `Membership free-seconds creator compensation (${freeUsed}s)`, idempotencyKey: `call:${call.id}:comp:${target}`, meta: { callId: call.id, freeUsed }
        });
        net = round2(net + earnRow.net); commission = round2(commission + earnRow.commission);
      }
    }
  }
  if (elapsed >= maxSec && !statusEnd && !forceEnd) statusEnd = 'ended_time_limit';
  const status = statusEnd || (forceEnd ? 'ended' : call.status);
  db.run('UPDATE calls SET charged_seconds=?, duration_sec=?, coins_charged=coins_charged+?, creator_net_usd=creator_net_usd+?, commission_usd=commission_usd+?, status=?, ended_at=? WHERE id=?',
    [target, target, coinsCharged, net, commission, status, statusEnd || forceEnd ? now() : null, call.id]);
  const fresh = db.get('SELECT * FROM calls WHERE id=?', [call.id]);
  if (io) {
    const payload = { callId: call.id, status: fresh.status, durationSec: fresh.duration_sec, coinsCharged: fresh.coins_charged, wallet: null,
      callerWallet: { coinBalance: ledger.wallet(call.caller_id).coin_balance }, freeSeconds: Math.max(0, (fresh.free_seconds || 0) - fresh.charged_seconds) };
    io.to(`user:${call.caller_id}`).emit('call:tick', payload);
    io.to(`user:${call.callee_id}`).emit('call:tick', payload);
    if (statusEnd) {
      io.to(`user:${call.caller_id}`).emit('call:update', { call: decorate(fresh, call.caller_id) });
      io.to(`user:${call.callee_id}`).emit('call:update', { call: decorate(fresh, call.callee_id) });
      notify.notify(call.caller_id, 'Call', 'Call ended', statusEnd === 'ended_insufficient' ? 'Your call ended because your coin balance ran out.' : 'Call ended.', { callId: call.id });
    }
  }
  return fresh;
}
function calleeExists(id) { return Boolean(db.get('SELECT 1 AS x FROM users WHERE id=?', [id])); }

r.post('/calls/:id/end', auth.requireAuth, (req, res) => {
  const c = ownCall(req.params.id, req.user.id);
  if (c.status === 'ringing') {
    db.run("UPDATE calls SET status='cancelled', ended_at=? WHERE id=?", [now(), c.id]);
  } else if (c.status === 'connected') {
    billCall(c, req.app.get('io'), { forceEnd: true });
  }
  const call = db.get('SELECT * FROM calls WHERE id=?', [c.id]);
  const io = req.app.get('io');
  if (io) {
    io.to(`user:${call.caller_id}`).emit('call:update', { call: decorate(call, call.caller_id) });
    io.to(`user:${call.callee_id}`).emit('call:update', { call: decorate(call, call.callee_id) });
  }
  res.json({ call: decorate(call, req.user.id), wallet: ledger.wallet(req.user.id) });
});

// 1-second billing loop + ring timeout sweep, invoked by realtime.js
function billingTick(io) {
  const connected = db.all("SELECT * FROM calls WHERE status='connected'");
  for (const c of connected) {
    try { billCall(c, io); } catch (e) { console.error('billing error', e.message); }
  }
  const rings = db.all("SELECT * FROM calls WHERE status='ringing'");
  for (const c of rings) {
    if (Date.now() - new Date(c.started_at).getTime() > RING_SECS() * 1000) {
      db.run("UPDATE calls SET status='missed', ended_at=? WHERE id=?", [now(), c.id]);
      const call = db.get('SELECT * FROM calls WHERE id=?', [c.id]);
      if (io) {
        io.to(`user:${call.caller_id}`).emit('call:update', { call: decorate(call, call.caller_id) });
        io.to(`user:${call.callee_id}`).emit('call:update', { call: decorate(call, call.callee_id) });
      }
      notify.notify(call.callee_id, 'Call', 'Missed call', call.type === 'video' ? 'You missed a video call.' : 'You missed an audio call.', { callId: call.id });
      notify.notify(call.caller_id, 'Call', 'Missed call', 'The call was not answered.', { callId: call.id });
    }
  }
}

module.exports = r;
module.exports.billingTick = billingTick;
module.exports.decorateCall = decorate;
