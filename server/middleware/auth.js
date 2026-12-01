const { pool } = require('../db');
const asyncHandler = require('../asyncHandler');

const SESSION_TTL_MS = 10 * 60 * 1000; // matches the old Code.gs SESSION_TIMEOUT
const STAFF_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function extractToken(req) {
  const header = req.headers.authorization || '';
  const match = header.match(/^Bearer (.+)$/i);
  return match ? match[1].trim() : null;
}

const requireAuth = asyncHandler(async (req, res, next) => {
  const token = extractToken(req);
  if (!token) return res.status(401).json({ status: 'error', msg: 'Missing bearer token' });

  const { rows } = await pool.query(
    `SELECT s.id AS session_id, s.expires_at, s.revoked_at, u.id AS user_id, u.username, u.name, u.role, u.email, u.department, u.position
     FROM user_sessions s JOIN users u ON u.id = s.user_id
     WHERE s.session_token = $1`,
    [token]
  );
  const session = rows[0];
  if (!session || session.revoked_at || new Date(session.expires_at) < new Date()) {
    return res.status(401).json({ status: 'error', msg: 'Session expired or invalid' });
  }

  req.session = { id: session.session_id, token };
  req.user = {
    id: session.user_id, username: session.username, name: session.name,
    role: session.role, email: session.email, department: session.department, position: session.position,
  };
  next();
});

const requireStaffAuth = asyncHandler(async (req, res, next) => {
  const token = extractToken(req);
  if (!token) return res.status(401).json({ status: 'error', msg: 'Missing bearer token' });

  const { rows } = await pool.query(
    `SELECT s.id AS session_id, s.expires_at, u.*
     FROM staff_sessions s JOIN staff u ON u.staff_code = s.staff_code
     WHERE s.session_token = $1 AND s.revoked_at IS NULL AND s.expires_at > now()`,
    [token]
  );
  const session = rows[0];
  if (!session) return res.status(401).json({ status: 'error', msg: 'Session expired or invalid' });

  const status = String(session.employment_status || '').trim();
  if (status === 'បានឈប់' || status === 'បានព្យួរ') {
    return res.status(403).json({ status: 'error', msg: 'Staff account is disabled' });
  }

  req.staffSession = { id: session.session_id, token };
  req.staff = session;

  // Record activity for the HR "who is using the app" view. Throttled to one write per
  // minute per session, fire-and-forget, and never blocks the request (it also stays
  // harmless if the last_seen_at column has not been added to the database yet).
  // Also binds sessions created before the one-device rule to the phone holding them
  // (X-Device-Id header), so that phone can log in again later without being blocked.
  const deviceId = String((req.query && req.query.deviceId) || req.headers['x-device-id'] || '').trim();
  const validDevice = /^[A-Za-z0-9_-]{8,100}$/.test(deviceId) ? deviceId : null;
  pool.query(
    `UPDATE staff_sessions
       SET last_seen_at = now(), device_id = COALESCE(device_id, $2)
     WHERE id = $1 AND (last_seen_at IS NULL OR last_seen_at < now() - interval '60 seconds'
                        OR (device_id IS NULL AND $2::text IS NOT NULL))`,
    [session.session_id, validDevice]
  ).catch(() => {});

  next();
});

// Chain after requireAuth (needs req.user). Every other write route in this app only
// checks "is logged in" and relies on hr-system.html's client-side page permissions to
// hide admin-only actions — fine for approving a leave request, not fine for creating
// accounts/changing roles, so user management gets a real server-side check.
function requireAdmin(req, res, next) {
  if (!req.user || (req.user.role || '').toLowerCase() !== 'admin') {
    return res.status(403).json({ status: 'error', msg: 'Admin role required' });
  }
  next();
}

function requirePrivileged(req, res, next) {
  const role = String(req.user && req.user.role || '').toLowerCase();
  if (!['admin', 'manager', 'finance'].includes(role)) {
    return res.status(403).json({ status: 'error', msg: 'Manager role required' });
  }
  next();
}

function requireProjectManager(req, res, next) {
  const role = String(req.user && req.user.role || '').toLowerCase();
  if (!['admin', 'manager', 'finance', 'hr'].includes(role)) {
    return res.status(403).json({ status: 'error', msg: 'Project management role required' });
  }
  next();
}

module.exports = {
  requireAuth,
  requireStaffAuth,
  requireAdmin,
  requirePrivileged,
  requireProjectManager,
  extractToken,
  SESSION_TTL_MS,
  STAFF_SESSION_TTL_MS,
};
