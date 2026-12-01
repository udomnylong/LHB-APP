const express = require('express');
const crypto = require('crypto');
const { rateLimit } = require('express-rate-limit');
const { pool, withTransaction } = require('../db');
const { requireAuth, requireStaffAuth, SESSION_TTL_MS, STAFF_SESSION_TTL_MS } = require('../middleware/auth');
const asyncHandler = require('../asyncHandler');
const { sendTelegramMessage } = require('../telegramClient');
const { hashPassword, verifyPassword } = require('../passwords');

const router = express.Router();

function newToken() {
  return crypto.randomBytes(32).toString('hex');
}

function normalizeDeviceId(v) {
  const s = String(v || '').trim();
  return /^[A-Za-z0-9_-]{8,100}$/.test(s) ? s : null;
}

// Staff Portal: one device per account. A live session on a *different* device blocks
// the login (the staff member logs out there, or an admin uses Sign Out in HR System).
// Logging in again on the *same* device replaces its old session. The partial unique
// index uq_staff_sessions_one_device makes this race-free. Returns null on success, or
// { since } when blocked.
async function createSingleDeviceSession(staffCode, token, expiresAt, deviceId) {
  let active;
  try {
    // Expired-but-unrevoked sessions would otherwise hold the unique index forever.
    await pool.query(
      `UPDATE staff_sessions SET revoked_at = now()
       WHERE staff_code = $1 AND revoked_at IS NULL AND expires_at <= now()`,
      [staffCode]
    );
    ({ rows: active } = await pool.query(
      `SELECT id, device_id, COALESCE(last_seen_at, created_at) AS since FROM staff_sessions
       WHERE staff_code = $1 AND revoked_at IS NULL AND expires_at > now()`,
      [staffCode]
    ));
  } catch (e) {
    if (e.code !== '42703') throw e;
    // device_id/last_seen_at columns not added yet (npm run db:schema pending) — keep
    // logins working without the device rule rather than locking everyone out.
    await pool.query(
      'INSERT INTO staff_sessions (staff_code, session_token, expires_at) VALUES ($1, $2, $3)',
      [staffCode, token, expiresAt]
    );
    return null;
  }

  const other = active.find((s) => !deviceId || s.device_id !== deviceId);
  if (other) return { since: other.since };
  if (active.length) {
    await pool.query(
      'UPDATE staff_sessions SET revoked_at = now() WHERE id = ANY($1::bigint[])',
      [active.map((s) => s.id)]
    );
  }
  try {
    await pool.query(
      'INSERT INTO staff_sessions (staff_code, session_token, expires_at, device_id) VALUES ($1, $2, $3, $4)',
      [staffCode, token, expiresAt, deviceId]
    );
  } catch (e) {
    if (e.code === '23505') return { since: new Date() }; // another device won the race
    throw e;
  }
  return null;
}

function createIdentityLimiter(field, limit) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    keyGenerator: (req) => String((req.body && req.body[field]) || 'unknown').trim().toLowerCase(),
    standardHeaders: true,
    legacyHeaders: false,
    message: { status: 'error', msg: 'Too many attempts. Please try again later.' },
  });
}

// POST /api/auth/login
router.post('/login', createIdentityLimiter('username', 10), asyncHandler(async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '').trim();
  if (!username || !password) return res.status(400).json({ status: 'error', msg: 'Username and password required' });

  const { rows } = await pool.query('SELECT * FROM users WHERE username = $1', [username]);
  const user = rows[0];
  const passwordOk = !!user && (user.password_hash
    ? await verifyPassword(password, user.password_hash)
    : user.password_plain === password);
  if (!passwordOk) return res.status(401).json({ status: 'error', msg: 'Invalid username or password' });

  if (!user.password_hash || user.password_plain) {
    const passwordHash = user.password_hash || await hashPassword(password);
    await pool.query(
      'UPDATE users SET password_hash = $1, password_plain = NULL, updated_at = now() WHERE id = $2',
      [passwordHash, user.id]
    );
  }

  const isAdmin = (user.role || '').toLowerCase() === 'admin';
  const now = new Date();

  if (!isAdmin) {
    const active = await pool.query(
      `SELECT created_at FROM user_sessions WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() LIMIT 1`,
      [user.id]
    );
    if (active.rows[0]) {
      return res.status(409).json({
        status: 'error', code: 'CONCURRENT_SESSION',
        msg: 'This user is already logged in on another device.',
        since: active.rows[0].created_at,
      });
    }
  }

  // Clean up any stale sessions for this user, then issue a fresh one.
  await pool.query('UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL', [user.id]);
  const token = newToken();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  await pool.query(
    'INSERT INTO user_sessions (user_id, session_token, expires_at) VALUES ($1, $2, $3)',
    [user.id, token, expiresAt]
  );

  res.json({
    status: 'ok', token,
    user: { username: user.username, name: user.name, role: user.role, email: user.email, department: user.department, position: user.position },
  });
}));

// POST /api/auth/staff-login — authenticate a staff member without exposing the directory.
router.post('/staff-login', createIdentityLimiter('email', 10), asyncHandler(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const password = normalizePhone(req.body.password);
  const passwordToStore = normalizePhone(req.body.passwordToStore);
  if (!email || !password) return res.status(400).json({ status: 'error', msg: 'Email and password required' });

  const { rows } = await pool.query(
    'SELECT * FROM staff WHERE lower(trim(gmail)) = $1 LIMIT 1',
    [email]
  );
  const staff = rows[0];
  if (!staff) return res.status(401).json({ status: 'error', msg: 'Invalid Gmail or password' });

  const status = String(staff.employment_status || '').trim();
  if (status === 'បានឈប់' || status === 'បានព្យួរ') {
    return res.status(403).json({ status: 'error', code: 'STAFF_DISABLED', msg: 'Staff account is disabled' });
  }

  const passwordOk = staff.portal_password_hash
    ? await verifyPassword(password, staff.portal_password_hash)
    : matchesPhonePassword(staff.phone, password);
  if (!passwordOk) return res.status(401).json({ status: 'error', msg: 'Invalid Gmail or password' });

  if (!staff.portal_password_hash) {
    const passwordHash = await hashPassword(passwordToStore || password);
    await pool.query(
      'UPDATE staff SET portal_password_hash = $1, updated_at = now() WHERE staff_code = $2',
      [passwordHash, staff.staff_code]
    );
  }

  const token = newToken();
  const expiresAt = new Date(Date.now() + STAFF_SESSION_TTL_MS);
  const deviceId = normalizeDeviceId(req.body.deviceId);
  const blocked = await createSingleDeviceSession(staff.staff_code, token, expiresAt, deviceId);
  if (blocked) {
    return res.status(409).json({
      status: 'error', code: 'DEVICE_IN_USE',
      msg: 'This account is already signed in on another device.',
      since: blocked.since,
    });
  }

  const { portal_password_hash, telegram_chat_id, ...safeStaff } = staff;
  res.json({ status: 'ok', token, staff: safeStaff });
}));

router.post('/staff-logout', requireStaffAuth, asyncHandler(async (req, res) => {
  await pool.query('UPDATE staff_sessions SET revoked_at = now() WHERE id = $1', [req.staffSession.id]);
  res.json({ status: 'ok' });
}));

router.put('/staff-password', requireStaffAuth, asyncHandler(async (req, res) => {
  const oldPassword = normalizePhone(req.body.oldPassword);
  const newPassword = normalizePhone(req.body.newPassword);
  if (!oldPassword || newPassword.length < 6) {
    return res.status(400).json({ status: 'error', msg: 'Current password and a new password of at least 6 digits are required' });
  }

  const staff = req.staff;
  const passwordOk = staff.portal_password_hash
    ? await verifyPassword(oldPassword, staff.portal_password_hash)
    : matchesPhonePassword(staff.phone, oldPassword);
  if (!passwordOk) return res.status(400).json({ status: 'error', msg: 'Current password is incorrect' });

  const passwordHash = await hashPassword(newPassword);
  await pool.query(
    'UPDATE staff SET portal_password_hash = $1, updated_at = now() WHERE staff_code = $2',
    [passwordHash, staff.staff_code]
  );
  res.json({ status: 'ok' });
}));

// POST /api/auth/logout
router.post('/logout', requireAuth, asyncHandler(async (req, res) => {
  await pool.query('UPDATE user_sessions SET revoked_at = now() WHERE id = $1', [req.session.id]);
  res.json({ status: 'ok' });
}));

// GET /api/auth/session — heartbeat; requireAuth already rejects expired/invalid tokens.
router.get('/session', requireAuth, asyncHandler(async (req, res) => {
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await pool.query('UPDATE user_sessions SET last_seen_at = now(), expires_at = $2 WHERE id = $1', [req.session.id, expiresAt]);
  res.json({ status: 'ok', active: true, user: req.user });
}));

function normalizePhone(v) {
  return String(v || '').replace(/[^0-9]/g, '');
}

function matchesPhonePassword(phoneValue, password) {
  const phone = normalizePhone(phoneValue);
  if (!phone || !password) return false;
  return phone === password ||
    phone.slice(-9) === password.slice(-9) ||
    phone.slice(-8) === password.slice(-8) ||
    (password.startsWith('0') && phone === password) ||
    (!password.startsWith('0') && phone === '0' + password);
}

async function findStaffByPhone(phone) {
  const pn0 = phone.replace(/^0+/, '');
  const { rows } = await pool.query(
    `SELECT * FROM staff WHERE regexp_replace(phone, '[^0-9]', '', 'g') = $1
        OR regexp_replace(phone, '[^0-9]', '', 'g') = $2
        OR right(regexp_replace(phone, '[^0-9]', '', 'g'), 9) = right($1, 9)
     LIMIT 1`,
    [phone, pn0]
  );
  return rows[0] || null;
}

// POST /api/auth/otp/send
router.post('/otp/send', createIdentityLimiter('phone', 5), asyncHandler(async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  if (phone.length < 8) return res.status(400).json({ status: 'error', msg: 'Phone invalid' });

  const staff = await findStaffByPhone(phone);
  if (!staff) return res.status(404).json({ status: 'error', msg: 'Phone not found' });
  if (!staff.telegram_chat_id) return res.status(400).json({ status: 'error', msg: 'Not registered. Send /start to @lhb_system_bot' });

  const otp = String(crypto.randomInt(100000, 1000000));
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
  await pool.query('INSERT INTO staff_otp (staff_code, otp_code, expires_at) VALUES ($1, $2, $3)', [staff.staff_code, otp, expiresAt]);
  await sendTelegramMessage(staff.telegram_chat_id, `LHB HR OTP\n\n${staff.name}\nCode: ${otp}\n\nExpire 5min`);
  res.json({ status: 'ok' });
}));

// POST /api/auth/otp/verify
router.post('/otp/verify', createIdentityLimiter('phone', 10), asyncHandler(async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const code = String(req.body.code || '').trim();

  const staff = await findStaffByPhone(phone);
  if (!staff) return res.status(404).json({ status: 'error', msg: 'Phone not found' });

  const otpUsed = await withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT id FROM staff_otp
       WHERE staff_code = $1 AND otp_code = $2 AND used_at IS NULL AND expires_at > now()
       ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [staff.staff_code, code]
    );
    if (!rows[0]) return false;
    await client.query('UPDATE staff_otp SET used_at = now() WHERE id = $1', [rows[0].id]);
    return true;
  });
  if (!otpUsed) return res.status(400).json({ status: 'error', msg: 'OTP incorrect or expired' });

  const { rows: safeStaffRows } = await pool.query(
    `SELECT staff_code, name, name_latin, position, department, project_name, photo_url, employment_status
     FROM staff WHERE staff_code = $1`,
    [staff.staff_code]
  );
  res.json({ status: 'ok', staff: safeStaffRows[0] });
}));

module.exports = router;
