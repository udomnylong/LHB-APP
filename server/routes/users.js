const express = require('express');
const { pool } = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const asyncHandler = require('../asyncHandler');
const { hashPassword } = require('../passwords');

const router = express.Router();

router.use(requireAuth, requireAdmin);

// GET /api/users — HR system account list for the admin Settings screen.
router.get('/', asyncHandler(async (req, res) => {
  const { rows } = await pool.query(
    'SELECT username, name, role, email, department, position FROM users ORDER BY username'
  );
  res.json({ status: 'ok', data: rows });
}));

// POST /api/users — create.
router.post('/', asyncHandler(async (req, res) => {
  const { username, password, name, role, email, department, position } = req.body || {};
  if (!username || !password) return res.status(400).json({ status: 'error', msg: 'username and password required' });
  const passwordHash = await hashPassword(String(password));

  try {
    await pool.query(
      `INSERT INTO users (username, password_hash, password_plain, name, role, email, department, position)
       VALUES ($1, $2, NULL, $3, $4, $5, $6, $7)`,
      [username, passwordHash, name || '', role || 'user', email || '', department || '', position || '']
    );
    res.json({ status: 'ok' });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ status: 'error', msg: 'Username already exists: ' + username });
    throw err;
  }
}));

// PUT /api/users/:username — edit profile fields and/or role.
router.put('/:username', asyncHandler(async (req, res) => {
  const { username } = req.params;
  const { password, name, role, email, department, position } = req.body || {};
  const setCols = [];
  const values = [username];
  const add = (col, val) => { values.push(val); setCols.push(`${col} = $${values.length}`); };
  if (password !== undefined) {
    if (!String(password)) return res.status(400).json({ status: 'error', msg: 'password cannot be empty' });
    add('password_hash', await hashPassword(String(password)));
    setCols.push('password_plain = NULL');
  }
  if (name !== undefined)       add('name', name);
  if (role !== undefined)       add('role', role);
  if (email !== undefined)      add('email', email);
  if (department !== undefined) add('department', department);
  if (position !== undefined)   add('position', position);
  if (!setCols.length) return res.status(400).json({ status: 'error', msg: 'No fields to update' });
  setCols.push('updated_at = now()');

  const result = await pool.query(`UPDATE users SET ${setCols.join(', ')} WHERE username = $1`, values);
  if (result.rowCount === 0) return res.status(404).json({ status: 'error', msg: 'User not found: ' + username });
  res.json({ status: 'ok' });
}));

// DELETE /api/users/:username — user_sessions.user_id has ON DELETE CASCADE, so this
// also immediately revokes any session the deleted user is currently using.
router.delete('/:username', asyncHandler(async (req, res) => {
  const { username } = req.params;
  if (req.user.username === username) return res.status(400).json({ status: 'error', msg: 'Cannot delete your own account while logged in as it' });
  const result = await pool.query('DELETE FROM users WHERE username = $1', [username]);
  if (result.rowCount === 0) return res.status(404).json({ status: 'error', msg: 'User not found: ' + username });
  res.json({ status: 'ok' });
}));

module.exports = router;
