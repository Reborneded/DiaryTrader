#!/usr/bin/env sh
#
# Bootstrap the DiaryTrader PostgreSQL roles and database-level grants.
#
# Secrets are read from the environment only — never from files, never from
# command-line arguments, never echoed.
#
# Required environment variables:
#   ADMIN_DATABASE_URL  - administrative connection string (setup only)
#   APP_DB_NAME         - target database name
#   APP_OWNER_PASSWORD  - password for app_owner (migration role)
#   APP_API_PASSWORD    - password for app_api   (runtime role)
#   APP_MAINTENANCE_PASSWORD - password for app_maintenance (cleanup only)
#
# Requires psql >= 15 and Node.js on PATH. Idempotent: safe to re-run on an
# existing database. Never modifies the administrator account or its password.
#
# ADMIN_DATABASE_URL is parsed by the Node.js URL parser and the resulting
# connection parameters are handed to psql through a temporary libpq service
# file (umask 077, chmod 600, removed via trap). The URL and its password never
# appear in any process arguments, stdout, stderr or logs.
set -eu

: "${ADMIN_DATABASE_URL:?ADMIN_DATABASE_URL is required}"
: "${APP_DB_NAME:?APP_DB_NAME is required}"
: "${APP_OWNER_PASSWORD:?APP_OWNER_PASSWORD is required}"
: "${APP_API_PASSWORD:?APP_API_PASSWORD is required}"
: "${APP_MAINTENANCE_PASSWORD:?APP_MAINTENANCE_PASSWORD is required}"

# Ensure the secrets are exported so psql can read them via \getenv
# (they are NOT passed on the command line).
export APP_DB_NAME APP_OWNER_PASSWORD APP_API_PASSWORD APP_MAINTENANCE_PASSWORD

if ! command -v psql >/dev/null 2>&1; then
  echo 'ERROR: psql is not installed or not on PATH.' >&2
  exit 1
fi
psql_bin="$(command -v psql)"

if ! command -v node >/dev/null 2>&1; then
  echo 'ERROR: Node.js is required to parse ADMIN_DATABASE_URL.' >&2
  exit 1
fi

psql_version="$(psql --version | sed -n 's/.* \([0-9][0-9]*\)\..*/\1/p')"
if [ -z "$psql_version" ] || [ "$psql_version" -lt 15 ]; then
  echo "ERROR: psql >= 15 is required (found: $(psql --version))." >&2
  exit 1
fi

dir="$(cd "$(dirname "$0")" && pwd)"

# ---------------------------------------------------------------------------
# Temporary libpq service file.
#
# umask 077 makes every file created from here on owner-only. The cleanup trap
# is installed immediately after the file is created (before any other
# operation), so the secret is removed on normal exit and on any error/signal.
# ---------------------------------------------------------------------------
umask 077

service_name='diarytrader_bootstrap'
service_file="$(mktemp "${TMPDIR:-/tmp}/diarytrader_bootstrap_svc.XXXXXX")" || {
  echo 'ERROR: could not create a temporary service file.' >&2
  exit 1
}

cleanup() {
  rm -f "$service_file"
}
trap 'cleanup' EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM
trap 'cleanup; exit 129' HUP

# The temporary file must not be readable or writable by group or others.
verify_service_perms() {
  service_mode="$(ls -l "$service_file" | cut -c1-10)"
  if [ "$service_mode" != "-rw-------" ]; then
    echo 'ERROR: temporary service file has unsafe permissions.' >&2
    exit 1
  fi
}

chmod 600 "$service_file" || {
  echo 'ERROR: could not restrict permissions on the temporary service file.' >&2
  exit 1
}
verify_service_perms

# ---------------------------------------------------------------------------
# Parse ADMIN_DATABASE_URL with the Node.js URL parser and write the libpq
# service file. On any validation error Node exits non-zero with a generic
# message (no URL, no password). The URL is passed via the environment, never
# on a command line.
# ---------------------------------------------------------------------------
if ! ADMIN_DATABASE_URL="$ADMIN_DATABASE_URL" \
     SVC_FILE="$service_file" \
     SVC_NAME="$service_name" \
     node <<'NODE'
'use strict';

const fs = require('node:fs');

function fail(message) {
  process.stderr.write('bootstrap: ' + message + '\n');
  process.exit(1);
}

const urlString = process.env.ADMIN_DATABASE_URL;
const outPath = process.env.SVC_FILE;
const serviceName = process.env.SVC_NAME;

if (!urlString) {
  fail('ADMIN_DATABASE_URL is empty');
}
if (!outPath || !serviceName) {
  fail('internal error: service file path or name is not set');
}

let parsed;
try {
  parsed = new URL(urlString);
} catch (err) {
  fail('ADMIN_DATABASE_URL is not a valid URL');
}

if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
  fail('ADMIN_DATABASE_URL must use the postgres: or postgresql: scheme');
}

// A URL fragment is never part of a connection string; reject it explicitly
// instead of silently ignoring whatever the operator typed after "#".
if (parsed.hash !== '') {
  fail('ADMIN_DATABASE_URL must not contain a URL fragment (the part after "#")');
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function decode(value, what) {
  try {
    return decodeURIComponent(value);
  } catch (err) {
    fail('ADMIN_DATABASE_URL has invalid percent-encoding in ' + what);
  }
}

let host = parsed.hostname;
if (host.startsWith('[') && host.endsWith(']')) {
  host = host.slice(1, -1); // IPv6 literal: libpq expects it without brackets
}
const port = parsed.port;
const user = decode(parsed.username, 'the username');
const password = decode(parsed.password, 'the password');
let dbname = parsed.pathname;
if (dbname.startsWith('/')) {
  dbname = dbname.slice(1);
}
dbname = decode(dbname, 'the database name');

if (!host) {
  fail('ADMIN_DATABASE_URL must include a hostname');
}
if (!user) {
  fail('ADMIN_DATABASE_URL must include a username');
}
if (!password) {
  fail('ADMIN_DATABASE_URL must include a password');
}
if (!dbname) {
  fail('ADMIN_DATABASE_URL must include a database name');
}
if (dbname.includes('/')) {
  fail('ADMIN_DATABASE_URL database name must not contain "/"');
}
if (CONTROL_CHARS.test(host + user + password + dbname)) {
  fail('ADMIN_DATABASE_URL contains control characters');
}
if (port !== '') {
  const portNumber = Number(port);
  if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
    fail('ADMIN_DATABASE_URL has an invalid port');
  }
}

// Supported query parameters (libpq connection keywords). Anything else is
// rejected explicitly so that no unknown option can silently alter the
// administrative connection.
const ALLOWED_PARAMETERS = new Set([
  'sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'sslcrl', 'sslcrldir',
  'sslcompression', 'sslsni', 'requiressl', 'connect_timeout',
  'application_name', 'fallback_application_name', 'options',
  'target_session_attrs', 'client_encoding', 'gssencmode', 'channel_binding',
  'keepalives', 'keepalives_idle', 'keepalives_interval', 'keepalives_count',
  'tcp_user_timeout', 'tcp_keepalives_idle', 'tcp_keepalives_interval',
  'tcp_keepalives_count',
]);

// Query parameters are parsed manually from the raw query string so that a
// literal '+' is preserved and only percent-encoding is decoded, following URI
// semantics. (URLSearchParams would decode '+' as a space, which is the
// application/x-www-form-urlencoded rule, not the URI rule.)
function parseQuery(rawQuery) {
  const pairs = [];
  if (!rawQuery) {
    return pairs;
  }
  const query = rawQuery.startsWith('?') ? rawQuery.slice(1) : rawQuery;
  if (query === '') {
    return pairs;
  }
  for (const part of query.split('&')) {
    if (part === '') {
      continue;
    }
    const eq = part.indexOf('=');
    const rawKey = eq === -1 ? part : part.slice(0, eq);
    const rawValue = eq === -1 ? '' : part.slice(eq + 1);
    pairs.push([
      decode(rawKey, 'a query parameter name'),
      decode(rawValue, 'a query parameter value'),
    ]);
  }
  return pairs;
}

const seenParameters = new Set();
const extraParameters = [];
for (const [rawKey, value] of parseQuery(parsed.search)) {
  const key = rawKey.toLowerCase();
  if (!ALLOWED_PARAMETERS.has(key)) {
    fail('unsupported connection parameter in ADMIN_DATABASE_URL: ' + key);
  }
  if (seenParameters.has(key)) {
    fail('duplicate connection parameter in ADMIN_DATABASE_URL: ' + key);
  }
  seenParameters.add(key);
  if (CONTROL_CHARS.test(rawKey) || CONTROL_CHARS.test(value)) {
    fail('connection parameter "' + key + '" contains control characters');
  }
  extraParameters.push([key, value]);
}

// Quote a value for a libpq service file. libpq uses single quotes to delimit
// a value (preserving leading/trailing whitespace) and treats backslash as the
// escape character; inside a value a single quote must be written as \' and a
// backslash as \\. Values without such characters are written unquoted.
function quote(value) {
  const text = String(value);
  if (text === '' || /[\s'\\#]/.test(text)) {
    return "'" + text.replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'";
  }
  return text;
}

const lines = ['[' + serviceName + ']'];
lines.push('host=' + quote(host));
if (port !== '') {
  lines.push('port=' + quote(port));
}
lines.push('user=' + quote(user));
lines.push('password=' + quote(password));
lines.push('dbname=' + quote(dbname));
for (const [key, value] of extraParameters) {
  lines.push(key + '=' + quote(value));
}

fs.writeFileSync(outPath, lines.join('\n') + '\n', { mode: 0o600 });
NODE
then
  echo 'ERROR: ADMIN_DATABASE_URL is invalid or incomplete.' >&2
  exit 1
fi

# Re-check permissions on the final file (it now contains the password).
verify_service_perms

# ---------------------------------------------------------------------------
# Run psql with a minimal, explicit environment: only the temporary service
# file and the variables the SQL scripts read via \getenv. `env -i` drops all
# inherited variables (PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE,
# PGSERVICE, PGPASSFILE, ...), so none of them can silently change the
# administrative connection.
# ---------------------------------------------------------------------------
run_psql() {
  env -i \
    PGSERVICEFILE="$service_file" \
    PGSERVICE="$service_name" \
    APP_DB_NAME="$APP_DB_NAME" \
    APP_OWNER_PASSWORD="$APP_OWNER_PASSWORD" \
    APP_API_PASSWORD="$APP_API_PASSWORD" \
    APP_MAINTENANCE_PASSWORD="$APP_MAINTENANCE_PASSWORD" \
    "$psql_bin" "$@"
}

# Verify, BEFORE running any SQL file, that the administrative connection
# actually targets the database whose name equals APP_DB_NAME. psql's stderr is
# discarded so that nothing about the connection can leak into the logs.
admin_db_name="$(run_psql -X -w -q -t -A -v ON_ERROR_STOP=1 \
  -c 'SELECT current_database();' 2>/dev/null)" || {
  echo 'ERROR: could not connect using ADMIN_DATABASE_URL to verify the target database.' >&2
  exit 1
}

if [ "$admin_db_name" != "$APP_DB_NAME" ]; then
  echo "ERROR: ADMIN_DATABASE_URL targets database '$admin_db_name', but APP_DB_NAME is '$APP_DB_NAME'. Aborting before running any bootstrap SQL." >&2
  exit 1
fi

echo "Verified: ADMIN_DATABASE_URL targets database '$admin_db_name'."

echo 'Applying 01_roles.sql ...'
run_psql -X -w -v ON_ERROR_STOP=1 -f "$dir/01_roles.sql"

echo 'Applying 02_grants.sql ...'
run_psql -X -w -v ON_ERROR_STOP=1 -f "$dir/02_grants.sql"

echo 'Applying 03_migration_tracking.sql ...'
run_psql -X -w -v ON_ERROR_STOP=1 -f "$dir/03_migration_tracking.sql"

echo 'Bootstrap complete. Run migrations next (npm run migrate:up).'
