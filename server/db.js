const { Pool } = require('pg');

// Defaults sized for a check-in rush: node-pg's default max=10 meant requests queued
// waiting for a free connection once >10 punches were in flight on one instance.
// Keep DB_POOL_MAX x Cloud Run max-instances below the Cloud SQL max_connections.
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.DB_POOL_MAX) || 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000, // fail fast instead of hanging forever
  keepAlive: true,
});

pool.on('error', (err) => console.error('[db] idle client error:', err.message));

async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { pool, withTransaction };
