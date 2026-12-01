const TELEGRAM_TOKEN = process.env.TELEGRAM_TOKEN || '';
const SEND_TIMEOUT_MS = 5000;
// Telegram allows ~20 messages/minute into one group. During a check-in rush (dozens
// of staff in a few minutes) sending one message per punch hits 429s, and awaiting
// those calls inside the HTTP request is what made check-in feel slow. So group
// notifications are queued, merged into one message per flush, and sent in the
// background at a safe pace.
const GROUP_FLUSH_INTERVAL_MS = 3500;
const MAX_MESSAGE_CHARS = 3800; // Telegram hard limit is 4096

async function postMessage(chatId, text) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), SEND_TIMEOUT_MS);
  try {
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text }),
      signal: ctrl.signal,
    });
    if (res.status === 429) {
      const body = await res.json().catch(() => ({}));
      const retryAfter = Number(body && body.parameters && body.parameters.retry_after) || 5;
      return { ok: false, retryAfterMs: retryAfter * 1000 };
    }
    return { ok: res.ok };
  } finally {
    clearTimeout(timer);
  }
}

async function sendTelegramMessage(chatId, text) {
  if (!TELEGRAM_TOKEN || !chatId) return;
  try {
    await postMessage(chatId, text);
  } catch (err) {
    console.warn('[telegram] sendMessage failed:', err.message);
  }
}

// ── Background, batched queue (per chat) ──
const queues = new Map(); // chatId -> { items: string[], running: boolean }

function enqueueTelegramMessage(chatId, text) {
  if (!TELEGRAM_TOKEN || !chatId || !text) return;
  let q = queues.get(chatId);
  if (!q) { q = { items: [], running: false }; queues.set(chatId, q); }
  q.items.push(text);
  if (!q.running) runQueue(chatId, q);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runQueue(chatId, q) {
  q.running = true;
  try {
    // Short initial wait so near-simultaneous punches get merged into one message.
    await sleep(1000);
    while (q.items.length) {
      const parts = [];
      let len = 0;
      while (q.items.length && (parts.length === 0 || len + q.items[0].length + 2 <= MAX_MESSAGE_CHARS)) {
        const t = q.items.shift();
        parts.push(t.slice(0, MAX_MESSAGE_CHARS));
        len += t.length + 2;
      }
      const text = parts.join('\n\n━━━━━━━━━━\n\n');
      try {
        const r = await postMessage(chatId, text);
        if (r.retryAfterMs) {
          q.items.unshift(...parts); // put back, retry after Telegram's cooldown
          await sleep(r.retryAfterMs);
          continue;
        }
      } catch (err) {
        console.warn('[telegram] queued send failed:', err.message);
      }
      if (q.items.length) await sleep(GROUP_FLUSH_INTERVAL_MS);
    }
  } finally {
    q.running = false;
  }
}

function pendingTelegramCount() {
  let n = 0;
  for (const q of queues.values()) n += q.items.length;
  return n;
}

module.exports = { sendTelegramMessage, enqueueTelegramMessage, pendingTelegramCount };
