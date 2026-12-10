import assert from 'node:assert/strict';
import test from 'node:test';
import createCampaignPreferences from './campaignPreferences.js';

function routeHandler(router, method, path) {
  return router.stack.find(layer => layer.route?.path === path && layer.route.methods[method]).route.stack[0].handle;
}

async function queryRoute(router, method, path, role, body) {
  let status;
  let result;
  await routeHandler(router, method, path)({ campaignUser: { id: 1, role }, body }, {
    status(code) { status = code; return this; },
    sendStatus(code) { status = code; },
    json(value) { result = value; },
  }, error => { throw error; });
  return { status, result };
}

test('accepts independent choices only for eligible clients and permits opt-out', async () => {
  const client = { id: 2, eligible: false, email: 'family@example.com', phone: '3055551234' };
  const writes = [];
  const router = createCampaignPreferences({ async query(sql, args) {
    if (sql.includes('SELECT c.id')) {
      assert.match(sql, /lower\(btrim\(c.category\)\) = 'stemwithlyn'/);
      assert.match(sql, /a.paid IS TRUE AND a.price > 0/);
      return { rows: [client] };
    }
    if (sql.includes('INSERT INTO campaign_preferences')) writes.push(args);
    return { rows: [] };
  } }, 'test-secret');
  assert.equal((await queryRoute(router, 'put', '/', 'user', { email: true, sms: false })).status, 403);
  assert.deepEqual(writes, []);
  client.eligible = true;
  await queryRoute(router, 'put', '/', 'user', { email: false, sms: true });
  await queryRoute(router, 'put', '/', 'user', { email: true, sms: false });
  client.eligible = false;
  await queryRoute(router, 'put', '/', 'user', { email: false, sms: false });
  assert.deepEqual(writes, [[2, null, '3055551234'], [2, 'family@example.com', null], [2, null, null]]);
});

test('audience is admin-only and deduplicates each channel independently', async () => {
  const router = createCampaignPreferences({ async query(sql) {
    if (!sql.includes('SELECT c.full_name')) return { rows: [] };
    assert.match(sql, /WHERE lower\(btrim\(c.category\)\) = 'stemwithlyn'/);
    assert.match(sql, /p.email = lower\(btrim\(c.email\)\)/);
    return { rows: [
      { id: 1, email: 'family@example.com', phone: '+13055551234' },
      { id: 2, email: 'family@example.com', phone: '3055555555' },
      { id: 3, email: null, phone: '3055551234' },
    ] };
  } }, 'test-secret');
  assert.equal((await queryRoute(router, 'get', '/audience', 'user')).status, 403);
  const { result } = await queryRoute(router, 'get', '/audience', 'admin');
  assert.deepEqual(result.recipients, [
    { id: 1, email: 'family@example.com', phone: '+13055551234' },
    { id: 2, email: null, phone: '3055555555' },
  ]);
});
