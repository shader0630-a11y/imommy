import 'dotenv/config';

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL;
const TELEGRAM_WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET || '';

if (!TELEGRAM_BOT_TOKEN) throw new Error('Missing TELEGRAM_BOT_TOKEN');
if (!PUBLIC_BASE_URL) throw new Error('Missing PUBLIC_BASE_URL');

const baseUrl = PUBLIC_BASE_URL.replace(/\/$/, '');
const webhookUrl = `${baseUrl}/webhook/telegram`;

const payload = {
  url: webhookUrl,
  allowed_updates: ['message', 'edited_message'],
};

if (TELEGRAM_WEBHOOK_SECRET) {
  payload.secret_token = TELEGRAM_WEBHOOK_SECRET;
}

const response = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(payload),
});

const data = await response.json().catch(() => null);

if (!response.ok || !data?.ok) {
  console.error(data);
  throw new Error('Telegram setWebhook failed');
}

console.log('Webhook installed:', webhookUrl);
console.log(data);
