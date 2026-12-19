'use strict';
// SKP server entry point: REST API under /api, Socket.IO realtime, media (/uploads + private
// /api/media/private), and the built React app (/) plus the admin panel (/admin612600).
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const express = require('express');
const { Server } = require('socket.io');

const db = require('./db');
const schema = require('./schema');
const settings = require('./settings');
const auth = require('./auth');
const realtime = require('./realtime');
const uploads = require('./uploads');
const { fail } = require('./util');

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, 'public');

async function main() {
  await db.init();
  db.exec(schema.SCHEMA);
  schema.seedIfEmpty();
  settings.loadAll();
  uploads.ensureDirs();

  const app = express();
  const server = http.createServer(app);
  const io = new Server(server, { cors: { origin: true, credentials: true }, maxHttpBufferSize: 1e6 });
  realtime.init(io);

  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '16mb' }));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));

  // --- Baseline security headers ---
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=(self)');
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob: mediasoup:; connect-src 'self' ws: wss:; font-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    next();
  });

  // --- CSRF: reject cross-site state-changing API requests (cookie auth is SameSite=Lax too) ---
  app.use('/api', (req, res, next) => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      const origin = req.headers.origin;
      const host = req.headers.host;
      if (origin) {
        try {
          const o = new URL(origin);
          if (o.host !== host) return fail(res, 403, 'Cross-site request rejected', 'csrf');
        } catch { return fail(res, 403, 'Cross-site request rejected', 'csrf'); }
      }
    }
    next();
  });

  app.use(auth.attachUser);

  // --- Maintenance mode (admins and health remain reachable) ---
  app.use('/api', (req, res, next) => {
    const cfg = (settings.get('app') || {});
    if (!cfg.maintenanceMode) return next();
    if (req.path === '/health' || req.path.startsWith('/admin') || (req.user && req.user.role === 'admin')) return next();
    if (req.path === '/auth/me' || req.path === '/bootstrap' || req.path === '/auth/login' || req.path === '/auth/admin/login') return next();
    return fail(res, 503, cfg.maintenanceMessage || 'SKP is under maintenance. Please try again shortly.', 'maintenance');
  });

  app.get('/api/health', (req, res) => res.json({ ok: true, app: 'SKP', time: new Date().toISOString() }));

  // --- API modules ---
  app.use('/api', require('./routes/auth'));
  app.use('/api', require('./routes/locations'));
  app.use('/api', require('./routes/social'));
  app.use('/api', require('./routes/wallet'));
  app.use('/api', require('./routes/messaging'));
  app.use('/api', require('./routes/calls'));
  app.use('/api', require('./routes/creator'));
  app.use('/api', require('./routes/shop'));
  app.use('/api', require('./routes/games'));
  app.use('/api', require('./routes/live'));
  app.use('/api', require('./routes/admin'));

  // --- Public uploads (validated types only, stored outside the web root mapping by uploads.js) ---
  app.use('/uploads', express.static(uploads.UP_DIR, { fallthrough: false, maxAge: '7d', immutable: false }));

  // --- Private media (KYC documents, face-verification captures): owner or authorized admin only ---
  app.get('/api/media/private/:id', auth.requireAuth, (req, res) => {
    const up = uploads.find(req.params.id);
    if (!up || up.is_private !== 0) { const row = up || db.get('SELECT * FROM uploads WHERE id=?', [req.params.id]); if (!row) return fail(res, 404, 'File not found'); return servePrivate(res, req, row); }
    return servePrivate(res, req, up);
  });
  function servePrivate(res, req, row) {
    if (row.user_id !== req.user.id && !(req.user.role === 'admin' && auth.adminCan(req.user, 'kyc') || req.user.role === 'admin' && auth.adminCan(req.user, 'moderation'))) {
      return fail(res, 403, 'Not allowed');
    }
    const file = path.join(row.is_private ? uploads.PRIV_DIR : uploads.UP_DIR, row.filename);
    if (!fs.existsSync(file)) return fail(res, 404, 'File missing');
    if (row.user_id !== req.user.id) {
      db.run('INSERT INTO audit_logs (admin_id, admin_name, action, target_type, target_id, meta, created_at) VALUES (?,?,?,?,?,?,?)',
        [req.user.id, req.user.username, 'view_private_media', 'upload', row.id, '{}', new Date().toISOString()]);
    }
    res.setHeader('Content-Type', row.mime || 'application/octet-stream');
    res.setHeader('Cache-Control', 'private, no-store');
    fs.createReadStream(file).pipe(res);
  }

  // --- Static client (built by Vite) + admin panel ---
  app.use('/assets', express.static(path.join(PUBLIC_DIR, 'assets'), { maxAge: '30d' }));
  app.use(express.static(PUBLIC_DIR, { index: false, maxAge: '1h' }));

  const ADMIN_PATH = '/admin612600';
  const sendHtml = (file) => (req, res) => {
    const f = path.join(PUBLIC_DIR, file);
    if (!fs.existsSync(f)) return res.status(503).type('text/plain').send('SKP frontend is not built yet. Run: npm run build');
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(f);
  };
  app.get(ADMIN_PATH, sendHtml('admin.html'));
  app.get(`${ADMIN_PATH}/{*splat}`, sendHtml('admin.html'));
  app.use('/api', (req, res) => fail(res, 404, 'API endpoint not found', 'not_found'));
  app.get('/', sendHtml('index.html'));
  app.get('/{*splat}', sendHtml('index.html'));

  // --- Error handling (never leak internals; keep a safe log) ---
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (err && err.status && err.expose) return fail(res, err.status, err.message, err.code, err.details);
    if (err && err.type === 'entity.too.large') return fail(res, 413, 'File is too large');
    console.error('[error]', req.method, req.path, err && err.message);
    return fail(res, 500, 'Something went wrong. Please try again.');
  });

  server.listen(PORT, '0.0.0.0', () => console.log(`SKP server listening on 0.0.0.0:${PORT}`));

  // Periodic DB flush (sql.js is in-memory; flush persists to DATA_DIR/skp.sqlite + optional mirror).
  setInterval(() => { try { db.flush(); } catch (e) { console.error('[flush]', e.message); } }, 5000).unref();
  const graceful = () => { try { db.flush(); } catch {} setTimeout(() => process.exit(0), 200); };
  process.on('SIGTERM', graceful);
  process.on('SIGINT', graceful);
}

main().catch((e) => { console.error('[fatal]', e); process.exit(1); });
