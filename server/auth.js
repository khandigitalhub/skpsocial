'use strict';
const bcrypt = require('bcryptjs');
const db = require('./db');
const settings = require('./settings');
const { uuid, now, sha256, randomToken, json, fail, randomCode } = require('./util');

const COOKIE = 'skp_session';

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function hashPassword(p) { return bcrypt.hashSync(p, 10); }
function checkPassword(p, h) { try { return bcrypt.compareSync(String(p), String(h)); } catch { return false; } }

function createSession(userId, req, res) {
  const days = Number(settings.get('security').sessionDays || 14);
  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + days * 86400_000).toISOString();
  const ip = clientIp(req);
  db.run('INSERT INTO sessions (id, user_id, token_hash, ip, user_agent, created_at, expires_at) VALUES (?,?,?,?,?,?,?)',
    [uuid(), userId, sha256(token), ip, String(req.headers['user-agent'] || '').slice(0, 200), now(), expiresAt]);
  res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: isSecure(req), maxAge: days * 86400_000, path: '/' });
  db.run('UPDATE users SET last_login_at=?, last_seen_at=? WHERE id=?', [now(), now(), userId]);
  return token;
}

function isSecure(req) {
  return req.secure || String(req.headers['x-forwarded-proto'] || '').includes('https');
}
function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim().slice(0, 60);
}

function destroySession(token) {
  if (!token) return;
  db.run('UPDATE sessions SET revoked=1 WHERE token_hash=?', [sha256(token)]);
}

function readToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return parseCookies(req)[COOKIE] || null;
}

function userFromToken(token) {
  if (!token) return null;
  const s = db.get('SELECT * FROM sessions WHERE token_hash=?', [sha256(token)]);
  if (!s || s.revoked) return null;
  if (new Date(s.expires_at).getTime() < Date.now()) return null;
  const u = db.get('SELECT * FROM users WHERE id=?', [s.user_id]);
  if (!u) return null;
  return { user: u, session: s };
}

function attachUser(req, res, next) {
  const token = readToken(req);
  const found = userFromToken(token);
  if (found) {
    req.user = found.user;
    req.session = found.session;
    if (found.user.status === 'suspended') {
      const until = found.user.suspended_until ? new Date(found.user.suspended_until).getTime() : Infinity;
      if (until < Date.now()) {
        db.run("UPDATE users SET status='active', suspended_until=NULL WHERE id=?", [found.user.id]);
        req.user.status = 'active';
      }
    }
    db.run('UPDATE users SET last_seen_at=? WHERE id=?', [now(), found.user.id]);
  }
  next();
}

function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Authentication required', code: 'unauthenticated' });
  if (req.user.status === 'suspended') {
    return res.status(403).json({ error: 'Your account is suspended. Contact support to appeal.', code: 'suspended' });
  }
  if (req.user.status === 'deactivated' || req.user.status === 'deleted_requested') {
    return res.status(403).json({ error: 'This account is deactivated.', code: 'deactivated' });
  }
  next();
}
function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Authentication required', code: 'unauthenticated' });
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin access required', code: 'forbidden' });
  next();
}
function adminCan(user, permission) {
  if (!user || user.role !== 'admin') return false;
  if (!user.admin_role_id) return true;
  const role = db.get('SELECT permissions FROM admin_roles WHERE id=?', [user.admin_role_id]);
  const perms = json(role && role.permissions, []);
  return perms.includes('*') || perms.includes(permission);
}
function requirePermission(permission) {
  return (req, res, next) => {
    if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
    if (!adminCan(req.user, permission)) return res.status(403).json({ error: `Missing permission: ${permission}` });
    next();
  };
}

// Gender + role-based capability check, enforced server-side for every protected action.
function can(user, capability) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const perms = (settings.get('genderPermissions') || {})[user.gender] || {};
  return perms[capability] === true;
}
function requireCapability(capability) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (!can(req.user, capability)) {
      return res.status(403).json({ error: `Your account type is not allowed to use this feature (${capability})`, code: 'capability_denied' });
    }
    next();
  };
}
function requireFemaleRole(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Authentication required' });
  if (req.user.role !== 'admin' && req.user.gender !== 'female') {
    return res.status(403).json({ error: 'This area is available to female creator accounts only', code: 'female_only' });
  }
  next();
}

function featureGuard(name) {
  return (req, res, next) => {
    if (!settings.featureEnabled(name)) return res.status(403).json({ error: `Feature "${name}" is currently disabled by admin`, code: 'feature_disabled' });
    next();
  };
}

function recordLogin(identifier, req, success, suspicious = false, userId = null) {
  db.run('INSERT INTO login_history (user_id, identifier, ip, user_agent, success, suspicious, created_at) VALUES (?,?,?,?,?,?,?)',
    [userId, String(identifier).slice(0, 80), clientIp(req), String(req.headers['user-agent'] || '').slice(0, 200), success ? 1 : 0, suspicious ? 1 : 0, now()]);
}
function isRateLimited(identifier, req) {
  const sec = settings.get('security');
  const row = db.get('SELECT * FROM login_attempts WHERE identifier=? AND ip=?', [identifier, clientIp(req)]);
  if (!row) return false;
  const lockoutMs = Number(sec.lockoutMinutes || 15) * 60_000;
  if (Date.now() - new Date(row.last_at).getTime() > lockoutMs) { db.run('DELETE FROM login_attempts WHERE identifier=? AND ip=?', [identifier, clientIp(req)]); return false; }
  return row.count >= Number(sec.maxLoginAttempts || 8);
}
function noteFailedLogin(identifier, req) {
  const ip = clientIp(req);
  const row = db.get('SELECT * FROM login_attempts WHERE identifier=? AND ip=?', [identifier, ip]);
  if (row) db.run('UPDATE login_attempts SET count=count+1, last_at=? WHERE identifier=? AND ip=?', [now(), identifier, ip]);
  else db.run('INSERT INTO login_attempts (identifier, ip, count, last_at) VALUES (?,?,?,?)', [identifier, ip, 1, now()]);
}
function clearLoginAttempts(identifier, req) {
  db.run('DELETE FROM login_attempts WHERE identifier=? AND ip=?', [identifier, clientIp(req)]);
}

function publicUser(u) {
  if (!u) return null;
  const level = u.creator_level_id ? db.get('SELECT * FROM creator_levels WHERE id=?', [u.creator_level_id]) : null;
  const country = u.country_id ? db.get('SELECT name, code FROM countries WHERE id=?', [u.country_id]) : null;
  const div = u.division_id ? db.get('SELECT name FROM locations WHERE id=?', [u.division_id]) : null;
  const dist = u.district_id ? db.get('SELECT name FROM locations WHERE id=?', [u.district_id]) : null;
  const upa = u.upazila_id ? db.get('SELECT name FROM locations WHERE id=?', [u.upazila_id]) : null;
  const base = {
    id: u.id, fullName: u.full_name, username: u.username, gender: u.gender, role: u.role,
    avatarEmoji: u.avatar_emoji, avatarUrl: u.avatar_url, bio: u.bio, education: u.education, occupation: u.occupation,
    country: country ? country.name : null, countryCode: country ? country.code : null,
    division: div ? div.name : null, district: dist ? dist.name : null, upazila: upa ? upa.name : null,
    locationPrivacy: u.privacy_show_location,
    creatorLevel: level ? { id: level.id, name: level.name, commissionPercent: level.commission_percent } : null,
    verifiedCreator: Boolean(u.verified_creator), kycStatus: u.kyc_status, faceStatus: u.face_status,
    status: u.status, createdAt: u.created_at, lastSeenAt: u.last_seen_at,
    referralCode: u.referral_code, mustChangePassword: Boolean(u.must_change_password)
  };
  return base;
}

function privateUser(u) {
  const base = publicUser(u);
  const w = db.get('SELECT * FROM wallets WHERE user_id=?', [u.id]);
  return {
    ...base,
    email: u.email, phone: u.phone, dob: u.privacy_show_dob ? u.dob : u.dob,
    address: {
      village: u.address_village, road: u.address_road, house: u.address_house, block: u.address_block,
      landmark: u.address_landmark, postalCode: u.address_postal, extra: u.address_extra
    },
    wallet: w ? { coinBalance: w.coin_balance, earningsPending: w.earnings_pending, earningsAvailable: w.earnings_available, earningsLifetime: w.earnings_lifetime, usdSpent: w.usd_spent } : null,
    capabilities: (settings.get('genderPermissions') || {})[u.gender] || {},
    permissions: { canPost: can(u, 'canPost'), canKyc: can(u, 'canKyc'), canWithdraw: can(u, 'canWithdraw'), canShop: can(u, 'canShop'), canLive: can(u, 'canLive'), canReel: can(u, 'canReel'), canEarn: can(u, 'canEarn'), canGame: can(u, 'canGame'), canBuyCoins: can(u, 'canBuyCoins'), canMembership: can(u, 'canMembership') }
  };
}

function ensureReferralCode(userId) {
  const u = db.get('SELECT referral_code FROM users WHERE id=?', [userId]);
  if (u && u.referral_code) return u.referral_code;
  let code = `${(db.get('SELECT username FROM users WHERE id=?', [userId])?.username || 'SKP').slice(0, 4).toUpperCase()}${randomCode(4)}`;
  while (db.get('SELECT id FROM users WHERE referral_code=?', [code])) code = `SKP${randomCode(5)}`;
  db.run('UPDATE users SET referral_code=? WHERE id=?', [code, userId]);
  return code;
}

module.exports = {
  COOKIE, parseCookies, hashPassword, checkPassword, createSession, destroySession, readToken,
  attachUser, requireAuth, requireAdmin, requirePermission, adminCan, can, requireCapability,
  requireFemaleRole, featureGuard, recordLogin, isRateLimited, noteFailedLogin, clearLoginAttempts,
  publicUser, privateUser, clientIp, ensureReferralCode, isSecure
};
