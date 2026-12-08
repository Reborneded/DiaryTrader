# DiaryTrader Backend — S0 Foundation

Технический каркас backend для DiaryTrader (Telegram Mini App — дневник трейдера).

> **Область S0.** Это только каркас: HTTP-сервер, маршрутизация, централизованная
> обработка ошибок, конфигурация, подключение к PostgreSQL и механизм миграций.
> Бизнес-логика (Telegram Auth, refresh rotation, RLS, CRUD сделок и т.п.)
> **не реализована** и появится на последующих этапах после отдельного согласования.

## Требования

- Node.js >= 20.11
- PostgreSQL 16 (локально — через Docker Compose)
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
учитываются в таблице `schema_migrations`.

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

### Раздельные подключения

| Переменная | Роль | Где используется |
|---|---|---|
| `DATABASE_URL` | `app_api` | runtime backend |
| `MIGRATIONS_DATABASE_URL` | `app_owner` | только запуск миграций |
| `ADMIN_DATABASE_URL` | администратор | только bootstrap |

`loadConfig` требует, чтобы `MIGRATIONS_DATABASE_URL` и `ADMIN_DATABASE_URL` (если заданы) **отличались** от `DATABASE_URL`.

Backend работает по принципу **fail-closed**: перед запуском HTTP-сервера он проверяет, что runtime-роль не является суперпользователем, не имеет `BYPASSRLS`/`CREATEDB`/`CREATEROLE` и не владеет таблицами. Если проверку не удаётся достоверно выполнить (ошибка подключения, запроса или проверки полномочий), процесс **не запускается**. Эта проверка независима от `/health` и `/ready`.

### Первоначальная настройка ролей (bootstrap)

Требуется `psql >= 15`. Пароли читаются из окружения (в файлах и Git их нет, в CLI они не передаются).

```bash
cd backend
export APP_DB_NAME=diarytrader
export APP_OWNER_PASSWORD=...   # задайте свои значения
export APP_API_PASSWORD=...
export ADMIN_DATABASE_URL=postgres://diarytrader:diarytrader_local@127.0.0.1:5432/diarytrader
npm run db:bootstrap
```

Bootstrap идемпотентен и работает как на новой, так и на уже существующей БД. Он **не** удаляет данные, **не** пересоздаёт Docker volume и **не** меняет пароль администратора.

Bootstrap выполняет три SQL-скрипта:
1. `01_roles.sql` — роли `app_owner`/`app_api`.
2. `02_grants.sql` — гранты уровня БД.
3. `03_migration_tracking.sql` — служебная схема `app_meta` и перенос существующей таблицы учёта миграций (см. ниже).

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
- если существуют обе: недостающие записи копируются в `app_meta` (`ON CONFLICT (name) DO NOTHING`), а исходная таблица **остаётся нетронутой**;
- если таблицы нет: ничего не делается (её создаст раннер миграций).

Таблица **никогда не удаляется**, история миграций сохраняется. На чистой БД схему `app_meta` и таблицу создаёт сам раннер миграций.

### Запуск миграций отдельно от backend

```bash
export MIGRATIONS_DATABASE_URL=postgres://app_owner:...@127.0.0.1:5432/diarytrader
npm run migrate:up
```

Порядок: **bootstrap → миграции → запуск backend**.

### Проверка отсутствия лишних привилегий

```bash
psql "$DATABASE_URL" -c "SELECT rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname='app_api';"
psql "$DATABASE_URL" -c "SELECT count(*) FROM pg_tables WHERE tableowner='app_api';"                       # ожидается 0
psql "$DATABASE_URL" -c "SELECT has_database_privilege('app_api', current_database(), 'CREATE');"          # ожидается false
psql "$DATABASE_URL" -c "SELECT has_schema_privilege('app_api', 'app', 'CREATE');"                         # ожидается false
```

### Production

Те же шаги: bootstrap администратором → миграции под `app_owner` → запуск backend под `app_api`. Секреты задавайте через окружение или секрет-хранилище, не в файлах.

Миграция `0001_init` намеренно пустая: бизнес-таблицы на этапе S0 не создаются.

## Endpoints

| Метод | Путь      | Назначение | Ответ |
|-------|-----------|------------|-------|
| GET   | `/health` | Liveness — процесс запущен | `200 { "status": "ok" }` |
| GET   | `/ready`  | Readiness — доступна БД | `200 { "status": "ready" }` или `503 { "status": "not_ready" }` |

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
| `DATABASE_URL` | да          | —              | Строка подключения PostgreSQL |
| `DB_POOL_MAX`  | нет         | `10`           | Размер пула подключений |
| `MIGRATIONS_DIR` | нет       | `./migrations` | Каталог миграций |

При некорректной конфигурации процесс завершается с понятной ошибкой,
не выводя значения переменных.

## Структура

```
backend/
├── src/
│   ├── config/env.ts            # загрузка и валидация окружения
│   ├── lib/logger.ts            # простой логгер с уровнем
│   ├── db/pool.ts               # пул PostgreSQL + ping
│   ├── db/migrate.ts            # раннер миграций (up/down)
│   ├── http/
│   │   ├── server.ts            # создание HTTP-сервера
│   │   ├── routes/              # маршруты (health, test-only)
│   │   └── middlewares/         # обработка ошибок и 404
│   ├── app.ts                   # фабрика приложения
│   └── index.ts                 # точка входа + graceful shutdown
├── migrations/                  # SQL-миграции (S0 — пустая)
├── tests/                       # тесты на node:test
├── Dockerfile
├── docker-compose.yml
└── .env.example
```

## Безопасность (S0)

- Секреты только через переменные окружения; в репозитории — лишь `.env.example`.
- Ответы об ошибках не раскрывают внутренние детали; серверные ошибки логируются
  без данных запроса (заголовки, query, тело).
- Тестовые маршруты не регистрируются вне `NODE_ENV=test`.
