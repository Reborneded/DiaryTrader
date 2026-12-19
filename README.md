# DiaryTrader - Telegram Mini App для торгового дневника

DiaryTrader - приложение для ведения дневника торговых сделок внутри Telegram. Проект включает React frontend и отдельный Node.js/TypeScript backend с PostgreSQL.

**Текущий статус:** Telegram-аутентификация подключена к frontend на уровне клиентского потока: проверенный сервером initData, access JWT в памяти, refresh через HttpOnly cookies и session CSRF. Backend-маршруты активируются только при наличии корректной auth-конфигурации. Локальная среда пока не настроена production-секретами, поэтому реальный Telegram-вход не считается развёрнутым. Сделки по-прежнему хранятся в localStorage и не синхронизируются с сервером.

## Возможности frontend

- **Торговый журнал** - создание и просмотр записей о сделках.
- **Параметры сделок** - торговая платформа, актив, рынок, тип торговли, таймфрейм, направление и результат.
- **Результаты торговли** - выигрыш, проигрыш или ожидающий результат.
- **Скриншоты** - прикрепление изображений входа и результата.
- **Причины входа** - сохранение заметок к сделкам.
- **Telegram Web App** - интеграция с интерфейсом Telegram, темой и тактильной обратной связью.
- **Telegram-аутентификация** - серверная проверка initData, короткоживущий access JWT и обновление сессии через HttpOnly cookies; активация зависит от backend auth-конфигурации.
- **Локальный режим** - возможность открыть приложение вне Telegram с демонстрационным пользователем.

### Текущее хранение данных

На данный момент сделки сохраняются в `localStorage` браузера.

- Данные не синхронизируются между устройствами.
- Скриншоты хранятся локально в виде Data URL.
- В локальном журнале Telegram userId используется только как клиентский ключ; он не заменяет серверную проверку личности и не даёт доступ к backend данным.
- Серверное хранение сделок в PostgreSQL ещё не реализовано.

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
- Node.js Test Runner
- ESLint

### Инфраструктура

- Docker
- Docker Compose
- PostgreSQL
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

Backend предоставляет health/readiness endpoints, Telegram auth routes и endpoint сбора продуктовых событий. Auth и analytics routes монтируются только при наличии валидной auth-конфигурации.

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

Тестовый маршрут `/__test__/error` доступен только в тестовом окружении.

Backend source включает Telegram initData verification, HTTP auth endpoints, управление серверными сессиями и базовый endpoint продуктовой аналитики. При этом frontend пока не подключён к серверной авторизации: он всё ещё использует localStorage и временный DEV_FALLBACK_USER вне Telegram. Поэтому пользовательский login flow и отправка app_opened/section_viewed из интерфейса ещё не включены. API торговых сделок и серверное хранение сделок также не реализованы.

## Текущий статус разработки

| Компонент | Состояние |
|---|---|
| React frontend | Реализован базовый интерфейс |
| Telegram Web App integration | Базовая интеграция |
| Локальное хранение сделок | Реализовано |
| Node.js backend | Реализован базовый каркас |
| PostgreSQL | Docker-инфраструктура и bootstrap |
| Разделение ролей PostgreSQL | Реализовано |
| SQL-миграции | Базовая инфраструктура реализована |
| Проверки runtime-роли | Реализованы |
| Auth-криптографические модули | Реализованы в backend source |
| Telegram server-side authentication (backend) | Реализована в backend source; frontend integration и production activation pending |
| Управление серверными сессиями (backend) | Реализовано в backend source; frontend integration pending |
| Product analytics event ingestion (backend) | Реализован endpoint и PostgreSQL storage; frontend event sender pending |
| Admin analytics API и UI | Не реализованы |
| API торговых сделок | Не реализовано |
| Серверное хранение сделок | Не реализовано |
| RLS и бизнес-таблицы сделок | Auth/analytics RLS реализованы; торговые таблицы pending |

## Архитектурная документация

`AUTH_ARCHITECTURE_SPEC.md` содержит проект предлагаемой архитектуры аутентификации, управления сессиями и защиты данных.

Это архитектурная спецификация, а не подтверждение того, что все описанные механизмы уже реализованы.

При разработке необходимо сохранять разделение ответственности между frontend, backend и PostgreSQL, а также существующие ограничения безопасности.

## Лицензия

Проект предназначен для самостоятельной разработки и развёртывания. Лицензионные условия будут определены отдельно.
