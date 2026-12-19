'use strict';
const crypto = require('node:crypto');

function uuid() { return crypto.randomUUID(); }
function now() { return new Date().toISOString(); }
function nowMs() { return Date.now(); }
function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function randomToken(bytes = 32) { return crypto.randomBytes(bytes).toString('hex'); }
function randomCode(len = 6) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < len; i++) out += chars[crypto.randomInt(chars.length)];
  return out;
}
function json(v, fallback) {
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return fallback; }
}
function toInt(v, def = 0) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}
function toNum(v, def = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}
function round2(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }
function clampStr(s, max) { return String(s ?? '').trim().slice(0, max); }
function isEmail(s) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(s || '').trim()); }
function isUsername(s) { return /^[a-z0-9_]{3,24}$/.test(String(s || '').trim().toLowerCase()); }
function ageFrom(dob) {
  const d = new Date(dob);
  if (Number.isNaN(d.getTime())) return null;
  const t = new Date();
  let age = t.getFullYear() - d.getFullYear();
  const m = t.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && t.getDate() < d.getDate())) age--;
  return age;
}

// AES-256-GCM helpers for sensitive integration secrets / KYC id numbers.
function encryptionKey() {
  const raw = process.env.SKP_ENCRYPTION_KEY || process.env.APP_SECRET || 'skp-local-dev-key-change-me';
  return crypto.createHash('sha256').update(raw).digest();
}
function encrypt(text) {
  if (text === null || text === undefined || text === '') return '';
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return `${iv.toString('hex')}:${c.getAuthTag().toString('hex')}:${enc.toString('hex')}`;
}
function decrypt(payload) {
  if (!payload) return '';
  const parts = String(payload).split(':');
  if (parts.length !== 3) return '';
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(parts[0], 'hex'));
    d.setAuthTag(Buffer.from(parts[1], 'hex'));
    return Buffer.concat([d.update(Buffer.from(parts[2], 'hex')), d.final()]).toString('utf8');
  } catch { return ''; }
}
function mask(v) {
  if (!v) return '';
  const s = String(v);
  if (s.length <= 6) return '••••';
  return `${s.slice(0, 3)}••••••${s.slice(-3)}`;
}

function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', inQ = false;
  const s = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQ) {
      if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else inQ = false; }
      else cell += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(c => String(c).trim() !== ''));
}

class ApiError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code || 'error'; }
}
function fail(status, message, code) { throw new ApiError(status, message, code); }

module.exports = {
  uuid, now, nowMs, sha256, randomToken, randomCode, json, toInt, toNum, round2, clampStr,
  isEmail, isUsername, ageFrom, encrypt, decrypt, mask, parseCsv, ApiError, fail
};
