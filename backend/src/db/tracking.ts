/**
 * Migration bookkeeping identifiers (S1).
 *
 * The tracking table lives in a dedicated service schema `app_meta`, owned by
 * the migration role (app_owner). Keeping it out of `public` means migrations
 * do not require CREATE on `public`, and the runtime role (app_api) receives no
 * privileges on it.
 */

export const TRACKING_SCHEMA = 'app_meta';
export const TRACKING_TABLE = 'schema_migrations';
export const TRACKING_QUALIFIED_NAME = `${TRACKING_SCHEMA}.${TRACKING_TABLE}`;
