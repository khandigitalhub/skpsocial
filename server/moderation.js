'use strict';
// Moderation layer: text rules (keywords + regex from moderation_rules), built-in
// external-contact / link / spam detectors. Media OCR & image moderation hooks are
// provider-backed (Admin → API & Services); without a provider, reported content is
// reviewed by admins (human review), which the spec requires as a fallback.
const db = require('./db');
const settings = require('./settings');
const { now, json } = require('./util');

const PHONE_RE = /(?:\+?\d[\s\-().]*){9,15}/;
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
const URL_RE = /(https?:\/\/|www\.|[a-z0-9-]+\.(?:com|net|org|io|me|bd|xyz|link|app|info|co)\b)/i;
const SOCIAL_RE = /\b(whats\s*app|watsapp|telegram|tg\b|t\.me|facebook|fb\b|instagram|insta\b|messenger|imo\b|viber|snapchat|tiktok|skype)\b/i;
const OBFUSCATED_RE = /\b(zero|one|two|three|four|five|six|seven|eight|nine)\b[\s,\-]*(zero|one|two|three|four|five|six|seven|eight|nine)/i;
const QR_RE = /\b(qr\s*code|scan\s*this\s*qr)\b/i;
const SPAM_RE = /(.)\1{9,}/;

function activeRules() {
  return db.all('SELECT * FROM moderation_rules WHERE is_active=1');
}

function scanText(text, { context = 'generic', userId = null, contextId = null, skipExternal = false } = {}) {
  const body = String(text || '');
  const mod = settings.get('moderation') || {};
  const matched = [];
  let action = null;
  const flag = (rule, level) => { matched.push({ rule, level }); if (!action || level === 'block') action = level; };

  for (const r of activeRules()) {
    if (r.kind === 'keyword') {
      if (body.toLowerCase().includes(String(r.pattern).toLowerCase())) flag(`keyword:${r.pattern}`, r.action || 'flag');
    } else if (r.kind === 'regex') {
      let re; try { re = new RegExp(r.pattern, 'i'); } catch { continue; }
      if (re.test(body)) flag(`regex:${r.pattern}`, r.action || 'flag');
    } else if (r.kind === 'allow') {
      let re; try { re = new RegExp(r.pattern, 'i'); } catch { continue; }
      if (re.test(body)) return { blocked: false, action: null, matched: [], reason: null };
    }
  }

  if (!skipExternal && mod.blockExternalContacts) {
    if (PHONE_RE.test(body.replace(/SKP/gi, ''))) flag('external_contact:phone', 'block');
    if (EMAIL_RE.test(body)) flag('external_contact:email', 'block');
    if (SOCIAL_RE.test(body)) flag('external_contact:social_platform', 'block');
    if (OBFUSCATED_RE.test(body)) flag('external_contact:obfuscated', 'block');
    if (QR_RE.test(body) && context !== 'post') flag('external_contact:qr', 'warn');
  }
  if (!skipExternal && mod.blockLinks && URL_RE.test(body)) flag('external_link:url', 'block');
  if (SPAM_RE.test(body)) flag('spam:repeat', 'warn');

  let blocked = false, reason = null;
  if (action === 'block') { blocked = true; reason = 'Blocked by SKP safety rules: sharing external contact details, links or prohibited content is not allowed.'; }
  if (action === 'warn') { reason = 'Warning: your message included content that may violate SKP safety rules.'; }

  if (matched.length) recordFlag({ userId, context, contextId, matched, action: action || 'flag', body });
  return { blocked, action, matched, reason };
}

function recordFlag({ userId, context, contextId, matched, action, body }) {
  db.run('INSERT INTO moderation_flags (user_id, context, context_id, matched, action, body_excerpt, created_at) VALUES (?,?,?,?,?,?,?)',
    [userId, context, contextId || null, JSON.stringify(matched), action, String(body || '').slice(0, 160), now()]);
  if (action === 'block' && userId) {
    const mod = settings.get('moderation') || {};
    const since = new Date(Date.now() - 7 * 86400_000).toISOString();
    const n = (db.get("SELECT COUNT(*) AS c FROM moderation_flags WHERE user_id=? AND action IN ('block','suspend') AND created_at>?", [userId, since]) || { c: 0 }).c;
    const warn = db.get('SELECT restriction FROM users WHERE id=?', [userId]);
    if (n >= Number(mod.warnThreshold || 1) && !(warn && warn.restriction)) {
      db.run("UPDATE users SET restriction=? WHERE id=?", ['warned', userId]);
    }
    if (n >= Number(mod.suspendThreshold || 3)) {
      db.run("UPDATE users SET status='suspended' WHERE id=? AND role!='admin'", [userId]);
    }
  }
}

// Media moderation hook. If an admin configured an OCR / image-moderation provider in
// Admin → API & Services (status connected), it is called; otherwise the media is accepted
// for human review and the gap is reported in the admin integration dashboard.
async function scanMedia(upload, { context, userId } = {}) {
  const mod = settings.get('moderation') || {};
  const row = db.get("SELECT * FROM integrations WHERE kind='vision' AND is_active=1");
  if (!row || row.status !== 'connected') {
    return { checked: false, provider: null, reason: 'No OCR/image moderation provider configured — relying on user reports and admin review.' };
  }
  try {
    const res = await fetch(`${row.base_url.replace(/\/$/, '')}/analyze`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${require('./util').decrypt(row.api_key_enc)}` },
      body: JSON.stringify({ url: upload.url, kind: upload.kind, context, mode: mod.ocrEnabled ? 'ocr+vision' : 'vision' })
    });
    if (!res.ok) throw new Error(`provider responded ${res.status}`);
    const data = await res.json();
    if (data && data.blocked) recordFlag({ userId, context, contextId: upload.id, matched: [{ rule: 'media_provider', level: 'block' }], action: 'block', body: `media:${upload.id}` });
    return { checked: true, provider: row.provider, blocked: Boolean(data && data.blocked), labels: data && data.labels };
  } catch (e) {
    return { checked: false, provider: row.provider, error: String(e.message || e) };
  }
}

function moderationSummary(userId) {
  const since = new Date(Date.now() - 30 * 86400_000).toISOString();
  return db.all('SELECT matched, action, context, created_at FROM moderation_flags WHERE user_id=? AND created_at>? ORDER BY created_at DESC LIMIT 20', [userId, since]);
}

module.exports = { scanText, recordFlag, scanMedia, moderationSummary, activeRules };
