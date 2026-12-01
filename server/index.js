require('dotenv').config();
const express = require('express');
const cors = require('./middleware/cors');

const app = express();
app.use(cors);
app.use(express.json({ limit: '2mb' }));

app.get('/health', (req, res) => res.json({ status: 'ok' }));

app.use('/api/auth', require('./routes/auth'));
app.use('/api/users', require('./routes/users'));
app.use('/api/staff', require('./routes/staff'));
app.use('/api', require('./routes/attendance')); // exposes /api/checkins, /api/checkouts, /api/attendance
app.use('/api/leave', require('./routes/leave'));
app.use('/api/ot', require('./routes/ot'));
app.use('/api/projects', require('./routes/projects'));
app.use('/api/food', require('./routes/food'));
app.use('/api/comments', require('./routes/comments'));
app.use('/api/workplace', require('./routes/workplace'));
app.use('/api/evaluations', require('./routes/evaluations'));
app.use('/api/penalty', require('./routes/penalty'));
app.use('/api/att-settings', require('./routes/att-settings'));
app.use('/api/departments', require('./routes/departments'));
app.use('/api/telegram', require('./routes/telegram'));
app.use('/api/admin', require('./routes/admin'));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ status: 'error', msg: 'Internal error' });
});

const port = process.env.PORT || 8080;
const server = app.listen(port, () => console.log(`lhb-hr-api listening on :${port}`));

// Cloud Run sends SIGTERM ~10s before killing an instance — give the background
// Telegram queue (check-in/out notifications) a few seconds to drain first.
process.on('SIGTERM', async () => {
  const { pendingTelegramCount } = require('./telegramClient');
  server.close();
  const deadline = Date.now() + 8000;
  while (pendingTelegramCount() > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
  }
  process.exit(0);
});
