# DiaryTrader Backend - PostgreSQL, Telegram auth и HTTP API

Backend DiaryTrader (Telegram Mini App) с PostgreSQL, серверной Telegram-аутентификацией и HTTP API.
Базовые этапы S0/S1 расширены сессиями, защитой запросов, rate limiting, продуктовой аналитикой и серверным торговым журналом.

> **Текущее состояние backend.** Реализованы HTTP-сервер, миграции, разделение
> ролей PostgreSQL, fail-closed runtime-проверки, Telegram initData verification,
> сессии с refresh rotation, CSRF, rate limiting, auth routes, product analytics
> и CRUD сделок. Migration `0018_trade_journal` создаёт таблицу `app.trades` с
> forced RLS. CRUD/RLS и screenshot lifecycle проверены на disposable PostgreSQL
> с mock S3 storage. Production migration и запуск сервисов ещё не выполнялись.
> Приватные скриншоты хранятся через MinIO SDK; доступ к production image source
> MinIO требует отдельного решения.

## Требования

- Node.js >= 20.11
- PostgreSQL 16 (локально — через Docker Compose)
- S3-compatible storage для скриншотов; в production планируется приватный MinIO
- `psql >= 15` — требуется для bootstrap (используется `\getenv`)
- Docker и Docker Compose (опционально, для локального стека)

## Быстрый старт (локально, без Docker)

```bash
cd backend
cp .env.example .env      # при необходимости отредактируйте значения
npm install
npm run dev               # запуск с автоперезагрузкой (tsx watch)
```

Сервер по умолчанию слушает `http://localhost:3001`.

## Быстрый старт (Docker Compose)

```bash
cd backend
docker compose up --build
```

Поднимаются два сервиса: `db` (PostgreSQL 16) и `backend`. Порты обоих сервисов
публикуются только на loopback (`127.0.0.1`), чтобы не выставлять БД и API наружу.

- Сервис `db` запускается под локальной административной учётной записью
  (`diarytrader`) и используется только для настройки (bootstrap).
- Сервис `backend` запускается под ограниченной ролью `app_api`
  (`DATABASE_URL: postgres://app_api:...@db:5432/diarytrader`).
- Административные и миграционные credentials в контейнер `backend` **не передаются**.
- Роли и гранты создаются один раз через bootstrap, затем применяются миграции:

```bash
cd backend
export APP_DB_NAME=diarytrader
export APP_OWNER_PASSWORD=app_owner_local
export APP_API_PASSWORD=app_api_local
export APP_MAINTENANCE_PASSWORD=... # generate a long random secret
export ADMIN_DATABASE_URL=postgres://diarytrader:diarytrader_local@127.0.0.1:5432/diarytrader
npm run db:bootstrap

export MIGRATIONS_DATABASE_URL=postgres://app_owner:app_owner_local@127.0.0.1:5432/diarytrader
npm run migrate:up
```

## Проверки

```bash
npm run lint        # ESLint
npm run typecheck   # tsc --noEmit (src + tests)
npm run build       # tsc → dist/
npm run test        # node:test + tsx
```

`typecheck` проверяет и `src/`, и `tests/` (через `tsconfig.test.json`).

## Миграции

Миграции лежат в каталоге `migrations/` и следуют схеме
`<NNNN>_<name>.up.sql` / `<NNNN>_<name>.down.sql`. Применённые миграции
учитываются в таблице `app_meta.schema_migrations` (служебная схема `app_meta`,
владелец — `app_owner`; подробнее ниже).

```bash
npm run migrate:up     # применить все неприменённые миграции
npm run migrate:down   # откатить последнюю применённую миграцию
```

В собранном образе (production, без `tsx`) используйте те же операции через `dist`:

```bash
npm run migrate:up:dist
npm run migrate:down:dist
```

## Роли PostgreSQL и разделение подключений

Модель доступа разделяет административную роль, владельца объектов БД и роль приложения.

| Роль | Назначение | Полномочия |
|---|---|---|
| администратор (локально `diarytrader`, в prod — свой) | Первоначальная настройка и обслуживание | Суперпользователь; используется только для bootstrap |
| `app_owner` | Владелец схемы и таблиц | `LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`; владеет схемой `app` и таблицами; `CREATE` на БД; используется **только** миграциями |
| `app_api` | Роль backend | `LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`; не владеет таблицами; только `USAGE` на схему и DML на будущие таблицы; не может менять структуру БД |
| `app_maintenance` | Dedicated cleanup login | Only schema USAGE and EXECUTE on bounded rate-limit and expired product-event cleanup; no direct table or user-data access |

### Раздельные подключения

| Переменная | Роль | Где используется |
|---|---|---|
| `DATABASE_URL` | `app_api` | runtime backend |
| `MIGRATIONS_DATABASE_URL` | `app_owner` | только запуск миграций |
| `ADMIN_DATABASE_URL` | администратор | только bootstrap |
| `MAINTENANCE_DATABASE_URL` | `app_maintenance` | Separate rate-limit/product-event cleanup commands only; never pass to backend |

`loadConfig` требует, чтобы `MIGRATIONS_DATABASE_URL` и `ADMIN_DATABASE_URL` (если заданы) **отличались** от `DATABASE_URL`.

Backend работает по принципу **fail-closed**: перед запуском HTTP-сервера `assertRuntimeRoleIsRestricted` (файл `src/db/guards.ts`) проверяет по порядку:

1. `current_user` действительно равен `app_api`;
2. роль не является суперпользователем и не имеет `BYPASSRLS`/`CREATEDB`/`CREATEROLE`;
3. роль не состоит ни в одной привилегированной/административной роли (суперпользователь, `CREATEROLE`, `CREATEDB`, `BYPASSRLS`);
4. роль не владеет ни одной таблицей приложения.

Если хотя бы одна проверка не проходит или её не удаётся достоверно выполнить (ошибка подключения, запроса или проверки полномочий), процесс **не запускается**. Эта проверка независима от `/health` и `/ready`.

### Первоначальная настройка ролей (bootstrap)

Требуется `psql >= 15`. Пароли читаются из окружения (в файлах и Git их нет, в CLI они не передаются).

```bash
cd backend
export APP_DB_NAME=diarytrader
export APP_OWNER_PASSWORD=...   # задайте свои значения
export APP_API_PASSWORD=...
export APP_MAINTENANCE_PASSWORD=... # generate a long random secret
export ADMIN_DATABASE_URL=postgres://diarytrader:diarytrader_local@127.0.0.1:5432/diarytrader
npm run db:bootstrap
```

Bootstrap идемпотентен и работает как на новой, так и на уже существующей БД. Он **не** удаляет данные, **не** пересоздаёт Docker volume и **не** меняет пароль администратора.

Bootstrap выполняет три SQL-скрипта (каждый проверяет версию **клиента** `psql >= 15` через встроенную числовую переменную psql `VERSION_NUM`; результат сравнения сохраняется в `psql_ok` для `\if`):

1. `01_roles.sql` — роли `app_owner`/`app_api`; задаёт ограниченные атрибуты, явно отзывает членство `app_owner` у `app_api` (если оно существует) и проверяет, что `app_api` не состоит в `app_owner` и ни в одной привилегированной/административной роли, а атрибуты обеих ролей — ограниченные.
2. `02_grants.sql` — гранты уровня БД и harden схемы `public` (см. ниже).
3. `03_migration_tracking.sql` — служебная схема `app_meta` и перенос существующей таблицы учёта миграций (см. ниже); при конфликте записей или несовместимой структуре таблиц bootstrap **останавливается** с ошибкой.

### Таблица учёта миграций (`app_meta.schema_migrations`)

Учёт применённых миграций ведётся в служебной схеме **`app_meta`**, владельцем которой является `app_owner`. Это:
- не требует `CREATE` в схеме `public`;
- делает таблицу недоступной для runtime-роли `app_api` (у неё нет `USAGE` на `app_meta`);
- используется одинаково командами `migrate:up` и `migrate:down`.

**Перенос существующей таблицы.** В S0 таблица `schema_migrations` создавалась в `public` и могла остаться во владении прежней административной роли. Скрипт `03_migration_tracking.sql` (администратором, до миграций) переносит её без потери истории:

- если `public.schema_migrations` есть, а `app_meta.schema_migrations` — нет:
  `ALTER TABLE public.schema_migrations SET SCHEMA app_meta;`
  `ALTER TABLE app_meta.schema_migrations OWNER TO app_owner;`
  (данные, первичный ключ и индексы переносятся вместе с таблицей);
- если существуют обе: сначала проверяется структурная совместимость (наличие колонок `name` и `applied_at` и совпадение их типов данных в обеих таблицах);
  - при совместимой структуре проверяется конфликт — одна и та же миграция `name`, записанная с **разным** `applied_at`. При конфликте bootstrap **останавливается** с ошибкой (записи не игнорируются молча; обе таблицы остаются нетронутыми);
  - если конфликтов нет, недостающие записи копируются в `app_meta`, а исходная таблица **остаётся нетронутой**;
  - при несовместимой структуре bootstrap **останавливается** с ошибкой (слияние не выполняется; обе таблицы и все данные остаются нетронутыми);
- если таблицы нет: ничего не делается (её создаст раннер миграций).

Во всех сценариях для `app_meta.schema_migrations` гарантируется владелец `app_owner`. Таблица **никогда не удаляется**, история миграций сохраняется. На чистой БД схему `app_meta` и таблицу создаёт сам раннер миграций.

### Запуск миграций отдельно от backend

```bash
export MIGRATIONS_DATABASE_URL=postgres://app_owner:...@127.0.0.1:5432/diarytrader
npm run migrate:up
```

Порядок: **bootstrap → миграции → запуск backend**. В production для старта backend также требуется настроенное приватное object storage; локальный DEV-режим может работать без него, но upload скриншотов будет недоступен.

### Проверка отсутствия лишних привилегий

Команды ниже — **ручные** проверки (автоматически в рамках bootstrap выполняются только те проверки, что описаны в скриптах `01`–`03` и в `guards.ts`).

```bash
psql "$DATABASE_URL" -c "SELECT current_user;"                                                            # ожидается app_api
psql "$DATABASE_URL" -c "SELECT rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname='app_api';"
psql "$DATABASE_URL" -c "SELECT count(*) FROM pg_tables WHERE tableowner='app_api';"                       # ожидается 0
psql "$DATABASE_URL" -c "SELECT has_database_privilege('app_api', current_database(), 'CREATE');"          # ожидается false
psql "$DATABASE_URL" -c "SELECT has_schema_privilege('app_api', 'app', 'CREATE');"                         # ожидается false
psql "$DATABASE_URL" -c "SELECT has_schema_privilege('app_api', 'public', 'CREATE');"                      # ожидается false
psql "$DATABASE_URL" -c "SELECT pg_has_role('app_api', 'app_owner', 'MEMBER');"                            # ожидается false
psql "$DATABASE_URL" -c "SELECT granted.rolname FROM pg_auth_members m JOIN pg_roles granted ON granted.oid=m.roleid JOIN pg_roles member ON member.oid=m.member WHERE member.rolname='app_api' AND (granted.rolsuper OR granted.rolbypassrls OR granted.rolcreatedb OR granted.rolcreaterole);"  # ожидается пусто
```

`01_roles.sql` проверяет, что `app_api` не состоит в `app_owner` и ни в одной привилегированной/административной роли (суперпользователь, `CREATEROLE`, `CREATEDB`, `BYPASSRLS`), а `guards.ts` повторяет эти проверки в runtime.

### Схема `public` и глобальное влияние

`02_grants.sql` гарантирует, что `app_api` не может создавать объекты в `public`:

1. `REVOKE CREATE ON SCHEMA public FROM app_api;`
2. проверка `has_schema_privilege('app_api','public','CREATE')`;
3. если право осталось (унаследовано через `PUBLIC`) — `REVOKE CREATE ON SCHEMA public FROM PUBLIC;`.

> **Внимание (глобально):** шаг 3 затрагивает **все** роли БД, а не только `app_api`. В PostgreSQL 15+ это уже поведение по умолчанию (фактически no-op); на более старых БД это лишает и другие роли права создавать объекты в `public`. Право `USAGE` на `public` намеренно **не** отзывается.

#### Dedicated rate-limit cleanup

Migration 0016 changes cleanup_expired to a narrow SECURITY DEFINER function with a fixed search_path, a batch-size limit (1..10000), and FOR UPDATE SKIP LOCKED. Only the dedicated app_maintenance role can execute it; that role has no direct access to policies, counters, or user data.

For manual execution or a separate scheduler, provide MAINTENANCE_DATABASE_URL using app_maintenance and run npm run db:cleanup:rate-limits (or npm run db:cleanup:rate-limits:dist). The command verifies current_user and enforces per-run batch limits. Store this credential only in a secret store and never pass it to the backend container. No scheduler is installed automatically.

#### Product analytics event cleanup

Migration 0017 adds cleanup_expired_product_events with a 90-day retention window, fixed search_path, batch-size validation (1..10000), and FOR UPDATE SKIP LOCKED. Only app_maintenance can execute the function; it has no direct table privileges.

Migration 0018 adds `app.trades` with an internal UUID owner FK, a per-user idempotency key for legacy imports, bounded trade fields, private screenshot object keys, forced RLS, and least-privilege `app_api` grants. The authenticated routes are `GET/POST /api/v1/trades` and `GET/PATCH/DELETE /api/v1/trades/:id`. The backend never accepts a client-supplied owner ID; the owner is derived from the verified access token and transaction-bound RLS context.

For manual execution or a separate scheduler, set MAINTENANCE_DATABASE_URL and run npm run db:cleanup:product-events (or npm run db:cleanup:product-events:dist). The command verifies current_user and applies bounded batches. No scheduler is installed automatically.

## Production

Те же шаги: bootstrap администратором → миграции под `app_owner` → запуск backend под `app_api`. Секреты задавайте через окружение или секрет-хранилище, не в файлах.

Миграции `0001`–`0017` создают базовую инфраструктуру, auth/session state, RLS context, rate limiting и product analytics. Migration `0018_trade_journal` добавляет торговые записи с forced RLS. Все миграции до `0018` включительно применены и проверены на disposable PostgreSQL; production database не изменялась.

## Endpoints

| Метод | Путь      | Назначение | Ответ |
|-------|-----------|------------|-------|
| GET   | `/health` | Liveness — процесс запущен | `200 { "status": "ok" }` |
| GET   | `/ready`  | Readiness — доступна БД | `200 { "status": "ready" }` или `503 { "status": "not_ready" }` |
| GET | `/api/v1/trades` | Список сделок текущего пользователя |
| GET | `/api/v1/trades/:id` | Одна собственная сделка |
| POST | `/api/v1/trades` | Создание сделки / idempotent legacy import |
| PATCH | `/api/v1/trades/:id` | Изменение собственной сделки |
| DELETE | `/api/v1/trades/:id` | Удаление собственной сделки и скриншотов |

Ответы намеренно содержат только грубый статус и не раскрывают версии,
имена хостов, строки подключения и прочие детали инфраструктуры.

Тестовый маршрут `GET /__test__/error` регистрируется **только** при
`NODE_ENV=test` и недоступен в других средах.

## Конфигурация

Все параметры читаются из переменных окружения (см. `.env.example`):

| Переменная     | Обязательна | По умолчанию   | Описание |
|----------------|-------------|----------------|----------|
| `NODE_ENV`     | нет         | `development`  | `development` / `test` / `production` |
| `PORT`         | нет         | `3001`         | Порт HTTP-сервера |
| `LOG_LEVEL`    | нет         | `info`         | `debug` / `info` / `warn` / `error` |
| `DATABASE_URL` | да          | —              | Runtime-подключение PostgreSQL (роль `app_api`) |
| `MIGRATIONS_DATABASE_URL` | нет | —      | Подключение для миграций (роль `app_owner`); обязательно только для `migrate:*` |
| `ADMIN_DATABASE_URL` | нет  | —              | Административное подключение; используется только bootstrap |
| `DB_POOL_MAX`  | нет         | `10`           | Размер пула подключений |
| `OBJECT_STORAGE_ENDPOINT` | production | — | S3-compatible storage hostname, without scheme |
| `OBJECT_STORAGE_PORT` | production | `9000` | S3-compatible storage port |
| `OBJECT_STORAGE_USE_SSL` | production | `false` | Use TLS for object storage |
| `OBJECT_STORAGE_ACCESS_KEY` | production | — | Bucket-scoped application credential |
| `OBJECT_STORAGE_SECRET_KEY` | production | — | Bucket-scoped application secret |
| `OBJECT_STORAGE_BUCKET` | production | — | Private screenshots bucket |
| `MIGRATIONS_DIR` | нет       | `./migrations` | Каталог миграций |

MinIO application credentials follow MinIO limits: access key 3–20 characters,
secret key 8–40 characters. Keep root credentials in `.env.minio-root`; never
copy them into `.env.production` or the backend container.

Переменные только для bootstrap (не используются runtime-процессом):
`APP_DB_NAME`, `APP_OWNER_PASSWORD`, `APP_API_PASSWORD`, `APP_MAINTENANCE_PASSWORD`.

При некорректной конфигурации процесс завершается с понятной ошибкой,
не выводя значения переменных. Если заданы `MIGRATIONS_DATABASE_URL` и/или
`ADMIN_DATABASE_URL`, они должны отличаться от `DATABASE_URL`.

## Структура

```
backend/
├── src/
│   ├── config/env.ts            # загрузка и валидация окружения (runtime + migrations + admin)
│   ├── lib/logger.ts            # простой логгер с уровнем
│   ├── db/pool.ts               # пул PostgreSQL + ping (runtime, app_api)
│   ├── db/guards.ts             # fail-closed проверка runtime-роли
│   ├── db/migrate.ts            # раннер миграций (up/down), app_owner
│   ├── db/tracking.ts           # идентификаторы таблицы учёта (app_meta)
│   ├── http/
│   │   ├── server.ts            # создание HTTP-сервера
│   │   ├── routes/              # health, auth, analytics, trades
│   │   └── middlewares/         # обработка ошибок и 404
│   ├── storage/                 # приватное S3/MinIO object storage
│   ├── app.ts                   # фабрика приложения
│   └── index.ts                 # точка входа + fail-closed guard + graceful shutdown
├── db/bootstrap/                # SQL для первоначальной настройки (администратор)
│   ├── 01_roles.sql             # роли app_owner / app_api
│   ├── 02_grants.sql            # гранты уровня БД, harden public
│   ├── 03_migration_tracking.sql# перенос таблицы учёта в app_meta
│   └── bootstrap.sh             # обёртка (проверка окружения и версии psql)
├── migrations/                  # SQL-миграции (0001–0018, включая app.trades)
├── tests/                       # тесты на node:test
├── tsconfig.json
├── tsconfig.test.json           # проверка типов для tests/
├── Dockerfile
├── docker-compose.yml
└── .env.example
```

## Безопасность (S0/S1)

- Секреты только через переменные окружения; в репозитории — лишь `.env.example`.
  Пароли ролей при bootstrap читаются из окружения (`\getenv`) и не попадают
  в файлы, Git или аргументы командной строки.
- Ответы об ошибках не раскрывают внутренние детали; серверные ошибки логируются
  без данных запроса (заголовки, query, тело).
- Тестовые маршруты не регистрируются вне `NODE_ENV=test`.
- Разделение подключений: runtime (`app_api`), миграции (`app_owner`) и
  администрирование — три разные строки подключения.
- Fail-closed: backend не запускается, если `current_user` не равен `app_api`,
  если runtime-роль не является ограниченной, если она состоит в привилегированной
  роли, или если проверку не удаётся достоверно выполнить.
- `app_api` не владеет таблицами, не имеет административных атрибутов, не состоит
  в `app_owner`/привилегированных ролях и не может создавать объекты в схемах
  `app`, `app_meta`, `public`.
