'use strict';
const express = require('express');
const db = require('../db');
const auth = require('../auth');
const settings = require('../settings');
const { uuid, now, clampStr, toInt, fail, json } = require('../util');

const r = express.Router();

// Public: countries list
r.get('/countries', (req, res) => {
  const rows = db.all('SELECT id, code, name, dial_code, level_labels, languages, is_active FROM countries WHERE is_active=1 ORDER BY name');
  res.json({ countries: rows.map(c => ({ ...c, level_labels: json(c.level_labels, []), languages: json(c.languages, []) })) });
});

// Public: child locations of a country/parent (DB-driven cascading dropdowns)
r.get('/locations', (req, res) => {
  const countryId = toInt(req.query.countryId);
  if (!countryId) fail(400, 'countryId is required');
  const parentId = req.query.parentId ? toInt(req.query.parentId) : null;
  let rows;
  if (parentId) rows = db.all('SELECT id, name, level, parent_id, postal_code FROM locations WHERE country_id=? AND parent_id=? AND is_active=1 ORDER BY name COLLATE NOCASE', [countryId, parentId]);
  else rows = db.all('SELECT id, name, level, parent_id, postal_code FROM locations WHERE country_id=? AND level=0 AND is_active=1 ORDER BY name COLLATE NOCASE', [countryId]);
  res.json({ locations: rows });
});

// Addresses (delivery + profile addresses)
function addressRow(a) {
  const c = a.country_id ? db.get('SELECT name FROM countries WHERE id=?', [a.country_id]) : null;
  const div = a.division_id ? db.get('SELECT name FROM locations WHERE id=?', [a.division_id]) : null;
  const dist = a.district_id ? db.get('SELECT name FROM locations WHERE id=?', [a.district_id]) : null;
  const upa = a.upazila_id ? db.get('SELECT name FROM locations WHERE id=?', [a.upazila_id]) : null;
  return { ...a, country: c && c.name, division: div && div.name, district: dist && dist.name, upazila: upa && upa.name };
}

r.get('/addresses', auth.requireAuth, (req, res) => {
  res.json({ addresses: db.all('SELECT * FROM addresses WHERE user_id=? ORDER BY is_default DESC, created_at DESC', [req.user.id]).map(addressRow) });
});

function validateAddress(b) {
  const country = db.get('SELECT * FROM countries WHERE id=? AND is_active=1', [toInt(b.countryId)]);
  if (!country) fail(400, 'Country is required');
  let divisionId = b.divisionId ? toInt(b.divisionId) : null;
  let districtId = b.districtId ? toInt(b.districtId) : null;
  let upazilaId = b.upazilaId ? toInt(b.upazilaId) : null;
  if (divisionId) {
    const d = db.get('SELECT * FROM locations WHERE id=? AND country_id=? AND level=0 AND is_active=1', [divisionId, country.id]);
    if (!d) fail(400, 'Invalid division/state for selected country');
  } else divisionId = null;
  if (districtId) {
    const d = db.get('SELECT * FROM locations WHERE id=? AND country_id=? AND active=1', [districtId, country.id]).length ? null : db.get('SELECT * FROM locations WHERE id=? AND country_id=? AND is_active=1', [districtId, country.id]);
    if (!d || (divisionId && d.parent_id !== divisionId)) fail(400, 'Invalid district/city for selected division/state');
  } else districtId = null;
  if (upazilaId) {
    const d = db.get('SELECT * FROM locations WHERE id=? AND country_id=? AND is_active=1', [upazilaId, country.id]);
    if (!d || (districtId && d.parent_id !== districtId)) fail(400, 'Invalid upazila/local area for selected district');
  } else upazilaId = null;
  if (!divisionId && !districtId && !upazilaId && !clampStr(b.village || b.street, 200)) fail(400, 'Provide location selection or a manual address (village/street)');
  return { country, divisionId, districtId, upazilaId };
}

r.post('/addresses', auth.requireAuth, (req, res) => {
  const b = req.body || {};
  const v = validateAddress(b);
  const id = uuid();
  const count = (db.get('SELECT COUNT(*) AS c FROM addresses WHERE user_id=?', [req.user.id]) || { c: 0 }).c;
  const isDefault = b.isDefault || count === 0 ? 1 : 0;
  if (isDefault) db.run('UPDATE addresses SET is_default=0 WHERE user_id=?', [req.user.id]);
  db.run(`INSERT INTO addresses (id, user_id, label, recipient_name, phone, country_id, division_id, district_id, upazila_id, village, road, house, block, landmark, postal_code, extra, is_default, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [id, req.user.id, clampStr(b.label || 'Home', 30), clampStr(b.recipientName, 80), clampStr(b.phone, 20), v.country.id, v.divisionId, v.districtId, v.upazilaId,
      clampStr(b.village || b.street, 160), clampStr(b.road, 160), clampStr(b.house, 60), clampStr(b.block, 60), clampStr(b.landmark, 160), clampStr(b.postalCode, 20), clampStr(b.extra, 300), isDefault, now(), now()]);
  res.json({ address: addressRow(db.get('SELECT * FROM addresses WHERE id=?', [id])) });
});

r.put('/addresses/:id', auth.requireAuth, (req, res) => {
  const a = db.get('SELECT * FROM addresses WHERE id=? AND user_id=?', [req.params.id, req.user.id]);
  if (!a) fail(404, 'Address not found');
  const b = req.body || {};
  const v = validateAddress({ ...b, countryId: b.countryId || a.country_id, divisionId: b.divisionId !== undefined ? b.divisionId : a.division_id, districtId: b.districtId !== undefined ? b.districtId : a.district_id, upazilaId: b.upazilaId !== undefined ? b.upazilaId : a.upazila_id, village: b.village !== undefined ? b.village : a.village });
  const isDefault = b.isDefault ? 1 : a.is_default;
  if (isDefault === 1) db.run('UPDATE addresses SET is_default=0 WHERE user_id=?', [req.user.id]);
  db.run(`UPDATE addresses SET label=?, recipient_name=?, phone=?, country_id=?, division_id=?, district_id=?, upazila_id=?, village=?, road=?, house=?, block=?, landmark=?, postal_code=?, extra=?, is_default=?, updated_at=? WHERE id=? AND user_id=?`,
    [clampStr(b.label ?? a.label, 30), clampStr(b.recipientName ?? a.recipient_name, 80), clampStr(b.phone ?? a.phone, 20), v.country.id, v.divisionId, v.districtId, v.upazilaId,
      clampStr(b.village ?? a.village, 160), clampStr(b.road ?? a.road, 160), clampStr(b.house ?? a.house, 60), clampStr(b.block ?? a.block, 60), clampStr(b.landmark ?? a.landmark, 160), clampStr(b.postalCode ?? a.postal_code, 20), clampStr(b.extra ?? a.extra, 300), isDefault, now(), a.id, req.user.id]);
  res.json({ address: addressRow(db.get('SELECT * FROM addresses WHERE id=?', [a.id])) });
});

r.delete('/addresses/:id', auth.requireAuth, (req, res) => {
  const a = db.get('SELECT * FROM addresses WHERE id=? AND user_id=?', [req.params.id, req.user.id]);
  if (!a) fail(404, 'Address not found');
  db.run('DELETE FROM addresses WHERE id=?', [a.id]);
  if (a.is_default) {
    const next = db.get('SELECT * FROM addresses WHERE user_id=? ORDER BY created_at DESC LIMIT 1', [req.user.id]);
    if (next) db.run('UPDATE addresses SET is_default=1 WHERE id=?', [next.id]);
  }
  res.json({ ok: true });
});

module.exports = r;
module.exports.validateAddress = validateAddress;
module.exports.addressRow = addressRow;
