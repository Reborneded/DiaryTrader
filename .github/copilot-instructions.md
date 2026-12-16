
# DiaryTrader - Agent Instructions

## General rules
- Preserve the existing project architecture and working functionality.
- Inspect relevant files before proposing changes.
- Never assume that a feature, dependency, migration, or configuration exists. Verify it first.
- Prefer minimal, focused changes over broad refactoring.
- Explain important architectural and security decisions.

## Approval before changes
- For security-sensitive or potentially destructive tasks, inspect first and present a plan before implementation.
- List all files that will be modified and explain the purpose of each change.
- Wait for explicit user approval before implementing the proposed changes.
- Never interpret a request to analyze, inspect, review, or plan as permission to modify files.
- Do not silently expand the scope of an approved task.

## Protected resources
Never delete, reset, overwrite, or recreate without explicit approval:
- PostgreSQL databases, tables, schemas, roles, and existing data.
- Docker volumes and persistent application data.
- Existing SQL migrations and migration history.
- Environment files, secrets, private keys, and authentication credentials.
- Backups, logs, and server configuration files.

Never run destructive Docker or database commands without explicit approval.

## Database and security
- Preserve the separation between app_owner and app_api.
- app_api must never receive SUPERUSER or BYPASSRLS privileges.
- Do not weaken RLS or database access controls to make tests pass.
- Keep user identity derived from verified server-side authentication.
- Never log passwords, tokens, cookies, private keys, or Telegram initData.
- Treat authentication, JWT, refresh rotation, CSRF, cookies, and RLS changes as security-sensitive.

## Dependencies and configuration
- Do not install, remove, or upgrade dependencies without approval.
- Do not modify package.json or lockfiles without approval.
- Do not modify Docker Compose, .env files, or deployment configuration without approval.

## Testing and reporting
- Run only relevant, non-destructive tests unless broader testing is approved.
- Report commands executed and their results.
- Clearly distinguish verified facts from assumptions.
- Report every modified file.
- Never claim that a test passed unless it was actually executed successfully.
