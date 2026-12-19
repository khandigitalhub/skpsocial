'use strict';
// Local media storage with separate private directory for KYC / face verification data.
// Admin-configurable limits come from settings.uploads. Optional Cloudinary / Supabase Storage
// provider is used when configured in Admin → API & Services (storage integration).
const fs = require('node:fs');
const path = require('node:path');
const db = require('./db');
const settings = require('./settings');
const { uuid, now, fail, decrypt, randomToken } = require('./util');

const UP_DIR = path.join(db.DATA_DIR, 'uploads');
const PRIV_DIR = path.join(db.DATA_DIR, 'private_uploads');

function ensureDirs() {
  fs.mkdirSync(UP_DIR, { recursive: true });
  fs.mkdirSync(PRIV_DIR, { recursive: true });
}

const MIME_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/webm': 'webm', 'application/pdf': 'pdf' };

async function saveDataUrl(userId, kind, dataUrl, filename = 'file') {
  ensureDirs();
  const up = settings.get('uploads') || {};
  const m = /^data:([a-z0-9.+/-]+);base64,(.+)$/i.exec(String(dataUrl || ''));
  if (!m) fail(400, 'Only base64 data URLs are accepted for uploads');
  const mime = m[1].toLowerCase();
  const buf = Buffer.from(m[2], 'base64');
  const isImage = up.allowedImageTypes.includes(mime) || ['image/jpeg', 'image/png', 'image/webp'].includes(mime);
  const isVideo = (up.allowedVideoTypes || []).includes(mime);
  const maxMb = isVideo ? Number(up.maxVideoMb || 50) : Number(up.maxImageMb || 5);
  if (!isImage && !isVideo && mime !== 'application/pdf') fail(415, `Unsupported file type: ${mime}`);
  if (buf.length > maxMb * 1024 * 1024) fail(413, `File too large (max ${maxMb} MB)`);
  const isPrivate = ['kyc', 'face', 'private'].includes(kind);
  const ext = MIME_EXT[mime] || 'bin';
  const name = `${uuid()}.${ext}`;
  fs.writeFileSync(path.join(isPrivate ? PRIV_DIR : UP_DIR, name), buf);
  const id = uuid();
  const url = isPrivate ? `/api/media/private/${id}` : `/uploads/${name}`;
  db.run('INSERT INTO uploads (id, user_id, kind, filename, mime, size, url, is_private, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    [id, userId, kind, String(filename).slice(0, 120), mime, buf.length, url, isPrivate ? 1 : 0, now()]);

  // Optional external storage mirror when configured
  const ext2 = db.get("SELECT * FROM integrations WHERE kind='storage' AND is_active=1 AND status='connected'");
  if (ext2 && ext2.provider === 'cloudinary') {
    try {
      const cloud = /^cloudinary:\/\/([^:]+):(.+)@(.+)$/.exec(`${ext2.provider}://${decrypt(ext2.api_key_enc)}:${decrypt(ext2.api_secret_enc)}@${ext2.project_id || ''}`);
      if (cloud) {
        const form = new FormData();
        form.append('file', new Blob([buf], { type: mime }), name);
        form.append('upload_preset', 'unsigned');
        const r = await fetch(`https://api.cloudinary.com/v1_1/${cloud[3]}/auto/upload`, {
          method: 'POST', headers: { Authorization: `Basic ${Buffer.from(`${cloud[1]}:${cloud[2]}`).toString('base64')}` }, body: form,
          signal: AbortSignal.timeout(15000)
        });
        if (r.ok) { const j = await r.json(); if (j.secure_url) db.run('UPDATE uploads SET url=? WHERE id=?', [j.secure_url, id]); }
      }
    } catch { /* local copy remains available */ }
  }
  return db.get('SELECT * FROM uploads WHERE id=?', [id]);
}

function find(id) { return db.get('SELECT * FROM uploads WHERE id=?', [id]); }

module.exports = { saveDataUrl, find, UP_DIR, PRIV_DIR, ensureDirs };
