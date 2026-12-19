'use strict';
const { EventEmitter } = require('node:events');
const db = require('./db');
const { uuid, now, json } = require('./util');

const bus = new EventEmitter();
bus.setMaxListeners(200);

function notify(userId, type, title, body, data = {}) {
  if (!userId) return null;
  const id = uuid();
  db.run('INSERT INTO notifications (id, user_id, type, title, body, data, created_at) VALUES (?,?,?,?,?,?,?)',
    [id, userId, type, title || 'SKP', body || '', JSON.stringify(data), now()]);
  const row = { id, user_id: userId, type, title, body, data, is_read: 0, created_at: now() };
  bus.emit('notify', row);
  return row;
}

function list(userId, limit = 50) {
  return db.all('SELECT * FROM notifications WHERE user_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?', [userId, limit])
    .map(r => ({ ...r, data: json(r.data, {}) }));
}
function unreadCount(userId) {
  return (db.get('SELECT COUNT(*) AS c FROM notifications WHERE user_id=? AND is_read=0', [userId]) || { c: 0 }).c;
}
function markRead(userId, id) {
  if (id) db.run('UPDATE notifications SET is_read=1 WHERE user_id=? AND id=?', [userId, id]);
  else db.run('UPDATE notifications SET is_read=1 WHERE user_id=?', [userId]);
}

module.exports = { bus, notify, list, unreadCount, markRead };
