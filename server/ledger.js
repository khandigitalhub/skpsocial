'use strict';
// Central wallet + immutable ledger. Every coin or money movement is a ledger row with a unique
// id, server-computed amount and post-balance snapshot. Client-side numbers are never trusted.
const db = require('./db');
const settings = require('./settings');
const { uuid, now, round2, json, fail } = require('./util');

function ensureWallet(userId) {
  let w = db.get('SELECT * FROM wallets WHERE user_id=?', [userId]);
  if (!w) {
    db.run('INSERT INTO wallets (user_id, coin_balance, earnings_pending, earnings_available, earnings_lifetime, usd_spent, updated_at) VALUES (?,0,0,0,0,0,?)', [userId, now()]);
    w = db.get('SELECT * FROM wallets WHERE user_id=?', [userId]);
  }
  return w;
}
function wallet(userId) { return ensureWallet(userId); }

function insertTx(row) {
  db.run(`INSERT INTO wallet_transactions
    (id, user_id, type, direction, currency, amount, coin_delta, usd_delta, coin_balance_after, earnings_available_after, earnings_pending_after, gross, commission, net, ref_type, ref_id, reason, meta, status, idempotency_key, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [row.id, row.user_id, row.type, row.direction, row.currency, row.amount, row.coin_delta || 0, row.usd_delta || 0,
      row.coin_balance_after, row.earnings_available_after, row.earnings_pending_after, row.gross || 0, row.commission || 0, row.net || 0,
      row.ref_type || null, row.ref_id || null, row.reason || null, JSON.stringify(row.meta || {}), row.status || 'completed', row.idempotency_key || null, row.created_at]);
}

function byKey(key) {
  if (!key) return null;
  return db.get('SELECT * FROM wallet_transactions WHERE idempotency_key=?', [key]);
}

// ---- Coin movements (platform credits) ----
function addCoins(userId, coins, opts = {}) {
  coins = Math.round(Number(coins));
  if (!Number.isFinite(coins) || coins <= 0) fail(400, 'Invalid coin amount');
  if (opts.idempotencyKey) { const ex = byKey(opts.idempotencyKey); if (ex) return { duplicate: true, tx: ex, wallet: ensureWallet(userId) }; }
  return db.tx(() => {
    const w = ensureWallet(userId);
    const bal = w.coin_balance + coins;
    db.run('UPDATE wallets SET coin_balance=?, updated_at=? WHERE user_id=?', [bal, now(), userId]);
    const t = {
      id: uuid(), user_id: userId, type: opts.type || 'CoinPurchase', direction: 'credit', currency: 'coins', amount: coins,
      coin_delta: coins, usd_delta: 0, coin_balance_after: bal, earnings_available_after: w.earnings_available, earnings_pending_after: w.earnings_pending,
      gross: opts.gross || 0, commission: opts.commission || 0, net: opts.net || 0,
      ref_type: opts.refType, ref_id: opts.refId, reason: opts.reason, meta: opts.meta, status: opts.status || 'completed', idempotency_key: opts.idempotencyKey, created_at: now()
    };
    insertTx(t);
    return { duplicate: false, tx: t, wallet: ensureWallet(userId) };
  });
}

function spendCoins(userId, coins, opts = {}) {
  coins = Math.round(Number(coins));
  if (!Number.isFinite(coins) || coins <= 0) fail(400, 'Invalid coin amount');
  if (opts.idempotencyKey) { const ex = byKey(opts.idempotencyKey); if (ex) return { duplicate: true, tx: ex, wallet: ensureWallet(userId) }; }
  return db.tx(() => {
    const w = ensureWallet(userId);
    if (w.coin_balance < coins) fail(402, 'Insufficient coin balance', 'insufficient_coins');
    const bal = w.coin_balance - coins;
    db.run('UPDATE wallets SET coin_balance=?, usd_spent=?, updated_at=? WHERE user_id=?', [bal, round2(w.usd_spent + coins * Number(settings.get('pricing').coinUsdRate || 0.01)), now(), userId]);
    const t = {
      id: uuid(), user_id: userId, type: opts.type || 'CoinSpend', direction: 'debit', currency: 'coins', amount: coins,
      coin_delta: -coins, usd_delta: 0, coin_balance_after: bal, earnings_available_after: w.earnings_available, earnings_pending_after: w.earnings_pending,
      gross: opts.gross || 0, commission: opts.commission || 0, net: opts.net || 0,
      ref_type: opts.refType, ref_id: opts.refId, reason: opts.reason, meta: opts.meta, status: 'completed', idempotency_key: opts.idempotencyKey, created_at: now()
    };
    insertTx(t);
    return { duplicate: false, tx: t, wallet: ensureWallet(userId) };
  });
}

// ---- Creator earnings (USD) ----
function holdHours() {
  const k = settings.get('kyc');
  return Number(k && k.earningsHoldHours !== undefined ? k.earningsHoldHours : 24);
}

// Split a gross USD amount into platform commission + creator net, then credit pending earnings.
function earn(userId, grossUsd, opts = {}) {
  const gross = round2(grossUsd);
  if (gross <= 0) fail(400, 'Invalid earning amount');
  const commissionPercent = opts.commissionPercent !== undefined && opts.commissionPercent !== null
    ? Number(opts.commissionPercent) : defaultCommissionPercent(opts.source);
  const commission = round2(gross * commissionPercent / 100);
  const net = round2(gross - commission);
  if (opts.idempotencyKey) { const ex = byKey(opts.idempotencyKey); if (ex) return { duplicate: true, tx: ex, gross, commission, net }; }
  const availableAt = new Date(Date.now() + holdHours() * 3600_000).toISOString();
  return db.tx(() => {
    const w = ensureWallet(userId);
    const pending = round2(w.earnings_pending + net);
    const lifetime = round2(w.earnings_lifetime + net);
    db.run('UPDATE wallets SET earnings_pending=?, earnings_lifetime=?, updated_at=? WHERE user_id=?', [pending, lifetime, now(), userId]);
    const t = {
      id: uuid(), user_id: userId, type: opts.type || 'CreatorEarning', direction: 'credit', currency: 'usd', amount: net,
      coin_delta: 0, usd_delta: 0, coin_balance_after: w.coin_balance, earnings_available_after: w.earnings_available, earnings_pending_after: pending,
      gross, commission, net, ref_type: opts.refType, ref_id: opts.refId, reason: opts.reason, meta: { ...(opts.meta || {}), holdHours: holdHours(), availableAt, source: opts.source },
      status: 'pending', idempotency_key: opts.idempotencyKey, created_at: now()
    };
    insertTx(t);
    return { duplicate: false, tx: t, gross, commission, net, wallet: ensureWallet(userId) };
  });
}

function defaultCommissionPercent(source) {
  const c = settings.get('commission') || {};
  const map = { gift: c.gift, message: c.message, audioCall: c.audioCall, videoCall: c.videoCall, liveGift: c.liveGift };
  const v = map[source];
  return v === undefined ? 30 : Number(v);
}

// Move matured pending earnings into the withdrawable balance.
function settle(userId) {
  const rows = db.all("SELECT * FROM wallet_transactions WHERE user_id=? AND status='pending' AND type NOT IN ('Withdrawal')", [userId]);
  const matured = rows.filter(r => {
    const meta = json(r.meta, {});
    if (r.type === 'EarningsAdjusted') return new Date(meta.availableAt || r.created_at).getTime() <= Date.now();
    return meta.availableAt ? new Date(meta.availableAt).getTime() <= Date.now() : true;
  });
  if (!matured.length) return 0;
  return db.tx(() => {
    let moved = 0;
    for (const r of matured) {
      const w = ensureWallet(userId);
      const pending = round2(Math.max(0, w.earnings_pending - r.net));
      const available = round2(w.earnings_available + r.net);
      db.run('UPDATE wallets SET earnings_pending=?, earnings_available=?, updated_at=? WHERE user_id=?', [pending, available, now(), userId]);
      db.run("UPDATE wallet_transactions SET status='completed' WHERE id=?", [r.id]);
      insertTx({
        id: uuid(), user_id: userId, type: 'EarningsSettled', direction: 'credit', currency: 'usd', amount: r.net, coin_delta: 0, usd_delta: 0,
        coin_balance_after: w.coin_balance, earnings_available_after: available, earnings_pending_after: pending,
        gross: 0, commission: 0, net: r.net, ref_type: 'wallet_transaction', ref_id: r.id, reason: 'Pending earnings released to available balance', meta: {}, status: 'completed', created_at: now()
      });
      moved = round2(moved + r.net);
    }
    return moved;
  });
}

// Admin manual adjustment (reason + admin identity stored).
function adjust(userId, { coins = 0, usd = 0, reason }, adminId) {
  if (!reason) fail(400, 'A reason is required for manual adjustments');
  const w = ensureWallet(userId);
  return db.tx(() => {
    let bal = w.coin_balance, pending = w.earnings_pending, available = w.earnings_available, lifetime = w.earnings_lifetime;
    const txId = uuid();
    if (coins) {
      bal += Math.round(coins);
      db.run('UPDATE wallets SET coin_balance=?, updated_at=? WHERE user_id=?', [bal, now(), userId]);
    }
    if (usd) {
      available = round2(available + usd);
      if (usd > 0) lifetime = round2(lifetime + usd);
      db.run('UPDATE wallets SET earnings_available=?, earnings_lifetime=?, updated_at=? WHERE user_id=?', [available, lifetime, now(), userId]);
    }
    insertTx({
      id: txId, user_id: userId, type: 'AdminAdjustment', direction: (coins + usd) >= 0 ? 'credit' : 'debit', currency: coins ? 'coins' : 'usd',
      amount: Math.abs(coins || usd), coin_delta: Math.round(coins), usd_delta: round2(usd), coin_balance_after: bal, earnings_available_after: available,
      earnings_pending_after: pending, gross: 0, commission: 0, net: 0, ref_type: 'admin', ref_id: adminId, reason, meta: { adminId }, status: 'completed', created_at: now()
    });
    db.run('INSERT INTO audit_logs (admin_id, action, target_type, target_id, meta, created_at) VALUES (?,?,?,?,?,?)',
      [adminId, 'wallet_adjustment', 'user', userId, JSON.stringify({ coins, usd, reason }), now()]);
    return ensureWallet(userId);
  });
}

function history(userId, { limit = 100, type, currency } = {}) {
  settle(userId);
  const params = [userId];
  let sql = 'SELECT * FROM wallet_transactions WHERE user_id=?';
  if (type) { sql += ' AND type=?'; params.push(type); }
  if (currency) { sql += ' AND currency=?'; params.push(currency); }
  sql += ' ORDER BY created_at DESC, rowid DESC LIMIT ?';
  params.push(Math.min(Number(limit) || 100, 500));
  return db.all(sql, params).map(r => ({ ...r, meta: json(r.meta, {}) }));
}

function earningsSummary(userId) {
  settle(userId);
  const w = ensureWallet(userId);
  const sum = (type) => round2((db.get("SELECT COALESCE(SUM(net),0) AS s FROM wallet_transactions WHERE user_id=? AND type=?", [userId, type]) || { s: 0 }).s);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);
  const rows = db.all("SELECT net, created_at FROM wallet_transactions WHERE user_id=? AND currency='usd' AND direction='credit' AND type NOT IN ('EarningsSettled','WithdrawalRefund','AdminAdjustment')", [userId]);
  const todayEarn = round2(rows.filter(r => new Date(r.created_at) >= today).reduce((s, r) => s + r.net, 0));
  const monthEarn = round2(rows.filter(r => new Date(r.created_at) >= monthStart).reduce((s, r) => s + r.net, 0));
  const commissionPaid = round2((db.get("SELECT COALESCE(SUM(commission),0) AS s FROM wallet_transactions WHERE user_id=? AND currency='usd'", [userId]) || { s: 0 }).s);
  return {
    totalEarnings: w.earnings_lifetime, pending: w.earnings_pending, available: w.earnings_available,
    today: todayEarn, thisMonth: monthEarn, commissionPaid,
    bySource: {
      gifts: sum('GiftReceived'), messages: sum('MessageEarning'), audioCalls: sum('AudioCallEarning'),
      videoCalls: sum('VideoCallEarning'), live: sum('LiveGiftEarning'), other: sum('CreatorReward')
    },
    coinBalance: w.coin_balance, usdEquivalent: round2(w.coin_balance * Number(settings.get('pricing').coinUsdRate || 0.01)),
    holdHours: holdHours()
  };
}

function platformStats() {
  const g = (sql) => (db.get(sql) || { s: 0 }).s || 0;
  return {
    coinsSold: g("SELECT COALESCE(SUM(amount),0) AS s FROM wallet_transactions WHERE currency='coins' AND type='CoinPurchase'"),
    coinsSpent: g("SELECT COALESCE(SUM(amount),0) AS s FROM wallet_transactions WHERE currency='coins' AND direction='debit'"),
    creatorEarnings: round2(g("SELECT COALESCE(SUM(net),0) AS s FROM wallet_transactions WHERE currency='usd' AND direction='credit' AND type NOT IN ('EarningsSettled','WithdrawalRefund')")),
    pendingEarnings: round2(g("SELECT COALESCE(SUM(net),0) AS s FROM wallet_transactions WHERE currency='usd' AND status='pending' AND type NOT IN ('Withdrawal')")),
    commission: round2(g("SELECT COALESCE(SUM(commission),0) AS s FROM wallet_transactions WHERE currency='usd' AND direction='credit'")),
    withdrawalsPending: round2(g("SELECT COALESCE(SUM(amount),0) AS s FROM withdrawals WHERE status='pending'")),
    withdrawalsPaid: round2(g("SELECT COALESCE(SUM(amount),0) AS s FROM withdrawals WHERE status='approved'")),
    userCoinLiability: g('SELECT COALESCE(SUM(coin_balance),0) AS s FROM wallets'),
    userEarningsLiability: round2(g('SELECT COALESCE(SUM(earnings_available),0) AS s FROM wallets'))
  };
}

// Reconciliation: recompute balances from ledger and compare with wallets table.
function reconcile() {
  const wallets = db.all('SELECT * FROM wallets');
  const issues = [];
  for (const w of wallets) {
    const coinTx = db.get("SELECT COALESCE(SUM(coin_delta),0) AS s FROM wallet_transactions WHERE user_id=? AND currency='coins'", [w.user_id]).s;
    const pendingTx = db.get("SELECT COALESCE(SUM(net),0) AS s FROM wallet_transactions WHERE user_id=? AND currency='usd' AND status='pending' AND type NOT IN ('Withdrawal')", [w.user_id]).s;
    const availTx = db.get("SELECT COALESCE(SUM(net),0) AS s FROM wallet_transactions WHERE user_id=? AND type='EarningsSettled'", [w.user_id]).s
      - db.get("SELECT COALESCE(SUM(amount),0) AS s FROM wallet_transactions WHERE user_id=? AND type='Withdrawal'", [w.user_id]).s
      + db.get("SELECT COALESCE(SUM(amount),0) AS s FROM wallet_transactions WHERE user_id=? AND type='WithdrawalRefund'", [w.user_id]).s
      + db.get("SELECT COALESCE(SUM(usd_delta),0) AS s FROM wallet_transactions WHERE user_id=? AND type='AdminAdjustment'", [w.user_id]).s;
    if (Math.round(coinTx) !== Math.round(w.coin_balance)) issues.push({ userId: w.user_id, check: 'coin_balance', ledger: Math.round(coinTx), wallet: w.coin_balance });
    if (Math.abs(round2(pendingTx) - round2(w.earnings_pending)) > 0.011) issues.push({ userId: w.user_id, check: 'earnings_pending', ledger: round2(pendingTx), wallet: round2(w.earnings_pending) });
    if (Math.abs(round2(availTx) - round2(w.earnings_available)) > 0.011) issues.push({ userId: w.user_id, check: 'earnings_available', ledger: round2(availTx), wallet: round2(w.earnings_available) });
  }
  return { checkedWallets: wallets.length, issues };
}

module.exports = {
  ensureWallet, wallet, addCoins, spendCoins, earn, settle, adjust, history, earningsSummary,
  platformStats, reconcile, defaultCommissionPercent, holdHours
};
