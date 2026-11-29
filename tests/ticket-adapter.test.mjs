import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServiceNowTicketAdapter } from '../scripts/ticket-adapter.mjs';

test('createServiceNowTicketAdapter implements 5-method lifecycle against /api/now/table/incident', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
    const json = (obj, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

    if (url.endsWith('/api/now/table/incident') && init.method === 'POST') {
      return json({ result: { sys_id: '00000000000000000000000000000001', number: 'INC0010001', short_description: calls.at(-1).body.short_description, state: '1' } }, 201);
    }
    if (url.includes('sysparm_query=state=1')) {
      return json({ result: [{ sys_id: '00000000000000000000000000000001', number: 'INC0010001', short_description: 'FSLogix temp profile', state: '1' }] });
    }
    if (url.includes('sysparm_query=number=INC0010001')) {
      return json({ result: [{ sys_id: '00000000000000000000000000000001', number: 'INC0010001' }] });
    }
    if (url.endsWith('/api/now/table/incident/00000000000000000000000000000001') && init.method === 'GET') {
      return json({ result: { sys_id: '00000000000000000000000000000001', number: 'INC0010001', short_description: 'FSLogix temp profile', state: '1' } });
    }
    if (url.endsWith('/api/now/table/incident/00000000000000000000000000000001') && init.method === 'PATCH') {
      return json({ result: { sys_id: '00000000000000000000000000000001', number: 'INC0010001', state: calls.at(-1).body.state || '2' } });
    }
    throw new Error(`Unexpected URL: ${init.method} ${url}`);
  };

  const adapter = createServiceNowTicketAdapter({
    baseUrl: 'https://contoso.service-now.com',
    env: { SNOW_OAUTH_TOKEN: 'test-token' },
    fetch: fakeFetch,
  });

  const created = await adapter.createTicket({ title: 'FSLogix temp profile for user@contoso.com', description: 'Event ID 26' });
  assert.equal(created.id, 'INC0010001');
  assert.doesNotMatch(created.title, /user@contoso\.com/);

  const open = await adapter.listOpenTickets({ status: 'new' });
  assert.equal(open.length, 1);

  const got = await adapter.getTicket('INC0010001');
  assert.equal(got.id, 'INC0010001');

  const note = await adapter.addWorkNote('INC0010001', 'Redacted triage summary', { internal: true });
  assert.equal(note.internal, true);
  assert.ok(calls.some((c) => c.method === 'PATCH' && c.body.work_notes === 'Redacted triage summary'));

  const moved = await adapter.transitionTicket('INC0010001', 'resolved');
  assert.equal(moved.status, 'resolved');
});

test('createServiceNowTicketAdapter enforces Change-Gate isInChangeWindow and records C35 PIR outcome', async () => {
  const patches = [];
  const fakeFetch = async (url, init) => {
    const json = (obj, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

    if (url.includes('/api/now/table/change_request?sysparm_query=number=CHG0030001')) {
      return json({
        result: [{
          sys_id: '00000000000000000000000000000002',
          number: 'CHG0030001',
          approval: 'approved',
          state: 'scheduled',
          start_date: '2026-11-28 18:00:00',
          end_date: '2026-11-28 22:00:00',
        }],
      });
    }
    if (url.endsWith('/api/now/table/change_request/00000000000000000000000000000002') && init.method === 'PATCH') {
      const body = JSON.parse(init.body);
      patches.push(body);
      return json({ result: { sys_id: '00000000000000000000000000000002', number: 'CHG0030001', ...body } });
    }
    throw new Error(`Unexpected URL: ${init.method} ${url}`);
  };

  const adapter = createServiceNowTicketAdapter({
    baseUrl: 'https://contoso.service-now.com',
    env: { SNOW_OAUTH_TOKEN: 'test-token' },
    fetch: fakeFetch,
  });

  // Inside maintenance window -> true; outside window -> false
  assert.equal(await adapter.isInChangeWindow('CHG0030001', { now: new Date('2026-11-28T20:00:00Z') }), true);
  assert.equal(await adapter.isInChangeWindow('CHG0030001', { now: new Date('2026-11-28T23:00:00Z') }), false);

  const pir = await adapter.recordOutcome('CHG0030001', {
    schema: 'avd-fitness-outcome/v1',
    planId: 'ring0-fslogix-20261128-01',
    sourceContract: 'C9',
    ring: 'ring-0',
    changeVariable: 'fslogix.vhdCompactPolicy',
    soakStage: 't-plus-24h',
    verdict: 'improved',
    rollbackTriggered: false,
  });
  assert.equal(pir.closeCode, 'successful');
  assert.match(patches[0].work_notes, /\[avd-servicenow C35 PIR outcome\]/);
});
