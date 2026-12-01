const express = require('express');
const { pool, withTransaction } = require('../db');
const asyncHandler = require('../asyncHandler');
const { phNow, phDateStr, phTimeStr, phTimeStrFull } = require('../phTime');
const { enqueueTelegramMessage } = require('../telegramClient');
const { requireAuth, requireStaffAuth } = require('../middleware/auth');

// Real-time check-in/out requires the staff member's own Staff Portal session, and the
// punch is always recorded for that session's staff_code — so an account can only punch
// from the one device it is signed in on, and nobody can punch for someone else.
const router = express.Router();

const CHECKIN_CUTOFF_MIN = 8 * 60;   // 08:00
const CHECKOUT_CUTOFF_MIN = 17 * 60; // 17:00
const TELEGRAM_GROUP = process.env.TELEGRAM_GROUP || process.env.TELEGRAM_CHAT || '';
// A real-time punch repeated within this window is treated as a client retry (e.g. the
// phone timed out waiting during a rush and the user tapped again) and returns the
// already-recorded event instead of inserting a duplicate / overwriting check_in time.
const RETRY_DEDUPE_SECONDS = 120;

function minutesOf(timeStr) {
  const [h, m] = timeStr.split(':').map(Number);
  return h * 60 + m;
}

function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

async function recordEvent({ table, staffCode, req, res, manualDate, manualTime }) {
  const staffCodeTrim = String(staffCode || '').trim();
  if (!staffCodeTrim) return res.status(400).json({ status: 'error', msg: 'staff_code required' });

  // Only the columns needed here — SELECT * pulled photo_url (can be a large data URL)
  // on every punch.
  const staffResult = await pool.query(
    'SELECT staff_code, name, position, department, project_name FROM staff WHERE staff_code = $1',
    [staffCodeTrim]
  );
  const staff = staffResult.rows[0];
  if (!staff) return res.status(404).json({ status: 'error', msg: 'Staff not found: ' + staffCodeTrim });

  // manualDate/manualTime (admin backfill/correction) override the real-time clock —
  // everyone else (the public self-check-in path) keeps using server time on purpose,
  // as an anti-tamper measure (mirrors Code.gs's enforceServerTime_).
  const now = manualDate && manualTime ? null : phNow();
  const eventDate = manualDate || phDateStr(now);
  const eventTime = manualTime || phTimeStr(now);
  const eventTimestamp = manualDate && manualTime
    ? new Date(`${manualDate}T${manualTime}:00+07:00`)
    : new Date(); // real instant, TIMESTAMPTZ column
  const totalMin = minutesOf(eventTime);
  const projectName = String(req.body.project_name || staff.project_name || '');
  const latitude = toNum(req.body.latitude);
  const longitude = toNum(req.body.longitude);
  const accuracy = toNum(req.body.accuracy);

  if (!manualDate) {
    const dup = await pool.query(
      `SELECT event_date::text AS date, to_char(event_time, 'HH24:MI') AS time, late_early, minutes
       FROM ${table}
       WHERE staff_code = $1 AND event_date = $2 AND event_timestamp > now() - ($3::int * interval '1 second')
       ORDER BY event_timestamp DESC LIMIT 1`,
      [staffCodeTrim, eventDate, RETRY_DEDUPE_SECONDS]
    );
    const d = dup.rows[0];
    if (d) {
      return res.json({ status: 'ok', date: d.date, time: d.time, lateEarly: d.late_early || '', minutes: d.minutes || 0, duplicate: true });
    }
  }

  let lateEarly = '';
  let minutes = 0;
  let attendanceSql;
  let attendanceParams;

  if (table === 'check_ins') {
    if (totalMin > CHECKIN_CUTOFF_MIN) { lateEarly = 'Late'; minutes = totalMin - CHECKIN_CUTOFF_MIN; }
    const late = lateEarly ? `Late ${minutes} min` : '';
    const status = lateEarly ? 'Late' : 'Present';
    attendanceSql = `
      INSERT INTO attendance (staff_code, date, check_in, late, status)
      VALUES ($1, $2, $3, $4, $5)
      ON CONFLICT (staff_code, date) DO UPDATE
        SET check_in = EXCLUDED.check_in, late = EXCLUDED.late, status = EXCLUDED.status, updated_at = now()`;
    attendanceParams = [staffCodeTrim, eventDate, eventTime, late, status];
  } else {
    if (totalMin < CHECKOUT_CUTOFF_MIN) { lateEarly = 'Early'; minutes = CHECKOUT_CUTOFF_MIN - totalMin; }
    const early = lateEarly ? `Early ${minutes} min` : '';
    attendanceSql = `
      INSERT INTO attendance (staff_code, date, check_out, early, status)
      VALUES ($1, $2, $3, $4, COALESCE((SELECT status FROM attendance WHERE staff_code=$5 AND date=$6), 'Present'))
      ON CONFLICT (staff_code, date) DO UPDATE
        SET check_out = EXCLUDED.check_out, early = EXCLUDED.early, updated_at = now()`;
    attendanceParams = [staffCodeTrim, eventDate, eventTime, early, staffCodeTrim, eventDate];
  }

  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO ${table}
        (staff_code, project_name, event_date, event_time, event_timestamp, latitude, longitude, accuracy, late_early, minutes, position, department)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [staffCodeTrim, projectName, eventDate, eventTime, eventTimestamp, latitude, longitude, accuracy, lateEarly, minutes, staff.position, staff.department]
    );
    await client.query(attendanceSql, attendanceParams);
  });

  const emoji = table === 'check_ins' ? '🟢' : '🟡';
  const label = table === 'check_ins' ? 'CHECK IN' : 'CHECK OUT';
  // Respond first — the Telegram notification is queued and sent in the background
  // (batched + rate-limited, see telegramClient.js). Awaiting it here made every punch
  // wait on Telegram, and during a rush Telegram's ~20 msg/min group limit turned that
  // into long stalls. Deploy Cloud Run with --no-cpu-throttling so the queue keeps
  // running between requests.
  res.json({ status: 'ok', date: eventDate, time: eventTime, lateEarly, minutes });

  if (TELEGRAM_GROUP) {
    enqueueTelegramMessage(TELEGRAM_GROUP,
      `${emoji} ${label} | ${eventTime}\n\n${staff.name || ''}  ${staff.staff_code}\n${staff.position || ''} | ${staff.department || ''}\n${projectName}`
    );
  }
}

function ownStaffCode(req, res) {
  const own = String(req.staff.staff_code || '').trim();
  const asked = String(req.body.staff_code || '').trim();
  if (asked && asked.toUpperCase() !== own.toUpperCase()) {
    res.status(403).json({ status: 'error', msg: 'You can only check in/out for your own account' });
    return null;
  }
  return own;
}

// POST /api/checkins
router.post('/checkins', requireStaffAuth, asyncHandler((req, res) => {
  const staffCode = ownStaffCode(req, res);
  if (staffCode) return recordEvent({ table: 'check_ins', staffCode, req, res });
}));

// POST /api/checkouts
router.post('/checkouts', requireStaffAuth, asyncHandler((req, res) => {
  const staffCode = ownStaffCode(req, res);
  if (staffCode) return recordEvent({ table: 'check_outs', staffCode, req, res });
}));

// POST /api/checkins/manual, /api/checkouts/manual — admin backfill/correction of a
// specific date+time (e.g. a missed punch, or fixing a wrong QR scan). requireAuth-gated,
// unlike the two routes above, because arbitrary date/time entry needs a real admin
// behind it. Replaces the old tpSave()/saveManualAtt() no-cors write straight to the
// Google Sheet, which silently dropped the edit on any network/quota failure.
function manualBody(req) {
  const manualDate = String(req.body.date || '').trim();
  const manualTime = String(req.body.time || '').trim();
  if (!manualDate || !manualTime) return null;
  return { manualDate, manualTime };
}
router.post('/checkins/manual', requireAuth, asyncHandler((req, res) => {
  const m = manualBody(req);
  if (!m) return res.status(400).json({ status: 'error', msg: 'date and time required' });
  return recordEvent({ table: 'check_ins', staffCode: req.body.staff_code, req, res, ...m });
}));
router.post('/checkouts/manual', requireAuth, asyncHandler((req, res) => {
  const m = manualBody(req);
  if (!m) return res.status(400).json({ status: 'error', msg: 'date and time required' });
  return recordEvent({ table: 'check_outs', staffCode: req.body.staff_code, req, res, ...m });
}));

// GET /api/attendance?staffCode=&date=&from=&to=
router.get('/attendance', asyncHandler(async (req, res) => {
  const { staffCode, date, from, to } = req.query;
  const clauses = [];
  const params = [];

  if (staffCode) { params.push(staffCode); clauses.push(`a.staff_code = $${params.length}`); }
  if (date) { params.push(date); clauses.push(`a.date = $${params.length}`); }
  if (from) { params.push(from); clauses.push(`a.date >= $${params.length}`); }
  if (to) { params.push(to); clauses.push(`a.date <= $${params.length}`); }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  // Joined to staff for display fields (Name/Position/Department/ProjectName) — these
  // reflect the staff member's *current* assignment, not a point-in-time snapshot the
  // old Attendance sheet stored per row. Acceptable for a live dashboard view.
  const { rows } = await pool.query(
    `SELECT a.*, s.name, s.position AS staff_position, s.department AS staff_department, s.project_name
     FROM attendance a LEFT JOIN staff s ON s.staff_code = a.staff_code
     ${where}
     ORDER BY a.date DESC, a.staff_code`,
    params
  );
  res.json({ status: 'ok', data: rows });
}));

async function listEvents(table, req, res) {
  const { staffCode, date, from, to } = req.query;
  const clauses = [];
  const params = [];

  if (staffCode) { params.push(staffCode); clauses.push(`e.staff_code = $${params.length}`); }
  if (date) { params.push(date); clauses.push(`e.event_date = $${params.length}`); }
  if (from) { params.push(from); clauses.push(`e.event_date >= $${params.length}`); }
  if (to) { params.push(to); clauses.push(`e.event_date <= $${params.length}`); }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const { rows } = await pool.query(
    `SELECT e.*, s.name, s.gmail
     FROM ${table} e LEFT JOIN staff s ON s.staff_code = e.staff_code
     ${where} ORDER BY e.event_date DESC, e.event_time DESC`,
    params
  );
  res.json({ status: 'ok', data: rows });
}

// GET /api/checkins?staffCode=&date=&from=&to= — raw event log (dashboards/history)
router.get('/checkins', asyncHandler((req, res) => listEvents('check_ins', req, res)));
// GET /api/checkouts?staffCode=&date=&from=&to=
router.get('/checkouts', asyncHandler((req, res) => listEvents('check_outs', req, res)));

module.exports = router;
