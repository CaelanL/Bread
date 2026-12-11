import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { claimDay } from '../supabase/functions/send-notifications/sources/_shared.ts';

// The sender's own claim against this folder's local database. `npm test` skips it with no local
// database; `npm run check` runs it again after `db:reset` with CLAIM_TEST_NEEDS_DB set, where a
// missing database fails instead of skipping, so CI always runs it.
const status = spawnSync('node_modules/.bin/supabase', ['status', '--env', '--output-format', 'text'], { encoding: 'utf8' });
const values = Object.fromEntries([...status.stdout.matchAll(/^([A-Z_]+)='?(.*?)'?$/gm)].map((m) => [m[1], m[2]]));
const url = values.API_URL;
const skip = (status.status === 0 && url) || process.env.CLAIM_TEST_NEEDS_DB ? false : 'no local database is running';
const admin = () => createClient(url, values.SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

test('callers racing for one reminder: exactly one claims the day', { skip }, async () => {
  assert.ok(url, `no local database is running: ${status.stderr}`);
  assert.equal(new URL(url).hostname, '127.0.0.1', 'Use the local database.');
  const db = admin();
  const { data: created, error } = await db.auth.admin.createUser({ email: `claim-${Date.now()}@example.test`, email_confirm: true });
  assert.ifError(error);
  const userId = created.user.id;
  try {
    // master_enabled off, so no sender pass ever picks this row up.
    assert.ifError((await db.from('notification_preferences').insert({ user_id: userId, master_enabled: false, timezone: 'America/Chicago' })).error);
    const column = 'reviews_last_fired_local_date';

    const race = await Promise.all(Array.from({ length: 8 }, () => claimDay(admin(), userId, column, '2026-12-10')));
    assert.equal(race.filter(Boolean).length, 1, `one winner, got ${race}`);

    assert.equal(await claimDay(db, userId, column, '2026-12-10'), false, 'an already claimed day loses');
    assert.equal(await claimDay(db, userId, 'in_progress_last_fired_local_date', '2026-12-10'), true, 'the other source has its own day');
    assert.equal(await claimDay(db, userId, column, '2026-12-11'), true, 'the next day wins');
    assert.equal(await claimDay(db, userId, column, '2026-12-10'), false, 'an earlier day loses');

    const { data } = await db.from('notification_preferences').select(column).eq('user_id', userId).single();
    assert.equal(data[column], '2026-12-11');
  } finally {
    await db.auth.admin.deleteUser(userId);
  }
});
