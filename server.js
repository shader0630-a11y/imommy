import 'dotenv/config';
import express from 'express';
import { createClient } from '@supabase/supabase-js';

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const PORT = Number(process.env.PORT || 3000);
const TELEGRAM_WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET || '';

const GLOBAL_TZ_OFFSET_MINUTES = Number(process.env.ALICE_TZ_OFFSET_MINUTES ?? '180');

if (!TELEGRAM_BOT_TOKEN) throw new Error('Missing TELEGRAM_BOT_TOKEN');
if (!SUPABASE_URL) throw new Error('Missing SUPABASE_URL');
if (!SERVICE_ROLE_KEY) throw new Error('Missing SUPABASE_SERVICE_ROLE_KEY');

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const app = express();
app.use(express.json({ limit: '2mb' }));

function telegramUserKey(userId) {
  return `tg:${userId}`;
}

function applyOffset(date, offsetMinutes) {
  if (!Number.isFinite(offsetMinutes) || offsetMinutes === 0) return date;
  const d = new Date(date.getTime());
  d.setMinutes(d.getMinutes() + offsetMinutes);
  return d;
}

function formatTimestampLocal(date) {
  const d = date;
  const pad = (n) => n.toString().padStart(2, '0');
  const year = d.getUTCFullYear();
  const month = pad(d.getUTCMonth() + 1);
  const day = pad(d.getUTCDate());
  const hours = pad(d.getUTCHours());
  const minutes = pad(d.getUTCMinutes());
  const seconds = pad(d.getUTCSeconds());
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

function hasSessionData(state) {
  if (!state) return false;
  return Boolean(
    state.mode ||
      state.eventType ||
      state.step ||
      state.payload ||
      state.supabaseUserId ||
      state.childId ||
      typeof state.timezoneOffsetMinutes === 'number',
  );
}

function normalizeDbState(data) {
  if (!data) return {};
  return {
    mode: data.mode ?? undefined,
    eventType: data.event_type ?? undefined,
    step: data.step ?? undefined,
    payload: data.payload ?? undefined,
    supabaseUserId: data.supabase_user_id ?? undefined,
    childId: data.child_id ?? undefined,
    timezoneOffsetMinutes: data.timezone_offset_minutes ?? undefined,
  };
}

function stateToDbRow(sessionId, telegramKey, state) {
  return {
    session_id: sessionId,
    alice_user_id: telegramKey,
    mode: state.mode ?? null,
    event_type: state.eventType ?? null,
    step: state.step ?? null,
    payload: state.payload ?? null,
    supabase_user_id: state.supabaseUserId ?? null,
    child_id: state.childId ?? null,
    timezone_offset_minutes:
      typeof state.timezoneOffsetMinutes === 'number' ? state.timezoneOffsetMinutes : null,
    updated_at: new Date().toISOString(),
  };
}

async function loadSessionFromDb(sessionId, telegramKey) {
  try {
    const { data, error } = await supabase
      .from('alice_sessions')
      .select('mode, event_type, step, payload, supabase_user_id, child_id, timezone_offset_minutes')
      .eq('session_id', sessionId)
      .eq('alice_user_id', telegramKey)
      .maybeSingle();

    if (error) {
      if (error?.code !== '42P01') console.error('loadSessionFromDb error', error);
      return {};
    }
    return normalizeDbState(data);
  } catch (e) {
    console.error('loadSessionFromDb exception', e);
    return {};
  }
}

async function saveSessionToDb(sessionId, telegramKey, state) {
  try {
    if (!hasSessionData(state)) {
      const { error } = await supabase
        .from('alice_sessions')
        .delete()
        .eq('session_id', sessionId)
        .eq('alice_user_id', telegramKey);
      if (error && error?.code !== '42P01') console.error('saveSessionToDb delete error', error);
      return;
    }

    const { error } = await supabase
      .from('alice_sessions')
      .upsert(stateToDbRow(sessionId, telegramKey, state), {
        onConflict: 'session_id,alice_user_id',
      });

    if (error && error?.code !== '42P01') console.error('saveSessionToDb upsert error', error);
  } catch (e) {
    console.error('saveSessionToDb exception', e);
  }
}

async function clearSession(sessionId, telegramKey) {
  await saveSessionToDb(sessionId, telegramKey, {});
}

async function findLinkByTelegramKey(telegramKey) {
  const { data, error } = await supabase
    .from('alice_user_links')
    .select('*')
    .eq('alice_user_id', telegramKey)
    .maybeSingle();

  if (error) {
    console.error('findLinkByTelegramKey error', error);
    return null;
  }

  return data;
}

async function linkByCode(code, telegramKey) {
  const nowIso = new Date().toISOString();
  const { data: codeRow, error } = await supabase
    .from('alice_link_codes')
    .select('*')
    .eq('code', code)
    .eq('used', false)
    .gt('expires_at', nowIso)
    .maybeSingle();

  if (error || !codeRow) {
    if (error) console.error('linkByCode code lookup error', error);
    return {
      ok: false,
      message:
        'Код не найден или устарел. Откройте MamaSmile и сгенерируйте новый код привязки.',
    };
  }

  const supabaseUserId = codeRow.supabase_user_id;

  const { error: upsertError } = await supabase.from('alice_user_links').upsert(
    {
      alice_user_id: telegramKey,
      supabase_user_id: supabaseUserId,
    },
    { onConflict: 'alice_user_id' },
  );

  if (upsertError) {
    console.error('linkByCode upsert error', upsertError);
    return { ok: false, message: 'Не удалось привязать аккаунт. Попробуйте позже.' };
  }

  const { error: markUsedError } = await supabase
    .from('alice_link_codes')
    .update({ used: true })
    .eq('id', codeRow.id);

  if (markUsedError) console.error('mark code used error', markUsedError);

  return {
    ok: true,
    supabaseUserId,
    message: 'Готово! Telegram-бот привязан к вашему аккаунту MamaSmile.',
  };
}

async function chooseChild(supabaseUserId, utterance, defaultChildId = null) {
  if (defaultChildId) return { childId: defaultChildId, needAsk: false };

  const { data: children, error } = await supabase
    .from('children')
    .select('id, name, ref_mom')
    .eq('ref_mom', supabaseUserId);

  if (error) {
    console.error('chooseChild children error', error);
    return {
      needAsk: true,
      question: 'Не удалось получить список детей. Попробуйте позже или через приложение.',
    };
  }

  if (!children || children.length === 0) {
    return {
      needAsk: true,
      question: 'В вашем аккаунте MamaSmile пока нет детей. Добавьте ребёнка в приложении.',
    };
  }

  if (children.length === 1) return { childId: children[0].id, needAsk: false };

  const lower = utterance.toLowerCase();
  for (const child of children) {
    const name = (child.name ?? '').toLowerCase();
    if (name && lower.includes(name)) return { childId: child.id, needAsk: false };
  }

  const namesList = children.map((c) => c.name).filter(Boolean).join(', ');
  return {
    needAsk: true,
    question: `У вас несколько детей: ${namesList}. Для кого записать событие? Назовите имя как в приложении.`,
  };
}

function parseDateTime(utterance, timezoneOffsetMinutes) {
  const lower = utterance.toLowerCase();
  const nowUtc = new Date();
  const nowLocal = applyOffset(nowUtc, timezoneOffsetMinutes);

  if (lower.includes('сейчас')) return nowLocal;

  let baseDate = new Date(nowLocal);
  if (lower.includes('завтра')) {
    baseDate.setUTCDate(baseDate.getUTCDate() + 1);
  } else if (lower.includes('вчера')) {
    baseDate.setUTCDate(baseDate.getUTCDate() - 1);
  }

  const timeMatch = lower.match(/(?:^|\s)в\s+(\d{1,2})(?::(\d{2}))?/);
  if (!timeMatch) return null;

  const hour = parseInt(timeMatch[1], 10);
  const minute = timeMatch[2] ? parseInt(timeMatch[2], 10) : 0;

  if (Number.isNaN(hour) || hour < 0 || hour > 23) return null;
  if (Number.isNaN(minute) || minute < 0 || minute > 59) return null;

  baseDate.setUTCHours(hour, minute, 0, 0);
  return baseDate;
}

function currentLocalDateTime(timezoneOffsetMinutes) {
  return applyOffset(new Date(), timezoneOffsetMinutes);
}

function parseDateTimeOrNow(utterance, timezoneOffsetMinutes) {
  return parseDateTime(utterance, timezoneOffsetMinutes) ?? currentLocalDateTime(timezoneOffsetMinutes);
}

function detectEventType(utterance) {
  const l = utterance.toLowerCase();
  if (l.includes('сон') || l.includes('спал') || l.includes('поспал')) return 'sleep';
  if (l.includes('бутылоч') || l.includes('бутылку') || l.includes('бутылка')) return 'bottle';
  if (l.includes('кормлен') || l.includes('грудью') || l.includes('грудь')) return 'feeding';
  if (l.includes('подгузник') || l.includes('памперс') || l.includes('пелен')) return 'nappy';
  return null;
}

function detectNappyType(utterance) {
  const l = utterance.toLowerCase();
  if (l.includes('мокр')) return 'Мокрый';
  if (l.includes('грязн')) return 'Грязный';
  if (l.includes('чист')) return 'Чистый';
  if (l.includes('смеш')) return 'Смешанный';
  return null;
}

function detectBreastSide(utterance) {
  const l = utterance.toLowerCase();
  if (l.includes('лев')) return 'left';
  if (l.includes('прав')) return 'right';
  if (l.includes('обе') || l.includes('обоих') || l.includes('обеих')) return 'both';
  return null;
}

async function insertSleep(refChild, start, end) {
  const { error } = await supabase.from('sleep').insert({
    ref_child: refChild,
    created_at: new Date().toISOString(),
    start: formatTimestampLocal(start),
    end: formatTimestampLocal(end),
  });
  if (error) console.error('insertSleep error', error);
  return !error;
}

async function insertBottle(refChild, start, end) {
  const { error } = await supabase.from('bottle').insert({
    ref_child: refChild,
    created_at: new Date().toISOString(),
    start: formatTimestampLocal(start),
    end: formatTimestampLocal(end),
  });
  if (error) console.error('insertBottle error', error);
  return !error;
}

async function insertFeeding(refChild, start, end, breast) {
  const { error } = await supabase.from('feedings').insert({
    ref_child: refChild,
    created_at: new Date().toISOString(),
    start: formatTimestampLocal(start),
    end: formatTimestampLocal(end),
    breast,
  });
  if (error) console.error('insertFeeding error', error);
  return !error;
}

async function insertNappy(refChild, dateTime, type) {
  const { error } = await supabase.from('nappy').insert({
    ref_child: refChild,
    created_at: new Date().toISOString(),
    dateTime: formatTimestampLocal(dateTime),
    type,
  });
  if (error) console.error('insertNappy error', error);
  return !error;
}

async function getUserTimezoneOffset(supabaseUserId) {
  try {
    const { data, error } = await supabase
      .from('user_settings')
      .select('timezone_offset_minutes')
      .eq('user_id', supabaseUserId)
      .maybeSingle();

    if (error) {
      if (error?.code !== '42P01') console.error('getUserTimezoneOffset error', error);
      return GLOBAL_TZ_OFFSET_MINUTES;
    }

    if (!data || typeof data.timezone_offset_minutes !== 'number') {
      return GLOBAL_TZ_OFFSET_MINUTES;
    }

    return data.timezone_offset_minutes;
  } catch (e) {
    console.error('getUserTimezoneOffset exception', e);
    return GLOBAL_TZ_OFFSET_MINUTES;
  }
}

async function sendTelegramMessage(chatId, text) {
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    console.error('sendTelegramMessage failed', response.status, body);
  }
}

function helpText() {
  return (
    'Я записываю события в MamaSmile.\n\n' +
    'Можно написать без слова “сейчас” — если времени нет, поставлю текущее время:\n' +
    '• сон\n' +
    '• бутылочка\n' +
    '• кормление грудью левая\n' +
    '• мокрый подгузник\n\n' +
    'Можно указать время явно:\n' +
    '• бутылочка сегодня в 10\n' +
    '• грязный памперс вчера в 20:30\n\n' +
    'Для привязки пришлите 6-значный код из приложения.'
  );
}

async function processMessage({ chatId, telegramUserId, text }) {
  const utterance = String(text || '').trim();
  const lowerUtterance = utterance.toLowerCase();
  const telegramKey = telegramUserKey(telegramUserId);
  const sessionId = String(chatId);

  let sessionState = await loadSessionFromDb(sessionId, telegramKey);
  let reply = '';

  if (!utterance) return 'Пришлите текстом, что нужно записать.';

  if (lowerUtterance === '/start') {
    const existingLink = await findLinkByTelegramKey(telegramKey);
    if (existingLink) {
      sessionState = {};
      await clearSession(sessionId, telegramKey);
      return 'Бот уже привязан. Можно записывать события.\n\n' + helpText();
    }
    sessionState = { mode: 'link' };
    await saveSessionToDb(sessionId, telegramKey, sessionState);
    return (
      'Чтобы я мог записывать события в ваш аккаунт MamaSmile, откройте приложение, ' +
      'сгенерируйте код Алисы/привязки и пришлите сюда 6 цифр.'
    );
  }

  if (lowerUtterance === '/help' || lowerUtterance.includes('помощь')) {
    return helpText();
  }

  if (lowerUtterance === '/cancel' || lowerUtterance === 'отмена') {
    await clearSession(sessionId, telegramKey);
    return 'Ок, текущий ввод сброшен.';
  }

  const codeMatch = lowerUtterance.match(/(?:код\s+)?(\d{6})/);
  if (codeMatch && !sessionState.supabaseUserId) {
    const result = await linkByCode(codeMatch[1], telegramKey);
    if (result.ok && result.supabaseUserId) {
      sessionState = {
        mode: 'event',
        supabaseUserId: result.supabaseUserId,
        timezoneOffsetMinutes: await getUserTimezoneOffset(result.supabaseUserId),
      };
      await saveSessionToDb(sessionId, telegramKey, sessionState);
    }
    return result.message;
  }

  const existingLink = await findLinkByTelegramKey(telegramKey);
  if (!existingLink && !sessionState.supabaseUserId) {
    sessionState = { mode: 'link' };
    await saveSessionToDb(sessionId, telegramKey, sessionState);
    return (
      'Сначала нужна привязка. Откройте MamaSmile, сгенерируйте код Алисы/привязки ' +
      'и пришлите сюда 6 цифр.'
    );
  }

  const supabaseUserId = sessionState.supabaseUserId ?? existingLink.supabase_user_id;
  sessionState.mode = 'event';
  sessionState.supabaseUserId = supabaseUserId;
  if (typeof sessionState.timezoneOffsetMinutes !== 'number') {
    sessionState.timezoneOffsetMinutes = await getUserTimezoneOffset(supabaseUserId);
  }

  const eventType = sessionState.eventType ?? detectEventType(utterance);

  if (!eventType && !sessionState.step) {
    sessionState.step = 'ask_event_type';
    await saveSessionToDb(sessionId, telegramKey, sessionState);
    return (
      'Что записать: сон, кормление грудью, бутылочку или подгузник?\n' +
      'Например: “сон” или “бутылочка”.'
    );
  }

  let currentEventType = eventType;

  if (sessionState.step === 'ask_event_type') {
    currentEventType = detectEventType(utterance);
    if (!currentEventType) {
      await saveSessionToDb(sessionId, telegramKey, sessionState);
      return 'Я не понял тип события. Напишите: сон, кормление грудью, бутылочка или подгузник.';
    }
    sessionState.eventType = currentEventType;
    sessionState.step = undefined;
  } else if (!sessionState.eventType && currentEventType) {
    sessionState.eventType = currentEventType;
  }

  if (!sessionState.eventType) {
    await saveSessionToDb(sessionId, telegramKey, sessionState);
    return 'Я не понял. Напишите /help, чтобы посмотреть примеры.';
  }

  if (!sessionState.childId) {
    const linkDefaultChildId = existingLink?.default_child_id ?? sessionState.childId ?? null;
    const choice = await chooseChild(supabaseUserId, utterance, linkDefaultChildId);

    if (choice.needAsk && !choice.childId) {
      sessionState.step = 'ask_child';
      await saveSessionToDb(sessionId, telegramKey, sessionState);
      return choice.question ?? 'Для какого ребёнка записать событие?';
    }

    if (choice.childId) {
      sessionState.childId = choice.childId;
      sessionState.step = undefined;
    }
  } else if (sessionState.step === 'ask_child') {
    const choice = await chooseChild(supabaseUserId, utterance, null);
    if (choice.childId) {
      sessionState.childId = choice.childId;
      sessionState.step = undefined;
    } else {
      await saveSessionToDb(sessionId, telegramKey, sessionState);
      return choice.question ?? 'Я не понял, для какого ребёнка. Назовите имя как в приложении.';
    }
  }

  const childId = sessionState.childId;
  const payload = sessionState.payload ?? {};
  const tzOffset = sessionState.timezoneOffsetMinutes ?? GLOBAL_TZ_OFFSET_MINUTES;

  if (sessionState.eventType === 'sleep') {
    if (!payload.start && sessionState.step !== 'ask_end') {
      const dt = parseDateTimeOrNow(utterance, tzOffset);
      payload.start = dt.toISOString();
      sessionState.payload = payload;
      sessionState.step = 'ask_end';
      reply = 'Когда закончился сон? Например: “в 8:30”. Если времени нет, поставлю текущее.';
    } else if (sessionState.step === 'ask_start' || !payload.start) {
      const dt = parseDateTimeOrNow(utterance, tzOffset);
      payload.start = dt.toISOString();
      sessionState.payload = payload;
      sessionState.step = 'ask_end';
      reply = 'Когда закончился сон? Например: “в 8:30”. Если времени нет, поставлю текущее.';
    } else if (sessionState.step === 'ask_end' && !payload.end) {
      const dt = parseDateTimeOrNow(utterance, tzOffset);
      payload.end = dt.toISOString();
      const ok = await insertSleep(childId, new Date(payload.start), new Date(payload.end));
      if (ok) {
        await clearSession(sessionId, telegramKey);
        return 'Сон записан.';
      }
      reply = 'Не удалось записать сон. Попробуйте позже или через приложение.';
    }
  }

  if (sessionState.eventType === 'bottle') {
    if (!payload.start && sessionState.step !== 'ask_end') {
      const dt = parseDateTimeOrNow(utterance, tzOffset);
      payload.start = dt.toISOString();
      sessionState.payload = payload;
      sessionState.step = 'ask_end';
      reply = 'Когда закончилась бутылочка? Можно написать время, например “в 10:20”. Если времени нет, поставлю текущее.';
    } else if (sessionState.step === 'ask_start' || !payload.start) {
      const dt = parseDateTimeOrNow(utterance, tzOffset);
      payload.start = dt.toISOString();
      sessionState.payload = payload;
      sessionState.step = 'ask_end';
      reply = 'Когда закончилась бутылочка? Можно написать время, например “в 10:20”. Если времени нет, поставлю текущее.';
    } else if (sessionState.step === 'ask_end' && !payload.end) {
      const dt = parseDateTimeOrNow(utterance, tzOffset);
      payload.end = dt.toISOString();
      const ok = await insertBottle(childId, new Date(payload.start), new Date(payload.end));
      if (ok) {
        await clearSession(sessionId, telegramKey);
        return 'Бутылочка записана.';
      }
      reply = 'Не удалось записать бутылочку. Попробуйте позже или через приложение.';
    }
  }

  if (sessionState.eventType === 'feeding') {
    if (!payload.start && sessionState.step !== 'ask_end') {
      const dt = parseDateTimeOrNow(utterance, tzOffset);
      payload.start = dt.toISOString();
      sessionState.payload = payload;
      sessionState.step = 'ask_end';
      reply = 'Когда закончилось кормление? Можно написать время, например “в 10:20”. Если времени нет, поставлю текущее.';
    } else if (sessionState.step === 'ask_start' || !payload.start) {
      const dt = parseDateTimeOrNow(utterance, tzOffset);
      payload.start = dt.toISOString();
      sessionState.payload = payload;
      sessionState.step = 'ask_end';
      reply = 'Когда закончилось кормление? Можно написать время, например “в 10:20”. Если времени нет, поставлю текущее.';
    } else if (sessionState.step === 'ask_end' && !payload.end) {
      const dt = parseDateTimeOrNow(utterance, tzOffset);
      payload.end = dt.toISOString();
      sessionState.payload = payload;
      sessionState.step = 'ask_breast';
      reply = 'Какой грудью кормили: левой, правой или обеими?';
    } else if (sessionState.step === 'ask_breast') {
      const side = detectBreastSide(utterance);
      if (!side) {
        reply = 'Я не понял, какой грудью. Напишите: “левая”, “правая” или “обе”.';
      } else {
        const ok = await insertFeeding(childId, new Date(payload.start), new Date(payload.end), side);
        if (ok) {
          await clearSession(sessionId, telegramKey);
          return 'Кормление грудью записано.';
        }
        reply = 'Не удалось записать кормление. Попробуйте позже или через приложение.';
      }
    }
  }

  if (sessionState.eventType === 'nappy') {
    if (!payload.type && sessionState.step !== 'ask_time') {
      const type = detectNappyType(utterance);
      if (type) {
        payload.type = type;
        const dt = parseDateTimeOrNow(utterance, tzOffset);
        payload.time = dt.toISOString();
        const ok = await insertNappy(childId, new Date(payload.time), payload.type);
        if (ok) {
          await clearSession(sessionId, telegramKey);
          return 'Подгузник записан.';
        }
        reply = 'Не удалось записать подгузник. Попробуйте позже или через приложение.';
      } else {
        sessionState.step = 'ask_type';
        reply = 'Какой подгузник: мокрый, грязный, чистый или смешанный?';
      }
    } else if (sessionState.step === 'ask_type' || !payload.type) {
      const type = detectNappyType(utterance);
      if (type) {
        payload.type = type;
        const dt = parseDateTimeOrNow(utterance, tzOffset);
        payload.time = dt.toISOString();
        const ok = await insertNappy(childId, new Date(payload.time), payload.type);
        if (ok) {
          await clearSession(sessionId, telegramKey);
          return 'Подгузник записан.';
        }
        reply = 'Не удалось записать подгузник. Попробуйте позже или через приложение.';
      } else {
        reply = 'Я не понял тип. Напишите: мокрый, грязный, чистый или смешанный.';
      }
    } else if (sessionState.step === 'ask_time' && !payload.time) {
      const dt = parseDateTimeOrNow(utterance, tzOffset);
      payload.time = dt.toISOString();
      const ok = await insertNappy(childId, new Date(payload.time), payload.type);
      if (ok) {
        await clearSession(sessionId, telegramKey);
        return 'Подгузник записан.';
      }
      reply = 'Не удалось записать подгузник. Попробуйте позже или через приложение.';
    }
  }

  if (!reply) reply = 'Я не понял. Напишите /help, чтобы посмотреть примеры.';

  await saveSessionToDb(sessionId, telegramKey, sessionState);
  return reply;
}

app.get('/', (_req, res) => {
  res.json({ ok: true, service: 'mam-smile-telegram-bot' });
});

app.get('/health', (_req, res) => {
  res.status(200).send('ok');
});

app.post('/webhook/telegram', async (req, res) => {
  try {
    if (TELEGRAM_WEBHOOK_SECRET) {
      const secretHeader = req.get('x-telegram-bot-api-secret-token');
      if (secretHeader !== TELEGRAM_WEBHOOK_SECRET) {
        return res.status(401).json({ ok: false });
      }
    }

    const update = req.body;
    const message = update?.message || update?.edited_message;

    if (!message?.chat?.id || !message?.from?.id) {
      return res.json({ ok: true });
    }

    const text = message.text || message.caption || '';
    const chatId = message.chat.id;
    const telegramUserId = message.from.id;

    const reply = await processMessage({ chatId, telegramUserId, text });
    await sendTelegramMessage(chatId, reply);

    return res.json({ ok: true });
  } catch (e) {
    console.error('telegram webhook error', e);
    return res.json({ ok: true });
  }
});

app.listen(PORT, () => {
  console.log(`MamSmile Telegram bot server started on port ${PORT}`);
});
