'use strict';
// Female-only Shopping module (enforced server-side via requireCapability('canShop')).
// Orders snapshot the delivery address, deduct stock and charge server-side (coins / available
// earnings / manual payment verified by admin). Also handles Male "Order Now / Get Service" from Reels.
const express = require('express');
const db = require('../db');
const auth = require('../auth');
const ledger = require('../ledger');
const settings = require('../settings');
const notify = require('../notify');
const { uuid, now, clampStr, toInt, json, fail, round2, randomCode } = require('../util');

const r = express.Router();

function categoryList() {
  return db.all('SELECT * FROM shop_categories WHERE is_active=1 ORDER BY sort, id');
}
function decorateProduct(p) {
  return {
    id: p.id, name: p.name, categoryId: p.category_id, description: p.description, priceUsd: p.price_usd, stock: p.stock,
    emoji: p.emoji, imageUrl: p.image_url, isActive: p.is_active, sort: p.sort,
    coinsPrice: Math.ceil(Number(p.price_usd) / Number(settings.get('pricing').coinUsdRate || 0.01))
  };
}

// Public (for any authed account) listing of categories for admin filters is separate; catalog is female-only.
r.get('/shop/categories', auth.requireAuth, auth.requireCapability('canShop'), auth.featureGuard('shopping'), (req, res) => {
  const cats = categoryList();
  const counts = db.all('SELECT category_id, COUNT(*) AS c FROM products WHERE is_active=1 GROUP BY category_id');
  res.json({ categories: cats.map(c => ({ ...c, productCount: (counts.find(x => x.category_id === c.id) || { c: 0 }).c })) });
});

r.get('/shop/products', auth.requireAuth, auth.requireCapability('canShop'), auth.featureGuard('shopping'), (req, res) => {
  const q = clampStr(req.query.q || '', 60).toLowerCase();
  const cat = toInt(req.query.categoryId);
  const params = [];
  let sql = 'SELECT * FROM products WHERE is_active=1';
  if (cat) { sql += ' AND category_id=?'; params.push(cat); }
  if (q) { sql += ' AND (lower(name) LIKE ? OR lower(COALESCE(description,\'\')) LIKE ?)'; params.push(`%${q}%`, `%${q}%`); }
  sql += ' ORDER BY sort, id LIMIT 200';
  const products = db.all(sql, params).map(decorateProduct);
  const cartCount = (db.get('SELECT COALESCE(SUM(qty),0) AS c FROM cart_items WHERE user_id=?', [req.user.id]) || { c: 0 }).c;
  res.json({ products, cartCount, categories: categoryList(), deliveryFeeUsd: Number((settings.get('shopping') || {}).deliveryFeeUsd || 0) });
});

r.get('/shop/products/:id', auth.requireAuth, auth.requireCapability('canShop'), auth.featureGuard('shopping'), (req, res) => {
  const p = db.get('SELECT * FROM products WHERE id=? AND is_active=1', [toInt(req.params.id)]);
  if (!p) fail(404, 'Product not found');
  const cat = p.category_id ? db.get('SELECT name FROM shop_categories WHERE id=?', [p.category_id]) : null;
  res.json({ product: decorateProduct(p), categoryName: cat ? cat.name : null });
});

// ---------- Cart ----------
function cartFor(userId) {
  const rows = db.all(`SELECT c.id, c.product_id AS productId, c.qty, p.name, p.emoji, p.price_usd AS priceUsd, p.stock, p.is_active AS isActive, p.image_url AS imageUrl
     FROM cart_items c JOIN products p ON p.id=c.product_id WHERE c.user_id=? ORDER BY c.id`, [userId]);
  const subtotalUsd = round2(rows.reduce((s, x) => s + Number(x.priceUsd) * x.qty, 0));
  const deliveryUsd = rows.length ? Number((settings.get('shopping') || {}).deliveryFeeUsd || 0) : 0;
  return { items: rows, subtotalUsd, deliveryUsd, totalUsd: round2(subtotalUsd + deliveryUsd), coinTotal: Math.ceil(subtotalUsd / Number(settings.get('pricing').coinUsdRate || 0.01)) };
}
r.get('/shop/cart', auth.requireAuth, auth.requireCapability('canShop'), auth.featureGuard('shopping'), (req, res) => {
  res.json({ cart: cartFor(req.user.id) });
});
r.post('/shop/cart', auth.requireAuth, auth.requireCapability('canShop'), auth.featureGuard('shopping'), (req, res) => {
  const b = req.body || {};
  const p = db.get('SELECT * FROM products WHERE id=? AND is_active=1', [toInt(b.productId)]);
  if (!p) fail(404, 'Product not found');
  const qty = Math.max(1, Math.min(toInt(b.qty, 1), 20));
  const existing = db.get('SELECT * FROM cart_items WHERE user_id=? AND product_id=?', [req.user.id, p.id]);
  const newQty = existing ? existing.qty + qty : qty;
  if (newQty > p.stock) fail(400, `Only ${p.stock} in stock`);
  if (existing) db.run('UPDATE cart_items SET qty=? WHERE id=?', [newQty, existing.id]);
  else db.run('INSERT INTO cart_items (user_id, product_id, qty, created_at) VALUES (?,?,?,?)', [req.user.id, p.id, qty, now()]);
  res.json({ ok: true, cart: cartFor(req.user.id) });
});
r.put('/shop/cart/:productId', auth.requireAuth, auth.requireCapability('canShop'), (req, res) => {
  const p = db.get('SELECT * FROM products WHERE id=?', [toInt(req.params.productId)]);
  if (!p) fail(404, 'Product not found');
  const qty = toInt((req.body || {}).qty, 0);
  if (qty <= 0) db.run('DELETE FROM cart_items WHERE user_id=? AND product_id=?', [req.user.id, p.id]);
  else if (qty > p.stock) fail(400, `Only ${p.stock} in stock`);
  else db.run('UPDATE cart_items SET qty=? WHERE user_id=? AND product_id=?', [qty, req.user.id, p.id]);
  res.json({ ok: true, cart: cartFor(req.user.id) });
});
r.delete('/shop/cart/:productId', auth.requireAuth, auth.requireCapability('canShop'), (req, res) => {
  db.run('DELETE FROM cart_items WHERE user_id=? AND product_id=?', [req.user.id, toInt(req.params.productId)]);
  res.json({ ok: true, cart: cartFor(req.user.id) });
});

// ---------- Checkout ----------
function addressForOrder(userId, addressId) {
  const a = addressId ? db.get('SELECT * FROM addresses WHERE id=? AND user_id=?', [addressId, userId]) : db.get('SELECT * FROM addresses WHERE user_id=? ORDER BY is_default DESC, created_at DESC LIMIT 1', [userId]);
  if (!a) return null;
  const c = a.country_id ? db.get('SELECT name, code FROM countries WHERE id=?', [a.country_id]) : null;
  const loc = id => id ? (db.get('SELECT name FROM locations WHERE id=?', [id]) || {}).name || null : null;
  return {
    id: a.id, label: a.label, recipientName: a.recipient_name, phone: a.phone, country: c ? c.name : null, countryCode: c ? c.code : null,
    division: loc(a.division_id), district: loc(a.district_id), upazila: loc(a.upazila_id), village: a.village, road: a.road, house: a.house,
    block: a.block, landmark: a.landmark, postalCode: a.postal_code, extra: a.extra
  };
}

function createOrder({ userId, items, addressSnapshot, paymentMethod, deliveryUsd, extra = {}, note = null }) {
  const sh = settings.get('shopping') || {};
  const rate = Number(settings.get('pricing').coinUsdRate || 0.01);
  const subtotal = round2(items.reduce((s, i) => s + i.priceUsd * i.qty, 0));
  const total = round2(subtotal + Number(deliveryUsd || 0));
  const orderId = uuid();
  const orderNo = `SKP${randomCode(6)}`;
  const coinTotal = Math.ceil(total / rate);
  let coinPaid = 0, earningsPaid = 0;
  let paymentStatus = 'pending';
  for (const it of items) {
    const p = db.get('SELECT * FROM products WHERE id=?', [it.productId]);
    if (!p || p.stock < it.qty) fail(409, `${it.name} is out of stock`, 'out_of_stock');
  }
  db.tx(() => {
    if (paymentMethod === 'coins') {
      ledger.spendCoins(userId, coinTotal, { type: 'ShoppingPayment', refType: 'order', refId: orderId, reason: `Shopping order ${orderNo}`, idempotencyKey: `shop:${orderId}` });
      coinPaid = coinTotal; paymentStatus = 'paid';
    } else if (paymentMethod === 'earnings') {
      if (!sh.allowEarningsPayment) fail(403, 'Paying with earnings is disabled by admin');
      ledger.settle(userId);
      const w = ledger.wallet(userId);
      if (w.earnings_available < total) fail(402, 'Insufficient available earnings', 'insufficient_earnings');
      const avail = round2(w.earnings_available - total);
      db.run('UPDATE wallets SET earnings_available=?, updated_at=? WHERE user_id=?', [avail, now(), userId]);
      db.run(`INSERT INTO wallet_transactions (id, user_id, type, direction, currency, amount, coin_delta, usd_delta, coin_balance_after, earnings_available_after, earnings_pending_after, gross, commission, net, ref_type, ref_id, reason, meta, status, created_at)
        VALUES (?,?,?,?,?,?,0,?,?,?,?,?,0,?,?,?,?,?,?,?,?)`,
        [uuid(), userId, 'ShoppingPayment', 'debit', 'usd', total, -total, w.coin_balance, avail, w.earnings_pending, total, -total, 'order', orderId, `Shopping order ${orderNo} paid from earnings`, JSON.stringify({ method: 'earnings' }), 'completed', now()]);
      earningsPaid = total; paymentStatus = 'paid';
    } else {
      paymentMethod = 'manual'; paymentStatus = 'awaiting_verification';
    }
    db.run(`INSERT INTO orders (id, order_no, user_id, status, payment_status, payment_method, subtotal_usd, delivery_usd, total_usd, coin_paid, earnings_paid, address_snapshot, admin_note, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [orderId, orderNo, userId, 'new', paymentStatus, paymentMethod, subtotal, round2(deliveryUsd || 0), total, coinPaid, earningsPaid, JSON.stringify(addressSnapshot || null), note, now(), now()]);
    for (const it of items) {
      db.run('INSERT INTO order_items (order_id, product_id, name, emoji, price_usd, qty, line_total) VALUES (?,?,?,?,?,?,?)',
        [orderId, it.productId, it.name, it.emoji, it.priceUsd, it.qty, round2(it.priceUsd * it.qty)]);
      db.run('UPDATE products SET stock=stock-? WHERE id=?', [it.qty, it.productId]);
    }
    db.run('INSERT INTO order_events (order_id, status, note, created_at) VALUES (?,?,?,?)', [orderId, 'new', paymentStatus === 'paid' ? 'Order placed and paid' : 'Order placed, awaiting payment verification', now()]);
    if (extra.reelId) {
      db.run('INSERT INTO reel_orders (id, order_id, reel_id, user_id, creator_id, amount_usd, note, created_at) VALUES (?,?,?,?,?,?,?,?)',
        [uuid(), orderId, extra.reelId, userId, extra.creatorId, subtotal, note, now()]);
      if (extra.creatorId) {
        const gross = subtotal;
        const commissionPercent = Number((settings.get('commission') || {}).shopping || 10);
        const earn = ledger.earn(extra.creatorId, gross, { source: 'shopping', type: 'CreatorCommission', commissionPercent, refType: 'reel_order', refId: orderId, reason: `Reel order ${orderNo}`, idempotencyKey: `earn:reelorder:${orderId}`, meta: { orderId } });
        notify.notify(extra.creatorId, 'Shopping', 'New reel order', `You received a new order (${orderNo}) for $${subtotal.toFixed(2)}. Net earnings: $${earn.net.toFixed(2)}.`, { orderId });
      }
    }
  });
  return db.get('SELECT * FROM orders WHERE id=?', [orderId]);
}

r.post('/shop/orders', auth.requireAuth, auth.requireCapability('canShop'), auth.featureGuard('shopping'), auth.requireFemaleRole, (req, res) => {
  const b = req.body || {};
  const cart = cartFor(req.user.id);
  if (!cart.items.length) fail(400, 'Your cart is empty');
  const bad = cart.items.find(i => !i.isActive || i.stock < i.qty);
  if (bad) fail(409, `${bad.name} is no longer available in the requested quantity`, 'out_of_stock');
  const hasAddress = db.get('SELECT 1 AS x FROM addresses WHERE user_id=? LIMIT 1', [req.user.id]);
  if (!hasAddress) fail(400, 'Add a delivery address before checkout', 'address_required');
  const snapshot = addressForOrder(req.user.id, b.addressId);
  if (!snapshot) fail(400, 'Select a delivery address');
  const method = ['coins', 'earnings', 'manual'].includes(b.paymentMethod) ? b.paymentMethod : 'coins';
  if (method === 'manual' && !db.get("SELECT 1 AS x FROM payment_methods WHERE is_active=1 AND type='manual'")) fail(400, 'No manual payment method is enabled by admin');
  if (method === 'earnings' && !(settings.get('shopping') || {}).allowEarningsPayment) fail(403, 'Paying with earnings is disabled by admin');
  const items = cart.items.map(i => ({ productId: i.productId, name: i.name, emoji: i.emoji, priceUsd: Number(i.priceUsd), qty: i.qty }));
  const order = createOrder({ userId: req.user.id, items, addressSnapshot: snapshot, paymentMethod: method, deliveryUsd: cart.deliveryUsd, note: clampStr(b.note, 300) || null });
  db.run('DELETE FROM cart_items WHERE user_id=?', [req.user.id]);
  notify.notify(req.user.id, 'Shopping', 'Order placed', `Order ${order.order_no} ($${order.total_usd.toFixed(2)}) has been placed.`, { orderId: order.id });
  res.json({ ok: true, order: decorateOrder(order), wallet: ledger.wallet(req.user.id) });
});

// Male "Order Now / Get Service" from an approved reel (separate from Female Shopping tab).
r.post('/reels/:id/order', auth.requireAuth, auth.featureGuard('shopping'), (req, res) => {
  const rl = db.get('SELECT * FROM reels WHERE id=? AND status=?', [req.params.id, 'approved']);
  if (!rl) fail(404, 'Reel not found');
  if (!(rl.price_usd > 0) || !rl.order_enabled) fail(400, 'This reel does not offer ordering');
  if (rl.user_id === req.user.id) fail(400, 'You cannot order your own service');
  const b = req.body || {};
  const note = clampStr(b.note, 300) || null;
  const address = clampStr(b.addressText, 400) || null;
  if (!address) fail(400, 'Delivery / contact address for this service is required');
  const items = [{ productId: null, name: `${rl.title || 'Reel service'}`, emoji: '🎬', priceUsd: Number(rl.price_usd), qty: 1 }];
  const order = createOrder({
    userId: req.user.id, items, addressSnapshot: { text: address, note: 'Reel service address' }, paymentMethod: 'coins', deliveryUsd: 0,
    extra: { reelId: rl.id, creatorId: rl.user_id }, note
  });
  notify.notify(rl.user_id, 'Shopping', 'New reel order', `Order ${order.order_no} for "${rl.title || 'Reel service'}" was placed.`, { orderId: order.id, reelId: rl.id });
  res.json({ ok: true, order: decorateOrder(order), wallet: ledger.wallet(req.user.id) });
});

// ---------- Orders ----------
function decorateOrder(o) {
  const items = db.all('SELECT * FROM order_items WHERE order_id=?', [o.id]).map(i => ({ id: i.id, productId: i.product_id, name: i.name, emoji: i.emoji, priceUsd: i.price_usd, qty: i.qty, lineTotal: i.line_total }));
  const events = db.all('SELECT * FROM order_events WHERE order_id=? ORDER BY id', [o.id]);
  const reelOrder = db.get('SELECT * FROM reel_orders WHERE order_id=?', [o.id]) || null;
  return {
    id: o.id, orderNo: o.order_no, status: o.status, paymentStatus: o.payment_status, paymentMethod: o.payment_method,
    subtotalUsd: o.subtotal_usd, deliveryUsd: o.delivery_usd, totalUsd: o.total_usd, coinPaid: o.coin_paid, earningsPaid: o.earnings_paid,
    address: json(o.address_snapshot, null), adminNote: o.admin_note, createdAt: o.created_at, updatedAt: o.updated_at, items, events,
    reelOrder: reelOrder ? { reelId: reelOrder.reel_id, creatorId: reelOrder.creator_id, amountUsd: reelOrder.amount_usd, note: reelOrder.note } : null
  };
}
r.get('/shop/orders', auth.requireAuth, auth.requireCapability('canShop'), (req, res) => {
  const rows = db.all('SELECT * FROM orders WHERE user_id=? ORDER BY created_at DESC LIMIT 100', [req.user.id]);
  res.json({ orders: rows.map(decorateOrder) });
});
r.get('/shop/orders/:id', auth.requireAuth, (req, res) => {
  const o = db.get('SELECT * FROM orders WHERE id=?', [req.params.id]);
  if (!o) fail(404, 'Order not found');
  if (o.user_id !== req.user.id && req.user.role !== 'admin') fail(403, 'Not allowed');
  res.json({ order: decorateOrder(o) });
});

function refundOrderInTx(o, refundUsd, reason) {
  const rate = Number(settings.get('pricing').coinUsdRate || 0.01);
  if (o.coin_paid > 0) {
    ledger.addCoins(o.user_id, o.coin_paid, { type: 'Refund', refType: 'order', refId: o.id, reason, idempotencyKey: `refund:order:${o.id}`, meta: { orderNo: o.order_no } });
  }
  if (o.earnings_paid > 0) {
    const w = ledger.wallet(o.user_id);
    const newAvail = round2(w.earnings_available + o.earnings_paid);
    db.run('UPDATE wallets SET earnings_available=?, updated_at=? WHERE user_id=?', [newAvail, now(), o.user_id]);
    db.run(`INSERT INTO wallet_transactions (id, user_id, type, direction, currency, amount, coin_delta, usd_delta, coin_balance_after, earnings_available_after, earnings_pending_after, gross, commission, net, ref_type, ref_id, reason, meta, status, created_at)
      VALUES (?,?,?,?,?,?,0,?,?,?,?,?,0,?,?,?,?,?,?,?,?)`,
      [uuid(), o.user_id, 'Refund', 'credit', 'usd', o.earnings_paid, o.earnings_paid, w.coin_balance, newAvail, w.earnings_pending, o.earnings_paid, o.earnings_paid, 'order', o.id, reason, JSON.stringify({ orderNo: o.order_no }), 'completed', now()]);
  }
  if (o.payment_status === 'paid') {
    db.run("UPDATE orders SET payment_status='refunded', updated_at=? WHERE id=?", [now(), o.id]);
  }
  db.run('INSERT INTO order_events (order_id, status, note, created_at) VALUES (?,?,?,?)', [o.id, 'refunded', reason, now()]);
}

r.post('/shop/orders/:id/cancel', auth.requireAuth, (req, res) => {
  const o = db.get('SELECT * FROM orders WHERE id=? AND user_id=?', [req.params.id, req.user.id]);
  if (!o) fail(404, 'Order not found');
  if (!['new', 'confirmed'].includes(o.status)) fail(400, `Order cannot be cancelled once it is ${o.status}`);
  db.tx(() => {
    for (const it of db.all('SELECT * FROM order_items WHERE order_id=?', [o.id])) {
      if (it.product_id) db.run('UPDATE products SET stock=stock+? WHERE id=?', [it.qty, it.product_id]);
    }
    refundOrderInTx(o, o.total_usd, req.user.gender === 'female' && o.user_id ? (req.user.full_name + ' cancelled the order') : 'Order cancelled by customer');
    db.run("UPDATE orders SET status='cancelled', updated_at=? WHERE id=?", [now(), o.id]);
  });
  res.json({ ok: true, order: decorateOrder(db.get('SELECT * FROM orders WHERE id=?', [o.id])) });
});

r.post('/shop/orders/:id/return', auth.requireAuth, (req, res) => {
  const o = db.get('SELECT * FROM orders WHERE id=? AND user_id=?', [req.params.id, req.user.id]);
  if (!o) fail(404, 'Order not found');
  const cfg = settings.get('shopping') || {};
  if (cfg.returnsEnabled === false) fail(403, 'Returns are disabled by admin');
  if (o.status !== 'delivered') fail(400, 'Only delivered orders can request a return');
  const reason = clampStr((req.body || {}).reason, 300);
  if (!reason) fail(400, 'Return reason is required');
  db.run("UPDATE orders SET status='return_requested', updated_at=? WHERE id=?", [now(), o.id]);
  db.run('INSERT INTO order_events (order_id, status, note, created_at) VALUES (?,?,?,?)', [o.id, 'return_requested', reason, now()]);
  notify.notify(req.user.id, 'Shopping', 'Return requested', `Your return request for ${o.order_no} is under review.`, { orderId: o.id });
  res.json({ ok: true, order: decorateOrder(db.get('SELECT * FROM orders WHERE id=?', [o.id])) });
});

module.exports = r;
module.exports.refundOrderInTx = refundOrderInTx;
module.exports.decorateOrder = decorateOrder;
