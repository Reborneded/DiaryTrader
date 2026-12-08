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
