'use strict';
// Female creator module: KYC, live face verification (camera session, never gallery uploads),
// creator dashboard (computed from the wallet ledger), creator level sync.
const express = require('express');
const db = require('../db');
const auth = require('../auth');
const ledger = require('../ledger');
const settings = require('../settings');
const uploads = require('../uploads');
const notify = require('../notify');
const { uuid, now, clampStr, toInt, json, fail, ageFrom, encrypt, mask, sha256, round2 } = require('../util');

const r = express.Router();

// ---------- Creator level sync (admin-defined thresholds & commission) ----------
function syncCreatorLevel(userId) {
  const u = db.get('SELECT * FROM users WHERE id=?', [userId]);
  if (!u) return null;
  const w = ledger.wallet(userId);
  const levels = db.all('SELECT * FROM creator_levels WHERE is_active=1 ORDER BY min_earnings_usd ASC, sort ASC');
  let level = null;
  for (const l of levels) if (Number(w.earnings_lifetime) >= Number(l.min_earnings_usd)) level = l;
  if (!level && levels.length) level = levels[0];
  const verified = u.kyc_status === 'approved' && u.face_status === 'approved' ? 1 : 0;
  db.run('UPDATE users SET creator_level_id=?, verified_creator=?, updated_at=? WHERE id=?', [level ? level.id : null, verified, now(), userId]);
  return level;
}

function decorateLevel(l) { return l ? { id: l.id, name: l.name, minEarningsUsd: l.min_earnings_usd, commissionPercent: l.commission_percent, benefits: json(l.benefits, {}) } : null; }

r.get('/creator/dashboard', auth.requireAuth, auth.requireCapability('canEarn'), (req, res) => {
  const level = syncCreatorLevel(req.user.id);
  const summary = ledger.earningsSummary(req.user.id);
  const levels = db.all('SELECT * FROM creator_levels WHERE is_active=1 ORDER BY min_earnings_usd ASC, sort ASC');
  const next = levels.find(l => Number(l.min_earnings_usd) > Number(ledger.wallet(req.user.id).earnings_lifetime));
  const tx = ledger.history(req.user.id, { limit: 15, currency: 'usd' });
  const live = db.get('SELECT * FROM live_streams WHERE creator_id=? ORDER BY started_at DESC LIMIT 1', [req.user.id]);
  res.json({
    summary,
    level: decorateLevel(level),
    nextLevel: next ? { ...decorateLevel(next), remainingUsd: round2(Math.max(0, Number(next.min_earnings_usd) - summary.totalEarnings)) } : null,
    levels: levels.map(decorateLevel),
    verifiedCreator: Boolean(req.user.verified_creator), kycStatus: req.user.kyc_status, faceStatus: req.user.face_status,
    counts: {
      posts: (db.get('SELECT COUNT(*) AS c FROM posts WHERE user_id=?', [req.user.id]) || { c: 0 }).c,
      reels: (db.get('SELECT COUNT(*) AS c FROM reels WHERE user_id=?', [req.user.id]) || { c: 0 }).c,
      giftsReceived: (db.get('SELECT COUNT(*) AS c FROM gift_transactions WHERE recipient_id=?', [req.user.id]) || { c: 0 }).c,
      messagesEarned: (db.get("SELECT COUNT(*) AS c FROM messages WHERE is_paid=1 AND net_usd>0 AND conversation_id IN (SELECT id FROM conversations WHERE user_a=? OR user_b=?)", [req.user.id, req.user.id]) || { c: 0 }).c
    },
    recentEarnings: tx.filter(t => t.currency === 'usd'),
    lastLive: live || null
  });
});

// ---------- KYC ----------
r.get('/kyc/status', auth.requireAuth, auth.requireCapability('canKyc'), (req, res) => {
  const rows = db.all('SELECT * FROM kyc_records WHERE user_id=? ORDER BY created_at DESC LIMIT 10', [req.user.id]);
  res.json({
    kycStatus: req.user.kyc_status, faceStatus: req.user.face_status, verifiedCreator: Boolean(req.user.verified_creator),
    current: rows[0] ? publicKyc(rows[0]) : null,
    history: rows.map(publicKyc),
    config: { minAge: Number((settings.get('kyc') || {}).minAge || 18), allowDocumentUpload: (settings.get('kyc') || {}).allowDocumentUpload !== false, requiredForWithdraw: (settings.get('kyc') || {}).requiredForWithdraw !== false }
  });
});
function publicKyc(k) {
  return { id: k.id, legalName: k.legal_name, dob: k.dob, countryId: k.country_id, idType: k.id_type, idNumberMasked: mask(require('../util').decrypt(k.id_number_enc)), idImageUrl: k.id_image_url, status: k.status, rejectionReason: k.rejection_reason, createdAt: k.created_at, reviewedAt: k.reviewed_at };
}

r.post('/kyc/submit', auth.requireAuth, auth.requireCapability('canKyc'), (req, res) => {
  const cfg = settings.get('kyc') || {};
  const pending = db.get("SELECT id FROM kyc_records WHERE user_id=? AND status='pending'", [req.user.id]);
  if (pending) fail(409, 'Your KYC is already under review');
  const b = req.body || {};
  const legalName = clampStr(b.legalName, 120);
  const dob = clampStr(b.dob, 20);
  const age = ageFrom(dob);
  if (!legalName || legalName.length < 3) fail(400, 'Legal name is required');
  if (age === null || age < 0) fail(400, 'Valid date of birth is required');
  if (age < Number(cfg.minAge || 18)) fail(400, `You must be at least ${cfg.minAge || 18} years old to submit KYC`);
  const idType = ['nid', 'passport', 'driving_license', 'other'].includes(b.idType) ? b.idType : 'nid';
  const idNumber = clampStr(b.idNumber, 60);
  if (idNumber.length < 5) fail(400, 'Valid identity document number is required');
  const countryId = toInt(b.countryId, req.user.country_id || 0) || null;
  if (!countryId || !db.get('SELECT id FROM countries WHERE id=?', [countryId])) fail(400, 'Select your country');

  let idImageUrl = null;
  if (b.idImageDataUrl) {
    if (cfg.allowDocumentUpload === false) fail(403, 'Document image upload is disabled by admin');
    const saved = uploads.saveDataUrl(req.user.id, 'kyc', b.idImageDataUrl, `kyc_${idType}`);
    idImageUrl = saved.url; // private URL, served only to owner / authorized reviewer
  }
  const id = uuid();
  db.run('INSERT INTO kyc_records (id, user_id, legal_name, dob, country_id, id_type, id_number_enc, id_image_url, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [id, req.user.id, legalName, dob, countryId, idType, encrypt(idNumber), idImageUrl, 'pending', now()]);
  db.run("UPDATE users SET kyc_status='pending', updated_at=? WHERE id=?", [now(), req.user.id]);
  notify.notify(req.user.id, 'KYC', 'KYC submitted', 'Your identity documents are under review. You will be notified once reviewed.', { kycId: id });
  res.json({ ok: true, record: publicKyc(db.get('SELECT * FROM kyc_records WHERE id=?', [id])) });
});

// ---------- Live Face Verification (camera session + challenges + server liveness heuristic) ----------
const CHALLENGES = ['face_forward', 'turn_left', 'turn_right', 'blink_twice', 'smile', 'face_forward_close'];

r.get('/face/status', auth.requireAuth, auth.requireCapability('canKyc'), (req, res) => {
  const rows = db.all('SELECT * FROM face_sessions WHERE user_id=? ORDER BY created_at DESC LIMIT 10', [req.user.id]);
  const shape = s => ({ id: s.id, status: s.status, livenessPassed: Boolean(s.liveness_passed), challenges: json(s.challenges, []), captureCount: (json(s.captures, [])).length, rejectionReason: s.rejection_reason, createdAt: s.created_at, reviewedAt: s.reviewed_at });
  res.json({ faceStatus: req.user.face_status, current: rows[0] ? shape(rows[0]) : null, history: rows.map(shape), enabled: settings.featureEnabled('faceVerification') });
});

r.post('/face/start', auth.requireAuth, auth.requireCapability('canKyc'), (req, res) => {
  if (!settings.featureEnabled('faceVerification')) fail(403, 'Face verification is currently disabled by admin', 'feature_disabled');
  if (req.user.kyc_status !== 'approved') fail(403, 'KYC must be approved before starting Face Verification', 'kyc_required');
  const inProgress = db.all("SELECT * FROM face_sessions WHERE user_id=? AND status='in_progress' ORDER BY created_at DESC", [req.user.id]);
  for (const s of inProgress) db.run("UPDATE face_sessions SET status='expired' WHERE id=?", [s.id]);
  const id = uuid();
  const shuffled = [...CHALLENGES].sort(() => Math.random() - 0.5).slice(0, 4);
  const token = uuid();
  db.run('INSERT INTO face_sessions (id, user_id, token, captures, challenges, status, created_at) VALUES (?,?,?,?,?,?,?)',
    [id, req.user.id, token, '[]', JSON.stringify(shuffled), 'in_progress', now()]);
  res.json({ sessionId: id, token, challenges: shuffled, instructions: 'Allow camera access and follow each on-screen prompt. Frames are captured live from your camera — gallery uploads are not accepted.' });
});

r.post('/face/:id/capture', auth.requireAuth, auth.requireCapability('canKyc'), (req, res) => {
  const s = db.get('SELECT * FROM face_sessions WHERE id=? AND user_id=?', [req.params.id, req.user.id]);
  if (!s) fail(404, 'Verification session not found');
  if (s.status !== 'in_progress') fail(409, `Session is ${s.status}`);
  const frames = Array.isArray((req.body || {}).frames) ? req.body.frames.slice(0, 10) : [];
  if (!frames.length) fail(400, 'No live frames received');
  const captures = json(s.captures, []);
  const hashes = new Set(captures.map(c => c.hash));
  for (let i = 0; i < frames.length; i++) {
    const dataUrl = String(frames[i] || '');
    if (!/^data:image\/(jpeg|png|webp);base64,/i.test(dataUrl)) fail(400, 'Invalid camera frame');
    if (dataUrl.length > 900_000) fail(413, 'Camera frame too large');
    const h = sha256(dataUrl).slice(0, 24);
    const saved = uploads.saveDataUrl(req.user.id, 'face', dataUrl, `face_${i}`);
    hashes.add(h);
    captures.push({ url: saved.url, uploadId: saved.id, hash: h, challenge: clampStr((req.body || {}).challenge, 40), at: now() });
  }
  db.run('UPDATE face_sessions SET captures=? WHERE id=?', [JSON.stringify(captures), s.id]);
  res.json({ ok: true, captures: captures.length, distinctFrames: hashes.size });
});

r.post('/face/:id/complete', auth.requireAuth, auth.requireCapability('canKyc'), (req, res) => {
  const s = db.get('SELECT * FROM face_sessions WHERE id=? AND user_id=?', [req.params.id, req.user.id]);
  if (!s) fail(404, 'Verification session not found');
  if (s.status !== 'in_progress') fail(409, `Session is ${s.status}`);
  const captures = json(s.captures, []);
  const challenges = json(s.challenges, []);
  const distinct = new Set(captures.map(c => c.hash)).size;
  const durationSec = (Date.now() - new Date(s.created_at).getTime()) / 1000;
  // Heuristic liveness check: multiple distinct live frames across distinct prompts over time.
  const covered = new Set(captures.map(c => c.challenge).filter(Boolean));
  const liveness = distinct >= Math.min(3, challenges.length) && covered.size >= Math.min(3, challenges.length) && durationSec >= 2.5;
  db.run("UPDATE face_sessions SET liveness_passed=?, status='pending' WHERE id=?", [liveness ? 1 : 0, s.id]);
  db.run("UPDATE users SET face_status='pending', updated_at=? WHERE id=?", [now(), req.user.id]);
  notify.notify(req.user.id, 'KYC', 'Face verification submitted', 'Your live Face Verification session is awaiting review.', { sessionId: s.id });
  res.json({ ok: true, livenessPassed: liveness, status: 'pending', distinctFrames: distinct, durationSec: Math.round(durationSec) });
});

module.exports = r;
module.exports.syncCreatorLevel = syncCreatorLevel;
module.exports.publicKyc = publicKyc;
