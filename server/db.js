'use strict';
// SQLite persistence layer built on sql.js (WASM SQLite): no native build, works on Alpine.
// Data file: DATA_DIR/skp.sqlite. Optional Supabase Storage mirror (durable snapshot) when
// SUPABASE_URL + SUPABASE_SERVICE_KEY are configured (bucket: SUPABASE_DB_BUCKET || 'skp-db').
const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'skp.sqlite');

const state = { SQL: null, db: null, inTx: false, dirty: false, timer: null, ready: null };

function ensureDir() { fs.mkdirSync(DATA_DIR, { recursive: true }); }

function supabaseMirrorEnabled() {
  return Boolean(process.env.SUPABASE_URL && (process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY));
}
function mirrorHeaders() {
  const key = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  return { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/octet-stream' };
}
function mirrorUrl() {
  const bucket = process.env.SUPABASE_DB_BUCKET || 'skp-db';
  return `${process.env.SUPABASE_URL.replace(/\/$/, '')}/storage/v1/object/${bucket}/skp.sqlite`;
}

async function pullMirror() {
  if (!supabaseMirrorEnabled()) return false;
  try {
    const res = await fetch(mirrorUrl(), { headers: mirrorHeaders() });
    if (!res.ok) return false;
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length < 4096) return false;
    state.db = new state.SQL.Database(bytes);
    state.db.run('PRAGMA foreign_keys=ON');
    fs.writeFileSync(DB_FILE, bytes);
    return true;
  } catch (e) {
    console.warn('[db] mirror pull failed:', e.message);
    return false;
  }
}
async function pushMirror(bytes) {
  if (!supabaseMirrorEnabled()) return;
  try {
    const res = await fetch(mirrorUrl(), { method: 'POST', headers: { ...mirrorHeaders(), 'x-upsert': 'true' }, body: bytes });
    if (!res.ok) console.warn('[db] mirror push failed:', res.status);
  } catch (e) { console.warn('[db] mirror push error:', e.message); }
}

async function init() {
  if (state.ready) return state.ready;
  state.ready = (async () => {
    const initSqlJs = require('sql.js');
    state.SQL = await initSqlJs({ locateFile: f => path.join(path.dirname(require.resolve('sql.js')), f) });
    ensureDir();
    let loaded = false;
    if (fs.existsSync(DB_FILE)) {
      try {
        state.db = new state.SQL.Database(fs.readFileSync(DB_FILE));
        loaded = true;
      } catch (e) { console.warn('[db] local file unreadable, trying mirror:', e.message); }
    }
    if (!loaded) loaded = await pullMirror();
    if (!loaded) state.db = new state.SQL.Database();
    state.db.run('PRAGMA foreign_keys=ON');
    return state.db;
  })();
  return state.ready;
}

function db() { if (!state.db) throw new Error('DB not initialised'); return state.db; }

function all(sql, params = []) {
  const stmt = db().prepare(sql);
  try {
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    return rows;
  } finally { stmt.free(); }
}
function get(sql, params = []) { return all(sql, params)[0] || null; }
function exec(sql) { db().run(sql); markDirty(); }

function run(sql, params = []) {
  const stmt = db().prepare(sql);
  try {
    stmt.bind(params);
    stmt.step();
  } finally { stmt.free(); }
  const changes = db().getRowsModified();
  const row = get('SELECT last_insert_rowid() AS id');
  markDirty();
  return { changes, lastId: row ? row.id : 0 };
}

function tx(fn) {
  if (state.inTx) return fn();
  db().run('BEGIN');
  state.inTx = true;
  try {
    const result = fn();
    db().run('COMMIT');
    return result;
  } catch (e) {
    try { db().run('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  } finally { state.inTx = false; }
}

function markDirty() {
  state.dirty = true;
  if (state.timer) return;
  state.timer = setTimeout(() => { state.timer = null; flush().catch(() => {}); }, 250);
  if (state.timer.unref) state.timer.unref();
}

async function flush() {
  if (!state.dirty || !state.db) return;
  state.dirty = false;
  const bytes = Buffer.from(state.db.export());
  ensureDir();
  const tmp = `${DB_FILE}.tmp`;
  fs.writeFileSync(tmp, bytes);
  fs.renameSync(tmp, DB_FILE);
  await pushMirror(bytes);
}

function dump() { return Buffer.from(db().export()); }
async function restore(bytes) {
  state.db = new state.SQL.Database(bytes);
  state.db.run('PRAGMA foreign_keys=ON');
  state.dirty = true;
  await flush();
}

module.exports = { init, all, get, run, exec, tx, flush, dump, restore, DB_FILE, DATA_DIR, supabaseMirrorEnabled };
