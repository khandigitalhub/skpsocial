'use strict';
const db = require('./db');
const S = require('./seed-data');
const { now, uuid, randomCode } = require('./util');
const bcrypt = require('bcryptjs');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '{}', updated_at TEXT, updated_by TEXT);
CREATE TABLE IF NOT EXISTS setting_versions (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT, version INTEGER, value TEXT, created_by TEXT, created_at TEXT);

CREATE TABLE IF NOT EXISTS admin_roles (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, permissions TEXT DEFAULT '[]', created_at TEXT);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, full_name TEXT NOT NULL, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  email TEXT UNIQUE COLLATE NOCASE, phone TEXT, password_hash TEXT NOT NULL,
  gender TEXT NOT NULL CHECK(gender IN ('male','female')), role TEXT NOT NULL DEFAULT 'user',
  admin_role_id INTEGER, status TEXT NOT NULL DEFAULT 'active',
  country_id INTEGER, division_id INTEGER, district_id INTEGER, upazila_id INTEGER,
  address_village TEXT, address_road TEXT, address_house TEXT, address_block TEXT, address_landmark TEXT,
  address_postal TEXT, address_extra TEXT, dob TEXT,
  avatar_emoji TEXT DEFAULT '🙂', avatar_url TEXT, bio TEXT, education TEXT, occupation TEXT,
  referral_code TEXT UNIQUE, referred_by TEXT, creator_level_id INTEGER,
  kyc_status TEXT DEFAULT 'none', face_status TEXT DEFAULT 'none', verified_creator INTEGER DEFAULT 0,
  privacy_show_location TEXT DEFAULT 'country', privacy_show_dob INTEGER DEFAULT 0,
  must_change_password INTEGER DEFAULT 0, email_verified INTEGER DEFAULT 0, phone_verified INTEGER DEFAULT 0,
  last_login_at TEXT, last_seen_at TEXT, suspended_until TEXT, restriction TEXT,
  created_at TEXT, updated_at TEXT,
  FOREIGN KEY(country_id) REFERENCES countries(id), FOREIGN KEY(division_id) REFERENCES locations(id),
  FOREIGN KEY(district_id) REFERENCES locations(id), FOREIGN KEY(upazila_id) REFERENCES locations(id)
);
CREATE INDEX IF NOT EXISTS idx_users_gender ON users(gender);
CREATE INDEX IF NOT EXISTS idx_users_status ON users(status);

CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, ip TEXT, user_agent TEXT, created_at TEXT, expires_at TEXT, revoked INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS login_history (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, identifier TEXT, ip TEXT, user_agent TEXT, success INTEGER, suspicious INTEGER DEFAULT 0, created_at TEXT);
CREATE TABLE IF NOT EXISTS login_attempts (identifier TEXT, ip TEXT, count INTEGER DEFAULT 0, last_at TEXT, PRIMARY KEY(identifier, ip));

CREATE TABLE IF NOT EXISTS countries (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL, dial_code TEXT, level_labels TEXT DEFAULT '[]', languages TEXT DEFAULT '[]', is_active INTEGER DEFAULT 1, default_level_labels TEXT DEFAULT '[]', created_at TEXT);
CREATE TABLE IF NOT EXISTS locations (id INTEGER PRIMARY KEY AUTOINCREMENT, country_id INTEGER NOT NULL, parent_id INTEGER, level INTEGER NOT NULL DEFAULT 0, name TEXT NOT NULL, postal_code TEXT, is_active INTEGER DEFAULT 1, created_at TEXT, UNIQUE(country_id, parent_id, level, name COLLATE NOCASE));
CREATE INDEX IF NOT EXISTS idx_locations_parent ON locations(parent_id);

CREATE TABLE IF NOT EXISTS addresses (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, label TEXT DEFAULT 'Home', recipient_name TEXT, phone TEXT, country_id INTEGER, division_id INTEGER, district_id INTEGER, upazila_id INTEGER, village TEXT, road TEXT, house TEXT, block TEXT, landmark TEXT, postal_code TEXT, extra TEXT, is_default INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT);

CREATE TABLE IF NOT EXISTS wallets (user_id TEXT PRIMARY KEY, coin_balance INTEGER NOT NULL DEFAULT 0, earnings_pending REAL NOT NULL DEFAULT 0, earnings_available REAL NOT NULL DEFAULT 0, earnings_lifetime REAL NOT NULL DEFAULT 0, usd_spent REAL NOT NULL DEFAULT 0, updated_at TEXT);
CREATE TABLE IF NOT EXISTS wallet_transactions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, type TEXT NOT NULL, direction TEXT NOT NULL, currency TEXT NOT NULL,
  amount REAL NOT NULL, coin_delta INTEGER NOT NULL DEFAULT 0, usd_delta REAL NOT NULL DEFAULT 0,
  coin_balance_after INTEGER, earnings_available_after REAL, earnings_pending_after REAL,
  gross REAL DEFAULT 0, commission REAL DEFAULT 0, net REAL DEFAULT 0,
  ref_type TEXT, ref_id TEXT, reason TEXT, meta TEXT DEFAULT '{}', status TEXT DEFAULT 'completed',
  idempotency_key TEXT UNIQUE, created_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_tx_user ON wallet_transactions(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_tx_type ON wallet_transactions(type);

CREATE TABLE IF NOT EXISTS coin_packages (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, coins INTEGER, bonus_coins INTEGER DEFAULT 0, price REAL, currency TEXT DEFAULT 'USD', price_bdt REAL, is_active INTEGER DEFAULT 1, sort INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS payment_methods (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE, name TEXT, type TEXT DEFAULT 'manual', provider TEXT, account_info TEXT, instructions TEXT, config TEXT DEFAULT '{}', is_active INTEGER DEFAULT 0, sort INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS payment_requests (id TEXT PRIMARY KEY, user_id TEXT, package_id INTEGER, package_name TEXT, coins INTEGER, bonus_coins INTEGER, amount REAL, currency TEXT, method TEXT, reference TEXT, status TEXT DEFAULT 'pending', note TEXT, admin_id TEXT, created_at TEXT, processed_at TEXT);
CREATE TABLE IF NOT EXISTS withdrawals (id TEXT PRIMARY KEY, user_id TEXT, amount_usd REAL, method TEXT, account_ref TEXT, note TEXT, status TEXT DEFAULT 'pending', admin_id TEXT, admin_note TEXT, created_at TEXT, processed_at TEXT);

CREATE TABLE IF NOT EXISTS integrations (id INTEGER PRIMARY KEY AUTOINCREMENT, service_key TEXT UNIQUE, provider TEXT, display_name TEXT, category TEXT, fields TEXT DEFAULT '{}', status TEXT DEFAULT 'not_configured', environment TEXT DEFAULT 'test', last_tested TEXT, error_log TEXT, updated_at TEXT);

CREATE TABLE IF NOT EXISTS posts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, text TEXT, image_url TEXT, visibility TEXT DEFAULT 'public', status TEXT DEFAULT 'approved', like_count INTEGER DEFAULT 0, comment_count INTEGER DEFAULT 0, gift_count INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT);
CREATE INDEX IF NOT EXISTS idx_posts_user ON posts(user_id, created_at);
CREATE TABLE IF NOT EXISTS post_likes (post_id TEXT, user_id TEXT, created_at TEXT, PRIMARY KEY(post_id, user_id));
CREATE TABLE IF NOT EXISTS post_comments (id TEXT PRIMARY KEY, post_id TEXT, user_id TEXT, parent_id TEXT, text TEXT, status TEXT DEFAULT 'approved', created_at TEXT);
CREATE TABLE IF NOT EXISTS reels (id TEXT PRIMARY KEY, user_id TEXT, caption TEXT, video_url TEXT, thumbnail_url TEXT, emoji TEXT DEFAULT '🎬', category TEXT, price REAL DEFAULT 0, order_enabled INTEGER DEFAULT 0, service_type TEXT DEFAULT 'service', visibility TEXT DEFAULT 'public', status TEXT DEFAULT 'approved', views INTEGER DEFAULT 0, like_count INTEGER DEFAULT 0, gift_count INTEGER DEFAULT 0, created_at TEXT);
CREATE TABLE IF NOT EXISTS reel_likes (reel_id TEXT, user_id TEXT, created_at TEXT, PRIMARY KEY(reel_id, user_id));
CREATE TABLE IF NOT EXISTS reel_views (reel_id TEXT, user_id TEXT, created_at TEXT, PRIMARY KEY(reel_id, user_id));

CREATE TABLE IF NOT EXISTS gift_categories (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, sort INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS gifts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, icon TEXT, category TEXT, coin_price INTEGER, commission_percent REAL, sort INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1, kind TEXT DEFAULT 'static', event_ends_at TEXT);
CREATE TABLE IF NOT EXISTS gift_transactions (id TEXT PRIMARY KEY, sender_id TEXT, recipient_id TEXT, gift_id INTEGER, gift_name TEXT, coin_cost INTEGER, context TEXT, context_id TEXT, gross_usd REAL, commission_usd REAL, net_usd REAL, created_at TEXT);

CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, user_a TEXT, user_b TEXT, last_message_at TEXT, hidden_by_a INTEGER DEFAULT 0, hidden_by_b INTEGER DEFAULT 0, created_at TEXT, UNIQUE(user_a, user_b));
CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, conversation_id TEXT, sender_id TEXT, body TEXT, status TEXT DEFAULT 'sent', is_paid INTEGER DEFAULT 0, coin_charge INTEGER DEFAULT 0, net_usd REAL DEFAULT 0, commission_usd REAL DEFAULT 0, created_at TEXT, delivered_at TEXT, read_at TEXT);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, created_at);
CREATE TABLE IF NOT EXISTS blocks (blocker_id TEXT, blocked_id TEXT, created_at TEXT, PRIMARY KEY(blocker_id, blocked_id));

CREATE TABLE IF NOT EXISTS calls (id TEXT PRIMARY KEY, caller_id TEXT, callee_id TEXT, type TEXT, status TEXT DEFAULT 'ringing', rate_coins_per_sec REAL DEFAULT 0, free_seconds INTEGER DEFAULT 0, started_at TEXT, connected_at TEXT, ended_at TEXT, duration_sec INTEGER DEFAULT 0, coins_charged INTEGER DEFAULT 0, creator_net_usd REAL DEFAULT 0, commission_usd REAL DEFAULT 0, charged_seconds INTEGER DEFAULT 0, billing_note TEXT);
CREATE TABLE IF NOT EXISTS call_events (id INTEGER PRIMARY KEY AUTOINCREMENT, call_id TEXT, event TEXT, meta TEXT DEFAULT '{}', created_at TEXT);

CREATE TABLE IF NOT EXISTS creator_levels (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, min_earnings_usd REAL DEFAULT 0, commission_percent REAL DEFAULT 30, sort INTEGER DEFAULT 0, benefits TEXT, is_active INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS kyc_records (id TEXT PRIMARY KEY, user_id TEXT, legal_name TEXT, dob TEXT, country_id INTEGER, id_type TEXT, id_number_enc TEXT, id_image_url TEXT, status TEXT DEFAULT 'pending', rejection_reason TEXT, reviewed_by TEXT, created_at TEXT, reviewed_at TEXT);
CREATE TABLE IF NOT EXISTS face_sessions (id TEXT PRIMARY KEY, user_id TEXT, token TEXT, captures TEXT DEFAULT '[]', challenges TEXT DEFAULT '[]', liveness_passed INTEGER DEFAULT 0, status TEXT DEFAULT 'pending', rejection_reason TEXT, reviewed_by TEXT, created_at TEXT, reviewed_at TEXT);

CREATE TABLE IF NOT EXISTS membership_plans (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, plan_group TEXT DEFAULT 'premium', price_coins INTEGER DEFAULT 0, price_usd REAL DEFAULT 0, duration_days INTEGER DEFAULT 30, benefits TEXT DEFAULT '{}', description TEXT, badge TEXT, is_active INTEGER DEFAULT 1, sort INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS subscriptions (id TEXT PRIMARY KEY, user_id TEXT, plan_id INTEGER, plan_name TEXT, plan_group TEXT, starts_at TEXT, expires_at TEXT, status TEXT DEFAULT 'active', usage TEXT DEFAULT '{}', price_coins INTEGER DEFAULT 0, created_at TEXT);
CREATE TABLE IF NOT EXISTS membership_usage (user_id TEXT, plan_id INTEGER, day TEXT, free_messages_used INTEGER DEFAULT 0, free_call_seconds_used INTEGER DEFAULT 0, PRIMARY KEY(user_id, plan_id, day));

CREATE TABLE IF NOT EXISTS games (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE, name TEXT, category TEXT, entry_fee_coins INTEGER DEFAULT 0, reward_coins INTEGER DEFAULT 0, config TEXT DEFAULT '{}', is_active INTEGER DEFAULT 1, sort INTEGER DEFAULT 0, description TEXT, min_age INTEGER DEFAULT 18);
CREATE TABLE IF NOT EXISTS game_sessions (id TEXT PRIMARY KEY, game_key TEXT, user_id TEXT, room_id TEXT, entry_fee INTEGER DEFAULT 0, state TEXT DEFAULT '{}', result TEXT, payout INTEGER DEFAULT 0, status TEXT DEFAULT 'completed', created_at TEXT, ended_at TEXT);
CREATE TABLE IF NOT EXISTS game_rooms (id TEXT PRIMARY KEY, code TEXT UNIQUE, game_key TEXT, host_id TEXT, name TEXT, is_private INTEGER DEFAULT 0, max_players INTEGER DEFAULT 8, status TEXT DEFAULT 'waiting', state TEXT DEFAULT '{}', created_at TEXT, started_at TEXT, ended_at TEXT);
CREATE TABLE IF NOT EXISTS game_room_players (room_id TEXT, user_id TEXT, ready INTEGER DEFAULT 0, score INTEGER DEFAULT 0, rank INTEGER, joined_at TEXT, PRIMARY KEY(room_id, user_id));

CREATE TABLE IF NOT EXISTS shop_categories (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, parent_id INTEGER, is_active INTEGER DEFAULT 1, sort INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS products (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, category_id INTEGER, description TEXT, price_usd REAL, stock INTEGER DEFAULT 0, emoji TEXT DEFAULT '🛍️', image_url TEXT, is_active INTEGER DEFAULT 1, sort INTEGER DEFAULT 0, created_at TEXT);
CREATE TABLE IF NOT EXISTS cart_items (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, product_id INTEGER, qty INTEGER DEFAULT 1, created_at TEXT, UNIQUE(user_id, product_id));
CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, order_no TEXT, user_id TEXT, status TEXT DEFAULT 'new', payment_status TEXT DEFAULT 'unpaid', payment_method TEXT, subtotal_usd REAL, delivery_usd REAL, total_usd REAL, coin_paid INTEGER DEFAULT 0, earnings_paid REAL DEFAULT 0, address_snapshot TEXT, admin_note TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS order_items (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT, product_id INTEGER, name TEXT, emoji TEXT, price_usd REAL, qty INTEGER, line_total REAL);
CREATE TABLE IF NOT EXISTS order_events (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT, status TEXT, note TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS reel_orders (id TEXT PRIMARY KEY, order_id TEXT, reel_id TEXT, user_id TEXT, creator_id TEXT, amount_usd REAL, note TEXT, created_at TEXT);

CREATE TABLE IF NOT EXISTS live_streams (id TEXT PRIMARY KEY, creator_id TEXT, title TEXT, category TEXT, status TEXT DEFAULT 'live', stream_key TEXT, started_at TEXT, ended_at TEXT, viewer_count INTEGER DEFAULT 0, peak_viewers INTEGER DEFAULT 0, comments_count INTEGER DEFAULT 0, gifts_coins INTEGER DEFAULT 0, earnings_usd REAL DEFAULT 0, ended_by TEXT);
CREATE TABLE IF NOT EXISTS live_viewers (stream_id TEXT, user_id TEXT, joined_at TEXT, PRIMARY KEY(stream_id, user_id));
CREATE TABLE IF NOT EXISTS live_comments (id TEXT PRIMARY KEY, stream_id TEXT, user_id TEXT, body TEXT, created_at TEXT);

CREATE TABLE IF NOT EXISTS referral_records (id TEXT PRIMARY KEY, referrer_id TEXT, referee_id TEXT, status TEXT DEFAULT 'pending', reward_coins INTEGER DEFAULT 0, qualified_at TEXT, rewarded_at TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS campaigns (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, type TEXT, description TEXT, banner TEXT, starts_at TEXT, ends_at TEXT, target_gender TEXT, country_id INTEGER, reward TEXT DEFAULT '{}', budget REAL DEFAULT 0, usage_limit INTEGER DEFAULT 0, used_count INTEGER DEFAULT 0, is_active INTEGER DEFAULT 1, created_at TEXT);
CREATE TABLE IF NOT EXISTS campaign_redemptions (id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id INTEGER, user_id TEXT, granted INTEGER DEFAULT 1, meta TEXT DEFAULT '{}', created_at TEXT);

CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, user_id TEXT, type TEXT, title TEXT, body TEXT, data TEXT DEFAULT '{}', is_read INTEGER DEFAULT 0, created_at TEXT);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, created_at);
CREATE TABLE IF NOT EXISTS reports (id TEXT PRIMARY KEY, reporter_id TEXT, target_type TEXT, target_id TEXT, target_user_id TEXT, reason TEXT, details TEXT, status TEXT DEFAULT 'open', admin_id TEXT, action TEXT, admin_note TEXT, created_at TEXT, reviewed_at TEXT);
CREATE TABLE IF NOT EXISTS moderation_actions (id INTEGER PRIMARY KEY AUTOINCREMENT, admin_id TEXT, target_type TEXT, target_user_id TEXT, action TEXT, reason TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS moderation_rules (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, pattern TEXT, action TEXT, is_active INTEGER DEFAULT 1, created_at TEXT);
CREATE TABLE IF NOT EXISTS moderation_flags (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, context TEXT, context_id TEXT, matched TEXT, action TEXT, body_excerpt TEXT, created_at TEXT);

CREATE TABLE IF NOT EXISTS audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, admin_id TEXT, admin_name TEXT, action TEXT, target_type TEXT, target_id TEXT, meta TEXT DEFAULT '{}', ip TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS app_texts (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT, updated_by TEXT);
CREATE TABLE IF NOT EXISTS uploads (id TEXT PRIMARY KEY, user_id TEXT, kind TEXT, filename TEXT, mime TEXT, size INTEGER, url TEXT, is_private INTEGER DEFAULT 0, created_at TEXT);
CREATE TABLE IF NOT EXISTS push_tokens (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, token TEXT, platform TEXT, created_at TEXT, UNIQUE(user_id, token));
CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, count INTEGER DEFAULT 0, window_start INTEGER);
`;

function seedIfEmpty() {
  const tableExists = (name) => Boolean(db.get("SELECT name FROM sqlite_master WHERE type='table' AND name=?", [name]));

  // --- countries + locations ---
  if (!db.get('SELECT COUNT(*) AS c FROM countries').c) {
    const stmt = db.db ? null : null;
    for (const [code, name, dial, labels, langs] of S.COUNTRIES) {
      db.run('INSERT INTO countries (code, name, dial_code, level_labels, languages, is_active, created_at) VALUES (?,?,?,?,?,1,?)',
        [code, name, dial, JSON.stringify(labels), JSON.stringify(langs), now()]);
    }
    const bd = db.get("SELECT id FROM countries WHERE code='BD'");
    for (const [divName, districts] of Object.entries(S.BD_DIVISIONS)) {
      const div = db.run('INSERT INTO locations (country_id, parent_id, level, name, is_active, created_at) VALUES (?,?,?,?,1,?)', [bd.id, null, 0, divName, now()]);
      for (const dName of districts) {
        const dist = db.run('INSERT INTO locations (country_id, parent_id, level, name, is_active, created_at) VALUES (?,?,?,?,1,?)', [bd.id, div.lastId, 1, dName, now()]);
        for (const up of (S.BD_UPAZILAS[dName] || [])) {
          db.run('INSERT INTO locations (country_id, parent_id, level, name, is_active, created_at) VALUES (?,?,?,?,1,?)', [bd.id, dist.lastId, 2, up, now()]);
        }
      }
    }
  }

  if (!db.get('SELECT COUNT(*) AS c FROM coin_packages').c) {
    S.COIN_PACKAGES.forEach(([name, coins, bonus, price, sort, priceBdt]) => {
      db.run('INSERT INTO coin_packages (name, coins, bonus_coins, price, currency, price_bdt, is_active, sort) VALUES (?,?,?,?,?,?,1,?)',
        [name, coins, bonus, price, 'USD', priceBdt, sort]);
    });
  }

  if (!db.get('SELECT COUNT(*) AS c FROM gifts').c) {
    S.GIFTS.forEach(([name, icon, category, price, commission, sort, kind]) => {
      db.run('INSERT INTO gifts (name, icon, category, coin_price, commission_percent, sort, is_active, kind) VALUES (?,?,?,?,?,?,1,?)',
        [name, icon, category, price, commission, sort, kind]);
    });
  }

  if (!db.get('SELECT COUNT(*) AS c FROM creator_levels').c) {
    S.CREATOR_LEVELS.forEach(([name, minUsd, commission, sort, benefits]) => {
      db.run('INSERT INTO creator_levels (name, min_earnings_usd, commission_percent, sort, benefits, is_active) VALUES (?,?,?,?,?,1)',
        [name, minUsd, commission, sort, benefits]);
    });
  }

  if (!db.get('SELECT COUNT(*) AS c FROM membership_plans').c) {
    S.MEMBERSHIP_PLANS.forEach(([name, group, coins, usd, days, benefits, desc], i) => {
      const b = JSON.parse(benefits);
      db.run('INSERT INTO membership_plans (name, plan_group, price_coins, price_usd, duration_days, benefits, description, badge, is_active, sort) VALUES (?,?,?,?,?,?,?,?,1,?)',
        [name, group, coins, usd, days, benefits, desc, b.badge || name, i]);
    });
  }

  if (!db.get('SELECT COUNT(*) AS c FROM games').c) {
    S.GAMES.forEach(([key, name, category, fee, reward, config, sort, desc]) => {
      db.run('INSERT INTO games (key, name, category, entry_fee_coins, reward_coins, config, is_active, sort, description) VALUES (?,?,?,?,?,?,1,?,?)',
        [key, name, category, fee, reward, config, sort, desc]);
    });
  }

  if (!db.get('SELECT COUNT(*) AS c FROM shop_categories').c) {
    S.SHOP_CATEGORIES.forEach(([name], i) => db.run('INSERT INTO shop_categories (name, is_active, sort) VALUES (?,1,?)', [name, i]));
    for (const [name, catName, desc, priceUsd, stock, emoji] of S.SHOP_PRODUCTS) {
      const cat = db.get('SELECT id FROM shop_categories WHERE name=?', [catName]);
      db.run('INSERT INTO products (name, category_id, description, price_usd, stock, emoji, is_active, created_at) VALUES (?,?,?,?,?,?,1,?)',
        [name, cat ? cat.id : null, desc, priceUsd / 100, stock, emoji, now()]);
    }
  }

  if (!db.get('SELECT COUNT(*) AS c FROM moderation_rules').c) {
    S.MODERATION_RULES.forEach(([kind, pattern, action]) =>
      db.run('INSERT INTO moderation_rules (kind, pattern, action, is_active, created_at) VALUES (?,?,?,1,?)', [kind, pattern, action, now()]));
  }

  if (!db.get('SELECT COUNT(*) AS c FROM app_texts').c) {
    for (const [k, v] of Object.entries(S.TEXTS)) db.run('INSERT INTO app_texts (key, value, updated_at) VALUES (?,?,?)', [k, v, now()]);
  }

  if (!db.get('SELECT COUNT(*) AS c FROM payment_methods').c) {
    db.run("INSERT INTO payment_methods (key, name, type, provider, account_info, instructions, is_active, sort) VALUES ('bkash_manual','bKash (Manual)','manual','bkash','Send Money: 01614526928 (Personal)','Send the exact package amount via bKash Send Money, then submit the Transaction ID below. Coins are added after admin verification.',1,1)");
    db.run("INSERT INTO payment_methods (key, name, type, provider, account_info, instructions, is_active, sort) VALUES ('nagad_manual','Nagad (Manual)','manual','nagad','Send Money: 01614526928 (Personal)','Send the exact package amount via Nagad Send Money, then submit the Transaction ID below. Coins are added after admin verification.',1,2)");
    db.run("INSERT INTO payment_methods (key, name, type, provider, account_info, instructions, is_active, sort) VALUES ('bank_manual','Bank Transfer (Manual)','manual','bank','Account details are configured by admin','Transfer the exact package amount and submit the bank transaction reference.',0,3)");
  }

  if (!db.get('SELECT COUNT(*) AS c FROM integrations').c) {
    const list = [
      ['database', 'Local SQLite (sql.js)', 'Database', 'database', '{}', 'connected'],
      ['supabase', 'Supabase (Postgres + Storage + Realtime)', 'Database & Storage', 'database', JSON.stringify({ SUPABASE_URL: '', SUPABASE_SERVICE_KEY: '' }), 'not_configured'],
      ['storage', 'Media Storage (Supabase Storage / Cloudinary)', 'Storage', 'storage', JSON.stringify({ provider: '', CLOUDINARY_CLOUD_NAME: '', CLOUDINARY_API_KEY: '', CLOUDINARY_API_SECRET: '', SUPABASE_STORAGE_BUCKET: '' }), 'not_configured'],
      ['turn', 'STUN / TURN Relay (Metered / Coturn)', 'Calls', 'calls', JSON.stringify({ TURN_URL: '', TURN_USERNAME: '', TURN_CREDENTIAL: '', STUN_URL: 'stun:stun.l.google.com:19302' }), 'not_configured'],
      ['livekit', 'LiveKit (Calls + Live Streaming SFU)', 'Calls & Live', 'calls', JSON.stringify({ LIVEKIT_URL: '', LIVEKIT_API_KEY: '', LIVEKIT_API_SECRET: '' }), 'not_configured'],
      ['payment_gateway', 'Payment Gateway (SSLCommerz / Stripe)', 'Payments', 'payments', JSON.stringify({ provider: '', API_BASE_URL: '', API_KEY: '', API_SECRET: '', WEBHOOK_SECRET: '', CALLBACK_URL: '' }), 'not_configured'],
      ['sms', 'SMS / OTP (Twilio)', 'Authentication', 'auth', JSON.stringify({ TWILIO_ACCOUNT_SID: '', TWILIO_AUTH_TOKEN: '', TWILIO_FROM: '' }), 'not_configured'],
      ['fcm', 'Firebase Cloud Messaging (Push)', 'Notifications', 'notifications', JSON.stringify({ FIREBASE_PROJECT_ID: '', FIREBASE_SERVER_KEY: '', FIREBASE_VAPID_PUBLIC_KEY: '' }), 'not_configured'],
      ['realtime', 'Socket.IO Realtime (Messaging / Signaling / Live)', 'Realtime', 'realtime', '{}', 'connected']
    ];
    for (const [key, name, cat2, category, fields, status] of list) {
      db.run('INSERT INTO integrations (service_key, provider, display_name, category, fields, status, environment, updated_at) VALUES (?,?,?,?,?,?,?,?)',
        [key, name, name, category, fields, status, 'live', now()]);
    }
  }

  // --- admin account (password hashed, never stored or shipped in frontend code) ---
  if (!db.get('SELECT id FROM users WHERE role=?', ['admin'])) {
    const adminRole = db.run("INSERT INTO admin_roles (name, permissions, created_at) VALUES ('Super Admin','[\"*\"]',?)", [now()]);
    db.run(`INSERT INTO users (id, full_name, username, email, password_hash, gender, role, admin_role_id, status, must_change_password, referral_code, created_at, updated_at)
            VALUES (?,?,?,?,?,?,?,?, 'active', 1, ?, ?, ?)`,
      [uuid(), 'SKP Admin', '01614526928', 'admin@skp.local', bcrypt.hashSync('612600', 10), 'male', 'admin', adminRole.lastId, 'SKPADMIN', now(), now()]);
  }
}

module.exports = { SCHEMA, seedIfEmpty };
