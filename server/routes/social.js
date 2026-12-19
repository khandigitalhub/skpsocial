'use strict';
// Social layer: posts, reels, likes, comments, virtual gifts, search, reports, blocks, notifications.
const express = require('express');
const db = require('../db');
const auth = require('../auth');
const ledger = require('../ledger');
const settings = require('../settings');
const notify = require('../notify');
const mod = require('../moderation');
const { uuid, now, clampStr, toInt, json, fail, round2 } = require('../util');

const r = express.Router();

function blockedBetween(a, b) {
  return Boolean(db.get('SELECT 1 AS x FROM blocks WHERE (blocker_id=? AND blocked_id=?) OR (blocker_id=? AND blocked_id=?)', [a, b, b, a]));
}
function isBlockedBy(targetId, viewerId) {
  if (!targetId || !viewerId) return false;
  return Boolean(db.get('SELECT 1 AS x FROM blocks WHERE blocker_id=? AND blocked_id=?', [targetId, viewerId]));
}
function decoratePost(p, viewerId) {
  const u = db.get('SELECT * FROM users WHERE id=?', [p.user_id]);
  const author = auth.publicUser(u);
  if (author) { author.canMessage = auth.can(u, 'canMessage'); }
  return {
    ...p,
    author,
    liked: viewerId ? Boolean(db.get('SELECT 1 AS x FROM post_likes WHERE post_id=? AND user_id=?', [p.id, viewerId])) : false,
    canGift: Boolean(u && u.gender === 'female' && auth.can(u, 'canEarn'))
  };
}
function decorateReel(rl, viewerId) {
  const u = db.get('SELECT * FROM users WHERE id=?', [rl.user_id]);
  return {
    ...rl,
    author: auth.publicUser(u),
    liked: viewerId ? Boolean(db.get('SELECT 1 AS x FROM reel_likes WHERE reel_id=? AND user_id=?', [rl.id, viewerId])) : false,
    canGift: Boolean(u && u.gender === 'female' && auth.can(u, 'canEarn')),
    orderEnabled: Boolean(rl.order_enabled)
  };
}

// ---------- Bootstrap: public app configuration (admin-editable everything) ----------
r.get('/bootstrap', (req, res) => {
  const all = settings.getAll();
  const texts = {};
  for (const t of db.all('SELECT key, value FROM app_texts')) if (!t.key.startsWith('pwreset:')) texts[t.key] = t.value;
  res.json({
    app: all.app, features: all.features, nav: all.nav, genderPermissions: all.genderPermissions,
    pricing: { coinUsdRate: all.pricing.coinUsdRate, messageCoinCharge: all.pricing.messageCoinCharge, audioCallCoinsPerSecond: all.pricing.audioCallCoinsPerSecond, videoCallCoinsPerSecond: all.pricing.videoCallCoinsPerSecond, minMessageBalance: all.pricing.minMessageBalance },
    commission: all.commission, membership: all.membership, shopping: all.shopping, kyc: all.kyc, withdraw: all.withdraw, referral: all.referral,
    moderation: { blockExternalContacts: all.moderation.blockExternalContacts, blockLinks: all.moderation.blockLinks, blockChatAttachments: all.moderation.blockChatAttachments },
    uploads: all.uploads, live: all.live, calls: all.calls, games: all.games, registration: all.registration,
    texts, maintenance: Boolean(all.app.maintenanceMode), realtime: { turn: publicTurnConfig(), livekit: Boolean(integrationLive()) }
  });
});
function publicTurnConfig() {
  const row = db.get("SELECT * FROM integrations WHERE service_key='turn' AND status='connected'");
  const out = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
  if (row) {
    const f = json(row.fields, {});
    const env = process.env;
    const url = env.TURN_URL || f.TURN_URL, user = env.TURN_USERNAME || f.TURN_USERNAME, cred = env.TURN_CREDENTIAL || f.TURN_CREDENTIAL;
    if (url && user && cred) out.iceServers.push({ urls: url, username: user, credential: cred });
    if (env.STUN_URL) out.iceServers.push({ urls: env.STUN_URL });
  } else if (process.env.TURN_URL && process.env.TURN_USERNAME && process.env.TURN_CREDENTIAL) {
    out.iceServers.push({ urls: process.env.TURN_URL, username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL });
  }
  return out;
}
function integrationLive() {
  return Boolean(db.get("SELECT 1 AS x FROM integrations WHERE service_key='livekit' AND status='connected'"));
}

// ---------- Posts ----------
r.get('/posts', auth.requireAuth, (req, res) => {
  const limit = Math.min(toInt(req.query.limit, 30), 60);
  const viewer = req.user;
  const blockedIds = db.all('SELECT blocked_id FROM blocks WHERE blocker_id=?', [viewer.id]).map(x => x.blocked_id);
  // Male feed = only approved content from approved female creators (and never blocked users).
  const rows = db.all(`SELECT p.* FROM posts p JOIN users u ON u.id=p.user_id
     WHERE p.status='approved' AND p.visibility='public' AND u.gender='female' AND u.status='active' AND (u.verified_creator=1 OR u.role='admin')
     ${blockedIds.length ? `AND p.user_id NOT IN (${blockedIds.map(() => '?').join(',')})` : ''}
     ORDER BY p.created_at DESC LIMIT ?`, [...blockedIds, limit]);
  res.json({ posts: rows.map(p => decoratePost(p, viewer.id)) });
});

r.get('/posts/mine', auth.requireAuth, (req, res) => {
  const rows = db.all('SELECT * FROM posts WHERE user_id=? ORDER BY created_at DESC LIMIT 100', [req.user.id]);
  res.json({ posts: rows.map(p => decoratePost(p, req.user.id)) });
});

r.post('/posts', auth.requireAuth, auth.requireCapability('canPost'), (req, res) => {
  const b = req.body || {};
  const text = clampStr(b.text, 2000);
  const imageUrl = clampStr(b.imageUrl || '', 400);
  if (!text && !imageUrl) fail(400, 'Write something or attach a photo');
  if (imageUrl && !/^(\/uploads\/|https:\/\/)/.test(imageUrl)) fail(400, 'Invalid image URL');
  const m = mod.scanText(text, { context: 'post', userId: req.user.id });
  if (m.blocked) fail(400, m.reason, 'moderation_blocked');
  const visibility = ['public', 'followers', 'private'].includes(b.visibility) ? b.visibility : 'public';
  const status = m.action === 'warn' || settings.get('moderation').requireReview ? 'pending' : 'approved';
  const id = uuid();
  db.run('INSERT INTO posts (id, user_id, text, image_url, visibility, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
    [id, req.user.id, text, imageUrl || null, visibility, status, now(), now()]);
  res.json({ post: decoratePost(db.get('SELECT * FROM posts WHERE id=?', [id]), req.user.id), needsReview: status !== 'approved' });
});

r.put('/posts/:id', auth.requireAuth, (req, res) => {
  const p = db.get('SELECT * FROM posts WHERE id=? AND user_id=?', [req.params.id, req.user.id]);
  if (!p) fail(404, 'Post not found');
  const b = req.body || {};
  const text = clampStr(b.text ?? p.text, 2000);
  const m = mod.scanText(text, { context: 'post', userId: req.user.id, contextId: p.id });
  if (m.blocked) fail(400, m.reason, 'moderation_blocked');
  const visibility = ['public', 'followers', 'private'].includes(b.visibility) ? b.visibility : p.visibility;
  db.run('UPDATE posts SET text=?, visibility=?, updated_at=? WHERE id=?', [text, visibility, now(), p.id]);
  res.json({ post: decoratePost(db.get('SELECT * FROM posts WHERE id=?', [p.id]), req.user.id) });
});
r.delete('/posts/:id', auth.requireAuth, (req, res) => {
  const p = db.get('SELECT * FROM posts WHERE id=? AND user_id=?', [req.params.id, req.user.id]);
  if (!p) fail(404, 'Post not found');
  db.run('DELETE FROM posts WHERE id=?', [p.id]);
  db.run('DELETE FROM post_comments WHERE post_id=?', [p.id]);
  db.run('DELETE FROM post_likes WHERE post_id=?', [p.id]);
  res.json({ ok: true });
});

r.post('/posts/:id/like', auth.requireAuth, (req, res) => {
  const p = db.get('SELECT * FROM posts WHERE id=?', [req.params.id]);
  if (!p) fail(404, 'Post not found');
  if (isBlockedBy(p.user_id, req.user.id)) fail(403, 'This content is unavailable');
  const ex = db.get('SELECT 1 AS x FROM post_likes WHERE post_id=? AND user_id=?', [p.id, req.user.id]);
  if (ex) {
    db.run('DELETE FROM post_likes WHERE post_id=? AND user_id=?', [p.id, req.user.id]);
    db.run('UPDATE posts SET like_count=MAX(0, like_count-1) WHERE id=?', [p.id]);
    return res.json({ liked: false });
  }
  db.run('INSERT INTO post_likes (post_id, user_id, created_at) VALUES (?,?,?)', [p.id, req.user.id, now()]);
  db.run('UPDATE posts SET like_count=like_count+1 WHERE id=?', [p.id]);
  if (p.user_id !== req.user.id) notify.notify(p.user_id, 'Like', 'New like', `${req.user.full_name} liked your post`, { postId: p.id });
  res.json({ liked: true });
});

r.get('/posts/:id/comments', auth.requireAuth, (req, res) => {
  const p = db.get('SELECT * FROM posts WHERE id=?', [req.params.id]);
  if (!p) fail(404, 'Post not found');
  const rows = db.all("SELECT * FROM post_comments WHERE post_id=? AND status='approved' ORDER BY created_at ASC LIMIT 200", [p.id]);
  res.json({ comments: rows.map(c => ({ ...c, author: auth.publicUser(db.get('SELECT * FROM users WHERE id=?', [c.user_id])) })) });
});

r.post('/posts/:id/comments', auth.requireAuth, (req, res) => {
  const p = db.get('SELECT * FROM posts WHERE id=?', [req.params.id]);
  if (!p) fail(404, 'Post not found');
  if (isBlockedBy(p.user_id, req.user.id)) fail(403, 'You cannot comment on this post');
  const text = clampStr((req.body || {}).text, 600);
  if (!text) fail(400, 'Comment cannot be empty');
  const parentId = (req.body || {}).parentId || null;
  if (parentId && !db.get('SELECT 1 AS x FROM post_comments WHERE id=? AND post_id=?', [parentId, p.id])) fail(400, 'Invalid reply target');
  const m = mod.scanText(text, { context: 'comment', userId: req.user.id, contextId: p.id });
  if (m.blocked) fail(400, m.reason, 'moderation_blocked');
  const status = m.action ? 'pending' : 'approved';
  const id = uuid();
  db.run('INSERT INTO post_comments (id, post_id, user_id, parent_id, text, status, created_at) VALUES (?,?,?,?,?,?,?)',
    [id, p.id, req.user.id, parentId, text, status, now()]);
  if (status === 'approved') {
    db.run('UPDATE posts SET comment_count=comment_count+1 WHERE id=?', [p.id]);
    if (p.user_id !== req.user.id) notify.notify(p.user_id, 'Comment', 'New comment', `${req.user.full_name} commented on your post`, { postId: p.id });
  }
  res.json({ comment: { ...db.get('SELECT * FROM post_comments WHERE id=?', [id]), author: auth.publicUser(req.user) }, pending: status !== 'approved', warning: m.reason || null });
});

r.delete('/comments/:id', auth.requireAuth, (req, res) => {
  const c = db.get('SELECT * FROM post_comments WHERE id=?', [req.params.id]);
  if (!c) fail(404, 'Comment not found');
  const p = db.get('SELECT * FROM posts WHERE id=?', [c.post_id]);
  if (c.user_id !== req.user.id && (!p || p.user_id !== req.user.id) && req.user.role !== 'admin') fail(403, 'Not allowed');
  db.run("UPDATE post_comments SET status='deleted' WHERE id=?", [c.id]);
  if (c.status === 'approved') db.run('UPDATE posts SET comment_count=MAX(0, comment_count-1) WHERE id=?', [c.post_id]);
  res.json({ ok: true });
});

// ---------- Reels ----------
r.get('/reels', auth.requireAuth, (req, res) => {
  const viewer = req.user;
  const blockedIds = db.all('SELECT blocker_id FROM blocks WHERE blocked_id=?', [viewer.id]).map(x => x.blocked_id);
  const rows = db.all(`SELECT rl.* FROM reels rl JOIN users u ON u.id=rl.user_id
    WHERE rl.status='approved' AND rl.visibility='public' AND u.gender='female' AND u.status='active'
    ${blockedIds.length ? `AND rl.user_id NOT IN (${blockedIds.map(() => '?').join(',')})` : ''}
    ORDER BY rl.created_at DESC LIMIT 50`, blockedIds);
  res.json({ reels: rows.map(x => decorateReel(x, viewer.id)) });
});
r.get('/reels/mine', auth.requireAuth, (req, res) => {
  res.json({ reels: db.all('SELECT * FROM reels WHERE user_id=? ORDER BY created_at DESC LIMIT 100', [req.user.id]).map(x => decorateReel(x, req.user.id)) });
});
r.post('/reels', auth.requireAuth, auth.requireCapability('canReel'), (req, res) => {
  const b = req.body || {};
  const caption = clampStr(b.caption, 300);
  const videoUrl = clampStr(b.videoUrl || '', 400);
  if (!videoUrl) fail(400, 'A reel video is required');
  if (!/^(\/uploads\/|https:\/\/)/.test(videoUrl)) fail(400, 'Invalid video URL');
  const m = mod.scanText(caption, { context: 'reel', userId: req.user.id });
  if (m.blocked) fail(400, m.reason, 'moderation_blocked');
  const id = uuid();
  const orderEnabled = b.orderEnabled ? 1 : 0;
  const price = orderEnabled ? Math.max(0, round2(Number(b.price) || 0)) : 0;
  const serviceType = b.serviceType === 'product' ? 'product' : 'service';
  const status = m.action ? 'pending' : 'approved';
  db.run(`INSERT INTO reels (id, user_id, caption, video_url, thumbnail_url, emoji, category, price, order_enabled, service_type, visibility, status, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [id, req.user.id, caption, videoUrl, clampStr(b.thumbnailUrl || '', 400) || null, clampStr(b.emoji || '🎬', 8), clampStr(b.category || 'Creator', 40), price, orderEnabled, serviceType, 'public', status, now()]);
  res.json({ reel: decorateReel(db.get('SELECT * FROM reels WHERE id=?', [id]), req.user.id) });
});
r.put('/reels/:id', auth.requireAuth, (req, res) => {
  const rl = db.get('SELECT * FROM reels WHERE id=? AND user_id=?', [req.params.id, req.user.id]);
  if (!rl) fail(404, 'Reel not found');
  const b = req.body || {};
  const caption = clampStr(b.caption ?? rl.caption, 300);
  const m = mod.scanText(caption, { context: 'reel', userId: req.user.id, contextId: rl.id });
  if (m.blocked) fail(400, m.reason, 'moderation_blocked');
  db.run('UPDATE reels SET caption=?, category=?, price=?, order_enabled=?, service_type=?, visibility=?, status=? WHERE id=?', [
    caption, clampStr(b.category ?? rl.category, 40), round2(Number(b.price ?? rl.price) || 0), b.orderEnabled !== undefined ? (b.orderEnabled ? 1 : 0) : rl.order_enabled,
    (b.serviceType ?? rl.service_type) === 'product' ? 'product' : 'service', ['public', 'unlisted'].includes(b.visibility) ? b.visibility : rl.visibility,
    m.action ? 'pending' : 'approved', rl.id]);
  res.json({ reel: decorateReel(db.get('SELECT * FROM reels WHERE id=?', [rl.id]), req.user.id) });
});
r.delete('/reels/:id', auth.requireAuth, (req, res) => {
  const rl = db.get('SELECT * FROM reels WHERE id=? AND user_id=?', [req.params.id, req.user.id]);
  if (!rl) fail(404, 'Reel not found');
  db.run('DELETE FROM reels WHERE id=?', [rl.id]);
  res.json({ ok: true });
});
r.post('/reels/:id/like', auth.requireAuth, (req, res) => {
  const rl = db.get('SELECT * FROM reels WHERE id=?', [req.params.id]);
  if (!rl) fail(404, 'Reel not found');
  const ex = db.get('SELECT 1 AS x FROM reel_likes WHERE reel_id=? AND user_id=?', [rl.id, req.user.id]);
  if (ex) { db.run('DELETE FROM reel_likes WHERE reel_id=? AND user_id=?', [rl.id, req.user.id]); db.run('UPDATE reels SET like_count=MAX(0, like_count-1) WHERE id=?', [rl.id]); return res.json({ liked: false }); }
  db.run('INSERT INTO reel_likes (reel_id, user_id, created_at) VALUES (?,?,?)', [rl.id, req.user.id, now()]);
  db.run('UPDATE reels SET like_count=like_count+1 WHERE id=?', [rl.id]);
  if (rl.user_id !== req.user.id) notify.notify(rl.user_id, 'Like', 'New reel like', `${req.user.full_name} liked your reel`, { reelId: rl.id });
  res.json({ liked: true });
});
r.post('/reels/:id/view', auth.requireAuth, (req, res) => {
  const rl = db.get('SELECT * FROM reels WHERE id=?', [req.params.id]);
  if (!rl) fail(404, 'Reel not found');
  const ex = db.get('SELECT 1 AS x FROM reel_views WHERE reel_id=? AND user_id=?', [rl.id, req.user.id]);
  if (!ex) { db.run('INSERT INTO reel_views (reel_id, user_id, created_at) VALUES (?,?,?)', [rl.id, req.user.id, now()]); db.run('UPDATE reels SET views=views+1 WHERE id=?', [rl.id]); }
  res.json({ ok: true, views: rl.views + (ex ? 0 : 1) });
});

// ---------- Virtual gifts ----------
r.get('/gifts', auth.requireAuth, (req, res) => {
  const t = now();
  res.json({ gifts: db.all('SELECT id, name, icon, category, coin_price, kind, event_ends_at FROM gifts WHERE is_active=1 AND (event_ends_at IS NULL OR event_ends_at>=?) ORDER BY sort, id', [t]) });
});

// Send a virtual gift: coins are deducted server-side and the creator's earnings are split from the
// admin-configured commission; each side gets its own ledger record.
r.post('/gifts/send', auth.requireAuth, auth.requireCapability('canGift'), auth.featureGuard('gifts'), (req, res) => {
  const b = req.body || {};
  const gift = db.get('SELECT * FROM gifts WHERE id=? AND is_active=1', [toInt(b.giftId)]);
  if (!gift) fail(400, 'Gift not available');
  const context = ['post', 'reel', 'live', 'profile', 'message'].includes(b.context) ? b.context : 'profile';
  const contextId = clampStr(b.contextId || '', 80) || null;
  let recipientId = b.recipientId;
  if (context === 'post' && contextId) { const p = db.get('SELECT user_id FROM posts WHERE id=?', [contextId]); recipientId = p && p.user_id; }
  if (context === 'reel' && contextId) { const rr = db.get('SELECT user_id FROM reels WHERE id=?', [contextId]); recipientId = rr && rr.user_id; }
  if (context === 'live' && contextId) { const ls = db.get('SELECT creator_id FROM live_streams WHERE id=?', [contextId]); recipientId = ls && ls.creator_id; }
  const recipient = recipientId ? db.get('SELECT * FROM users WHERE id=?', [recipientId]) : null;
  if (!recipient || recipient.id === req.user.id) fail(400, 'Invalid gift recipient');
  if (recipient.gender !== 'female' || !auth.can(recipient, 'canEarn')) fail(403, 'This user cannot receive gifts');
  if (blockedBetween(req.user.id, recipient.id)) fail(403, 'You cannot send gifts to this user');
  const key = `gift:${req.user.id}:${b.idempotencyKey || uuid()}`;
  const coinPrice = gift.coin_price;
  const rate = Number(settings.get('pricing').coinUsdRate || 0.01);
  const grossUsd = round2(coinPrice * rate);
  const commissionPercent = gift.commission_percent !== null && gift.commission_percent !== undefined ? Number(gift.commission_percent) : Number((settings.get('commission') || {}).gift || 30);
  const spend = ledger.spendCoins(req.user.id, coinPrice, {
    type: 'GiftSent', refType: context, refId: contextId || recipient.id, reason: `Virtual gift: ${gift.name}`,
    idempotencyKey: key, gross: grossUsd, meta: { giftId: gift.id, recipientId: recipient.id }
  });
  if (spend.duplicate) return res.json({ duplicate: true, tx: spend.tx, wallet: spend.wallet });
  const earn = ledger.earn(recipient.id, grossUsd, {
    source: 'gift', type: 'GiftReceived', commissionPercent, refType: context, refId: contextId || spend.tx.id,
    reason: `Gift received: ${gift.name} from ${req.user.username}`, idempotencyKey: `earn:${key}`, meta: { giftId: gift.id, senderId: req.user.id }
  });
  db.run('INSERT INTO gift_transactions (id, sender_id, recipient_id, gift_id, gift_name, coin_cost, context, context_id, gross_usd, commission_usd, net_usd, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [uuid(), req.user.id, recipient.id, gift.id, gift.name, coinPrice, context, contextId, grossUsd, earn.commission, earn.net, now()]);
  if (context === 'post' && contextId) db.run('UPDATE posts SET gift_count=gift_count+1 WHERE id=?', [contextId]);
  if (context === 'reel' && contextId) db.run('UPDATE reels SET gift_count=gift_count+1 WHERE id=?', [contextId]);
  if (context === 'live' && contextId) {
    db.run('UPDATE live_streams SET gifts_coins=gifts_coins+?, earnings_usd=earnings_usd+? WHERE id=?', [coinPrice, earn.net, contextId]);
    db.run('INSERT INTO live_gifts (stream_id, sender_id, recipient_id, gift_id, coin_cost, created_at) VALUES (?,?,?,?,?,?)', [contextId, req.user.id, recipient.id, gift.id, coinPrice, now()]);
  }
  notify.notify(recipient.id, 'Gift', 'Gift received', `${req.user.full_name} sent you ${gift.icon} ${gift.name} (${gift.coin_price} coins). You earned $${earn.net.toFixed(2)}.`, { giftId: gift.id, context, contextId });
  res.json({ ok: true, gift: { name: gift.name, icon: gift.icon, coinPrice }, wallet: spend.wallet, earnedNet: earn.net, grossUsd });
});

r.get('/gifts/history', auth.requireAuth, (req, res) => {
  const sent = db.all('SELECT g.*, u.username AS recipient_username FROM gift_transactions g LEFT JOIN users u ON u.id=g.recipient_id WHERE g.sender_id=? ORDER BY g.created_at DESC LIMIT 100', [req.user.id]);
  const received = db.all('SELECT g.*, u.username AS sender_username FROM gift_transactions g LEFT JOIN users u ON u.id=g.sender_id WHERE g.recipient_id=? ORDER BY g.created_at DESC LIMIT 100', [req.user.id]);
  res.json({ sent, received });
});

// ---------- Search & public profiles ----------
r.get('/users/search', auth.requireAuth, (req, res) => {
  const q = clampStr(req.query.q || '', 60);
  const countryId = toInt(req.query.countryId);
  const params = []; let sql = `SELECT * FROM users WHERE status='active' AND id!=? AND gender='female'`;
  params.push(req.user.id);
  if (q) { sql += ' AND (lower(username) LIKE ? OR lower(full_name) LIKE ? OR lower(COALESCE(bio,\'\')) LIKE ?)'; params.push(`%${q.toLowerCase()}%`, `%${q.toLowerCase()}%`, `%${q.toLowerCase()}%`); }
  if (countryId) { sql += ' AND country_id=?'; params.push(countryId); }
  const blocked = db.all('SELECT blocker_id FROM blocks WHERE blocked_id=?', [req.user.id]).map(x => x.blocker_id);
  if (blocked.length) { sql += ` AND id NOT IN (${blocked.map(() => '?').join(',')})`; params.push(...blocked); }
  sql += ' ORDER BY verified_creator DESC, last_seen_at DESC LIMIT 40';
  const users = db.all(sql, params).map(u => ({ ...auth.publicUser(u), ...locationFor(u, req.user) }));
  res.json({ users });
});

function locationFor(u, viewer) {
  const priv = u.privacy_show_location || 'country';
  if (priv === 'exact') return {};
  if (priv === 'district') return { division: undefined, upazila: undefined };
  return { division: undefined, district: undefined, upazila: undefined };
}

r.get('/users/:username', auth.requireAuth, (req, res) => {
  const u = db.get('SELECT * FROM users WHERE lower(username)=lower(?)', [req.params.username]);
  if (!u || u.status !== 'active') fail(404, 'User not found');
  const pub = { ...auth.publicUser(u), ...locationFor(u, req.user), canMessage: auth.can(u, 'canMessage') && !blockedBetween(req.user.id, u.id), blockedByMe: Boolean(db.get('SELECT 1 AS x FROM blocks WHERE blocker_id=? AND blocked_id=?', [req.user.id, u.id])) };
  const posts = u.gender === 'female' ? db.all("SELECT * FROM posts WHERE user_id=? AND status='approved' AND visibility='public' ORDER BY created_at DESC LIMIT 30", [u.id]).map(p => decoratePost(p, req.user.id)) : [];
  const reels = u.gender === 'female' ? db.all("SELECT * FROM reels WHERE user_id=? AND status='approved' AND visibility='public' ORDER BY created_at DESC LIMIT 30", [u.id]).map(x => decorateReel(x, req.user.id)) : [];
  res.json({ user: pub, posts, reels });
});

// ---------- Reports & Blocks ----------
r.post('/reports', auth.requireAuth, (req, res) => {
  const b = req.body || {};
  const targetType = ['user', 'post', 'reel', 'comment', 'live', 'message'].includes(b.targetType) ? b.targetType : 'user';
  const targetId = clampStr(b.targetId || '', 80);
  const reason = clampStr(b.reason || 'other', 40);
  const details = clampStr(b.details || '', 600);
  let targetUserId = b.targetUserId || null;
  if (targetType === 'post') { const p = db.get('SELECT user_id FROM posts WHERE id=?', [targetId]); targetUserId = p && p.user_id; }
  if (targetType === 'reel') { const rr = db.get('SELECT user_id FROM reels WHERE id=?', [targetId]); targetUserId = rr && rr.user_id; }
  if (targetType === 'comment') { const c = db.get('SELECT user_id, post_id FROM post_comments WHERE id=?', [targetId]); targetUserId = c && c.user_id; }
  if (targetType === 'live') { const l = db.get('SELECT creator_id FROM live_streams WHERE id=?', [targetId]); targetUserId = l && l.creator_id; }
  if (targetType === 'user') targetUserId = targetId;
  if (!targetUserId) fail(400, 'Report target not found');
  const id = uuid();
  db.run('INSERT INTO reports (id, reporter_id, target_type, target_id, target_user_id, reason, details, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    [id, req.user.id, targetType, targetId || targetUserId, targetUserId, reason, details, 'open', now()]);
  // Auto-hide when the report threshold is reached (admin-configurable)
  const threshold = Number((settings.get('moderation') || {}).autoHideOnReports || 3);
  const openCount = (db.get("SELECT COUNT(*) AS c FROM reports WHERE target_type=? AND target_id=? AND status='open'", [targetType, targetId || targetUserId]) || { c: 0 }).c;
  if (openCount >= threshold) {
    if (targetType === 'post') db.run("UPDATE posts SET status='hidden' WHERE id=?", [targetId]);
    if (targetType === 'reel') db.run("UPDATE reels SET status='hidden' WHERE id=?", [targetId]);
    if (targetType === 'live') db.run("UPDATE live_streams SET status='ended' WHERE id=?", [targetId]);
    if (targetType === 'user') { /* admin review decides */ }
  }
  res.json({ ok: true, reportId: id });
});

r.get('/reports/mine', auth.requireAuth, (req, res) => {
  res.json({ reports: db.all('SELECT id, target_type, target_id, reason, status, admin_note, created_at, reviewed_at FROM reports WHERE reporter_id=? ORDER BY created_at DESC LIMIT 50', [req.user.id]) });
});

r.get('/blocks', auth.requireAuth, (req, res) => {
  res.json({ blocks: db.all('SELECT b.blocked_id, b.created_at, u.username, u.full_name, u.avatar_emoji FROM blocks b JOIN users u ON u.id=b.blocked_id WHERE b.blocker_id=?', [req.user.id]) });
});
r.post('/blocks', auth.requireAuth, (req, res) => {
  const targetId = clampStr((req.body || {}).userId, 80);
  if (!targetId || targetId === req.user.id) fail(400, 'Invalid user');
  if (!db.get('SELECT 1 AS x FROM users WHERE id=?', [targetId])) fail(404, 'User not found');
  db.run('INSERT OR IGNORE INTO blocks (blocker_id, blocked_id, created_at) VALUES (?,?,?)', [req.user.id, targetId, now()]);
  res.json({ ok: true });
});
r.delete('/blocks/:userId', auth.requireAuth, (req, res) => {
  db.run('DELETE FROM blocks WHERE blocker_id=? AND blocked_id=?', [req.user.id, req.params.userId]);
  res.json({ ok: true });
});

// ---------- Notifications ----------
r.get('/notifications', auth.requireAuth, (req, res) => {
  res.json({ notifications: notify.list(req.user.id, 80), unread: notify.unreadCount(req.user.id) });
});
r.post('/notifications/read', auth.requireAuth, (req, res) => {
  notify.markRead(req.user.id, (req.body || {}).id || null);
  res.json({ ok: true, unread: notify.unreadCount(req.user.id) });
});

// ---------- Supports / Help ----------
r.post('/support/tickets', auth.requireAuth, (req, res) => {
  const b = req.body || {};
  const subject = clampStr(b.subject, 120); const message = clampStr(b.message, 1000);
  if (!subject || !message) fail(400, 'Subject and message are required');
  const id = uuid();
  db.run('INSERT INTO reports (id, reporter_id, target_type, target_id, target_user_id, reason, details, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    [id, req.user.id, 'support', id, req.user.id, subject, message, 'open', now()]);
  res.json({ ok: true, ticketId: id });
});

module.exports = r;
module.exports.blockedBetween = blockedBetween;
module.exports.decoratePost = decoratePost;
module.exports.decorateReel = decorateReel;
