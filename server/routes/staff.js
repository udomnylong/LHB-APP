const express = require('express');
const { pool } = require('../db');
const {
  requireAuth,
  requireStaffAuth,
  requireAdmin,
  requirePrivileged,
  STAFF_SESSION_TTL_MS,
} = require('../middleware/auth');
const asyncHandler = require('../asyncHandler');

const router = express.Router();

const COLUMNS = [
  'staff_code', 'name', 'name_latin', 'sex', 'lv', 'position', 'department', 'project_name',
  'date_of_birth', 'starting_date', 'resign_date', 'salary', 'gmail', 'bank_name', 'bank_number',
  'photo_url', 'phone', 'employment_status', 'telegram_chat_id',
];

const DIRECTORY_COLUMNS = [
  'staff_code', 'name', 'name_latin', 'sex', 'position', 'department',
  'project_name', 'photo_url', 'employment_status',
];

// Public kiosk directory: intentionally excludes contact, payroll, bank, and Telegram data.
router.get('/directory', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT ${DIRECTORY_COLUMNS.join(', ')} FROM staff ORDER BY staff_code`
  );
  res.json({ status: 'ok', data: rows });
}));

router.get('/public/:staffCode', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT staff_code, name, sex, starting_date, position, department, photo_url, employment_status
     FROM staff WHERE staff_code = $1`,
    [req.params.staffCode]
  );
  if (!rows[0]) return res.status(404).json({ status: 'error', msg: 'Staff not found' });
  res.json({ status: 'ok', data: rows[0] });
}));

router.get('/me', requireStaffAuth, asyncHandler(async (req, res) => {
  const fields = COLUMNS.filter((column) => column !== 'telegram_chat_id');
  const { rows } = await pool.query(
    `SELECT ${fields.join(', ')} FROM staff WHERE staff_code = $1`,
    [req.staff.staff_code]
  );
  const expiresAt = new Date(Date.now() + STAFF_SESSION_TTL_MS);
  await pool.query(
    'UPDATE staff_sessions SET expires_at = $1 WHERE id = $2',
    [expiresAt, req.staffSession.id]
  );
  res.json({ status: 'ok', data: rows[0] });
}));

// The full staff directory requires an HR session; public kiosk callers use the
// reduced directory above.
router.get('/', requireAuth, asyncHandler(async (req, res) => {
  const { rows } = await pool.query(`SELECT ${COLUMNS.join(', ')} FROM staff ORDER BY staff_code`);
  res.json({ status: 'ok', data: rows });
}));

router.put('/:staffCode/photo', requireStaffAuth, asyncHandler(async (req, res) => {
  const { staffCode } = req.params;
  if (req.staff.staff_code !== staffCode) {
    return res.status(403).json({ status: 'error', msg: 'You may only update your own profile photo' });
  }
  const photoUrl = String(req.body.photoUrl || '').trim();
  if (!photoUrl) return res.status(400).json({ status: 'error', msg: 'photoUrl required' });

  const result = await pool.query(
    'UPDATE staff SET photo_url = $2, updated_at = now() WHERE staff_code = $1',
    [staffCode, photoUrl]
  );
  if (result.rowCount === 0) return res.status(404).json({ status: 'error', msg: 'Staff not found: ' + staffCode });
  res.json({ status: 'ok' });
}));

router.use(requireAuth, requirePrivileged);

// GET /api/staff/app-sessions — Staff Portal usage per staff member (active, non-revoked,
// unexpired sessions only). Staff without a row here are not signed in to the app.
router.get('/app-sessions', asyncHandler(async (req, res) => {
  const withLastSeen = `
    SELECT staff_code, COUNT(*)::int AS active_sessions,
           MAX(COALESCE(last_seen_at, created_at)) AS last_seen, MAX(created_at) AS last_login
    FROM staff_sessions WHERE revoked_at IS NULL AND expires_at > now()
    GROUP BY staff_code`;
  const withoutLastSeen = `
    SELECT staff_code, COUNT(*)::int AS active_sessions,
           MAX(created_at) AS last_seen, MAX(created_at) AS last_login
    FROM staff_sessions WHERE revoked_at IS NULL AND expires_at > now()
    GROUP BY staff_code`;
  let result;
  try {
    result = await pool.query(withLastSeen);
  } catch (e) {
    if (e.code !== '42703') throw e; // undefined_column: schema not applied yet
    result = await pool.query(withoutLastSeen);
  }
  res.json({ status: 'ok', data: result.rows, serverTime: new Date().toISOString() });
}));

// POST /api/staff/:staffCode/signout — admin kicks a staff member out of the Staff Portal
// by revoking every active session; their app logs out on its next server check.
router.post('/:staffCode/signout', requireAdmin, asyncHandler(async (req, res) => {
  const result = await pool.query(
    `UPDATE staff_sessions SET revoked_at = now()
     WHERE staff_code = $1 AND revoked_at IS NULL`,
    [req.params.staffCode]
  );
  res.json({ status: 'ok', revoked: result.rowCount });
}));

// POST /api/staff/:staffCode/reset-password — admin resets a staff member's Staff Portal
// password back to the default (their phone number) and signs out every device.
router.post('/:staffCode/reset-password', requireAdmin, asyncHandler(async (req, res) => {
  const result = await pool.query(
    'UPDATE staff SET portal_password_hash = NULL, updated_at = now() WHERE staff_code = $1',
    [req.params.staffCode]
  );
  if (!result.rowCount) return res.status(404).json({ status: 'error', msg: 'Staff not found' });
  await pool.query(
    'UPDATE staff_sessions SET revoked_at = now() WHERE staff_code = $1 AND revoked_at IS NULL',
    [req.params.staffCode]
  );
  res.json({ status: 'ok' });
}));

// POST /api/staff — create
router.post('/', asyncHandler(async (req, res) => {
  const row = req.body || {};
  if (!row.staff_code) return res.status(400).json({ status: 'error', msg: 'staff_code required' });

  const values = COLUMNS.map((c) => row[c] ?? null);
  const placeholders = COLUMNS.map((_, i) => `$${i + 1}`).join(', ');
  await pool.query(
    `INSERT INTO staff (${COLUMNS.join(', ')}) VALUES (${placeholders})`,
    values
  );
  res.json({ status: 'ok' });
}));

// PUT /api/staff/:staffCode — partial update
router.put('/:staffCode', asyncHandler(async (req, res) => {
  const { staffCode } = req.params;
  const row = req.body || {};
  const setCols = COLUMNS.filter((c) => c !== 'staff_code' && row[c] !== undefined);
  if (setCols.length === 0) return res.status(400).json({ status: 'error', msg: 'No fields to update' });

  const setClause = setCols.map((c, i) => `${c} = $${i + 2}`).join(', ');
  const values = [staffCode, ...setCols.map((c) => row[c])];
  const result = await pool.query(
    `UPDATE staff SET ${setClause}, updated_at = now() WHERE staff_code = $1`,
    values
  );
  if (result.rowCount === 0) return res.status(404).json({ status: 'error', msg: 'Staff not found: ' + staffCode });
  res.json({ status: 'ok' });
}));

// POST /api/staff/clear-salaries — bulk-clears salary for every staff row (admin-only
// "ព័ត៌មានបុគ្គលិក" UI action). Destructive and irreversible without a prior backup.
router.post('/clear-salaries', requireAdmin, asyncHandler(async (req, res) => {
  const result = await pool.query(`UPDATE staff SET salary = NULL, updated_at = now() WHERE salary IS NOT NULL`);
  res.json({ status: 'ok', cleared: result.rowCount });
}));

// DELETE /api/staff/:staffCode
router.delete('/:staffCode', asyncHandler(async (req, res) => {
  const result = await pool.query('DELETE FROM staff WHERE staff_code = $1', [req.params.staffCode]);
  if (result.rowCount === 0) return res.status(404).json({ status: 'error', msg: 'Staff not found: ' + req.params.staffCode });
  res.json({ status: 'ok' });
}));

module.exports = router;
