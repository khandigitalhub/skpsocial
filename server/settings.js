'use strict';
// Dynamic configuration: every module setting is stored in `settings` (JSON per key) and can be
// changed from the Admin panel without touching source code. Every change is versioned.
const db = require('./db');
const { json, now } = require('./util');

const DEFAULTS = {
  app: {
    name: 'SKP', fullName: 'Shahin Khan Platform', tagline: 'Connect. Create. Earn.',
    defaultLanguage: 'en', supportedLanguages: ['en', 'bn'], currency: 'USD', defaultCountryCode: 'BD',
    maintenanceMode: false, maintenanceMessage: 'SKP is under scheduled maintenance. Please check back soon.'
  },
  features: {
    messaging: true, audioCalls: true, videoCalls: true, live: true, reels: true, shopping: true,
    games: true, membership: true, referral: true, gifts: true, paidMessaging: true,
    faceVerification: true, phoneLogin: false, pushNotifications: false, manualPayment: true,
    femaleShoppingOnEarnings: true, chanceGamesRealReward: false
  },
  genderPermissions: {
    male: { canPost: false, canReel: false, canLive: false, canKyc: false, canWithdraw: false, canShop: false, canEarn: false, canMessage: true, canCall: true, canGift: true, canGame: true, canBuyCoins: true, canMembership: true, canSeeShoppingTab: false },
    female: { canPost: true, canReel: true, canLive: true, canKyc: true, canWithdraw: true, canShop: true, canEarn: true, canMessage: true, canCall: true, canGift: true, canGame: true, canBuyCoins: true, canMembership: true, canSeeShoppingTab: true }
  },
  pricing: {
    messageCoinCharge: 5,
    audioCallCoinsPerSecond: 2,
    videoCallCoinsPerSecond: 4,
    coinUsdRate: 0.01,
    minMessageBalance: 5,
    maxMessagesPerDay: 200
  },
  commission: { gift: 30, message: 30, audioCall: 30, videoCall: 30, liveGift: 30, game: 0, shopping: 0 },
  membership: {
    creatorCompensationEnabled: false,
    creatorCompensationPercent: 50,
    freeCallCreatorPayoutPerSec: 0
  },
  shopping: {
    enabled: true, allowEarningsPayment: true, allowCoinPayment: true,
    coinPaymentRate: 0.01, deliveryFeeUsd: 2, currency: 'USD'
  },
  kyc: { requiredForWithdraw: true, minAge: 18, allowDocumentUpload: true },
  withdraw: {
    minUsd: 5, maxUsdPerRequest: 1000, methods: [
      { key: 'bkash', name: 'bKash', active: true, note: 'Bangladesh mobile wallet' },
      { key: 'nagad', name: 'Nagad', active: true, note: 'Bangladesh mobile wallet' },
      { key: 'bank', name: 'Bank Transfer', active: true, note: 'International / local bank transfer' },
      { key: 'paypal', name: 'PayPal', active: false, note: 'Requires gateway credentials' }
    ]
  },
  referral: { enabled: true, rewardCoins: 100, rewardUses: 'purchase', qualification: 'first_coin_purchase', limitPerUser: 50, requireVerified: false },
  moderation: {
    blockExternalContacts: true, blockLinks: true, blockChatAttachments: true,
    warnThreshold: 1, suspendThreshold: 3, ocrEnabled: false, imageModerationEnabled: false,
    autoHideOnReports: 3
  },
  uploads: { maxImageMb: 5, maxVideoMb: 50, maxVideoSec: 90, allowedImageTypes: ['image/jpeg', 'image/png', 'image/webp'], allowedVideoTypes: ['video/mp4', 'video/webm'] },
  live: { maxDurationMin: 120, minViewersForReward: 0, giftEarningsPercent: 70, allowFemaleViewers: true, creatorMinLevel: 1 },
  calls: { ringTimeoutSec: 40, minBalanceToStart: 1, billingIntervalSec: 1, maxCallMinutes: 60 },
  games: { enabled: true, minAge: 18, mode: 'points', dailyLimitPerUser: 100, maxEntryCoins: 5000 },
  registration: { allowRegistration: true, requireEmailVerification: false, defaultGenderOptions: ['male', 'female'] },
  nav: {
    male: ['home', 'game', 'reels', 'messages', 'profile'],
    female: ['home', 'shopping', 'game', 'reels', 'profile']
  },
  security: { maxLoginAttempts: 8, lockoutMinutes: 15, sessionDays: 14, forceAdminPasswordChange: true }
};

function deepMerge(base, over) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over === undefined ? base : over;
  const out = { ...base };
  for (const k of Object.keys(over || {})) {
    out[k] = (base && typeof base[k] === 'object' && base[k] !== null && !Array.isArray(base[k]))
      ? deepMerge(base[k], over[k]) : over[k];
  }
  return out;
}

let cache = null;

function loadAll() {
  const rows = db.all('SELECT key, value FROM settings');
  const stored = {};
  for (const r of rows) stored[r.key] = json(r.value, {});
  const out = {};
  for (const key of Object.keys(DEFAULTS)) out[key] = deepMerge(DEFAULTS[key], stored[key] || {});
  for (const key of Object.keys(stored)) if (!(key in out)) out[key] = stored[key];
  cache = out;
  return out;
}

function getAll() { if (!cache) loadAll(); return cache; }
function get(key) { return getAll()[key]; }
function set(key, value, adminId) {
  const prev = get(key) || {};
  const next = deepMerge(prev, value || {});
  db.run(
    `INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?,?,?,?)
     ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at, updated_by=excluded.updated_by`,
    [key, JSON.stringify(next), now(), adminId || null]
  );
  const version = (db.get('SELECT COALESCE(MAX(version),0) AS v FROM setting_versions WHERE key=?', [key]) || { v: 0 }).v + 1;
  db.run('INSERT INTO setting_versions (key, version, value, created_by, created_at) VALUES (?,?,?,?,?)',
    [key, version, JSON.stringify(next), adminId || null, now()]);
  cache = null;
  return next;
}
function history(key, limit = 20) {
  return db.all('SELECT version, value, created_at, created_by FROM setting_versions WHERE key=? ORDER BY version DESC LIMIT ?', [key, limit])
    .map(r => ({ version: r.version, value: json(r.value, {}), created_at: r.created_at, created_by: r.created_by }));
}
function restoreVersion(key, version, adminId) {
  const row = db.get('SELECT value FROM setting_versions WHERE key=? AND version=?', [key, version]);
  if (!row) return null;
  return set(key, json(row.value, {}), adminId);
}

function featureEnabled(name) {
  const f = get('features') || {};
  return f[name] !== false;
}

module.exports = { DEFAULTS, loadAll, getAll, get, set, history, restoreVersion, featureEnabled };
