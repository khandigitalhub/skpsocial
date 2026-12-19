'use strict';
const express = require('express');
const db = require('../db');
const auth = require('../auth');
const ledger = require('../ledger');
const settings = require('../settings');
const notify = require('../notify');
const { uuid, now, isEmail, isUsername, ageFrom, clampStr, json, fail, randomCode, toInt } = require('../util');

const r = express.Router();

function findByIdentifier(identifier) {
  const id = String(identifier || '').trim();
  if (!id) return null;
  return db.get('SELECT * FROM users WHERE lower(username)=lower(?) OR lower(email)=lower(?) OR phone=?', [id, id, id]);
}

r.post('/auth/register', (req, res) => {
  const reg = settings.get('registration') || {};
  if (!reg.allowRegistration) fail(403, 'New registrations are temporarily closed by admin');
  const b = req.body || {};
  const fullName = clampStr(b.fullName, 80);
  const username = clampStr(b.username, 24).toLowerCase();
  const email = clampStr(b.email, 120).toLowerCase();
  const phone = clampStr(b.phone, 20);
  const gender = b.gender === 'female' ? 'female' : b.gender === 'male' ? 'male' : null;
  const password = String(b.password || '');
  if (!fullName || fullName.length < 2) fail(400, 'Full name is required');
  if (!isUsername(username)) fail(400, 'Username must be 3–24 characters (letters, numbers, underscore)');
  if (!gender) fail(400, 'Gender must be Male or Female');
  if (password.length < 6) fail(400, 'Password must be at least 6 characters');
  if (String(b.confirmPassword ?? password) !== password) fail(400, 'Password confirmation does not match');
  if (!email && !phone) fail(400, 'Email or phone is required');
  if (email && !isEmail(email)) fail(400, 'Invalid email address');
  if (!b.agreeTerms) fail(400, 'You must agree to the Terms & Privacy Policy');
  const age = ageFrom(b.dob);
  if (age === null) fail(400, 'Date of birth is required');
  const minAge = Number((settings.get('kyc') || {}).minAge || 18);
  if (age < minAge) fail(403, `You must be at least ${minAge} years old to register on SKP`);
  if (age > 100) fail(400, 'Invalid date of birth');

  if (db.get('SELECT id FROM users WHERE lower(username)=lower(?)', [username])) fail(409, 'This username is already taken');
  if (email && db.get('SELECT id FROM users WHERE lower(email)=lower(?)', [email])) fail(409, 'An account with this email already exists');
  if (phone && db.get('SELECT id FROM users WHERE phone=?', [phone])) fail(409, 'An account with this phone number already exists');

  const app = settings.get('app') || {};
  let country = b.countryId ? db.get('SELECT * FROM countries WHERE id=? AND is_active=1', [toInt(b.countryId)]) : null;
  if (!country) country = db.get('SELECT * FROM countries WHERE code=?', [app.defaultCountryCode || 'BD']);
  if (!country) fail(400, 'Please select a valid country');

  // Validate the location chain against the database (server-side, parent-child checked).
  let division = null, district = null, upazila = null;
  if (b.divisionId) {
    division = db.get('SELECT * FROM locations WHERE id=? AND country_id=? AND is_active=1', [toInt(b.divisionId), country.id]);
    if (!division) fail(400, 'Selected division/state is invalid for this country');
  }
  if (b.districtId) {
    district = db.get('SELECT * FROM locations WHERE id=? AND country_id=? AND is_active=1', [toInt(b.districtId), country.id]);
    if (!district || (division && district.parent_id !== division.id)) fail(400, 'Selected district does not belong to the selected division/state');
  }
  if (b.upazilaId) {
    upazila = db.get('SELECT * FROM locations WHERE id=? AND country_id=? AND is_active=1', [toInt(b.upazilaId), country.id]);
    if (!upazila || (district && upazila.parent_id !== district.id)) fail(400, 'Selected upazila/city does not belong to the selected district');
  }
  if (!division && !district && !clampStr(b.village || b.street || b.address, 120)) fail(400, 'Primary location or address is required');

  // Referral code lookup
  let referrer = null;
  if (b.referralCode) {
    referrer = db.get('SELECT * FROM users WHERE upper(referral_code)=upper(?)', [clampStr(b.referralCode, 20)]);
    if (!referrer) fail(400, 'Invalid referral code');
  }

  const id = uuid();
  const t = now();
  db.run(`INSERT INTO users (id, full_name, username, email, phone, password_hash, gender, role, status, country_id, division_id, district_id, upazila_id,
      address_village, address_road, address_house, address_block, address_landmark, address_postal, address_extra, dob, referral_code, referred_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,'user','active',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [id, fullName, username, email || null, phone || null, auth.hashPassword(password), gender, country.id,
      division ? division.id : null, district ? district.id : null, upazila ? upazila.id : null,
      clampStr(b.village || b.address, 160), clampStr(b.road || b.street, 160), clampStr(b.house, 60), clampStr(b.block, 60), clampStr(b.landmark, 160), clampStr(b.postalCode, 20), clampStr(b.extraAddress, 300),
      String(b.dob).slice(0, 10), null, referrer ? referrer.id : null, t, t]);
  ledger.ensureWallet(id);
  const refCode = auth.ensureReferralCode(id);
  db.run('UPDATE users SET referral_code=? WHERE id=?', [refCode, id]);

  // Save primary address record
  db.run(`INSERT INTO addresses (id, user_id, label, recipient_name, phone, country_id, division_id, district_id, upazila_id, village, road, house, block, landmark, postal_code, extra, is_default, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)`,
    [uuid(), id, 'Primary', fullName, phone || null, country.id, division ? division.id : null, district ? district.id : null, upazila ? upazila.id : null,
      clampStr(b.village || b.address, 160), clampStr(b.road || b.street, 160), clampStr(b.house, 60), clampStr(b.block, 60), clampStr(b.landmark, 160), clampStr(b.postalCode, 20), clampStr(b.extraAddress, 300), t, t]);

  if (referrer) {
    db.run('INSERT INTO referral_records (id, referrer_id, referee_id, status, created_at) VALUES (?,?,?,?,?)', [uuid(), referrer.id, id, 'pending', t]);
    notify.notify(referrer.id, 'Referral', 'New referral joined', `${fullName} (${username}) joined SKP with your referral code. Reward unlocks when they complete the qualifying activity.`, { refereeId: id });
  }

  // Welcome campaign (if any active)
  const welcome = db.get("SELECT * FROM campaigns WHERE is_active=1 AND type='welcome' AND (starts_at IS NULL OR starts_at<=?) AND (ends_at IS NULL OR ends_at>=?)", [t, t]);
  if (welcome) {
    const reward = json(welcome.reward, {});
    if ((!welcome.target_gender || welcome.target_gender === gender) && (!welcome.country_id || welcome.country_id === country.id)) {
      db.run('INSERT INTO campaign_redemptions (campaign_id, user_id, granted, meta, created_at) VALUES (?,?,?,?,?)', [welcome.id, id, 0, '{}', t]);
    }
  }

  auth.createSession(id, req, res);
  auth.recordLogin(username, req, true, false, id);
  notify.notify(id, 'Security', 'Welcome to SKP', 'Your account is ready. Complete your profile to get started.', {});
  const user = db.get('SELECT * FROM users WHERE id=?', [id]);
  res.json({ user: auth.privateUser(user), referralCode: refCode });
});

r.post('/auth/login', (req, res) => {
  const b = req.body || {};
  const identifier = clampStr(b.identifier, 120);
  const password = String(b.password || '');
  if (!identifier || !password) fail(400, 'Identifier and password are required');
  if (auth.isRateLimited(identifier, req)) fail(429, 'Too many failed attempts. Please try again later.', 'rate_limited');
  // Phone-based login is admin-controlled
  if (/^\+?[0-9]{6,15}$/.test(identifier) && !settings.featureEnabled('phoneLogin')) fail(403, 'Phone-number login is currently disabled by admin');
  const user = findByIdentifier(identifier);
  if (!user || !auth.checkPassword(password, user.password_hash)) {
    auth.noteFailedLogin(identifier, req);
    auth.recordLogin(identifier, req, false, false, user ? user.id : null);
    fail(401, 'Invalid credentials');
  }
  auth.clearLoginAttempts(identifier, req);
  if (user.status === 'suspended') fail(403, 'This account is suspended. You can appeal from the Help section.');
  if (user.status === 'deactivated' || user.status === 'deleted_requested') fail(403, 'This account is deactivated');
  // Suspicious login detection: new IP relative to history
  const prev = db.get('SELECT DISTINCT ip FROM login_history WHERE user_id=? AND success=1 LIMIT 1', [user.id]);
  const suspicious = Boolean(prev && prev.ip && prev.ip !== auth.clientIp(req));
  auth.createSession(user.id, req, res);
  auth.recordLogin(identifier, req, true, suspicious, user.id);
  if (suspicious) notify.notify(user.id, 'Security', 'New login detected', `A login to your SKP account was detected from a new IP address (${auth.clientIp(req)}). If this wasn't you, change your password immediately.`, {});
  res.json({ user: auth.privateUser(user), suspicious });
});

r.post('/auth/admin/login', (req, res) => {
  const b = req.body || {};
  const identifier = clampStr(b.username || b.identifier, 120);
  const password = String(b.password || '');
  if (auth.isRateLimited('admin:' + identifier, req)) fail(429, 'Too many attempts. Try again later.');
  const user = findByIdentifier(identifier);
  if (!user || user.role !== 'admin' || !auth.checkPassword(password, user.password_hash)) {
    auth.noteFailedLogin('admin:' + identifier, req);
    auth.recordLogin(identifier, req, false, false, user ? user.id : null);
    fail(401, 'Invalid admin credentials');
  }
  auth.clearLoginAttempts('admin:' + identifier, req);
  auth.createSession(user.id, req, res);
  auth.recordLogin(identifier, req, true, false, user.id);
  res.json({ user: auth.privateUser(user), mustChangePassword: Boolean(user.must_change_password) });
});

r.post('/auth/logout', (req, res) => {
  auth.destroySession(auth.readToken(req));
  res.clearCookie(auth.COOKIE, { path: '/' });
  res.json({ ok: true });
});

r.get('/auth/me', auth.requireAuth, (req, res) => {
  const user = db.get('SELECT * FROM users WHERE id=?', [req.user.id]);
  res.json({ user: auth.privateUser(user), unreadNotifications: notify.unreadCount(user.id) });
});

r.post('/auth/change-password', auth.requireAuth, (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!auth.checkPassword(currentPassword, req.user.password_hash)) fail(400, 'Current password is incorrect');
  if (!newPassword || String(newPassword).length < 6) fail(400, 'New password must be at least 6 characters');
  if (String(newPassword) === String(currentPassword)) fail(400, 'New password must be different');
  db.run('UPDATE users SET password_hash=?, must_change_password=0, updated_at=? WHERE id=?', [auth.hashPassword(newPassword), now(), req.user.id]);
  // revoke other sessions
  const token = auth.readToken(req);
  db.run('UPDATE sessions SET revoked=1 WHERE user_id=? AND token_hash!=?', [req.user.id, require('../util').sha256(token || '')]);
  db.run('INSERT INTO audit_logs (admin_id, admin_name, action, target_type, target_id, meta, ip, created_at) VALUES (?,?,?,?,?,?,?,?)',
    [req.user.id, req.user.username, 'password_changed', 'user', req.user.id, '{}', auth.clientIp(req), now()]);
  res.json({ ok: true });
});

r.post('/auth/forgot-password', (req, res) => {
  const identifier = clampStr((req.body || {}).identifier, 120);
  if (!identifier) fail(400, 'Enter your email, username or phone');
  const user = findByIdentifier(identifier);
  const requestId = randomCode(10);
  if (user) {
    const code = randomCode(8);
    db.run("INSERT OR REPLACE INTO app_texts (key, value, updated_at, updated_by) VALUES (?,?,?,?)",
      [`pwreset:${requestId}`, JSON.stringify({ userId: user.id, identifier, code, expiresAt: new Date(Date.now() + 3600_000).toISOString() }), now(), 'system']);
    notify.notify(user.id, 'Security', 'Password reset requested', 'A password reset request was created for your account. An administrator will verify and issue a reset code.', { requestId });
  }
  res.json({ ok: true, requestId, message: 'Reset request received. An administrator will verify your identity and issue a one-time reset code to you.' });
});

r.post('/auth/reset-password', (req, res) => {
  const { requestId, code, newPassword } = req.body || {};
  if (!requestId || !code || !newPassword) fail(400, 'Reset code and new password are required');
  if (String(newPassword).length < 6) fail(400, 'New password must be at least 6 characters');
  const row = db.get('SELECT * FROM app_texts WHERE key=?', [`pwreset:${requestId}`]);
  if (!row) fail(404, 'Reset request not found');
  const data = json(row.value, {});
  if (data.code !== String(code) || new Date(data.expiresAt).getTime() < Date.now()) fail(400, 'Invalid or expired reset code');
  db.run('UPDATE users SET password_hash=?, must_change_password=0, updated_at=? WHERE id=?', [auth.hashPassword(newPassword), now(), data.userId]);
  db.run('DELETE FROM app_texts WHERE key=?', [`pwreset:${requestId}`]);
  db.run('UPDATE sessions SET revoked=1 WHERE user_id=?', [data.userId]);
  res.json({ ok: true });
});

r.get('/auth/sessions', auth.requireAuth, (req, res) => {
  const rows = db.all('SELECT id, ip, user_agent, created_at, expires_at, revoked FROM sessions WHERE user_id=? ORDER BY created_at DESC LIMIT 20', [req.user.id]);
  res.json({ sessions: rows.map(s => ({ ...s, current: s.id === req.session.id })) });
});
r.post('/auth/sessions/:id/revoke', auth.requireAuth, (req, res) => {
  db.run('UPDATE sessions SET revoked=1 WHERE id=? AND user_id=?', [req.params.id, req.user.id]);
  res.json({ ok: true });
});
r.get('/auth/login-history', auth.requireAuth, (req, res) => {
  res.json({ history: db.all('SELECT identifier, ip, user_agent, success, suspicious, created_at FROM login_history WHERE user_id=? ORDER BY created_at DESC LIMIT 30', [req.user.id]) });
});

r.post('/auth/deactivate', auth.requireAuth, (req, res) => {
  db.run("UPDATE users SET status=? WHERE id=?", ['deactivated', req.user.id]);
  db.run('UPDATE sessions SET revoked=1 WHERE user_id=?', [req.user.id]);
  res.json({ ok: true });
});
r.post('/auth/delete-request', auth.requireAuth, (req, res) => {
  db.run("UPDATE users SET status=? WHERE id=?", ['deleted_requested', req.user.id]);
  db.run("INSERT INTO audit_logs (admin_id, admin_name, action, target_type, target_id, meta, ip, created_at) VALUES (?,?,?,?,?,?,?,?)",
    [req.user.id, req.user.username, 'account_deletion_requested', 'user', req.user.id, '{}', auth.clientIp(req), now()]);
  res.json({ ok: true, message: 'Deletion request submitted. An administrator will review it.' });
});

r.post('/auth/reactivate', (req, res) => {
  const { identifier, password } = req.body || {};
  const user = findByIdentifier(identifier);
  if (!user || !auth.checkPassword(password, user.password_hash)) fail(401, 'Invalid credentials');
  if (user.status === 'deactivated') db.run("UPDATE users SET status='active' WHERE id=?", [user.id]);
  auth.createSession(user.id, req, res);
  res.json({ user: auth.privateUser(db.get('SELECT * FROM users WHERE id=?', [user.id])) });
});

r.patch('/auth/profile', auth.requireAuth, (req, res) => {
  const b = req.body || {};
  const u = req.user;
  const fullName = b.fullName !== undefined ? clampStr(b.fullName, 80) : u.full_name;
  if (!fullName) fail(400, 'Full name is required');
  let bio = u.bio, education = u.education, occupation = u.occupation;
  if (b.bio !== undefined) {
    bio = clampStr(b.bio, 300);
    const m = require('../moderation').scanText(bio, { context: 'profile', userId: u.id });
    if (m.blocked) fail(400, m.reason, 'moderation_blocked');
  }
  if (b.education !== undefined) education = clampStr(b.education, 120);
  if (b.occupation !== undefined) occupation = clampStr(b.occupation, 120);
  const privacyShowLocation = b.privacyShowLocation !== undefined ? clampStr(b.privacyShowLocation, 12) : u.privacy_show_location;
  if (!['exact', 'district', 'country', 'none'].includes(privacyShowLocation)) fail(400, 'Invalid location privacy option');
  const showDob = b.privacyShowDob !== undefined ? (b.privacyShowDob ? 1 : 0) : u.privacy_show_dob;
  const emoji = b.avatarEmoji !== undefined ? clampStr(b.avatarEmoji, 8) : u.avatar_emoji;
  const avatarUrl = b.avatarUrl !== undefined ? clampStr(b.avatarUrl, 300) : u.avatar_url;

  // Address update (validated against country hierarchy)
  let { country_id, division_id, district_id, upazila_id } = u;
  const countryId = b.countryId !== undefined ? toInt(b.countryId, u.country_id) : u.country_id;
  if (b.countryId !== undefined) {
    const c = db.get('SELECT * FROM countries WHERE id=? AND is_active=1', [countryId]);
    if (!c) fail(400, 'Invalid country');
    if (countryId !== u.country_id) { country_id = countryId; division_id = null; district_id = null; upazila_id = null; }
  }
  const divId = b.divisionId !== undefined ? (b.divisionId ? toInt(b.divisionId) : null) : division_id;
  const distId = b.districtId !== undefined ? (b.districtId ? toInt(b.districtId) : null) : district_id;
  const upaId = b.upazilaId !== undefined ? (b.upazilaId ? toInt(b.upazilaId) : null) : upazila_id;
  if (divId !== division_id) district_id = null, upazila_id = null;
  if (divId) {
    const d = db.get('SELECT * FROM locations WHERE id=? AND country_id=? AND is_active=1', [divId, country_id]);
    if (!d) fail(400, 'Invalid division/state');
    division_id = d.id;
  } else if (b.divisionId !== undefined) division_id = null;
  if (distId && divId) {
    const d = db.get('SELECT * FROM locations WHERE id=? AND country_id=? AND parent_id=? AND is_active=1', [distId, country_id, divId]);
    if (!d) fail(400, 'District does not belong to selected division/state');
    district_id = d.id; upazila_id = null;
  }
  if (upaId && distId) {
    const d = db.get('SELECT * FROM locations WHERE id=? AND country_id=? AND parent_id=? AND is_active=1', [upaId, country_id, distId]);
    if (!d) fail(400, 'Upazila/city does not belong to selected district');
    upazila_id = d.id;
  }
  const street = b.street !== undefined ? clampStr(b.street, 160) : u.address_village;
  const road = b.road !== undefined ? clampStr(b.road, 160) : u.address_road;
  const house = b.house !== undefined ? clampStr(b.house, 60) : u.address_house;
  const block = b.block !== undefined ? clampStr(b.block, 60) : u.address_block;
  const landmark = b.landmark !== undefined ? clampStr(b.landmark, 160) : u.address_landmark;
  const postal = b.postalCode !== undefined ? clampStr(b.postalCode, 20) : u.address_postal;
  const extra = b.extraAddress !== undefined ? clampStr(b.extraAddress, 300) : u.address_extra;

  db.run(`UPDATE users SET full_name=?, bio=?, education=?, occupation=?, privacy_show_location=?, privacy_show_dob=?, avatar_emoji=?, avatar_url=?,
      country_id=?, division_id=?, district_id=?, upazila_id=?, address_village=?, address_road=?, address_house=?, address_block=?, address_landmark=?, address_postal=?, address_extra=?, updated_at=? WHERE id=?`,
    [fullName, bio, education, occupation, privacyShowLocation, showDob, emoji, avatarUrl, country_id, division_id, district_id, upazila_id, street, road, house, block, landmark, postal, extra, now(), u.id]);
  const fresh = db.get('SELECT * FROM users WHERE id=?', [u.id]);
  res.json({ user: auth.privateUser(fresh) });
});

r.post('/auth/avatar', auth.requireAuth, async (req, res) => {
  const uploads = require('../uploads');
  const up = await uploads.saveDataUrl(req.user.id, 'avatar', (req.body || {}).dataUrl, 'avatar');
  db.run('UPDATE users SET avatar_url=?, updated_at=? WHERE id=?', [up.url, now(), req.user.id]);
  res.json({ url: up.url, user: auth.privateUser(db.get('SELECT * FROM users WHERE id=?', [req.user.id])) });
});

module.exports = r;
