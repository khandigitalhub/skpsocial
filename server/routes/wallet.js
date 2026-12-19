'use strict';
// Wallet API: buy coins (manual verification flow + gateway hooks), withdrawals, membership, referrals, campaigns.
const express = require('express');
const db = require('../db');
const auth = require('../auth');
const ledger = require('../ledger');
const settings = require('../settings');
const notify = require('../notify');
const { uuid, now, clampStr, toInt, json, fail, round2, randomCode } = require('../util');

const r = express.Router();

r.get('/wallet', auth.requireAuth, (req, res) => {
  ledger.ensureWallet(req.user.id);
  const sum = ledger.earningsSummary(req.user.id);
  const w = ledger.wallet(req.user.id);
  res.json({
    wallet: { coinBalance: w.coin_balance, earningsPending: w.earnings_pending, earningsAvailable: w.earnings_available, earningsLifetime: w.earnings_lifetime, usdSpent: w.usd_spent },
    summary: sum,
    usdEquivalent: sum.usdEquivalent,
    referral: { code: req.user.referral_code, enabled: settings.featureEnabled('referral') }
  });
});

r.get('/wallet/transactions', auth.requireAuth, (req, res) => {
  res.json({ transactions: ledger.history(req.user.id, { limit: toInt(req.query.limit, 150), type: req.query.type || undefined, currency: req.query.currency || undefined }), wallet: ledger.wallet(req.user.id) });
});

// ---------- Buy coins ----------
r.get('/coins/packages', (req, res) => {
  const rate = Number(settings.get('pricing').coinUsdRate || 0.01);
  res.json({ packages: db.all('SELECT * FROM coin_packages WHERE is_active=1 ORDER BY sort, id').map(p => ({ ...p, usdValue: round2((p.coins + p.bonus_coins) * rate) })) });
});
r.get('/payment/methods', (req, res) => {
  const methods = db.all('SELECT key, name, type, provider, account_info, instructions FROM payment_methods WHERE is_active=1 ORDER BY sort, id')
    .filter(m => m.type !== 'manual' || settings.featureEnabled('manualPayment'));
  res.json({ methods });
});
r.get('/coins/orders', auth.requireAuth, (req, res) => {
  res.json({ orders: db.all('SELECT * FROM payment_requests WHERE user_id=? ORDER BY created_at DESC LIMIT 50', [req.user.id]) });
});
r.post('/coins/orders', auth.requireAuth, auth.requireCapability('canBuyCoins'), (req, res) => {
  const b = req.body || {};
  const pkg = db.get('SELECT * FROM coin_packages WHERE id=? AND is_active=1', [toInt(b.packageId)]);
  if (!pkg) fail(400, 'Select a valid coin package');
  const method = db.get('SELECT * FROM payment_methods WHERE key=? AND is_active=1', [clampStr(b.method, 40)]);
  if (!method) fail(400, 'Select an available payment method');
  // Server-side amount: never trust a client price.
  const amount = round2(pkg.price);
  const id = uuid();
  db.run(`INSERT INTO payment_requests (id, user_id, package_id, package_name, coins, bonus_coins, amount, currency, method, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [id, req.user.id, pkg.id, pkg.name, pkg.coins, pkg.bonus_coins, amount, pkg.currency, method.key, 'pending', now()]);
  res.json({ order: db.get('SELECT * FROM payment_requests WHERE id=?', [id]), method: { key: method.key, name: method.name, accountInfo: method.account_info, instructions: method.instructions } });
});
r.post('/coins/orders/:id/reference', auth.requireAuth, (req, res) => {
  const o = db.get('SELECT * FROM payment_requests WHERE id=? AND user_id=?', [req.params.id, req.user.id]);
  if (!o) fail(404, 'Payment request not found');
  if (o.status !== 'pending') fail(400, `This request is already ${o.status}`);
  const ref = clampStr((req.body || {}).reference, 120);
  if (!ref) fail(400, 'Transaction reference is required');
  db.run('UPDATE payment_requests SET reference=?, note=? WHERE id=?', [ref, clampStr((req.body || {}).note, 300) || null, o.id]);
  res.json({ ok: true, order: db.get('SELECT * FROM payment_requests WHERE id=?', [o.id]) });
});

// ---------- Withdrawals (female creators, verified only) ----------
r.get('/withdrawals', auth.requireAuth, (req, res) => {
  res.json({ withdrawals: db.all('SELECT * FROM withdrawals WHERE user_id=? ORDER BY created_at DESC LIMIT 50', [req.user.id]) });
});
r.post('/withdrawals', auth.requireAuth, auth.requireCapability('canWithdraw'), (req, res) => {
  const kycCfg = settings.get('kyc') || {};
  if (kycCfg.requiredForWithdraw) {
    if (req.user.kyc_status !== 'approved') fail(403, 'KYC must be approved before requesting a withdrawal', 'kyc_required');
    if (req.user.face_status !== 'approved') fail(403, 'Face verification must be approved before requesting a withdrawal', 'face_required');
  }
  const b = req.body || {};
  const cfg = settings.get('withdraw') || {};
  const amount = round2(Number(b.amountUsd));
  if (!Number.isFinite(amount) || amount <= 0) fail(400, 'Invalid amount');
  if (amount < Number(cfg.minUsd || 5)) fail(400, `Minimum withdrawal is $${cfg.minUsd}`);
  if (amount > Number(cfg.maxUsdPerRequest || 1000)) fail(400, `Maximum withdrawal per request is $${cfg.maxUsdPerRequest}`);
  const method = (cfg.methods || []).find(m => m.key === b.method && m.active);
  if (!method) fail(400, 'Select an available withdrawal method');
  const accountRef = clampStr(b.accountRef, 120);
  if (!accountRef) fail(400, 'Account reference (wallet number / bank details) is required');
  ledger.settle(req.user.id);
  const w = ledger.wallet(req.user.id);
  if (w.earnings_available < amount) fail(402, 'Insufficient available earnings', 'insufficient_earnings');
  const id = uuid();
  db.tx(() => {
    const avail = round2(w.earnings_available - amount);
    db.run('UPDATE wallets SET earnings_available=?, updated_at=? WHERE user_id=?', [avail, now(), req.user.id]);
    db.run('INSERT INTO withdrawals (id, user_id, amount_usd, method, account_ref, note, status, created_at) VALUES (?,?,?,?,?,?,?,?)',
      [id, req.user.id, amount, method.key, accountRef, clampStr(b.note, 300) || null, 'pending', now()]);
    db.run(`INSERT INTO wallet_transactions (id, user_id, type, direction, currency, amount, coin_delta, usd_delta, coin_balance_after, earnings_available_after, earnings_pending_after, gross, commission, net, ref_type, ref_id, reason, meta, status, created_at)
      VALUES (?,?,?,?,?,?,0,0,?,?,?,0,0,?,?,?,?,?,'pending',?)`,
      [uuid(), req.user.id, 'Withdrawal', 'debit', 'usd', amount, w.coin_balance, avail, w.earnings_pending, -amount, 'withdrawal', id, `Withdrawal request via ${method.name}`, JSON.stringify({ method: method.key }), now()]);
  });
  notify.notify(req.user.id, 'Withdrawal', 'Withdrawal requested', `Your withdrawal request of $${amount.toFixed(2)} via ${method.name} is pending admin approval.`, { withdrawalId: id });
  res.json({ ok: true, withdrawal: db.get('SELECT * FROM withdrawals WHERE id=?', [id]), wallet: ledger.wallet(req.user.id) });
});

// ---------- Membership ----------
function activeSubscription(userId) {
  const t = now();
  return db.get("SELECT * FROM subscriptions WHERE user_id=? AND status='active' AND expires_at>? ORDER BY expires_at DESC LIMIT 1", [userId, t]);
}
r.get('/membership/plans', auth.requireAuth, (req, res) => {
  const groups = req.user.gender === 'male' ? ['male_service', 'premium'] : ['premium'];
  const rows = db.all('SELECT * FROM membership_plans WHERE is_active=1 ORDER BY sort, id').filter(p => groups.includes(p.plan_group));
  res.json({ plans: rows.map(p => ({ ...p, benefits: json(p.benefits, {}) })), current: activeSubscription(req.user.id) ? decorateSub(activeSubscription(req.user.id)) : null });
});
function decorateSub(s) {
  const plan = db.get('SELECT * FROM membership_plans WHERE id=?', [s.plan_id]);
  const remainingMs = Math.max(0, new Date(s.expires_at).getTime() - Date.now());
  return { ...s, benefits: json(plan && plan.benefits, {}), usage: json(s.usage, {}), daysRemaining: Math.ceil(remainingMs / 86400_000), hoursRemaining: Math.ceil(remainingMs / 3600_000) };
}
r.get('/membership/mine', auth.requireAuth, (req, res) => {
  const subs = db.all('SELECT * FROM subscriptions WHERE user_id=? ORDER BY created_at DESC LIMIT 20', [req.user.id]);
  res.json({ subscriptions: subs.map(decorateSub), current: activeSubscription(req.user.id) ? decorateSub(activeSubscription(req.user.id)) : null });
});
r.post('/membership/purchase', auth.requireAuth, auth.requireCapability('canMembership'), auth.featureGuard('membership'), (req, res) => {
  const b = req.body || {};
  const plan = db.get('SELECT * FROM membership_plans WHERE id=? AND is_active=1', [toInt(b.planId)]);
  if (!plan) fail(400, 'Plan not available');
  if (req.user.gender === 'female' && plan.plan_group === 'male_service') fail(403, 'Service packages are for Male accounts only');
  const key = `membership:${req.user.id}:${b.idempotencyKey || uuid()}`;
  db.tx(() => {
    if (plan.price_coins > 0) {
      ledger.spendCoins(req.user.id, plan.price_coins, { type: 'MembershipPurchase', refType: 'membership_plan', refId: String(plan.id), reason: `Membership: ${plan.name}`, idempotencyKey: key });
    } else if (plan.price_usd > 0) {
      const coins = Math.ceil(plan.price_usd / Number(settings.get('pricing').coinUsdRate || 0.01));
      ledger.spendCoins(req.user.id, coins, { type: 'MembershipPurchase', refType: 'membership_plan', refId: String(plan.id), reason: `Membership: ${plan.name} (USD equivalent)`, idempotencyKey: key });
    }
    // Renewal extends from the current expiry if the same plan is active
    const cur = activeSubscription(req.user.id);
    const startMs = Date.now();
    let start = new Date(startMs).toISOString();
    let base = startMs;
    if (cur && cur.plan_id === plan.id) base = new Date(cur.expires_at).getTime();
    else if (cur) db.run("UPDATE subscriptions SET status='replaced' WHERE id=?", [cur.id]);
    if (cur && cur.plan_id === plan.id) start = cur.starts_at;
    const expires = new Date(base + plan.duration_days * 86400_000).toISOString();
    db.run(`INSERT INTO subscriptions (id, user_id, plan_id, plan_name, plan_group, starts_at, expires_at, status, usage, price_coins, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [uuid(), req.user.id, plan.id, plan.name, plan.plan_group, start, expires, 'active', '{}', plan.price_coins, now()]);
  });
  notify.notify(req.user.id, 'Membership', 'Membership active', `Your ${plan.name} package is active until ${new Date(Date.now() + plan.duration_days * 86400_000).toISOString().slice(0, 10)}.`, { planId: plan.id });
  res.json({ ok: true, current: decorateSub(activeSubscription(req.user.id)), wallet: ledger.wallet(req.user.id) });
});

// ---------- Referral ----------
r.get('/referral', auth.requireAuth, (req, res) => {
  const cfg = settings.get('referral') || {};
  const rows = db.all(`SELECT rr.*, u.username, u.full_name, u.avatar_emoji, u.created_at AS joined_at FROM referral_records rr JOIN users u ON u.id=rr.referee_id WHERE rr.referrer_id=? ORDER BY rr.created_at DESC`, [req.user.id]);
  res.json({
    code: req.user.referral_code, enabled: settings.featureEnabled('referral') && cfg.enabled !== false,
    rules: { rewardCoins: cfg.rewardCoins, qualification: cfg.qualification, limitPerUser: cfg.limitPerUser },
    records: rows,
    stats: { total: rows.length, successful: rows.filter(x => x.status === 'rewarded').length, pending: rows.filter(x => x.status === 'pending').length }
  });
});
// Called when a referred user completes the qualifying activity (e.g. first coin purchase approved).
function qualifyReferral(userId, activity) {
  const cfg = settings.get('referral') || {};
  if (!settings.featureEnabled('referral') || cfg.enabled === false) return;
  const u = db.get('SELECT * FROM users WHERE id=?', [userId]);
  if (!u || !u.referred_by) return;
  const rec = db.get('SELECT * FROM referral_records WHERE referrer_id=? AND referee_id=?', [u.referred_by, userId]);
  if (!rec || rec.status === 'rewarded') return;
  const target = cfg.qualification || 'first_coin_purchase';
  const qualifies = target === 'signup' || (target === 'first_coin_purchase' && activity === 'coin_purchase') || (target === 'kyc_approved' && activity === 'kyc_approved');
  if (!qualifies) return;
  const reward = Math.round(Number(cfg.rewardCoins || 0));
  const count = (db.get('SELECT COUNT(*) AS c FROM referral_records WHERE referrer_id=? AND status=?', [u.referred_by, 'rewarded']) || { c: 0 }).c;
  if (cfg.limitPerUser && count >= Number(cfg.limitPerUser)) {
    db.run("UPDATE referral_records SET status='limit_reached', qualified_at=? WHERE id=?", [now(), rec.id]);
    return;
  }
  db.tx(() => {
    db.run("UPDATE referral_records SET status='rewarded', reward_coins=?, qualified_at=?, rewarded_at=? WHERE id=?", [reward, now(), now(), rec.id]);
    if (reward > 0) ledger.addCoins(u.referred_by, reward, { type: 'ReferralReward', refType: 'referral_record', refId: rec.id, reason: `Referral reward for ${u.username}`, idempotencyKey: `ref:${rec.id}` });
  });
  notify.notify(u.referred_by, 'Referral', 'Referral reward unlocked', `You earned ${reward} coins because ${u.username} completed the qualifying activity.`, { refereeId: userId });
}

// ---------- Promotional campaigns ----------
r.get('/campaigns', auth.requireAuth, (req, res) => {
  const t = now();
  const rows = db.all('SELECT * FROM campaigns WHERE is_active=1 AND (starts_at IS NULL OR starts_at<=?) AND (ends_at IS NULL OR ends_at>=?) ORDER BY created_at DESC', [t, t])
    .filter(c => (!c.target_gender || c.target_gender === req.user.gender) && (!c.country_id || c.country_id === req.user.country_id))
    .map(c => ({ ...c, reward: json(c.reward, {}), redeemed: Boolean(db.get('SELECT 1 AS x FROM campaign_redemptions WHERE campaign_id=? AND user_id=?', [c.id, req.user.id])) }));
  res.json({ campaigns: rows });
});
r.post('/campaigns/:id/claim', auth.requireAuth, (req, res) => {
  const c = db.get('SELECT * FROM campaigns WHERE id=? AND is_active=1', [toInt(req.params.id)]);
  if (!c) fail(404, 'Campaign not found');
  const t = now();
  if ((c.starts_at && c.starts_at > t) || (c.ends_at && c.ends_at < t)) fail(400, 'Campaign is not active now');
  if (c.target_gender && c.target_gender !== req.user.gender) fail(403, 'This campaign is not available for your account type');
  if (c.country_id && c.country_id !== req.user.country_id) fail(403, 'This campaign is not available in your country');
  if (db.get('SELECT 1 AS x FROM campaign_redemptions WHERE campaign_id=? AND user_id=?', [c.id, req.user.id])) fail(409, 'You have already claimed this campaign');
  if (c.usage_limit > 0 && c.used_count >= c.usage_limit) fail(400, 'Campaign usage limit reached');
  const reward = json(c.reward, {});
  db.tx(() => {
    db.run('INSERT INTO campaign_redemptions (campaign_id, user_id, granted, meta, created_at) VALUES (?,?,?,?,?)', [c.id, req.user.id, 1, JSON.stringify(reward), now()]);
    db.run('UPDATE campaigns SET used_count=used_count+1 WHERE id=?', [c.id]);
    if (reward.coins > 0) ledger.addCoins(req.user.id, reward.coins, { type: 'PromotionalBonus', refType: 'campaign', refId: String(c.id), reason: `Campaign bonus: ${c.name}`, idempotencyKey: `campaign:${c.id}:${req.user.id}` });
    if (reward.discount_percent) db.run("INSERT INTO app_texts (key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [`discount:${c.id}:${req.user.id}`, JSON.stringify(reward), now()]);
  });
  notify.notify(req.user.id, 'Campaign', 'Reward claimed', reward.coins ? `You received ${reward.coins} coins from ${c.name}.` : `You claimed ${c.name}.`, { campaignId: c.id });
  res.json({ ok: true, wallet: ledger.wallet(req.user.id), reward });
});

module.exports = r;
module.exports.activeSubscription = activeSubscription;
module.exports.qualifyReferral = qualifyReferral;
module.exports.decorateSub = decorateSub;
