# MamaSmile Telegram Bot поверх существующих таблиц Алисы

Этот сервер принимает сообщения из Telegram и пишет записи в уже существующие таблицы Supabase.

Новые таблицы не нужны.

## Как работает

Схема:

```text
Telegram → Render server → Supabase → MamaSmile app
```

Используются существующие таблицы:

```text
alice_user_links
alice_link_codes
alice_sessions
children
sleep
bottle
feedings
nappy
user_settings
```

Telegram-пользователь сохраняется в `alice_user_links.alice_user_id` в формате:

```text
tg:123456789
```

Это не должно ломать Алису, потому что у Алисы остаются свои старые `alice_user_id`, а Telegram-записи имеют отдельный префикс `tg:`.

## Что умеет бот

Примеры сообщений:

```text
запиши сон сейчас
бутылочка сегодня в 10
кормление грудью сейчас
мокрый подгузник сейчас
```

Команды:

```text
/start
/help
/cancel
```

## ENV для Render

Добавь в Render → Environment:

```text
TELEGRAM_BOT_TOKEN=...
SUPABASE_URL=...
SUPABASE_SERVICE_ROLE_KEY=...
ALICE_TZ_OFFSET_MINUTES=180
```

Необязательно:

```text
TELEGRAM_WEBHOOK_SECRET=любая_секретная_строка
PUBLIC_BASE_URL=https://your-render-service.onrender.com
```

`PUBLIC_BASE_URL` нужен только для команды установки webhook.

## Deploy на Render

1. Залей эти файлы в GitHub.
2. В Render создай новый **Web Service**.
3. Подключи GitHub-репозиторий.
4. Build Command:

```bash
npm install
```

5. Start Command:

```bash
npm start
```

6. Добавь ENV-переменные.
7. После деплоя проверь:

```text
https://your-render-service.onrender.com/health
```

Должно вернуть:

```text
ok
```

## Установка Telegram webhook

Локально или в Render Shell выполни:

```bash
npm run set-webhook
```

Перед этим должен быть указан:

```text
PUBLIC_BASE_URL=https://your-render-service.onrender.com
TELEGRAM_BOT_TOKEN=...
```

Webhook будет установлен на:

```text
https://your-render-service.onrender.com/webhook/telegram
```

## Привязка пользователя

Так как таблицы не меняем, бот использует существующие коды из `alice_link_codes`.

Порядок:

1. Пользователь открывает приложение MamaSmile.
2. Генерирует код привязки Алисы/голосового помощника.
3. Отправляет 6 цифр в Telegram-бот.
4. Бот создаёт запись в `alice_user_links`, но с `alice_user_id = tg:<telegram_user_id>`.

## Важно

`SUPABASE_SERVICE_ROLE_KEY` должен быть только на сервере Render. Нельзя добавлять его в сайт, фронтенд или публичный код клиента.
