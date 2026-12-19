# DiaryTrader - Telegram Mini App для торгового дневника

DiaryTrader - приложение для ведения дневника торговых сделок внутри Telegram. Проект включает React frontend и отдельный Node.js/TypeScript backend с PostgreSQL.

**Текущий статус:** Telegram-аутентификация реализована на frontend и backend: проверка initData, access JWT в памяти, refresh через HttpOnly cookies и session CSRF. Для авторизованного Telegram-пользователя реализованы серверные CRUD-маршруты сделок, PostgreSQL-таблица с forced RLS и интеграция frontend с API. Старые записи из localStorage импортируются идемпотентно; локальная копия удаляется только после подтверждения сохранения каждой записи сервером. Production auth и миграция 0018 ещё не применялись на VPS. Приватное S3-хранилище скриншотов подключено через MinIO SDK; источник production-образов MinIO требует отдельного решения.

## Возможности frontend

- **Торговый журнал** - создание и просмотр записей о сделках.
- **Параметры сделок** - торговая платформа, актив, рынок, тип торговли, таймфрейм, направление и результат.
- **Результаты торговли** - выигрыш, проигрыш или ожидающий результат.
- **Скриншоты** - прикрепление изображений входа и результата.
- **Причины входа** - сохранение заметок к сделкам.
- **Telegram Web App** - интеграция с интерфейсом Telegram, темой и тактильной обратной связью.
- **Telegram-аутентификация** - серверная проверка initData, короткоживущий access JWT и обновление сессии через HttpOnly cookies; активация зависит от backend auth-конфигурации.
- **Локальный режим** - возможность открыть приложение вне Telegram с демонстрационным пользователем.

### Хранение данных

- В авторизованном Telegram-режиме сделки хранятся в `app.trades` PostgreSQL. Владелец записи определяется backend из проверенной сессии, а доступ ограничивается forced RLS.
- Реализованы list/create/read/update/delete, пагинация и проверка Origin/CSRF для изменений.
- При первом входе локальные записи импортируются с `legacyId`, поэтому повторный импорт безопасен. Каждая запись удаляется из localStorage только после успешного ответа сервера.
- В локальном DEV-режиме без Telegram сохраняется прежнее хранение в `localStorage`.
- Скриншоты передаются в приватное S3-совместимое хранилище; backend выдаёт короткоживущие presigned URL. В production MinIO ещё не развёрнут.

## Технологический стек

### Frontend

- React 18
- TypeScript
- Vite 6
- Tailwind CSS 4
- Framer Motion
- Lucide React
- Recharts
- React Router

### Backend

- Node.js 20+
- TypeScript
- PostgreSQL 16
- `pg` - PostgreSQL client
- `jose` - JWT и криптографические операции
- `node:http` - HTTP-сервер
- `minio` SDK - приватное S3-совместимое хранение скриншотов сделок
- Node.js Test Runner
- ESLint

### Инфраструктура

- Docker
- Docker Compose
- PostgreSQL
- MinIO / S3-compatible object storage для приватных скриншотов
- SQL bootstrap и миграции

## Структура проекта

```text
DiaryTrader/
├── .github/
│   └── copilot-instructions.md
├── backend/
│   ├── db/
│   │   └── bootstrap/       # Настройка ролей PostgreSQL
│   ├── migrations/          # SQL-миграции
│   ├── src/
│   │   ├── auth/            # Криптографические и auth-модули
│   │   ├── config/          # Конфигурация backend
│   │   ├── db/              # PostgreSQL, миграции, проверки ролей
│   │   ├── http/            # HTTP-сервер, маршрутизация
│   │   ├── lib/             # Общие модули
│   │   ├── app.ts
│   │   └── index.ts
│   ├── tests/               # Backend-тесты
│   ├── Dockerfile
│   ├── docker-compose.yml
│   ├── package.json
│   └── README.md
├── src/
│   ├── auth/                # Клиентская Telegram-аутентификация и API
│   ├── components/          # UI-компоненты
│   ├── constants/           # Торговые константы
│   ├── hooks/               # React hooks
│   ├── i18n/                # Интернационализация
│   ├── pages/               # Страницы приложения
│   ├── theme/               # Темы оформления
│   ├── types/               # TypeScript-типы
│   ├── App.tsx
│   └── main.tsx
├── AUTH_ARCHITECTURE_SPEC.md
├── index.html
├── package.json
├── package-lock.json
├── tsconfig.json
└── vite.config.js
```

## Требования

Для локальной разработки:

- Node.js 20.11 или новее.
- npm.
- Docker Desktop и Docker Compose - для запуска PostgreSQL через Docker.
- `psql` версии 15 или новее - для первоначальной настройки ролей PostgreSQL.

## Локальный запуск frontend

Из корневого каталога проекта:

```bash
npm install
npm run dev
```

По умолчанию Vite запускается на:

```text
http://localhost:3000
```

В режиме разработки Vite проксирует `/api/*` на backend `http://127.0.0.1:3001`. Для Telegram-входа backend должен быть отдельно запущен с полной auth-конфигурацией и разрешённым Origin `http://localhost:3000`. Не добавляйте секреты в frontend-переменные `VITE_*`.

Сборка frontend:

```bash
npm run build
```

Проверка TypeScript:

```bash
npm run typecheck
```

## Backend и PostgreSQL

Backend имеет отдельную документацию с инструкциями по установке, настройке окружения, запуску PostgreSQL, первоначальной настройке ролей и применению миграций.

**См. [backend/README.md](backend/README.md).**

Кратко:

```bash
cd backend
npm install
```

Для настройки окружения используется пример:

```bash
cp .env.example .env
```

Затем необходимо настроить `DATABASE_URL` и выполнить процедуру bootstrap PostgreSQL, миграции и запуск backend в порядке, описанном в `backend/README.md`.

Локальный Docker Compose содержит два сервиса:

- `db` - PostgreSQL 16.
- `backend` - Node.js API.

Порты обоих сервисов публикуются только на `127.0.0.1`.

## Безопасность PostgreSQL

Для backend предусмотрено разделение полномочий:

| Роль | Назначение |
|---|---|
| Администратор | Первоначальная настройка базы данных |
| `app_owner` | Владение объектами БД и выполнение миграций |
| `app_api` | Runtime-подключение backend с ограниченными правами |
| `app_maintenance` | Отдельный вход только для ограниченной очистки rate-limit и старых product analytics events |

Runtime-процесс использует `app_api` и проверяет ограничения этой роли перед запуском HTTP-сервера.

Подключения разделены:

- `DATABASE_URL` - runtime.
- `MIGRATIONS_DATABASE_URL` - миграции.
- `ADMIN_DATABASE_URL` - первоначальная настройка.

Административные и миграционные credentials не передаются runtime-контейнеру.

## Текущие API endpoints

Backend предоставляет health/readiness endpoints, Telegram auth routes, product analytics и защищённый API торговых сделок. Auth, analytics и trades routes монтируются только при наличии валидной auth-конфигурации.

| Метод | Endpoint | Назначение |
|---|---|---|
| GET | `/health` | Проверка работоспособности процесса |
| GET | `/ready` | Проверка доступности PostgreSQL |
| GET | `/api/v1/auth/csrf` | Выдача CSRF proof |
| POST | `/api/v1/auth/telegram` | Telegram login и восстановление начальной сессии |
| POST | `/api/v1/auth/refresh` | Ротация refresh-сессии |
| POST | `/api/v1/auth/logout` | Завершение сессии |
| GET | `/api/v1/auth/jwks` | Публичные JWT-ключи |
| POST | `/api/v1/analytics/events` | Приём app_opened и section_viewed событий |
| GET | `/api/v1/trades` | Список сделок текущего пользователя с пагинацией |
| GET | `/api/v1/trades/:id` | Получение своей сделки |
| POST | `/api/v1/trades` | Создание сделки и идемпотентный legacy import |
| PATCH | `/api/v1/trades/:id` | Изменение своей сделки |
| DELETE | `/api/v1/trades/:id` | Удаление своей сделки и её приватных скриншотов |

Тестовый маршрут `/__test__/error` доступен только в тестовом окружении.

Backend source включает Telegram initData verification, HTTP auth endpoints, управление серверными сессиями, product analytics и CRUD сделок. В Telegram-режиме frontend использует AuthProvider для авторизованных запросов и синхронизирует журнал с backend. В локальном режиме без Telegram остаётся DEV fallback и localStorage. Production-развёртывание ещё не выполнено.

## Текущий статус разработки

| Компонент | Состояние |
|---|---|
| React frontend | Реализован базовый интерфейс |
| Telegram Web App integration | Базовая интеграция |
| Локальное хранение сделок (DEV fallback) | Реализовано |
| Серверный CRUD сделок | Реализован; ожидает production migration |
| RLS для сделок | Migration 0018 подготовлена; проверена на disposable PostgreSQL |
| Идемпотентный импорт localStorage | Реализован |
| Приватное object storage скриншотов | S3/MinIO SDK интегрирован; production MinIO image source pending |
| Node.js backend | Auth, analytics и trade CRUD реализованы |
| PostgreSQL | Docker-инфраструктура и bootstrap |
| Разделение ролей PostgreSQL | Реализовано |
| SQL-миграции | 0001–0018 подготовлены; применены на disposable PostgreSQL |
| Проверки runtime-роли | Реализованы |
| Auth-криптографические модули | Реализованы в backend source |
| Telegram server-side authentication | Реализована на backend и интегрирована с frontend; production activation pending |
| Управление серверными сессиями | Реализовано на backend и frontend |
| Product analytics event ingestion | Endpoint и frontend event sender реализованы |
| Admin analytics API и UI | Не реализованы |
| API торговых сделок | Реализованы GET/POST/PATCH/DELETE |
| Серверное хранение сделок | Migration 0018 подготовлена, не применена в production |
| RLS и бизнес-таблицы сделок | Forced RLS для app.trades; integration test прошёл на disposable PostgreSQL |

## Архитектурная документация

`AUTH_ARCHITECTURE_SPEC.md` содержит проект предлагаемой архитектуры аутентификации, управления сессиями и защиты данных.

Это архитектурная спецификация, а не подтверждение того, что все описанные механизмы уже реализованы.

При разработке необходимо сохранять разделение ответственности между frontend, backend и PostgreSQL, а также существующие ограничения безопасности.

## Лицензия

Проект предназначен для самостоятельной разработки и развёртывания. Лицензионные условия будут определены отдельно.
