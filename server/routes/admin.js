'use strict';
// Admin Control Center API — every module setting, price, commission, category, permission,
// location, campaign, gift, game rule and content item is managed from here (no code edits).
const express = require('express');
const db = require('../db');
const auth = require('../auth');
const settings = require('../settings');
const ledger = require('../ledger');
const notify = require('../notify');
const mod = require('../moderation');
const uploads = require('../uploads');
const walletRoutes = require('./wallet');
const creatorRoutes = require('./creator');
const shopRoutes = require('./shop');
const { uuid, now, clampStr, toInt, json, fail, round2, parseCsv, mask, decrypt } = require('../util');

const r = express.Router();
const G = [auth.requireAuth, auth.requireAdmin];

function audit(req, action, targetType, targetId, meta = {}) {
  db.run('INSERT INTO audit_logs (admin_id, admin_name, action, target_type, target_id, meta, ip, created_at) VALUES (?,?,?,?,?,?,?,?)',
    [req.user.id, req.user.username, action, targetType || null, targetId != null ? String(targetId) : null, JSON.stringify(meta || {}), auth.clientIp(req), now()]);
}
function ifAdminCan(req, permission) { return auth.adminCan(req.user, permission); }
function requireAdminPerm(permission) { return [auth.requireAuth, auth.requireAdmin, auth.requirePermission(permission)]; }
function counts(table, where = '', params = []) {
  return (db.get(`SELECT COUNT(*) AS c FROM ${table} ${where}`, params) || { c: 0 }).c;
}

// ============================================================
// 1. Dashboard
// ============================================================
r.get('/admin/dashboard', ...G, (req, res) => {
  const stats = ledger.platformStats();
  const t = now();
  res.json({
    users: {
      total: counts('users'), male: counts('users', "WHERE gender='male'"), female: counts('users', "WHERE gender='female'"),
      active: counts('users', "WHERE status='active'"), suspended: counts('users', "WHERE status='suspended'"),
      newToday: counts('users', 'WHERE created_at>=?', [new Date(Date.now() - 86400000).toISOString()]),
      verifiedFemale: counts('users', "WHERE gender='female' AND verified_creator=1")
    },
    kyc: { pending: counts('kyc_records', "WHERE status='pending'"), approved: counts('kyc_records', "WHERE status='approved'"), rejected: counts('kyc_records', "WHERE status='rejected'"),
      facePending: counts('face_sessions', "WHERE status='pending'") },
    finance: stats,
    pendingPayments: counts('payment_requests', "WHERE status='pending'"),
    pendingWithdrawals: counts('withdrawals', "WHERE status='pending'"),
    calls: { active: counts('calls', "WHERE status='connected'"), today: counts('calls', 'WHERE created_at>=?', [new Date(Date.now() - 86400000).toISOString()]) },
    lives: { active: counts('live_streams', "WHERE status='live'"), total: counts('live_streams') },
    shop: { orders: counts('orders'), open: counts('orders', "WHERE status IN ('new','confirmed','processing','shipped')"), pendingPayment: counts('orders', "WHERE payment_status='pending_verification'") },
    games: { sessionsToday: counts('game_sessions', 'WHERE created_at>=?', [new Date(Date.now() - 86400000).toISOString()]), roomsWaiting: counts('game_rooms', "WHERE status='waiting'") },
    content: { posts: counts('posts'), reels: counts('reels'), pendingPosts: counts('posts', "WHERE status='pending'"), pendingReels: counts('reels', "WHERE status='pending'") },
    moderation: { openReports: counts('reports', "WHERE status='open'"), flagsToday: counts('moderation_flags', 'WHERE created_at>=?', [new Date(Date.now() - 86400000).toISOString()]) },
    referral: { total: counts('referral_records'), rewarded: counts('referral_records', "WHERE status='rewarded'"), pending: counts('referral_records', "WHERE status='pending'") },
    alerts: db.all("SELECT type, title, body, created_at FROM notifications WHERE type IN ('Security Alert','System') ORDER BY created_at DESC LIMIT 8"),
    generatedAt: t
  });
});

// ============================================================
// 2. Users
// ============================================================
r.get('/admin/users', ...requireAdminPerm('users'), (req, res) => {
  const q = clampStr(req.query.q, 60);
  const gender = ['male', 'female'].includes(req.query.gender) ? req.query.gender : null;
  const status = clampStr(req.query.status, 20) || null;
  const countryId = toInt(req.query.countryId, 0) || null;
  const where = []; const params = [];
  if (q) { where.push('(u.username LIKE ? OR u.full_name LIKE ? OR u.email LIKE ? OR u.phone LIKE ?)'); params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`); }
  if (gender) { where.push('u.gender=?'); params.push(gender); }
  if (status) { where.push('u.status=?'); params.push(status); }
  if (countryId) { where.push('u.country_id=?'); params.push(countryId); }
  const limit = Math.min(100, Math.max(1, toInt(req.query.limit, 50)));
  const offset = Math.max(0, toInt(req.query.offset, 0));
  const sql = `SELECT u.id, u.full_name, u.username, u.email, u.phone, u.gender, u.role, u.status, u.restriction, u.kyc_status, u.face_status,
      u.verified_creator, u.created_at, u.last_login_at, u.suspended_until, c.name AS country_name, w.coin_balance, w.earnings_available,
      cl.name AS creator_level
    FROM users u LEFT JOIN countries c ON c.id=u.country_id LEFT JOIN wallets w ON w.user_id=u.id LEFT JOIN creator_levels cl ON cl.id=u.creator_level_id
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY u.created_at DESC LIMIT ? OFFSET ?`;
  res.json({ total: counts('users u', where.length ? 'WHERE ' + where.join(' AND ') : '', params), users: db.all(sql, [...params, limit, offset]) });
});

function adminUserView(id) {
  const u = db.get(`SELECT u.*, c.name AS country_name FROM users u LEFT JOIN countries c ON c.id=u.country_id WHERE u.id=?`, [id]);
  if (!u) return null;
  const out = auth.privateUser(u);
  out.countryName = u.country_name;
  out.status = u.status; out.restriction = u.restriction; out.suspendedUntil = u.suspended_until;
  out.wallet = ledger.wallet(u.id);
  out.creatorLevel = u.creator_level_id ? db.get('SELECT * FROM creator_levels WHERE id=?', [u.creator_level_id]) : null;
  out.subscription = walletRoutes.activeSubscription(u.id) || null;
  out.stats = {
    posts: counts('posts', 'WHERE user_id=?', [u.id]), reels: counts('reels', 'WHERE user_id=?', [u.id]),
    giftsSent: counts('gift_transactions', 'WHERE sender_id=?', [u.id]), giftsReceived: counts('gift_transactions', 'WHERE recipient_id=?', [u.id]),
    messages: counts('messages', 'WHERE sender_id=?', [u.id]), calls: counts('calls', 'WHERE caller_id=? OR callee_id=?', [u.id, u.id])
  };
  return out;
}

r.get('/admin/users/:id', ...requireAdminPerm('users'), (req, res) => {
  const u = adminUserView(req.params.id);
  if (!u) fail(res, 404, 'User not found');
  res.json({
    user: u,
    kyc: db.all('SELECT * FROM kyc_records WHERE user_id=? ORDER BY created_at DESC', [u.id]).map(creatorRoutes.publicKyc),
    face: db.all('SELECT * FROM face_sessions WHERE user_id=? ORDER BY created_at DESC', [u.id]).map(f => ({ id: f.id, status: f.status, livenessPassed: Boolean(f.liveness_passed), rejectionReason: f.rejection_reason, createdAt: f.created_at, reviewedAt: f.reviewed_at })),
    transactions: ledger.history(u.id, 30),
    moderation: db.all('SELECT * FROM moderation_actions WHERE target_user_id=? ORDER BY created_at DESC LIMIT 20', [u.id]),
    reports: db.all('SELECT * FROM reports WHERE target_user_id=? ORDER BY created_at DESC LIMIT 20', [u.id])
  });
});

r.put('/admin/users/:id', ...requireAdminPerm('users'), (req, res) => {
  const u = db.get('SELECT * FROM users WHERE id=?', [req.params.id]);
  if (!u) fail(404, 'User not found');
  const b = req.body || {};
  const allowed = {
    full_name: clampStr(b.fullName, 120), email: clampStr(b.email, 160), phone: clampStr(b.phone, 30),
    bio: clampStr(b.bio, 300), education: clampStr(b.education, 120), occupation: clampStr(b.occupation, 120),
    avatar_emoji: clampStr(b.avatarEmoji, 8), creator_level_id: toInt(b.creatorLevelId, 0) || null,
    kyc_status: ['none', 'pending', 'approved', 'rejected'].includes(b.kycStatus) ? b.kycStatus : undefined,
    face_status: ['none', 'pending', 'approved', 'rejected'].includes(b.faceStatus) ? b.faceStatus : undefined,
    privacy_show_location: ['none', 'country', 'district', 'full'].includes(b.privacyShowLocation) ? b.privacyShowLocation : undefined,
    admin_role_id: b.adminRoleId === undefined ? undefined : (toInt(b.adminRoleId, 0) || null),
    role: ['user', 'admin'].includes(b.role) ? b.role : undefined
  };
  const sets = []; const params = [];
  for (const [k, v] of Object.entries(allowed)) if (v !== undefined) { sets.push(`${k}=?`); params.push(v); }
  if (!sets.length) fail(400, 'No valid fields supplied');
  if (b.role === 'admin' && u.role !== 'admin' && req.user.id !== u.id && !ifAdminCan(req, 'roles')) fail(403, 'Missing permission: roles');
  sets.push('updated_at=?'); params.push(now(), u.id);
  db.run(`UPDATE users SET ${sets.join(', ')} WHERE id=?`, params);
  if (b.kycStatus === 'approved' && b.faceStatus === 'approved') db.run('UPDATE users SET verified_creator=1 WHERE id=?', [u.id]);
  audit(req, 'user_update', 'user', u.id, allowed);
  res.json({ ok: true, user: adminUserView(u.id) });
});

r.post('/admin/users/:id/status', ...requireAdminPerm('users'), (req, res) => {
  const u = db.get('SELECT * FROM users WHERE id=?', [req.params.id]);
  if (!u) fail(404, 'User not found');
  if (u.role === 'admin' && req.user.id !== u.id) fail(403, 'Cannot change another admin\'s status');
  const b = req.body || {};
  const status = ['active', 'suspended', 'banned', 'deactivated'].includes(b.status) ? b.status : null;
  if (!status) fail(400, 'Invalid status');
  if (status === 'banned' && !ifAdminCan(req, 'moderation')) fail(403, 'Missing permission: moderation');
  const until = b.suspendedUntil ? new Date(b.suspendedUntil).toISOString() : null;
  db.run('UPDATE users SET status=?, suspended_until=?, updated_at=? WHERE id=?', [status, status === 'suspended' ? until : null, now(), u.id]);
  if (status !== 'active') db.run('UPDATE sessions SET revoked=1 WHERE user_id=?', [u.id]);
  db.run('INSERT INTO moderation_actions (admin_id, target_type, target_user_id, action, reason, created_at) VALUES (?,?,?,?,?,?)',
    [req.user.id, 'user', u.id, status, clampStr(b.reason, 300), now()]);
  notify.notify(u.id, 'Security Alert', `Account ${status}`, `${clampStr(b.reason, 200) || 'An administrator updated your account status.'}`, { status });
  audit(req, 'user_status', 'user', u.id, { status, reason: b.reason });
  res.json({ ok: true });
});

r.post('/admin/users/:id/restriction', ...requireAdminPerm('moderation'), (req, res) => {
  const u = db.get('SELECT * FROM users WHERE id=?', [req.params.id]);
  if (!u) fail(404, 'User not found');
  const restriction = clampStr((req.body || {}).restriction, 60) || null;
  db.run('UPDATE users SET restriction=?, updated_at=? WHERE id=?', [restriction, now(), u.id]);
  db.run('INSERT INTO moderation_actions (admin_id, target_type, target_user_id, action, reason, created_at) VALUES (?,?,?,?,?,?)',
    [req.user.id, 'user', u.id, restriction ? `restriction:${restriction}` : 'restriction_cleared', clampStr((req.body || {}).reason, 300), now()]);
  notify.notify(u.id, 'Security Alert', restriction ? 'Your account has been restricted' : 'Account restriction removed', clampStr((req.body || {}).reason, 200) || '', { restriction });
  audit(req, 'user_restriction', 'user', u.id, { restriction });
  res.json({ ok: true });
});

r.post('/admin/users/:id/adjust', ...requireAdminPerm('finance'), (req, res) => {
  const u = db.get('SELECT * FROM users WHERE id=?', [req.params.id]);
  if (!u) fail(404, 'User not found');
  const b = req.body || {};
  const reason = clampStr(b.reason, 300);
  if (!reason || reason.length < 4) fail(400, 'A reason is required for every manual adjustment');
  const coinDelta = Math.round(Number(b.coinDelta || 0));
  const usdDelta = round2(Number(b.usdDelta || 0));
  if (!coinDelta && !usdDelta) fail(400, 'Enter a coin or earnings adjustment');
  try {
    db.tx(() => {
      if (coinDelta > 0) ledger.addCoins(u.id, coinDelta, { type: 'AdminAdjustment', refType: 'admin', refId: req.user.id, reason, idempotencyKey: `adj:${uuid()}` });
      else if (coinDelta < 0) ledger.spendCoins(u.id, -coinDelta, { type: 'AdminAdjustment', refType: 'admin', refId: req.user.id, reason, idempotencyKey: `adj:${uuid()}` });
      if (usdDelta !== 0) {
        const w = ledger.wallet(u.id);
        if (usdDelta > 0) {
          const avail = round2(w.earnings_available + usdDelta);
          db.run('UPDATE wallets SET earnings_available=?, earnings_lifetime=?, updated_at=? WHERE user_id=?', [avail, round2(w.earnings_lifetime + usdDelta), now(), u.id]);
          db.run(`INSERT INTO wallet_transactions (id, user_id, type, direction, currency, amount, coin_delta, usd_delta, coin_balance_after, earnings_available_after, earnings_pending_after, gross, commission, net, ref_type, ref_id, reason, meta, status, created_at)
            VALUES (?,?,?,?,?,?,0,?,?,?,?,?,0,?,?,?,?,?,?,?)`,
            [uuid(), u.id, 'AdminAdjustment', 'credit', 'usd', usdDelta, usdDelta, w.coin_balance, avail, w.earnings_pending, usdDelta, usdDelta, 'admin', req.user.id, reason, JSON.stringify({ admin: req.user.username }), 'completed', now()]);
        } else {
          const avail = round2(w.earnings_available + usdDelta);
          if (avail < 0) fail(402, 'Adjustment would make available earnings negative');
          db.run('UPDATE wallets SET earnings_available=?, updated_at=? WHERE user_id=?', [avail, now(), u.id]);
          db.run(`INSERT INTO wallet_transactions (id, user_id, type, direction, currency, amount, coin_delta, usd_delta, coin_balance_after, earnings_available_after, earnings_pending_after, gross, commission, net, ref_type, ref_id, reason, meta, status, created_at)
            VALUES (?,?,?,?,?,?,0,?,?,?,?,?,0,?,?,?,?,?,?,?)`,
            [uuid(), u.id, 'AdminAdjustment', 'debit', 'usd', Math.abs(usdDelta), usdDelta, w.coin_balance, avail, w.earnings_pending, usdDelta, usdDelta, 'admin', req.user.id, reason, JSON.stringify({ admin: req.user.username }), 'completed', now()]);
        }
      }
    });
  } catch (e) { if (e.status) return fail(res, e.status, e.message); throw e; }
  notify.notify(u.id, 'Wallet', 'Wallet adjusted', `An administrator adjusted your wallet. Reason: ${reason}`, { coinDelta, usdDelta });
  audit(req, 'wallet_adjust', 'user', u.id, { coinDelta, usdDelta, reason });
  res.json({ ok: true, wallet: ledger.wallet(u.id) });
});

// ============================================================
// 3. Admin roles & permissions
// ============================================================
const PERMISSIONS = ['users', 'kyc', 'finance', 'content', 'moderation', 'games', 'shop', 'live', 'membership', 'referral', 'locations', 'settings', 'broadcast', 'integrations', 'audit', 'roles'];
r.get('/admin/roles', ...requireAdminPerm('roles'), (req, res) => {
  res.json({ roles: db.all('SELECT * FROM admin_roles ORDER BY id').map(x => ({ ...x, permissions: json(x.permissions, []) })), permissions: PERMISSIONS, admins: db.all("SELECT id, username, full_name, admin_role_id, created_at FROM users WHERE role='admin' ORDER BY created_at") });
});
r.post('/admin/roles', ...requireAdminPerm('roles'), (req, res) => {
  const b = req.body || {};
  const name = clampStr(b.name, 60);
  if (!name) fail(400, 'Role name is required');
  const perms = Array.isArray(b.permissions) ? b.permissions.filter(p => p === '*' || PERMISSIONS.includes(p)) : [];
  if (db.get('SELECT 1 AS x FROM admin_roles WHERE name=?', [name])) fail(409, 'Role already exists');
  const out = db.run('INSERT INTO admin_roles (name, permissions, created_at) VALUES (?,?,?)', [name, JSON.stringify(perms), now()]);
  audit(req, 'role_create', 'admin_role', out.lastId, { name, permissions: perms });
  res.json({ ok: true, id: out.lastId });
});
r.put('/admin/roles/:id', ...requireAdminPerm('roles'), (req, res) => {
  const role = db.get('SELECT * FROM admin_roles WHERE id=?', [req.params.id]);
  if (!role) fail(404, 'Role not found');
  const b = req.body || {};
  const name = b.name !== undefined ? clampStr(b.name, 60) : role.name;
  const perms = b.permissions !== undefined ? (Array.isArray(b.permissions) ? b.permissions.filter(p => p === '*' || PERMISSIONS.includes(p)) : []) : json(role.permissions, []);
  db.run('UPDATE admin_roles SET name=?, permissions=? WHERE id=?', [name, JSON.stringify(perms), role.id]);
  audit(req, 'role_update', 'admin_role', role.id, { name, permissions: perms });
  res.json({ ok: true });
});
r.delete('/admin/roles/:id', ...requireAdminPerm('roles'), (req, res) => {
  db.run('UPDATE users SET admin_role_id=NULL WHERE admin_role_id=?', [req.params.id]);
  db.run('DELETE FROM admin_roles WHERE id=?', [req.params.id]);
  audit(req, 'role_delete', 'admin_role', req.params.id);
  res.json({ ok: true });
});
r.post('/admin/admins/:userId/role', ...requireAdminPerm('roles'), (req, res) => {
  const u = db.get('SELECT * FROM users WHERE id=?', [req.params.userId]);
  if (!u) fail(404, 'User not found');
  const roleId = toInt((req.body || {}).adminRoleId, 0) || null;
  if (roleId && !db.get('SELECT 1 AS x FROM admin_roles WHERE id=?', [roleId])) fail(400, 'Role not found');
  db.run('UPDATE users SET admin_role_id=?, updated_at=? WHERE id=?', [roleId, now(), u.id]);
  audit(req, 'admin_role_assign', 'user', u.id, { adminRoleId: roleId });
  res.json({ ok: true });
});

// ============================================================
// 4. KYC & Face verification review
// ============================================================
r.get('/admin/kyc', ...requireAdminPerm('kyc'), (req, res) => {
  const status = clampStr(req.query.status, 20);
  const rows = db.all(`SELECT k.*, u.username, u.full_name, u.email, u.gender, c.name AS country_name
    FROM kyc_records k JOIN users u ON u.id=k.user_id LEFT JOIN countries c ON c.id=k.country_id
    ${status ? 'WHERE k.status=?' : ''} ORDER BY k.created_at DESC LIMIT 100`, status ? [status] : []);
  res.json({ records: rows.map(x => ({ ...creatorRoutes.publicKyc(x), username: x.username, fullName: x.full_name, gender: x.gender, countryName: x.country_name, userId: x.user_id })) });
});
r.post('/admin/kyc/:id/review', ...requireAdminPerm('kyc'), (req, res) => {
  const k = db.get('SELECT * FROM kyc_records WHERE id=?', [req.params.id]);
  if (!k) fail(404, 'KYC record not found');
  if (k.status !== 'pending') fail(400, `This record is already ${k.status}`);
  const b = req.body || {};
  const approve = b.decision === 'approve';
  const reason = clampStr(b.reason, 300) || null;
  if (!approve && (!reason || reason.length < 3)) fail(400, 'A rejection reason is required');
  db.tx(() => {
    db.run('UPDATE kyc_records SET status=?, rejection_reason=?, reviewed_by=?, reviewed_at=? WHERE id=?', [approve ? 'approved' : 'rejected', approve ? null : reason, req.user.id, now(), k.id]);
    db.run('UPDATE users SET kyc_status=?, updated_at=? WHERE id=?', [approve ? 'approved' : 'rejected', now(), k.user_id]);
    const u = db.get('SELECT * FROM users WHERE id=?', [k.user_id]);
    if (approve && u.face_status === 'approved') db.run('UPDATE users SET verified_creator=1 WHERE id=?', [u.id]);
  });
  notify.notify(k.user_id, 'KYC', approve ? 'KYC approved' : 'KYC rejected', approve ? 'Your identity verification has been approved.' : `Your KYC was rejected: ${reason}`, { kycId: k.id, approved: approve });
  if (approve) { try { walletRoutes.qualifyReferral(k.user_id, 'kyc_approved'); } catch {} }
  audit(req, approve ? 'kyc_approve' : 'kyc_reject', 'kyc', k.id, { userId: k.user_id, reason });
  res.json({ ok: true });
});
r.get('/admin/kyc/:id', ...requireAdminPerm('kyc'), (req, res) => {
  const k = db.get('SELECT * FROM kyc_records WHERE id=?', [req.params.id]);
  if (!k) fail(404, 'KYC record not found');
  audit(req, 'kyc_view', 'kyc', k.id, { userId: k.user_id });
  const u = db.get('SELECT id, username, full_name, email, gender, country_id, kyc_status, face_status, verified_creator FROM users WHERE id=?', [k.user_id]);
  res.json({ record: { ...creatorRoutes.publicKyc(k), idNumberRevealed: mask(decrypt(k.id_number_enc), 4), userId: k.user_id }, user: u,
    face: db.all('SELECT id, status, liveness_passed, rejection_reason, created_at, reviewed_at, captures, challenges FROM face_sessions WHERE user_id=? ORDER BY created_at DESC LIMIT 5', [k.user_id])
      .map(f => ({ ...f, captures: json(f.captures, []), challenges: json(f.challenges, []), liveness_passed: Boolean(f.liveness_passed) })) });
});

r.get('/admin/face', ...requireAdminPerm('kyc'), (req, res) => {
  const status = clampStr(req.query.status, 20);
  const rows = db.all(`SELECT f.id, f.user_id, f.status, f.liveness_passed, f.rejection_reason, f.created_at, f.reviewed_at, f.captures, f.challenges, u.username, u.full_name
    FROM face_sessions f JOIN users u ON u.id=f.user_id ${status ? 'WHERE f.status=?' : ''} ORDER BY f.created_at DESC LIMIT 100`, status ? [status] : []);
  res.json({ sessions: rows.map(x => ({ ...x, captures: json(x.captures, []), challenges: json(x.challenges, []), liveness_passed: Boolean(x.liveness_passed) })) });
});
r.post('/admin/face/:id/review', ...requireAdminPerm('kyc'), (req, res) => {
  const f = db.get('SELECT * FROM face_sessions WHERE id=?', [req.params.id]);
  if (!f) fail(404, 'Session not found');
  if (f.status !== 'pending' && f.status !== 'submitted') fail(400, `This session is already ${f.status}`);
  const b = req.body || {};
  const approve = b.decision === 'approve';
  const reason = clampStr(b.reason, 300) || null;
  if (!approve && (!reason || reason.length < 3)) fail(400, 'A rejection reason is required');
  const livenessNeeded = ((settings.get('kyc') || {}).requireLiveness !== false);
  if (approve && livenessNeeded && !f.liveness_passed) fail(400, 'Liveness check did not pass for this session');
  db.tx(() => {
    db.run('UPDATE face_sessions SET status=?, rejection_reason=?, reviewed_by=?, reviewed_at=? WHERE id=?', [approve ? 'approved' : 'rejected', approve ? null : reason, req.user.id, now(), f.id]);
    db.run('UPDATE users SET face_status=?, updated_at=? WHERE id=?', [approve ? 'approved' : 'rejected', now(), f.user_id]);
    const u = db.get('SELECT * FROM users WHERE id=?', [f.user_id]);
    if (approve && u.kyc_status === 'approved') db.run('UPDATE users SET verified_creator=1 WHERE id=?', [u.id]);
  });
  notify.notify(f.user_id, 'KYC', approve ? 'Face verification approved' : 'Face verification rejected', approve ? 'Your live face verification has been approved.' : `Your face verification was rejected: ${reason}`, { sessionId: f.id, approved: approve });
  audit(req, approve ? 'face_approve' : 'face_reject', 'face_session', f.id, { userId: f.user_id, reason });
  res.json({ ok: true });
});

// ============================================================
// 5. Payments: methods, coin packages, requests
// ============================================================
r.get('/admin/payment-methods', ...requireAdminPerm('finance'), (req, res) => {
  res.json({ methods: db.all('SELECT * FROM payment_methods ORDER BY sort, id').map(m => ({ ...m, config: json(m.config, {}) })) });
});
r.post('/admin/payment-methods', ...requireAdminPerm('finance'), (req, res) => {
  const b = req.body || {};
  const name = clampStr(b.name, 80); const type = ['manual', 'gateway'].includes(b.type) ? b.type : 'manual';
  if (!name) fail(400, 'Method name is required');
  const key = (clampStr(b.key, 40) || name.toLowerCase().replace(/[^a-z0-9]+/g, '_')).toLowerCase();
  if (db.get('SELECT 1 AS x FROM payment_methods WHERE key=?', [key])) fail(409, 'Method key already exists');
  db.run('INSERT INTO payment_methods (key, name, type, provider, account_info, instructions, config, is_active, sort) VALUES (?,?,?,?,?,?,?,?,?)',
    [key, name, type, clampStr(b.provider, 40) || 'custom', clampStr(b.accountInfo, 300) || null, clampStr(b.instructions, 800) || null, JSON.stringify(b.config || {}), b.isActive === false ? 0 : 1, toInt(b.sort, 0)]);
  audit(req, 'payment_method_create', 'payment_method', key, { name });
  res.json({ ok: true, key });
});
r.put('/admin/payment-methods/:key', ...requireAdminPerm('finance'), (req, res) => {
  const m = db.get('SELECT * FROM payment_methods WHERE key=?', [req.params.key]);
  if (!m) fail(404, 'Payment method not found');
  const b = req.body || {};
  db.run('UPDATE payment_methods SET name=?, type=?, provider=?, account_info=?, instructions=?, config=?, is_active=?, sort=? WHERE key=?', [
    clampStr(b.name, 80) ?? m.name, ['manual', 'gateway'].includes(b.type) ? b.type : m.type, clampStr(b.provider, 40) || m.provider,
    b.accountInfo !== undefined ? clampStr(b.accountInfo, 300) : m.account_info, b.instructions !== undefined ? clampStr(b.instructions, 800) : m.instructions,
    JSON.stringify(b.config !== undefined ? b.config : json(m.config, {})), b.isActive === undefined ? m.is_active : (b.isActive ? 1 : 0), b.sort !== undefined ? toInt(b.sort, 0) : m.sort, m.key
  ]);
  audit(req, 'payment_method_update', 'payment_method', m.key, { active: b.isActive });
  res.json({ ok: true });
});

r.get('/admin/coin-packages', ...requireAdminPerm('finance'), (req, res) => {
  res.json({ packages: db.all('SELECT * FROM coin_packages ORDER BY sort, id') });
});
r.post('/admin/coin-packages', ...requireAdminPerm('finance'), (req, res) => {
  const b = req.body || {};
  const name = clampStr(b.name, 60); const coins = Math.round(Number(b.coins)); const price = round2(Number(b.price));
  if (!name || !Number.isFinite(coins) || coins <= 0 || !Number.isFinite(price) || price <= 0) fail(400, 'Name, coins and price are required');
  const out = db.run('INSERT INTO coin_packages (name, coins, bonus_coins, price, currency, price_bdt, is_active, sort) VALUES (?,?,?,?,?,?,?,?)',
    [name, coins, Math.max(0, Math.round(Number(b.bonusCoins || 0))), price, clampStr(b.currency, 8) || 'USD', Number(b.priceBdt || 0) || null, b.isActive === false ? 0 : 1, toInt(b.sort, 0)]);
  audit(req, 'coin_package_create', 'coin_package', out.lastId, { name, coins, price });
  res.json({ ok: true, id: out.lastId });
});
r.put('/admin/coin-packages/:id', ...requireAdminPerm('finance'), (req, res) => {
  const p = db.get('SELECT * FROM coin_packages WHERE id=?', [req.params.id]);
  if (!p) fail(404, 'Package not found');
  const b = req.body || {};
  db.run('UPDATE coin_packages SET name=?, coins=?, bonus_coins=?, price=?, currency=?, price_bdt=?, is_active=?, sort=? WHERE id=?', [
    clampStr(b.name, 60) || p.name, Math.max(1, Math.round(Number(b.coins ?? p.coins))), Math.max(0, Math.round(Number(b.bonusCoins ?? p.bonus_coins))),
    round2(Number(b.price ?? p.price)), clampStr(b.currency, 8) || p.currency, b.priceBdt !== undefined ? (Number(b.priceBdt) || null) : p.price_bdt,
    b.isActive === undefined ? p.is_active : (b.isActive ? 1 : 0), b.sort !== undefined ? toInt(b.sort, 0) : p.sort, p.id
  ]);
  audit(req, 'coin_package_update', 'coin_package', p.id);
  res.json({ ok: true });
});
r.delete('/admin/coin-packages/:id', ...requireAdminPerm('finance'), (req, res) => {
  db.run('DELETE FROM coin_packages WHERE id=?', [req.params.id]);
  audit(req, 'coin_package_delete', 'coin_package', req.params.id);
  res.json({ ok: true });
});

r.get('/admin/payment-requests', ...requireAdminPerm('finance'), (req, res) => {
  const status = clampStr(req.query.status, 20);
  const rows = db.all(`SELECT p.*, u.username, u.full_name, u.email FROM payment_requests p JOIN users u ON u.id=p.user_id ${status ? 'WHERE p.status=?' : ''} ORDER BY p.created_at DESC LIMIT 100`, status ? [status] : []);
  res.json({ requests: rows });
});
r.post('/admin/payment-requests/:id/approve', ...requireAdminPerm('finance'), (req, res) => {
  const o = db.get('SELECT * FROM payment_requests WHERE id=?', [req.params.id]);
  if (!o) fail(404, 'Payment request not found');
  if (o.status !== 'pending') fail(400, `Request is already ${o.status}`);
  if (!o.reference) fail(400, 'User has not submitted a transaction reference yet');
  db.tx(() => {
    db.run("UPDATE payment_requests SET status='approved', admin_id=?, processed_at=?, note=COALESCE(?, note) WHERE id=?", [req.user.id, now(), clampStr((req.body || {}).note, 300), o.id]);
    const coins = o.coins + (o.bonus_coins || 0);
    ledger.addCoins(o.user_id, coins, {
      type: 'CoinPurchase', refType: 'payment_request', refId: o.id, reason: `Coin purchase approved (${o.package_name})`,
      idempotencyKey: `pay:${o.id}`, meta: { amount: o.amount, currency: o.currency, grossUsd: o.amount }
    });
  });
  try { walletRoutes.qualifyReferral(o.user_id, 'coin_purchase'); } catch (e) { console.error('referral', e.message); }
  notify.notify(o.user_id, 'Payment Approved', 'Payment approved', `Your payment of ${o.currency} ${o.amount} was verified. ${o.coins + (o.bonus_coins || 0)} coins were added to your wallet.`, { paymentId: o.id });
  audit(req, 'payment_approve', 'payment_request', o.id, { userId: o.user_id, amount: o.amount });
  res.json({ ok: true, wallet: ledger.wallet(o.user_id) });
});
r.post('/admin/payment-requests/:id/reject', ...requireAdminPerm('finance'), (req, res) => {
  const o = db.get('SELECT * FROM payment_requests WHERE id=?', [req.params.id]);
  if (!o) fail(404, 'Payment request not found');
  if (o.status !== 'pending') fail(400, `Request is already ${o.status}`);
  const reason = clampStr((req.body || {}).reason, 300);
  if (!reason) fail(400, 'A rejection reason is required');
  db.run("UPDATE payment_requests SET status='rejected', admin_id=?, processed_at=?, note=? WHERE id=?", [req.user.id, now(), reason, o.id]);
  notify.notify(o.user_id, 'Payment Rejected', 'Payment rejected', `Your payment request was rejected: ${reason}`, { paymentId: o.id });
  audit(req, 'payment_reject', 'payment_request', o.id, { userId: o.user_id, reason });
  res.json({ ok: true });
});

// ============================================================
// 6. Withdrawals
// ============================================================
r.get('/admin/withdrawals', ...requireAdminPerm('finance'), (req, res) => {
  const status = clampStr(req.query.status, 20);
  const rows = db.all(`SELECT w.*, u.username, u.full_name, u.email, u.kyc_status, u.face_status, u.verified_creator FROM withdrawals w JOIN users u ON u.id=w.user_id ${status ? 'WHERE w.status=?' : ''} ORDER BY w.created_at DESC LIMIT 100`, status ? [status] : []);
  res.json({ withdrawals: rows, config: settings.get('withdraw') });
});
r.post('/admin/withdrawals/:id/approve', ...requireAdminPerm('finance'), (req, res) => {
  const w = db.get('SELECT * FROM withdrawals WHERE id=?', [req.params.id]);
  if (!w) fail(404, 'Withdrawal not found');
  if (w.status !== 'pending') fail(400, `Withdrawal is already ${w.status}`);
  db.tx(() => {
    db.run("UPDATE withdrawals SET status='approved', admin_id=?, admin_note=?, processed_at=? WHERE id=?", [req.user.id, clampStr((req.body || {}).note, 300) || null, now(), w.id]);
    db.run("UPDATE wallet_transactions SET status='completed' WHERE ref_type='withdrawal' AND ref_id=?", [w.id]);
  });
  notify.notify(w.user_id, 'Withdrawal Update', 'Withdrawal approved', `Your withdrawal of $${Number(w.amount_usd).toFixed(2)} was approved and is being paid out.`, { withdrawalId: w.id });
  audit(req, 'withdrawal_approve', 'withdrawal', w.id, { userId: w.user_id, amount: w.amount_usd });
  res.json({ ok: true });
});
r.post('/admin/withdrawals/:id/reject', ...requireAdminPerm('finance'), (req, res) => {
  const w = db.get('SELECT * FROM withdrawals WHERE id=?', [req.params.id]);
  if (!w) fail(404, 'Withdrawal not found');
  if (w.status !== 'pending') fail(400, `Withdrawal is already ${w.status}`);
  const reason = clampStr((req.body || {}).reason, 300);
  if (!reason) fail(400, 'A rejection reason is required');
  db.tx(() => {
    const wl = ledger.wallet(w.user_id);
    const avail = round2(wl.earnings_available + Number(w.amount_usd));
    db.run("UPDATE withdrawals SET status='rejected', admin_id=?, admin_note=?, processed_at=? WHERE id=?", [req.user.id, reason, now(), w.id]);
    db.run('UPDATE wallets SET earnings_available=?, updated_at=? WHERE user_id=?', [avail, now(), w.user_id]);
    db.run("UPDATE wallet_transactions SET status='rejected' WHERE ref_type='withdrawal' AND ref_id=?", [w.id]);
    db.run(`INSERT INTO wallet_transactions (id, user_id, type, direction, currency, amount, coin_delta, usd_delta, coin_balance_after, earnings_available_after, earnings_pending_after, gross, commission, net, ref_type, ref_id, reason, meta, status, idempotency_key, created_at)
      VALUES (?,?,?,?,?,?,0,?,?,?,?,?,0,?,?,?,?,?,'completed',?,?)`,
      [uuid(), w.user_id, 'Refund', 'credit', 'usd', Number(w.amount_usd), Number(w.amount_usd), wl.coin_balance, avail, wl.earnings_pending, Number(w.amount_usd), Number(w.amount_usd), 'withdrawal', w.id, `Withdrawal rejected: ${reason}`, JSON.stringify({ method: w.method }), `wdrf:${w.id}`, now()]);
  });
  notify.notify(w.user_id, 'Withdrawal Update', 'Withdrawal rejected', `Your withdrawal request was rejected: ${reason}. The amount was returned to your available earnings.`, { withdrawalId: w.id });
  audit(req, 'withdrawal_reject', 'withdrawal', w.id, { userId: w.user_id, reason });
  res.json({ ok: true });
});

// ============================================================
// 7. Ledger, reconciliation
// ============================================================
r.get('/admin/ledger', ...requireAdminPerm('finance'), (req, res) => {
  const q = clampStr(req.query.q, 60); const type = clampStr(req.query.type, 40); const userId = clampStr(req.query.userId, 60);
  const where = []; const params = [];
  if (type) { where.push('t.type=?'); params.push(type); }
  if (userId) { where.push('t.user_id=?'); params.push(userId); }
  if (q) { where.push('(u.username LIKE ? OR t.ref_id LIKE ? OR t.id LIKE ? OR t.reason LIKE ?)'); params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`); }
  const limit = Math.min(200, Math.max(1, toInt(req.query.limit, 100)));
  const rows = db.all(`SELECT t.*, u.username FROM wallet_transactions t LEFT JOIN users u ON u.id=t.user_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY t.created_at DESC, t.rowid DESC LIMIT ?`, [...params, limit]);
  res.json({ transactions: rows, types: db.all('SELECT DISTINCT type FROM wallet_transactions ORDER BY type').map(x => x.type), reconcile: ledger.reconcile() });
});
r.get('/admin/reconcile', ...requireAdminPerm('finance'), (req, res) => res.json(ledger.reconcile()));

// ============================================================
// 8. Creator levels & commissions
// ============================================================
r.get('/admin/creator-levels', ...G, (req, res) => {
  res.json({ levels: db.all('SELECT * FROM creator_levels ORDER BY sort, min_earnings_usd'), commission: settings.get('commission') });
});
r.post('/admin/creator-levels', ...requireAdminPerm('settings'), (req, res) => {
  const b = req.body || {};
  const name = clampStr(b.name, 60);
  if (!name) fail(400, 'Level name is required');
  const out = db.run('INSERT INTO creator_levels (name, min_earnings_usd, commission_percent, sort, benefits, is_active) VALUES (?,?,?,?,?,?)',
    [name, round2(Number(b.minEarningsUsd || 0)), round2(Number(b.commissionPercent ?? 30)), toInt(b.sort, 0), clampStr(b.benefits, 300) || null, b.isActive === false ? 0 : 1]);
  audit(req, 'creator_level_create', 'creator_level', out.lastId, { name });
  res.json({ ok: true, id: out.lastId });
});
r.put('/admin/creator-levels/:id', ...requireAdminPerm('settings'), (req, res) => {
  const lv = db.get('SELECT * FROM creator_levels WHERE id=?', [req.params.id]);
  if (!lv) fail(404, 'Level not found');
  const b = req.body || {};
  db.run('UPDATE creator_levels SET name=?, min_earnings_usd=?, commission_percent=?, sort=?, benefits=?, is_active=? WHERE id=?', [
    clampStr(b.name, 60) || lv.name, b.minEarningsUsd !== undefined ? round2(Number(b.minEarningsUsd)) : lv.min_earnings_usd,
    b.commissionPercent !== undefined ? round2(Number(b.commissionPercent)) : lv.commission_percent, b.sort !== undefined ? toInt(b.sort, 0) : lv.sort,
    b.benefits !== undefined ? clampStr(b.benefits, 300) : lv.benefits, b.isActive === undefined ? lv.is_active : (b.isActive ? 1 : 0), lv.id
  ]);
  audit(req, 'creator_level_update', 'creator_level', lv.id, b);
  res.json({ ok: true });
});
r.delete('/admin/creator-levels/:id', ...requireAdminPerm('settings'), (req, res) => {
  db.run('UPDATE users SET creator_level_id=NULL WHERE creator_level_id=?', [req.params.id]);
  db.run('DELETE FROM creator_levels WHERE id=?', [req.params.id]);
  audit(req, 'creator_level_delete', 'creator_level', req.params.id);
  res.json({ ok: true });
});

// ============================================================
// 9. Gifts
// ============================================================
r.get('/admin/gifts', ...G, (req, res) => res.json({ gifts: db.all('SELECT * FROM gifts ORDER BY sort, id'), categories: db.all('SELECT * FROM gift_categories ORDER BY sort, id') }));
r.post('/admin/gifts', ...requireAdminPerm('settings'), (req, res) => {
  const b = req.body || {};
  const name = clampStr(b.name, 60); const icon = clampStr(b.icon, 12);
  if (!name || !icon) fail(400, 'Gift name and icon are required');
  const out = db.run('INSERT INTO gifts (name, icon, category, coin_price, commission_percent, sort, is_active, kind, event_ends_at) VALUES (?,?,?,?,?,?,?,?,?)',
    [name, icon, clampStr(b.category, 40) || 'Basic', Math.max(1, Math.round(Number(b.coinPrice || 10))), round2(Number(b.commissionPercent ?? settings.get('commission').gift)), toInt(b.sort, 0), b.isActive === false ? 0 : 1, ['static', 'animated', 'premium', 'event'].includes(b.kind) ? b.kind : 'static', b.eventEndsAt || null]);
  audit(req, 'gift_create', 'gift', out.lastId, { name });
  res.json({ ok: true, id: out.lastId });
});
r.put('/admin/gifts/:id', ...requireAdminPerm('settings'), (req, res) => {
  const g = db.get('SELECT * FROM gifts WHERE id=?', [req.params.id]);
  if (!g) fail(404, 'Gift not found');
  const b = req.body || {};
  db.run('UPDATE gifts SET name=?, icon=?, category=?, coin_price=?, commission_percent=?, sort=?, is_active=?, kind=?, event_ends_at=? WHERE id=?', [
    clampStr(b.name, 60) || g.name, clampStr(b.icon, 12) || g.icon, clampStr(b.category, 40) || g.category,
    Math.max(1, Math.round(Number(b.coinPrice ?? g.coin_price))), round2(Number(b.commissionPercent ?? g.commission_percent)),
    b.sort !== undefined ? toInt(b.sort, 0) : g.sort, b.isActive === undefined ? g.is_active : (b.isActive ? 1 : 0),
    ['static', 'animated', 'premium', 'event'].includes(b.kind) ? b.kind : g.kind, b.eventEndsAt !== undefined ? b.eventEndsAt : g.event_ends_at, g.id
  ]);
  audit(req, 'gift_update', 'gift', g.id, b);
  res.json({ ok: true });
});
r.delete('/admin/gifts/:id', ...requireAdminPerm('settings'), (req, res) => {
  db.run('DELETE FROM gifts WHERE id=?', [req.params.id]);
  audit(req, 'gift_delete', 'gift', req.params.id);
  res.json({ ok: true });
});
r.post('/admin/gift-categories', ...requireAdminPerm('settings'), (req, res) => {
  const name = clampStr((req.body || {}).name, 40);
  if (!name) fail(400, 'Category name is required');
  const out = db.run('INSERT INTO gift_categories (name, sort) VALUES (?,?)', [name, toInt((req.body || {}).sort, 0)]);
  res.json({ ok: true, id: out.lastId });
});
r.delete('/admin/gift-categories/:id', ...requireAdminPerm('settings'), (req, res) => {
  db.run('DELETE FROM gift_categories WHERE id=?', [req.params.id]); res.json({ ok: true });
});

// ============================================================
// 10. Games
// ============================================================
r.get('/admin/games', ...G, (req, res) => {
  res.json({
    games: db.all('SELECT * FROM games ORDER BY sort, id').map(g => ({ ...g, config: json(g.config, {}) })),
    settings: settings.get('games'),
    sessions: db.all(`SELECT s.*, u.username FROM game_sessions s JOIN users u ON u.id=s.user_id ORDER BY s.created_at DESC LIMIT 60`),
    rooms: db.all(`SELECT r.*, (SELECT COUNT(*) FROM game_room_players p WHERE p.room_id=r.id) AS players, u.username AS host FROM game_rooms r LEFT JOIN users u ON u.id=r.host_id ORDER BY r.created_at DESC LIMIT 40`)
  });
});
r.post('/admin/games', ...requireAdminPerm('games'), (req, res) => {
  const b = req.body || {};
  const key = clampStr(b.key, 40).toLowerCase(); const name = clampStr(b.name, 60);
  if (!key || !name) fail(400, 'Key and name are required');
  if (db.get('SELECT 1 AS x FROM games WHERE key=?', [key])) fail(409, 'A game with this key exists');
  const out = db.run('INSERT INTO games (key, name, category, entry_fee_coins, reward_coins, config, is_active, sort, description, min_age) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [key, name, clampStr(b.category, 40) || 'arcade', Math.max(0, Math.round(Number(b.entryFeeCoins || 0))), Math.max(0, Math.round(Number(b.rewardCoins || 0))), JSON.stringify(b.config || {}), b.isActive === false ? 0 : 1, toInt(b.sort, 0), clampStr(b.description, 300) || null, toInt(b.minAge, 18)]);
  audit(req, 'game_create', 'game', out.lastId, { key });
  res.json({ ok: true, id: out.lastId });
});
r.put('/admin/games/:id', ...requireAdminPerm('games'), (req, res) => {
  const g = db.get('SELECT * FROM games WHERE id=?', [req.params.id]);
  if (!g) fail(404, 'Game not found');
  const b = req.body || {};
  db.run('UPDATE games SET name=?, category=?, entry_fee_coins=?, reward_coins=?, config=?, is_active=?, sort=?, description=?, min_age=? WHERE id=?', [
    clampStr(b.name, 60) || g.name, clampStr(b.category, 40) || g.category, b.entryFeeCoins !== undefined ? Math.max(0, Math.round(Number(b.entryFeeCoins))) : g.entry_fee_coins,
    b.rewardCoins !== undefined ? Math.max(0, Math.round(Number(b.rewardCoins))) : g.reward_coins,
    JSON.stringify(b.config !== undefined ? b.config : json(g.config, {})), b.isActive === undefined ? g.is_active : (b.isActive ? 1 : 0),
    b.sort !== undefined ? toInt(b.sort, 0) : g.sort, b.description !== undefined ? clampStr(b.description, 300) : g.description, b.minAge !== undefined ? toInt(b.minAge, 18) : g.min_age, g.id
  ]);
  audit(req, 'game_update', 'game', g.id, b);
  res.json({ ok: true });
});
r.delete('/admin/games/:id', ...requireAdminPerm('games'), (req, res) => {
  db.run('DELETE FROM games WHERE id=?', [req.params.id]);
  audit(req, 'game_delete', 'game', req.params.id);
  res.json({ ok: true });
});
r.post('/admin/game-rooms/:id/close', ...requireAdminPerm('games'), (req, res) => {
  db.run("UPDATE game_rooms SET status='closed', ended_at=? WHERE id=?", [now(), req.params.id]);
  audit(req, 'game_room_close', 'game_room', req.params.id);
  res.json({ ok: true });
});

// ============================================================
// 11. Shopping
// ============================================================
r.get('/admin/shop/categories', ...requireAdminPerm('shop'), (req, res) => res.json({ categories: db.all('SELECT c.*, (SELECT COUNT(*) FROM products p WHERE p.category_id=c.id) AS products FROM shop_categories c ORDER BY sort, id') }));
r.post('/admin/shop/categories', ...requireAdminPerm('shop'), (req, res) => {
  const b = req.body || {};
  const name = clampStr(b.name, 80);
  if (!name) fail(400, 'Category name is required');
  const parentId = toInt(b.parentId, 0) || null;
  if (parentId && !db.get('SELECT 1 AS x FROM shop_categories WHERE id=?', [parentId])) fail(400, 'Parent category not found');
  const out = db.run('INSERT INTO shop_categories (name, parent_id, is_active, sort) VALUES (?,?,?,?)', [name, parentId, b.isActive === false ? 0 : 1, toInt(b.sort, 0)]);
  audit(req, 'shop_category_create', 'shop_category', out.lastId, { name });
  res.json({ ok: true, id: out.lastId });
});
r.put('/admin/shop/categories/:id', ...requireAdminPerm('shop'), (req, res) => {
  const c = db.get('SELECT * FROM shop_categories WHERE id=?', [req.params.id]);
  if (!c) fail(404, 'Category not found');
  const b = req.body || {};
  db.run('UPDATE shop_categories SET name=?, parent_id=?, is_active=?, sort=? WHERE id=?', [
    clampStr(b.name, 80) || c.name, b.parentId !== undefined ? (toInt(b.parentId, 0) || null) : c.parent_id,
    b.isActive === undefined ? c.is_active : (b.isActive ? 1 : 0), b.sort !== undefined ? toInt(b.sort, 0) : c.sort, c.id
  ]);
  audit(req, 'shop_category_update', 'shop_category', c.id, b);
  res.json({ ok: true });
});
r.delete('/admin/shop/categories/:id', ...requireAdminPerm('shop'), (req, res) => {
  if (counts('products', 'WHERE category_id=?', [req.params.id])) fail(409, 'Move or delete the products in this category first');
  db.run('DELETE FROM shop_categories WHERE id=?', [req.params.id]);
  audit(req, 'shop_category_delete', 'shop_category', req.params.id);
  res.json({ ok: true });
});
r.get('/admin/shop/products', ...requireAdminPerm('shop'), (req, res) => {
  res.json({ products: db.all('SELECT p.*, c.name AS category_name FROM products p LEFT JOIN shop_categories c ON c.id=p.category_id ORDER BY p.sort, p.id DESC') });
});
r.post('/admin/shop/products', ...requireAdminPerm('shop'), (req, res) => {
  const b = req.body || {};
  const name = clampStr(b.name, 120); const price = round2(Number(b.priceUsd));
  if (!name || !Number.isFinite(price) || price <= 0) fail(400, 'Product name and a positive price are required');
  let imageUrl = null;
  if (b.imageDataUrl) imageUrl = uploads.saveDataUrl(req.user.id, 'product', b.imageDataUrl, 'product').url;
  const out = db.run('INSERT INTO products (name, category_id, description, price_usd, stock, emoji, image_url, is_active, sort, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [name, toInt(b.categoryId, 0) || null, clampStr(b.description, 1000) || null, price, Math.max(0, Math.round(Number(b.stock || 0))), clampStr(b.emoji, 8) || '🛍️', imageUrl, b.isActive === false ? 0 : 1, toInt(b.sort, 0), now()]);
  audit(req, 'product_create', 'product', out.lastId, { name, price });
  res.json({ ok: true, id: out.lastId });
});
r.put('/admin/shop/products/:id', ...requireAdminPerm('shop'), (req, res) => {
  const p = db.get('SELECT * FROM products WHERE id=?', [req.params.id]);
  if (!p) fail(404, 'Product not found');
  const b = req.body || {};
  let imageUrl = p.image_url;
  if (b.imageDataUrl) imageUrl = uploads.saveDataUrl(req.user.id, 'product', b.imageDataUrl, 'product').url;
  db.run('UPDATE products SET name=?, category_id=?, description=?, price_usd=?, stock=?, emoji=?, image_url=?, is_active=?, sort=? WHERE id=?', [
    clampStr(b.name, 120) || p.name, b.categoryId !== undefined ? (toInt(b.categoryId, 0) || null) : p.category_id,
    b.description !== undefined ? clampStr(b.description, 1000) : p.description, b.priceUsd !== undefined ? round2(Number(b.priceUsd)) : p.price_usd,
    b.stock !== undefined ? Math.max(0, Math.round(Number(b.stock))) : p.stock, clampStr(b.emoji, 8) || p.emoji, imageUrl,
    b.isActive === undefined ? p.is_active : (b.isActive ? 1 : 0), b.sort !== undefined ? toInt(b.sort, 0) : p.sort, p.id
  ]);
  audit(req, 'product_update', 'product', p.id, b);
  res.json({ ok: true });
});
r.delete('/admin/shop/products/:id', ...requireAdminPerm('shop'), (req, res) => {
  db.run('DELETE FROM cart_items WHERE product_id=?', [req.params.id]);
  db.run('DELETE FROM products WHERE id=?', [req.params.id]);
  audit(req, 'product_delete', 'product', req.params.id);
  res.json({ ok: true });
});
r.get('/admin/shop/orders', ...requireAdminPerm('shop'), (req, res) => {
  const status = clampStr(req.query.status, 20);
  const rows = db.all(`SELECT o.*, u.username, u.full_name FROM orders o JOIN users u ON u.id=o.user_id ${status ? 'WHERE o.status=?' : ''} ORDER BY o.created_at DESC LIMIT 100`, status ? [status] : []);
  res.json({ orders: rows.map(o => ({ ...shopRoutes.decorateOrder(o), username: o.username, fullName: o.full_name })) });
});
r.get('/admin/shop/orders/:id', ...requireAdminPerm('shop'), (req, res) => {
  const o = db.get('SELECT * FROM orders WHERE id=?', [req.params.id]);
  if (!o) fail(404, 'Order not found');
  res.json({ order: shopRoutes.decorateOrder(o), items: db.all('SELECT * FROM order_items WHERE order_id=?', [o.id]), events: db.all('SELECT * FROM order_events WHERE order_id=? ORDER BY id', [o.id]) });
});
const ORDER_FLOW = { new: ['confirmed', 'cancelled'], confirmed: ['processing', 'cancelled'], processing: ['shipped', 'cancelled'], shipped: ['delivered'], delivered: ['returned'], returned: ['refunded'] };
r.post('/admin/shop/orders/:id/status', ...requireAdminPerm('shop'), (req, res) => {
  const o = db.get('SELECT * FROM orders WHERE id=?', [req.params.id]);
  if (!o) fail(404, 'Order not found');
  const b = req.body || {};
  const next = clampStr(b.status, 20);
  if (!(ORDER_FLOW[o.status] || []).includes(next)) fail(400, `Cannot move an order from "${o.status}" to "${next}"`);
  const note = clampStr(b.note, 300) || null;
  db.tx(() => {
    db.run('UPDATE orders SET status=?, admin_note=COALESCE(?, admin_note), updated_at=? WHERE id=?', [next, note, now(), o.id]);
    if (next === 'confirmed' && o.payment_status !== 'paid') {
      db.run("UPDATE orders SET payment_status='paid' WHERE id=?", [o.id]);
    }
    db.run('INSERT INTO order_events (order_id, status, note, created_at) VALUES (?,?,?,?)', [o.id, next, note, now()]);
    if (next === 'cancelled') {
      // Restock and refund any coin/earnings payment already taken.
      for (const it of db.all('SELECT * FROM order_items WHERE order_id=?', [o.id])) {
        db.run('UPDATE products SET stock=stock+? WHERE id=?', [it.qty, it.product_id]);
      }
      shopRoutes.refundOrderInTx(o, o.total_usd, note || 'Order cancelled by admin');
    }
    if (next === 'refunded') shopRoutes.refundOrderInTx(o, o.total_usd, note || 'Order refunded by admin');
  });
  notify.notify(o.user_id, 'Shopping Order Update', `Order ${o.order_no} updated`, `Your order is now ${next}.${note ? ' ' + note : ''}`, { orderId: o.id, status: next });
  audit(req, 'order_status', 'order', o.id, { from: o.status, to: next, note });
  res.json({ ok: true, order: shopRoutes.decorateOrder(db.get('SELECT * FROM orders WHERE id=?', [o.id])) });
});
r.post('/admin/shop/orders/:id/refund', ...requireAdminPerm('shop'), (req, res) => {
  const o = db.get('SELECT * FROM orders WHERE id=?', [req.params.id]);
  if (!o) fail(404, 'Order not found');
  if (o.payment_status === 'refunded') fail(400, 'Order is already refunded');
  const reason = clampStr((req.body || {}).reason, 300) || 'Refund issued by admin';
  db.tx(() => {
    shopRoutes.refundOrderInTx(o, o.total_usd, reason);
    db.run("UPDATE orders SET status='refunded', payment_status='refunded', updated_at=? WHERE id=?", [now(), o.id]);
    db.run('INSERT INTO order_events (order_id, status, note, created_at) VALUES (?,?,?,?)', [o.id, 'refunded', reason, now()]);
  });
  notify.notify(o.user_id, 'Shopping Order Update', `Order ${o.order_no} refunded`, reason, { orderId: o.id });
  audit(req, 'order_refund', 'order', o.id, { reason });
  res.json({ ok: true });
});

// ============================================================
// 12. Content & moderation
// ============================================================
r.get('/admin/posts', ...requireAdminPerm('content'), (req, res) => {
  const status = clampStr(req.query.status, 20);
  const rows = db.all(`SELECT p.*, u.username, u.avatar_emoji FROM posts p JOIN users u ON u.id=p.user_id ${status ? 'WHERE p.status=?' : ''} ORDER BY p.created_at DESC LIMIT 100`, status ? [status] : []);
  res.json({ posts: rows });
});
r.post('/admin/posts/:id/status', ...requireAdminPerm('content'), (req, res) => {
  const p = db.get('SELECT * FROM posts WHERE id=?', [req.params.id]);
  if (!p) fail(404, 'Post not found');
  const status = ['approved', 'pending', 'rejected', 'removed'].includes((req.body || {}).status) ? req.body.status : null;
  if (!status) fail(400, 'Invalid status');
  db.run('UPDATE posts SET status=?, updated_at=? WHERE id=?', [status, now(), p.id]);
  notify.notify(p.user_id, 'Content', `Post ${status}`, `Your post was ${status} by moderation.`, { postId: p.id });
  audit(req, 'post_status', 'post', p.id, { status });
  res.json({ ok: true });
});
r.delete('/admin/posts/:id', ...requireAdminPerm('content'), (req, res) => {
  const p = db.get('SELECT * FROM posts WHERE id=?', [req.params.id]);
  if (!p) fail(404, 'Post not found');
  db.run('DELETE FROM posts WHERE id=?', [p.id]);
  audit(req, 'post_delete', 'post', p.id, { userId: p.user_id });
  res.json({ ok: true });
});
r.get('/admin/reels', ...requireAdminPerm('content'), (req, res) => {
  const status = clampStr(req.query.status, 20);
  const rows = db.all(`SELECT r.*, u.username, u.avatar_emoji FROM reels r JOIN users u ON u.id=r.user_id ${status ? 'WHERE r.status=?' : ''} ORDER BY r.created_at DESC LIMIT 100`, status ? [status] : []);
  res.json({ reels: rows });
});
r.post('/admin/reels/:id/status', ...requireAdminPerm('content'), (req, res) => {
  const rl = db.get('SELECT * FROM reels WHERE id=?', [req.params.id]);
  if (!rl) fail(404, 'Reel not found');
  const status = ['approved', 'pending', 'rejected', 'removed'].includes((req.body || {}).status) ? req.body.status : null;
  if (!status) fail(400, 'Invalid status');
  db.run('UPDATE reels SET status=? WHERE id=?', [status, rl.id]);
  notify.notify(rl.user_id, 'Content', `Reel ${status}`, `Your reel was ${status} by moderation.`, { reelId: rl.id });
  audit(req, 'reel_status', 'reel', rl.id, { status });
  res.json({ ok: true });
});
r.delete('/admin/reels/:id', ...requireAdminPerm('content'), (req, res) => {
  const rl = db.get('SELECT * FROM reels WHERE id=?', [req.params.id]);
  if (!rl) fail(404, 'Reel not found');
  db.run('DELETE FROM reels WHERE id=?', [rl.id]);
  audit(req, 'reel_delete', 'reel', rl.id, { userId: rl.user_id });
  res.json({ ok: true });
});

r.get('/admin/reports', ...requireAdminPerm('moderation'), (req, res) => {
  const status = clampStr(req.query.status, 20);
  const rows = db.all(`SELECT rp.*, u.username AS reporter_username, t.username AS target_username
    FROM reports rp LEFT JOIN users u ON u.id=rp.reporter_id LEFT JOIN users t ON t.id=rp.target_user_id
    ${status ? 'WHERE rp.status=?' : ''} ORDER BY rp.created_at DESC LIMIT 100`, status ? [status] : []);
  res.json({ reports: rows });
});
r.post('/admin/reports/:id/resolve', ...requireAdminPerm('moderation'), (req, res) => {
  const rp = db.get('SELECT * FROM reports WHERE id=?', [req.params.id]);
  if (!rp) fail(404, 'Report not found');
  if (rp.status !== 'open') fail(400, 'Report already reviewed');
  const b = req.body || {};
  const action = ['dismiss', 'warn', 'restrict', 'suspend', 'ban', 'remove_content'].includes(b.action) ? b.action : null;
  if (!action) fail(400, 'Choose a moderation action');
  const note = clampStr(b.note, 300) || '';
  db.tx(() => {
    db.run("UPDATE reports SET status='resolved', admin_id=?, action=?, admin_note=?, reviewed_at=? WHERE id=?", [req.user.id, action, note, now(), rp.id]);
    db.run('INSERT INTO moderation_actions (admin_id, target_type, target_user_id, action, reason, created_at) VALUES (?,?,?,?,?,?)', [req.user.id, rp.target_type || 'user', rp.target_user_id || null, action, note || `Report ${rp.id}`, now()]);
    if (action === 'remove_content') {
      if (rp.target_type === 'post') db.run("UPDATE posts SET status='removed', updated_at=? WHERE id=?", [now(), rp.target_id]);
      if (rp.target_type === 'reel') db.run("UPDATE reels SET status='removed' WHERE id=?", [rp.target_id]);
      if (rp.target_type === 'comment') db.run("UPDATE post_comments SET status='removed' WHERE id=?", [rp.target_id]);
    }
    if (action === 'warn' && rp.target_user_id) db.run("UPDATE users SET restriction='warned', updated_at=? WHERE id=? AND restriction IS NULL", [now(), rp.target_user_id]);
    if (action === 'restrict' && rp.target_user_id) db.run("UPDATE users SET restriction=?, updated_at=? WHERE id=?", [clampStr(b.restriction, 60) || 'posting_blocked', now(), rp.target_user_id]);
    if (action === 'suspend' && rp.target_user_id) {
      const days = Math.max(1, toInt(b.days, 7));
      db.run("UPDATE users SET status='suspended', suspended_until=?, updated_at=? WHERE id=? AND role!='admin'", [new Date(Date.now() + days * 86400000).toISOString(), now(), rp.target_user_id]);
      db.run('UPDATE sessions SET revoked=1 WHERE user_id=?', [rp.target_user_id]);
    }
    if (action === 'ban' && rp.target_user_id) {
      db.run("UPDATE users SET status='banned', updated_at=? WHERE id=? AND role!='admin'", [now(), rp.target_user_id]);
      db.run('UPDATE sessions SET revoked=1 WHERE user_id=?', [rp.target_user_id]);
    }
  });
  if (rp.target_user_id && action !== 'dismiss') {
    notify.notify(rp.target_user_id, 'Security Alert', 'Moderation action taken', `An administrator reviewed a report about your account: ${action}. ${note}`, { action, reportId: rp.id });
  }
  notify.notify(rp.reporter_id, 'Report', 'Report reviewed', 'Thank you — our moderation team reviewed your report.', { reportId: rp.id });
  audit(req, 'report_resolve', 'report', rp.id, { action, note });
  res.json({ ok: true });
});

r.get('/admin/moderation-rules', ...requireAdminPerm('moderation'), (req, res) => {
  res.json({ rules: db.all('SELECT * FROM moderation_rules ORDER BY kind, id'), flags: db.all(`SELECT f.*, u.username FROM moderation_flags f LEFT JOIN users u ON u.id=f.user_id ORDER BY f.created_at DESC LIMIT 100`), settings: settings.get('moderation') });
});
r.post('/admin/moderation-rules', ...requireAdminPerm('moderation'), (req, res) => {
  const b = req.body || {};
  const kind = ['keyword', 'regex', 'link_domain', 'contact_pattern'].includes(b.kind) ? b.kind : 'keyword';
  const pattern = clampStr(b.pattern, 200);
  if (!pattern) fail(400, 'Pattern is required');
  if (kind === 'regex') { try { new RegExp(pattern, 'i'); } catch { fail(400, 'Invalid regular expression'); } }
  const action = ['block', 'warn', 'flag'].includes(b.action) ? b.action : 'block';
  const out = db.run('INSERT INTO moderation_rules (kind, pattern, action, is_active, created_at) VALUES (?,?,?,?,?)', [kind, pattern, action, 1, now()]);
  audit(req, 'moderation_rule_create', 'moderation_rule', out.lastId, { kind, pattern, action });
  res.json({ ok: true, id: out.lastId });
});
r.put('/admin/moderation-rules/:id', ...requireAdminPerm('moderation'), (req, res) => {
  const rule = db.get('SELECT * FROM moderation_rules WHERE id=?', [req.params.id]);
  if (!rule) fail(404, 'Rule not found');
  const b = req.body || {};
  const pattern = b.pattern !== undefined ? clampStr(b.pattern, 200) : rule.pattern;
  if ((b.kind || rule.kind) === 'regex') { try { new RegExp(pattern, 'i'); } catch { fail(400, 'Invalid regular expression'); } }
  db.run('UPDATE moderation_rules SET kind=?, pattern=?, action=?, is_active=? WHERE id=?', [
    ['keyword', 'regex', 'link_domain', 'contact_pattern'].includes(b.kind) ? b.kind : rule.kind, pattern,
    ['block', 'warn', 'flag'].includes(b.action) ? b.action : rule.action, b.isActive === undefined ? rule.is_active : (b.isActive ? 1 : 0), rule.id
  ]);
  audit(req, 'moderation_rule_update', 'moderation_rule', rule.id, b);
  res.json({ ok: true });
});
r.delete('/admin/moderation-rules/:id', ...requireAdminPerm('moderation'), (req, res) => {
  db.run('DELETE FROM moderation_rules WHERE id=?', [req.params.id]);
  audit(req, 'moderation_rule_delete', 'moderation_rule', req.params.id);
  res.json({ ok: true });
});
r.get('/admin/moderation/actions', ...requireAdminPerm('moderation'), (req, res) => {
  res.json({ actions: db.all(`SELECT a.*, u.username AS target_username, ad.username AS admin_username FROM moderation_actions a LEFT JOIN users u ON u.id=a.target_user_id LEFT JOIN users ad ON ad.id=a.admin_id ORDER BY a.created_at DESC LIMIT 100`) });
});

// ============================================================
// 13. Live streams
// ============================================================
r.get('/admin/live', ...requireAdminPerm('live'), (req, res) => {
  res.json({
    streams: db.all(`SELECT s.*, u.username, u.full_name FROM live_streams s LEFT JOIN users u ON u.id=s.creator_id ORDER BY s.started_at DESC LIMIT 100`),
    settings: settings.get('live'),
    permitted: db.all("SELECT id, username, full_name, verified_creator FROM users WHERE gender='female' AND status='active' ORDER BY created_at DESC LIMIT 100")
  });
});
r.post('/admin/live/:id/end', ...requireAdminPerm('live'), (req, res) => {
  const s = db.get('SELECT * FROM live_streams WHERE id=?', [req.params.id]);
  if (!s) fail(404, 'Stream not found');
  db.run("UPDATE live_streams SET status='ended', ended_at=?, ended_by=?, viewer_count=0 WHERE id=?", [now(), req.user.id, s.id]);
  try { const io = require('../realtime').getIO(); if (io) { io.to(`live:${s.id}`).emit('live:ended', { streamId: s.id, reason: 'ended_by_admin' }); io.socketsLeave(`live:${s.id}`); } } catch {}
  notify.notify(s.creator_id, 'Live', 'Live ended by admin', `Your live "${s.title}" was ended by an administrator.`, { streamId: s.id });
  audit(req, 'live_end', 'live_stream', s.id, {});
  res.json({ ok: true });
});

// ============================================================
// 14. Membership, referrals, campaigns
// ============================================================
r.get('/admin/membership-plans', ...requireAdminPerm('membership'), (req, res) => {
  res.json({ plans: db.all('SELECT * FROM membership_plans ORDER BY sort, id').map(p => ({ ...p, benefits: json(p.benefits, {}) })),
    subscriptions: db.all(`SELECT s.*, u.username FROM subscriptions s JOIN users u ON u.id=s.user_id ORDER BY s.created_at DESC LIMIT 100`), settings: settings.get('membership') });
});
r.post('/admin/membership-plans', ...requireAdminPerm('membership'), (req, res) => {
  const b = req.body || {};
  const name = clampStr(b.name, 60);
  if (!name) fail(400, 'Plan name is required');
  const out = db.run('INSERT INTO membership_plans (name, plan_group, price_coins, price_usd, duration_days, benefits, description, badge, is_active, sort) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [name, ['male_service', 'premium'].includes(b.planGroup) ? b.planGroup : 'male_service', Math.max(0, Math.round(Number(b.priceCoins || 0))), round2(Number(b.priceUsd || 0)),
      Math.max(1, toInt(b.durationDays, 30)), JSON.stringify(b.benefits || {}), clampStr(b.description, 300) || null, clampStr(b.badge, 30) || name, b.isActive === false ? 0 : 1, toInt(b.sort, 0)]);
  audit(req, 'membership_plan_create', 'membership_plan', out.lastId, { name });
  res.json({ ok: true, id: out.lastId });
});
r.put('/admin/membership-plans/:id', ...requireAdminPerm('membership'), (req, res) => {
  const p = db.get('SELECT * FROM membership_plans WHERE id=?', [req.params.id]);
  if (!p) fail(404, 'Plan not found');
  const b = req.body || {};
  db.run('UPDATE membership_plans SET name=?, plan_group=?, price_coins=?, price_usd=?, duration_days=?, benefits=?, description=?, badge=?, is_active=?, sort=? WHERE id=?', [
    clampStr(b.name, 60) || p.name, ['male_service', 'premium'].includes(b.planGroup) ? b.planGroup : p.plan_group,
    b.priceCoins !== undefined ? Math.max(0, Math.round(Number(b.priceCoins))) : p.price_coins, b.priceUsd !== undefined ? round2(Number(b.priceUsd)) : p.price_usd,
    b.durationDays !== undefined ? Math.max(1, toInt(b.durationDays, 30)) : p.duration_days, JSON.stringify(b.benefits !== undefined ? b.benefits : json(p.benefits, {})),
    b.description !== undefined ? clampStr(b.description, 300) : p.description, b.badge !== undefined ? clampStr(b.badge, 30) : p.badge,
    b.isActive === undefined ? p.is_active : (b.isActive ? 1 : 0), b.sort !== undefined ? toInt(b.sort, 0) : p.sort, p.id
  ]);
  audit(req, 'membership_plan_update', 'membership_plan', p.id, b);
  res.json({ ok: true });
});
r.delete('/admin/membership-plans/:id', ...requireAdminPerm('membership'), (req, res) => {
  db.run('DELETE FROM membership_plans WHERE id=?', [req.params.id]);
  audit(req, 'membership_plan_delete', 'membership_plan', req.params.id);
  res.json({ ok: true });
});

r.get('/admin/referrals', ...requireAdminPerm('referral'), (req, res) => {
  res.json({ records: db.all(`SELECT rr.*, a.username AS referrer_username, b.username AS referee_username FROM referral_records rr LEFT JOIN users a ON a.id=rr.referrer_id LEFT JOIN users b ON b.id=rr.referee_id ORDER BY rr.created_at DESC LIMIT 200`),
    settings: settings.get('referral'), top: db.all(`SELECT u.username, COUNT(rr.id) AS rewarded FROM referral_records rr JOIN users u ON u.id=rr.referrer_id WHERE rr.status='rewarded' GROUP BY rr.referrer_id ORDER BY rewarded DESC LIMIT 20`) });
});
r.post('/admin/referrals/:id/grant', ...requireAdminPerm('referral'), (req, res) => {
  const rec = db.get('SELECT * FROM referral_records WHERE id=?', [req.params.id]);
  if (!rec) fail(404, 'Referral record not found');
  if (rec.status === 'rewarded') fail(400, 'Reward already granted');
  const reward = Math.max(0, Math.round(Number((req.body || {}).rewardCoins ?? (settings.get('referral') || {}).rewardCoins ?? 0)));
  db.tx(() => {
    db.run("UPDATE referral_records SET status='rewarded', reward_coins=?, qualified_at=?, rewarded_at=? WHERE id=?", [reward, now(), now(), rec.id]);
    if (reward > 0) ledger.addCoins(rec.referrer_id, reward, { type: 'ReferralReward', refType: 'referral_record', refId: rec.id, reason: 'Manual referral reward grant by admin', idempotencyKey: `ref:${rec.id}` });
  });
  notify.notify(rec.referrer_id, 'Referral Reward', 'Referral reward granted', `You received ${reward} coins for your referral.`, { recordId: rec.id });
  audit(req, 'referral_grant', 'referral_record', rec.id, { reward });
  res.json({ ok: true });
});
r.post('/admin/referrals/:id/reject', ...requireAdminPerm('referral'), (req, res) => {
  const rec = db.get('SELECT * FROM referral_records WHERE id=?', [req.params.id]);
  if (!rec) fail(404, 'Referral record not found');
  db.run("UPDATE referral_records SET status='rejected' WHERE id=?", [rec.id]);
  audit(req, 'referral_reject', 'referral_record', rec.id, {});
  res.json({ ok: true });
});

r.get('/admin/campaigns', ...requireAdminPerm('referral'), (req, res) => {
  res.json({ campaigns: db.all(`SELECT c.*, co.name AS country_name FROM campaigns c LEFT JOIN countries co ON co.id=c.country_id ORDER BY c.id DESC`) });
});
r.post('/admin/campaigns', ...requireAdminPerm('referral'), (req, res) => {
  const b = req.body || {};
  const name = clampStr(b.name, 80);
  if (!name) fail(400, 'Campaign name is required');
  const out = db.run('INSERT INTO campaigns (name, type, description, banner, starts_at, ends_at, target_gender, country_id, reward, budget, usage_limit, is_active, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [name, clampStr(b.type, 40) || 'welcome_bonus', clampStr(b.description, 500) || null, clampStr(b.banner, 500) || null,
      b.startsAt ? new Date(b.startsAt).toISOString() : null, b.endsAt ? new Date(b.endsAt).toISOString() : null,
      ['male', 'female'].includes(b.targetGender) ? b.targetGender : null, toInt(b.countryId, 0) || null, JSON.stringify(b.reward || {}),
      Math.max(0, Number(b.budget || 0)), Math.max(0, toInt(b.usageLimit, 0)), b.isActive === false ? 0 : 1, now()]);
  audit(req, 'campaign_create', 'campaign', out.lastId, { name });
  res.json({ ok: true, id: out.lastId });
});
r.put('/admin/campaigns/:id', ...requireAdminPerm('referral'), (req, res) => {
  const c = db.get('SELECT * FROM campaigns WHERE id=?', [req.params.id]);
  if (!c) fail(404, 'Campaign not found');
  const b = req.body || {};
  db.run('UPDATE campaigns SET name=?, type=?, description=?, banner=?, starts_at=?, ends_at=?, target_gender=?, country_id=?, reward=?, budget=?, usage_limit=?, is_active=? WHERE id=?', [
    clampStr(b.name, 80) || c.name, clampStr(b.type, 40) || c.type, b.description !== undefined ? clampStr(b.description, 500) : c.description,
    b.banner !== undefined ? clampStr(b.banner, 500) : c.banner, b.startsAt !== undefined ? (b.startsAt ? new Date(b.startsAt).toISOString() : null) : c.starts_at,
    b.endsAt !== undefined ? (b.endsAt ? new Date(b.endsAt).toISOString() : null) : c.ends_at, ['male', 'female'].includes(b.targetGender) ? b.targetGender : (b.targetGender === null ? null : c.target_gender),
    b.countryId !== undefined ? (toInt(b.countryId, 0) || null) : c.country_id, JSON.stringify(b.reward !== undefined ? b.reward : json(c.reward, {})),
    b.budget !== undefined ? Math.max(0, Number(b.budget)) : c.budget, b.usageLimit !== undefined ? Math.max(0, toInt(b.usageLimit, 0)) : c.usage_limit,
    b.isActive === undefined ? c.is_active : (b.isActive ? 1 : 0), c.id
  ]);
  audit(req, 'campaign_update', 'campaign', c.id, b);
  res.json({ ok: true });
});
r.delete('/admin/campaigns/:id', ...requireAdminPerm('referral'), (req, res) => {
  db.run('DELETE FROM campaigns WHERE id=?', [req.params.id]);
  audit(req, 'campaign_delete', 'campaign', req.params.id);
  res.json({ ok: true });
});

// ============================================================
// 15. International locations
// ============================================================
r.get('/admin/countries', ...G, (req, res) => {
  res.json({ countries: db.all(`SELECT c.*, (SELECT COUNT(*) FROM locations l WHERE l.country_id=c.id) AS locations, (SELECT COUNT(*) FROM users u WHERE u.country_id=c.id) AS users FROM countries c ORDER BY c.name`).map(c => ({ ...c, level_labels: json(c.level_labels, []), languages: json(c.languages, []) })) });
});
r.post('/admin/countries', ...requireAdminPerm('locations'), (req, res) => {
  const b = req.body || {};
  const code = clampStr(b.code, 2).toUpperCase(); const name = clampStr(b.name, 80);
  if (code.length !== 2 || !name) fail(400, 'A 2-letter country code and name are required');
  if (db.get('SELECT 1 AS x FROM countries WHERE code=?', [code])) fail(409, 'Country code already exists');
  const labels = Array.isArray(b.levelLabels) && b.levelLabels.length ? b.levelLabels.map(x => clampStr(x, 30)) : ['State', 'District', 'City'];
  const out = db.run('INSERT INTO countries (code, name, dial_code, level_labels, languages, is_active, created_at) VALUES (?,?,?,?,?,?,?)',
    [code, name, clampStr(b.dialCode, 8) || null, JSON.stringify(labels), JSON.stringify(b.languages || ['en']), b.isActive === false ? 0 : 1, now()]);
  audit(req, 'country_create', 'country', out.lastId, { code, name });
  res.json({ ok: true, id: out.lastId });
});
r.put('/admin/countries/:id', ...requireAdminPerm('locations'), (req, res) => {
  const c = db.get('SELECT * FROM countries WHERE id=?', [req.params.id]);
  if (!c) fail(404, 'Country not found');
  const b = req.body || {};
  const labels = b.levelLabels !== undefined ? (Array.isArray(b.levelLabels) ? b.levelLabels.map(x => clampStr(x, 30)) : json(c.level_labels, [])) : json(c.level_labels, []);
  db.run('UPDATE countries SET name=?, dial_code=?, level_labels=?, languages=?, is_active=? WHERE id=?', [
    clampStr(b.name, 80) || c.name, b.dialCode !== undefined ? (clampStr(b.dialCode, 8) || null) : c.dial_code, JSON.stringify(labels),
    JSON.stringify(b.languages !== undefined ? b.languages : json(c.languages, [])), b.isActive === undefined ? c.is_active : (b.isActive ? 1 : 0), c.id
  ]);
  audit(req, 'country_update', 'country', c.id, b);
  res.json({ ok: true });
});
r.delete('/admin/countries/:id', ...requireAdminPerm('locations'), (req, res) => {
  if (counts('locations', 'WHERE country_id=?', [req.params.id])) fail(409, 'Delete this country\'s locations first');
  if (counts('users', 'WHERE country_id=?', [req.params.id])) fail(409, 'Users are registered in this country; deactivate it instead');
  db.run('DELETE FROM countries WHERE id=?', [req.params.id]);
  audit(req, 'country_delete', 'country', req.params.id);
  res.json({ ok: true });
});

r.get('/admin/locations', ...requireAdminPerm('locations'), (req, res) => {
  const countryId = toInt(req.query.countryId, 0) || null;
  const parentId = req.query.parentId === 'null' ? null : (toInt(req.query.parentId, 0) || null);
  const q = clampStr(req.query.q, 60);
  const where = []; const params = [];
  if (countryId) { where.push('l.country_id=?'); params.push(countryId); }
  if (req.query.parentId !== undefined) { if (parentId === null) where.push('l.parent_id IS NULL'); else { where.push('l.parent_id=?'); params.push(parentId); } }
  if (q) { where.push('l.name LIKE ?'); params.push(`%${q}%`); }
  res.json({
    locations: db.all(`SELECT l.*, p.name AS parent_name, c.name AS country_name, c.level_labels FROM locations l LEFT JOIN locations p ON p.id=l.parent_id LEFT JOIN countries c ON c.id=l.country_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY l.country_id, l.level, l.name LIMIT 500`, params),
    total: counts('locations l', where.length ? 'WHERE ' + where.join(' AND ') : '', params)
  });
});
r.post('/admin/locations', ...requireAdminPerm('locations'), (req, res) => {
  const b = req.body || {};
  const countryId = toInt(b.countryId, 0); const level = toInt(b.level, 0); const name = clampStr(b.name, 100);
  const parentId = toInt(b.parentId, 0) || null;
  if (!countryId || !db.get('SELECT 1 AS x FROM countries WHERE id=?', [countryId])) fail(400, 'Select a valid country');
  if (!name) fail(400, 'Location name is required');
  if (parentId) {
    const parent = db.get('SELECT * FROM locations WHERE id=? AND country_id=?', [parentId, countryId]);
    if (!parent) fail(400, 'Parent location not found in this country');
  }
  if (db.get('SELECT 1 AS x FROM locations WHERE country_id=? AND parent_id IS ? AND level=? AND name=? COLLATE NOCASE', [countryId, parentId, level, name])) fail(409, 'Duplicate location');
  const out = db.run('INSERT INTO locations (country_id, parent_id, level, name, postal_code, is_active, created_at) VALUES (?,?,?,?,?,?,?)', [countryId, parentId, level, name, clampStr(b.postalCode, 20) || null, b.isActive === false ? 0 : 1, now()]);
  audit(req, 'location_create', 'location', out.lastId, { name, countryId, level });
  res.json({ ok: true, id: out.lastId });
});
r.put('/admin/locations/:id', ...requireAdminPerm('locations'), (req, res) => {
  const l = db.get('SELECT * FROM locations WHERE id=?', [req.params.id]);
  if (!l) fail(404, 'Location not found');
  const b = req.body || {};
  const name = clampStr(b.name, 100) || l.name;
  const parentId = b.parentId !== undefined ? (toInt(b.parentId, 0) || null) : l.parent_id;
  if (parentId === l.id) fail(400, 'A location cannot be its own parent');
  if (parentId) {
    const parent = db.get('SELECT * FROM locations WHERE id=? AND country_id=?', [parentId, l.country_id]);
    if (!parent) fail(400, 'Parent location not found in this country');
  }
  if (db.get('SELECT 1 AS x FROM locations WHERE country_id=? AND parent_id IS ? AND level=? AND name=? COLLATE NOCASE AND id!=?', [l.country_id, parentId, l.level, name, l.id])) fail(409, 'Duplicate location');
  db.run('UPDATE locations SET name=?, parent_id=?, postal_code=?, is_active=? WHERE id=?', [name, parentId, b.postalCode !== undefined ? (clampStr(b.postalCode, 20) || null) : l.postal_code, b.isActive === undefined ? l.is_active : (b.isActive ? 1 : 0), l.id]);
  audit(req, 'location_update', 'location', l.id, { name, parentId });
  res.json({ ok: true });
});
r.delete('/admin/locations/:id', ...requireAdminPerm('locations'), (req, res) => {
  if (counts('locations', 'WHERE parent_id=?', [req.params.id])) fail(409, 'Delete child locations first');
  db.run('DELETE FROM locations WHERE id=?', [req.params.id]);
  audit(req, 'location_delete', 'location', req.params.id);
  res.json({ ok: true });
});
r.get('/admin/locations/export', ...requireAdminPerm('locations'), (req, res) => {
  const rows = db.all(`SELECT c.code AS country_code, l.id, l.parent_id, l.level, l.name, l.postal_code, l.is_active FROM locations l JOIN countries c ON c.id=l.country_id ORDER BY l.country_id, l.level, l.id`);
  const header = 'country_code,id,parent_id,level,name,postal_code,is_active';
  const csv = [header, ...rows.map(x => [x.country_code, x.id, x.parent_id ?? '', x.level, `"${String(x.name).replace(/"/g, '""')}"`, x.postal_code ?? '', x.is_active].join(','))].join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="skp-locations.csv"');
  res.send(csv);
});
// CSV/JSON bulk import: columns country_code,parent_id,level,name,postal_code
r.post('/admin/locations/import', ...requireAdminPerm('locations'), (req, res) => {
  const b = req.body || {};
  let rows = [];
  if (Array.isArray(b.rows)) rows = b.rows;
  else if (typeof b.csv === 'string') rows = parseCsv(b.csv).map(x => typeof x === 'object' ? x : {});
  if (!rows.length) fail(400, 'Provide CSV text or a rows array');
  let inserted = 0; let skipped = 0; const errors = [];
  db.tx(() => {
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] || {};
      const get = (k) => row[k] !== undefined ? row[k] : row[Object.keys(row).find(x => x.toLowerCase().replace(/\s+/g, '_') === k)];
      const countryCode = clampStr(get('country_code'), 2).toUpperCase();
      const country = countryCode && db.get('SELECT * FROM countries WHERE code=?', [countryCode]);
      if (!country) { skipped++; errors.push(`Row ${i + 1}: unknown country_code "${countryCode}"`); continue; }
      const level = toInt(get('level'), NaN);
      const name = clampStr(get('name'), 100);
      if (!Number.isFinite(level) || level < 0 || level > 4 || !name) { skipped++; errors.push(`Row ${i + 1}: invalid level/name`); continue; }
      let parentId = toInt(get('parent_id'), 0) || null;
      if (parentId) {
        const parent = db.get('SELECT * FROM locations WHERE id=? AND country_id=?', [parentId, country.id]);
        if (!parent) { skipped++; errors.push(`Row ${i + 1}: parent_id ${parentId} not found`); continue; }
      }
      if (db.get('SELECT 1 AS x FROM locations WHERE country_id=? AND parent_id IS ? AND level=? AND name=? COLLATE NOCASE', [country.id, parentId, level, name])) { skipped++; continue; }
      db.run('INSERT INTO locations (country_id, parent_id, level, name, postal_code, is_active, created_at) VALUES (?,?,?,?,?,?,?)', [country.id, parentId, level, name, clampStr(get('postal_code'), 20) || null, toInt(get('is_active'), 1) ? 1 : 0, now()]);
      inserted++;
    }
  });
  audit(req, 'location_import', 'location', null, { inserted, skipped, errors: errors.slice(0, 20) });
  res.json({ ok: true, inserted, skipped, errors: errors.slice(0, 50) });
});

// ============================================================
// 16. Settings (admin-editable everything) + version history
// ============================================================
r.get('/admin/settings', ...G, (req, res) => {
  res.json({ settings: settings.getAll(), defaults: settings.DEFAULTS, features: settings.get('features') });
});
r.put('/admin/settings/:key', ...requireAdminPerm('settings'), (req, res) => {
  const key = String(req.params.key);
  if (!settings.DEFAULTS[key]) fail(404, 'Unknown settings section');
  const value = req.body && req.body.value !== undefined ? req.body.value : req.body;
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(400, 'Settings must be an object');
  const saved = settings.set(key, value, req.user.id);
  audit(req, 'settings_update', 'settings', key, value);
  res.json({ ok: true, key, value: saved });
});
r.get('/admin/settings/:key/history', ...requireAdminPerm('settings'), (req, res) => {
  res.json({ history: db.all('SELECT id, key, version, created_by, created_at FROM setting_versions WHERE key=? ORDER BY version DESC LIMIT 30', [req.params.key]) });
});
r.post('/admin/settings/:key/restore/:version', ...requireAdminPerm('settings'), (req, res) => {
  const out = settings.restoreVersion(String(req.params.key), toInt(req.params.version, 0), req.user.id);
  if (!out) fail(404, 'Version not found');
  audit(req, 'settings_restore', 'settings', req.params.key, { version: req.params.version });
  res.json({ ok: true, value: out });
});

// ============================================================
// 17. App texts (admin-editable UI content & policy pages)
// ============================================================
r.get('/admin/texts', ...G, (req, res) => res.json({ texts: db.all('SELECT * FROM app_texts ORDER BY key') }));
r.put('/admin/texts/:key', ...requireAdminPerm('settings'), (req, res) => {
  const key = String(req.params.key).slice(0, 120);
  const value = clampStr((req.body || {}).value, 5000) || '';
  db.run('INSERT INTO app_texts (key, value, updated_at, updated_by) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at, updated_by=excluded.updated_by', [key, value, now(), req.user.id]);
  audit(req, 'text_update', 'app_text', key, {});
  res.json({ ok: true });
});

// ============================================================
// 18. Notification templates & broadcast
// ============================================================
r.get('/admin/notifications', ...requireAdminPerm('broadcast'), (req, res) => {
  res.json({ templates: settings.get('notificationTemplates') || {}, recent: db.all(`SELECT n.*, u.username FROM notifications n LEFT JOIN users u ON u.id=n.user_id ORDER BY n.created_at DESC LIMIT 50`) });
});
r.post('/admin/notifications/broadcast', ...requireAdminPerm('broadcast'), (req, res) => {
  const b = req.body || {};
  const title = clampStr(b.title, 80); const body = clampStr(b.body, 500);
  if (!title || !body) fail(400, 'Title and message are required');
  const audience = ['all', 'male', 'female', 'country', 'users'].includes(b.audience) ? b.audience : 'all';
  const where = ["status='active'"]; const params = [];
  if (audience === 'male' || audience === 'female') { where.push('gender=?'); params.push(audience); }
  if (audience === 'country') { const cid = toInt(b.countryId, 0); if (!cid) fail(400, 'Select a country'); where.push('country_id=?'); params.push(cid); }
  if (audience === 'users') {
    const ids = Array.isArray(b.userIds) ? b.userIds.filter(x => typeof x === 'string') : [];
    if (!ids.length) fail(400, 'Provide at least one user');
    where.push(`id IN (${ids.map(() => '?').join(',')})`); params.push(...ids);
  }
  const targets = db.all(`SELECT id FROM users WHERE ${where.join(' AND ')}`, params);
  let sent = 0;
  for (const t of targets) { notify.notify(t.id, 'Announcement', title, body, { broadcast: true }); sent++; }
  audit(req, 'broadcast', 'notification', null, { audience, sent, title });
  res.json({ ok: true, sent });
});

// ============================================================
// 19. Integrations (API & services) + status
// ============================================================
const INTEGRATION_DEFS = [
  { service_key: 'supabase', provider: 'supabase', display_name: 'Supabase (Database mirror + storage)', category: 'database', env: ['SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'SUPABASE_DB_BUCKET'] },
  { service_key: 'cloudinary', provider: 'cloudinary', display_name: 'Cloudinary (media CDN)', category: 'storage', env: ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'] },
  { service_key: 'livekit', provider: 'livekit', display_name: 'LiveKit (calls + live SFU)', category: 'rtc', env: ['LIVEKIT_URL', 'LIVEKIT_API_KEY', 'LIVEKIT_API_SECRET'] },
  { service_key: 'turn', provider: 'metered/coturn', display_name: 'STUN/TURN relay', category: 'rtc', env: ['TURN_URL', 'TURN_USERNAME', 'TURN_CREDENTIAL'] },
  { service_key: 'stripe', provider: 'stripe', display_name: 'Stripe (card payments)', category: 'payment', env: ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'] },
  { service_key: 'sslcommerz', provider: 'sslcommerz', display_name: 'SSLCOMMERZ (cards/mobile/bank, BD)', category: 'payment', env: ['SSLCZ_STORE_ID', 'SSLCZ_STORE_PASSWD'] },
  { service_key: 'bkash', provider: 'bkash', display_name: 'bKash PGW (mobile payment)', category: 'payment', env: ['BKASH_APP_KEY', 'BKASH_APP_SECRET', 'BKASH_USERNAME', 'BKASH_PASSWORD'] },
  { service_key: 'fcm', provider: 'firebase', display_name: 'Firebase Cloud Messaging (push)', category: 'notification', env: ['FCM_SERVICE_ACCOUNT_JSON'] },
  { service_key: 'ocr', provider: 'vision', display_name: 'Media OCR + image moderation provider', category: 'moderation', env: ['VISION_API_URL', 'VISION_API_KEY'] },
  { service_key: 'smtp', provider: 'smtp', display_name: 'Email (password reset / verification)', category: 'email', env: ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM'] }
];
function integrationStatus() {
  if (!db.get('SELECT COUNT(*) AS c FROM integrations').c) {
    for (const d of INTEGRATION_DEFS) {
      db.run('INSERT INTO integrations (service_key, provider, display_name, category, fields, status, environment, updated_at) VALUES (?,?,?,?,?,?,?,?)',
        [d.service_key, d.provider, d.display_name, d.category, JSON.stringify(d.env.map(k => ({ envKey: k, configured: Boolean(process.env[k]) }))), d.env.every(k => Boolean(process.env[k])) ? 'configured' : 'not_configured', process.env[k_(d)] === 'production' ? 'production' : 'test', now()]);
    }
  }
  function k_(d) { return ''; }
  return db.all('SELECT * FROM integrations ORDER BY category, display_name').map(i => ({ ...i, fields: json(i.fields, []), requiredEnv: (INTEGRATION_DEFS.find(d => d.service_key === i.service_key) || {}).env || [] }));
}
r.get('/admin/integrations', ...G, (req, res) => res.json({ integrations: integrationStatus() }));
r.put('/admin/integrations/:key', ...requireAdminPerm('integrations'), (req, res) => {
  const i = db.get('SELECT * FROM integrations WHERE service_key=?', [req.params.key]);
  if (!i) fail(404, 'Integration not found');
  const b = req.body || {};
  db.run('UPDATE integrations SET environment=?, display_name=?, updated_at=? WHERE id=?', [['test', 'production'].includes(b.environment) ? b.environment : i.environment, clampStr(b.displayName, 80) || i.display_name, now(), i.id]);
  audit(req, 'integration_update', 'integration', i.service_key, { environment: b.environment });
  res.json({ ok: true, integration: integrationStatus().find(x => x.service_key === i.service_key) });
});
r.post('/admin/integrations/:key/test', ...requireAdminPerm('integrations'), (req, res) => {
  const i = db.get('SELECT * FROM integrations WHERE service_key=?', [req.params.key]);
  if (!i) fail(404, 'Integration not found');
  const def = INTEGRATION_DEFS.find(d => d.service_key === i.service_key) || { env: [] };
  const missing = def.env.filter(k => !process.env[k]);
  const status = missing.length ? 'not_configured' : 'configured_unverified';
  db.run('UPDATE integrations SET status=?, environment=? WHERE id=?', [status, status === 'not_configured' ? 'test' : i.environment, i.id]);
  audit(req, 'integration_test', 'integration', i.service_key, { status, missing });
  res.json({ ok: missing.length === 0, status, missingEnv: missing, message: missing.length ? `Missing environment variables: ${missing.join(', ')}` : 'All required environment variables are present. Live connectivity is verified by the provider call path when the provider is used.' });
});

// ============================================================
// 20. Audit log, support tickets, push tokens
// ============================================================
r.get('/admin/audit', ...requireAdminPerm('audit'), (req, res) => {
  const limit = Math.min(200, Math.max(1, toInt(req.query.limit, 100)));
  res.json({ logs: db.all('SELECT * FROM audit_logs ORDER BY created_at DESC, id DESC LIMIT ?', [limit]).map(l => ({ ...l, meta: json(l.meta, {}) })) });
});
r.get('/admin/support', ...requireAdminPerm('users'), (req, res) => {
  res.json({ tickets: db.all(`SELECT t.*, u.username FROM support_tickets t LEFT JOIN users u ON u.id=t.user_id ORDER BY t.created_at DESC LIMIT 100`) });
});
r.post('/admin/support/:id/reply', ...requireAdminPerm('users'), (req, res) => {
  const t = db.get('SELECT * FROM support_tickets WHERE id=?', [req.params.id]);
  if (!t) fail(404, 'Ticket not found');
  const reply = clampStr((req.body || {}).reply, 2000);
  if (!reply) fail(400, 'Write a reply');
  db.run("UPDATE support_tickets SET status='answered', admin_reply=?, answered_at=?, answered_by=? WHERE id=?", [reply, now(), req.user.id, t.id]);
  notify.notify(t.user_id, 'Support', 'Support replied to your ticket', reply.slice(0, 300), { ticketId: t.id });
  audit(req, 'support_reply', 'support_ticket', t.id, {});
  res.json({ ok: true });
});

module.exports = r;
