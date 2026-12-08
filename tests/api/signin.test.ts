import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { MAX_ATTEMPTS } from '../../lib/emailCode.ts';
import { type CodeRow, fakeDb, tryEmailCode } from './_db.ts';
import { fromIp, request } from './_request.ts';
import { POST, PUT } from '../../app/api/signin/route.ts';

const EMAIL = 'ana@example.com';
const future = () => new Date(Date.now() + 5 * 60_000).toISOString();
const hashOf = (code: string) =>
  createHmac('sha256', process.env.SUPABASE_SERVICE_ROLE_KEY ?? '').update(`${EMAIL}:${code}`).digest('hex');

describe('/api/signin POST — asking for a code', () => {
  beforeEach(() => {
    process.env.RESEND_API_KEY = '';
  });

  test('an address this route does not know is passed to Supabase', async () => {
    fakeDb({ tables: { account_emails: { data: null } } });
    const res = await POST(request('/api/signin', { body: { email: EMAIL }, headers: fromIp() }));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { kind: 'account' });
  });

  test('a malformed address is treated the same, without touching the database', async () => {
    const db = fakeDb();
    const res = await POST(request('/api/signin', { body: { email: 'not an email' }, headers: fromIp() }));
    assert.deepEqual(await res.json(), { kind: 'account' });
    assert.equal(db.calls.length, 0);
  });

  test('a connected address with no mail key is 503, and says so', async () => {
    fakeDb({ tables: { account_emails: { data: { user_id: 'u1' } } } });
    const res = await POST(request('/api/signin', { body: { email: EMAIL }, headers: fromIp() }));
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { kind: 'connected', ok: false, reason: 'unavailable' });
  });

  test('one address may ask five times a minute, then waits', async () => {
    fakeDb({ tables: { account_emails: { data: null } } });
    const ip = fromIp('198.51.100.7');
    for (let i = 0; i < 5; i++) {
      assert.equal((await POST(request('/api/signin', { body: { email: EMAIL }, headers: ip }))).status, 200);
    }
    const res = await POST(request('/api/signin', { body: { email: EMAIL }, headers: ip }));
    assert.equal(res.status, 429);
    assert.equal((await res.json()).reason, 'wait');
  });
});

describe('/api/signin PUT — proving a code', () => {
  const put = (body: unknown, headers: Record<string, string> = fromIp()) =>
    PUT(request('/api/signin', { method: 'PUT', body, headers }));
  const code = (over: Partial<CodeRow> = {}): CodeRow => ({
    purpose: 'sign-in',
    user_id: 'u1',
    code_hash: hashOf('123456'),
    attempts: 0,
    expires_at: future(),
    ...over,
  });

  test('a code that is not six digits is refused before the database', async () => {
    const db = fakeDb();
    assert.equal((await put({ email: EMAIL, code: '12' })).status, 400);
    assert.equal((await put({ email: EMAIL, code: 123456 })).status, 400);
    assert.equal((await put({ email: EMAIL })).status, 400);
    assert.equal(db.calls.length, 0);
  });

  test('no code outstanding is "dead"', async () => {
    fakeDb({ rpcs: { try_email_code: tryEmailCode(null) } });
    const res = await put({ email: EMAIL, code: '123456' });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { ok: false, reason: 'dead' });
  });

  test('a code issued for another purpose is "dead", and no try is spent', async () => {
    const row = code({ purpose: 'connect' });
    fakeDb({ rpcs: { try_email_code: tryEmailCode(row) } });
    assert.deepEqual(await (await put({ email: EMAIL, code: '123456' })).json(), { ok: false, reason: 'dead' });
    assert.equal(row.attempts, 0);
  });

  test('a spent code (five tries) is "dead", even the right one', async () => {
    fakeDb({ rpcs: { try_email_code: tryEmailCode(code({ attempts: MAX_ATTEMPTS })) } });
    assert.deepEqual(await (await put({ email: EMAIL, code: '123456' })).json(), { ok: false, reason: 'dead' });
  });

  test('an expired code is "dead"', async () => {
    fakeDb({ rpcs: { try_email_code: tryEmailCode(code({ expires_at: new Date(Date.now() - 1).toISOString() })) } });
    assert.deepEqual(await (await put({ email: EMAIL, code: '123456' })).json(), { ok: false, reason: 'dead' });
  });

  test('a wrong code is "wrong" and the try is counted in the database', async () => {
    const row = code({ attempts: 1 });
    const db = fakeDb({ rpcs: { try_email_code: tryEmailCode(row) } });
    const res = await put({ email: EMAIL, code: '000000' });
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { ok: false, reason: 'wrong' });
    assert.equal(row.attempts, 2);
    assert.ok(db.calls.includes(`rpc.try_email_code({"addr":"${EMAIL}","want":"sign-in"})`), db.calls.join('\n'));
    assert.ok(!db.calls.some((c) => c.startsWith('email_codes.update')), 'no read-then-write count');
  });

  test('the fifth try can be the right one; after five, the right one is dead', async () => {
    fakeDb({
      rpcs: { try_email_code: tryEmailCode(code({ attempts: MAX_ATTEMPTS - 1 })) },
      users: { u1: { id: 'u1', email: 'main@example.com' } },
    });
    assert.equal((await put({ email: EMAIL, code: '123456' })).status, 200);

    fakeDb({ rpcs: { try_email_code: tryEmailCode(code()) } });
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      assert.equal((await (await put({ email: EMAIL, code: '000000' })).json()).reason, 'wrong');
    }
    assert.deepEqual(await (await put({ email: EMAIL, code: '123456' })).json(), { ok: false, reason: 'dead' });
  });

  test('parallel guesses get five tries between them, not one each', async () => {
    const row = code();
    fakeDb({ rpcs: { try_email_code: tryEmailCode(row) } });
    const guesses = Array.from({ length: 20 }, (_, i) => String(100000 + i));
    const replies = await Promise.all(guesses.map(async (g) => (await put({ email: EMAIL, code: g })).json()));
    assert.equal(replies.filter((r) => r.reason === 'wrong').length, MAX_ATTEMPTS);
    assert.equal(replies.filter((r) => r.reason === 'dead').length, guesses.length - MAX_ATTEMPTS);
    assert.equal(row.attempts, MAX_ATTEMPTS);
    assert.deepEqual(await (await put({ email: EMAIL, code: '123456' })).json(), { ok: false, reason: 'dead' });
  });

  test('one address may try ten codes a minute, then waits', async () => {
    fakeDb({ rpcs: { try_email_code: tryEmailCode(null) } });
    const ip = fromIp('198.51.100.8');
    for (let i = 0; i < 10; i++) assert.equal((await put({ email: EMAIL, code: '000000' }, ip)).status, 400);
    const res = await put({ email: EMAIL, code: '000000' }, ip);
    assert.equal(res.status, 429);
    assert.deepEqual(await res.json(), { ok: false, reason: 'wait' });
  });

  test('the right code is spent and trades for a token hash of the main address', async () => {
    const db = fakeDb({
      rpcs: { try_email_code: tryEmailCode(code()) },
      users: { u1: { id: 'u1', email: 'main@example.com' } },
    });
    const res = await put({ email: EMAIL, code: '123456' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, tokenHash: 'hash-123' });
    assert.ok(db.calls.some((c) => c.startsWith('email_codes.delete')));
  });
});
