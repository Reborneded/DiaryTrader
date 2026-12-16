import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TRACKING_QUALIFIED_NAME,
  TRACKING_SCHEMA,
  TRACKING_TABLE,
} from '../src/db/tracking';

test('migration tracking table lives in the app_meta schema', () => {
  assert.equal(TRACKING_SCHEMA, 'app_meta');
  assert.equal(TRACKING_TABLE, 'schema_migrations');
  assert.equal(TRACKING_QUALIFIED_NAME, 'app_meta.schema_migrations');
});

test('the tracking table is not in the public schema', () => {
  assert.notEqual(TRACKING_SCHEMA, 'public');
  assert.equal(TRACKING_QUALIFIED_NAME.startsWith('public.'), false);
});
