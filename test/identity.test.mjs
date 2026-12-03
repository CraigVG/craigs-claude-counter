// Identity guard: a row labelled with an email address must hold that address's login.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, startBackgroundRefresh, expectedEmail, identityMismatchFor } from '../src/server.mjs';
import { reloginOffered } from '../src/board.mjs';
import { OAUTH } from '../src/config.mjs';

function memStore(seed = []) {
  const m = new Map(seed.map((a) => [a.id, a]));
  return {
    async listAccounts() { return [...m.values()]; },
    async getAccount(id) { return m.get(id) || null; },
    async putAccount(a) { m.set(a.id, a); return a; },
    async deleteAccount(id) { m.delete(id); },
  };
}

async function boot(deps) {
  const { server } = createServer({ config: { warnPct: 70, critPct: 90, oauth: OAUTH, keychainService: 'test' }, history: null, codex: null, gemini: null, ...deps });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

const later = () => Date.now() + 10 * 3600_000;
const goodUsage = { session: { pct: 0, severity: 'normal', resetsAt: 'x' }, weekly: { pct: 73, severity: 'warn', resetsAt: 'y' } };
const post = (base, path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('expectedEmail / identityMismatchFor: email labels only, case-insensitive', () => {
  assert.equal(expectedEmail('Dev-3@DrillerDB.com'), 'dev-3@drillerdb.com');
  assert.equal(expectedEmail('Craig team'), null);
  assert.equal(expectedEmail('melissa 20x'), null);
  assert.equal(identityMismatchFor('Dev-3@drillerdb.com', 'dev-3@DRILLERDB.com'), null);
  assert.deepEqual(identityMismatchFor('dev-3@drillerdb.com', 'dev-4@drillerdb.com'), { expected: 'dev-3@drillerdb.com', actual: 'dev-4@drillerdb.com' });
  assert.equal(identityMismatchFor('Craig team', 'dev-4@drillerdb.com'), null);
  assert.equal(identityMismatchFor('dev-3@drillerdb.com', null), null);
});

test('background loop flags a row holding another login, skips free-text labels, clears a fixed row', async () => {
  const fresh = Date.now() - 1000; // tier checked recently: only the identity check makes these rows due
  const credstore = memStore([
    { id: 'bad', label: 'dev-3@drillerdb.com', accessToken: 'T-dev4', refreshToken: 'R', expiresAt: later(), tierCheckedAt: fresh, tierRules: 2 },
    { id: 'ok', label: 'Dev-5@DrillerDB.com', accessToken: 'T-dev5', refreshToken: 'R', expiresAt: later(), tierCheckedAt: fresh, tierRules: 2 },
    { id: 'free', label: 'Craig team', accessToken: 'T-x', refreshToken: 'R', expiresAt: later(), tierCheckedAt: fresh, tierRules: 2 },
    { id: 'fixed', label: 'dev-6@drillerdb.com', accessToken: 'T-dev6', refreshToken: 'R', expiresAt: later(), identityMismatch: { expected: 'dev-6@drillerdb.com', actual: 'old@x.com', checkedAt: 1 } },
  ]);
  const emails = { 'T-dev4': 'dev-4@drillerdb.com', 'T-dev5': 'dev-5@drillerdb.com', 'T-x': 'someone@x.com', 'T-dev6': 'dev-6@drillerdb.com' };
  const looked = [];
  const usage = { fetchProfile: async (t) => { looked.push(t); return { email: emails[t], tier: 'Team 5x' }; } };
  const logs = [];
  const stop = startBackgroundRefresh({ credstore, oauth: { refresh: async () => { throw new Error('no refresh'); } }, usage, locks: new Map(), intervalMs: 9_999_999, refreshWithinMs: 60_000, log: (m) => logs.push(m) });
  await new Promise((r) => setTimeout(r, 40));
  stop();
  assert.deepEqual(looked.sort(), ['T-dev4', 'T-dev5', 'T-dev6']); // free-text row not re-checked early
  const bad = await credstore.getAccount('bad');
  assert.equal(bad.identityMismatch.expected, 'dev-3@drillerdb.com');
  assert.equal(bad.identityMismatch.actual, 'dev-4@drillerdb.com');
  assert.ok(bad.identityMismatch.checkedAt > 0);
  assert.equal(bad.accessToken, 'T-dev4'); // tokens untouched
  assert.equal((await credstore.getAccount('ok')).identityMismatch, undefined);
  assert.ok((await credstore.getAccount('ok')).identityCheckedAt > 0);
  assert.equal((await credstore.getAccount('free')).identityMismatch, undefined);
  assert.equal((await credstore.getAccount('fixed')).identityMismatch, undefined);
  assert.ok(logs.some((l) => l.includes('IDENTITY MISMATCH') && l.includes('dev-3@drillerdb.com') && l.includes('dev-4@drillerdb.com')), logs.join('\n'));
  assert.ok(logs.every((l) => !l.includes('T-dev')), 'no token in a log line');
});

test('/api/usage reports a mismatched row as an error with usage null and never fetches its usage', async () => {
  const credstore = memStore([
    { id: 'bad', label: 'dev-3@drillerdb.com', accessToken: 'T-dev4', refreshToken: 'R', expiresAt: later(), identityMismatch: { expected: 'dev-3@drillerdb.com', actual: 'dev-4@drillerdb.com', checkedAt: 5 } },
    { id: 'ok', label: 'dev-5@drillerdb.com', accessToken: 'T-dev5', refreshToken: 'R', expiresAt: later() },
  ]);
  const fetched = [];
  const usage = { fetchUsage: async (t) => { fetched.push(t); return goodUsage; } };
  const { base, close } = await boot({ credstore, usage, oauth: {} });
  try {
    const body = await (await fetch(base + '/api/usage')).json();
    const bad = body.accounts.find((a) => a.id === 'bad');
    assert.equal(bad.usage, null);
    assert.equal(bad.error, 'login belongs to dev-4@drillerdb.com');
    assert.deepEqual(bad.identityMismatch, { expected: 'dev-3@drillerdb.com', actual: 'dev-4@drillerdb.com', checkedAt: 5 });
    assert.equal(body.accounts.find((a) => a.id === 'ok').usage.weekly.pct, 73);
    assert.deepEqual(fetched, ['T-dev5']);
    assert.equal(JSON.stringify(body).includes('T-dev'), false); // no token in the payload
    assert.equal(reloginOffered(bad), 'needed'); // board offers Re-login on the row
  } finally { await close(); }
});

function loginOauth(state = 'S') {
  return {
    generatePkce: () => ({ verifier: 'V', challenge: 'C' }),
    generateState: () => state,
    buildAuthorizeUrl: () => 'https://claude.ai/oauth/authorize',
    parsePastedCode: (s) => ({ code: s.split('#')[0], state: s.split('#')[1] || null }),
    exchangeCode: async () => ({ accessToken: 'NEWAT', refreshToken: 'NEWRT', expiresAt: later() }),
  };
}

test('Re-login signed in as another account is refused and the row is left as it was', async () => {
  const row = { id: 'd3', label: 'dev-3@drillerdb.com', accessToken: 'OLD', refreshToken: 'OLDR', expiresAt: later() };
  const credstore = memStore([row]);
  const usage = { fetchProfile: async () => ({ email: 'dev-4@drillerdb.com', tier: 'Team 5x' }) };
  const { base, close } = await boot({ credstore, usage, oauth: loginOauth() });
  try {
    const s = await (await post(base, '/api/login/start', { label: 'dev-3@drillerdb.com', replaceId: 'd3' })).json();
    const r = await post(base, '/api/login/finish', { loginId: s.loginId, pastedCode: 'c#S' });
    assert.equal(r.status, 409);
    const out = await r.json();
    assert.equal(out.error, 'identity_mismatch');
    assert.match(out.message, /this row is dev-3@drillerdb\.com but you signed in as dev-4@drillerdb\.com/);
    assert.deepEqual(await credstore.getAccount('d3'), row); // unchanged
  } finally { await close(); }
});

test('Re-login as the right account (any case) saves and clears an old mismatch', async () => {
  const credstore = memStore([{ id: 'd3', label: 'dev-3@drillerdb.com', accessToken: 'OLD', refreshToken: 'OLDR', expiresAt: later(), identityMismatch: { expected: 'dev-3@drillerdb.com', actual: 'dev-4@drillerdb.com', checkedAt: 1 } }]);
  const usage = { fetchProfile: async () => ({ email: 'Dev-3@DrillerDB.com', tier: 'Team 5x' }) };
  const { base, close } = await boot({ credstore, usage, oauth: loginOauth() });
  try {
    const s = await (await post(base, '/api/login/start', { label: 'dev-3@drillerdb.com', replaceId: 'd3' })).json();
    const out = await (await post(base, '/api/login/finish', { loginId: s.loginId, pastedCode: 'c#S' })).json();
    assert.equal(out.ok, true);
    const a = await credstore.getAccount('d3');
    assert.equal(a.accessToken, 'NEWAT');
    assert.equal(a.identityMismatch, undefined);
    assert.ok(a.identityCheckedAt > 0);
  } finally { await close(); }
});

test('Re-login of a free-text row is not identity-checked', async () => {
  const credstore = memStore([{ id: 'ct', label: 'Craig team', accessToken: 'OLD', refreshToken: 'OLDR', expiresAt: later() }]);
  const usage = { fetchProfile: async () => ({ email: 'craig@x.com', tier: 'Team 5x' }) };
  const { base, close } = await boot({ credstore, usage, oauth: loginOauth() });
  try {
    const s = await (await post(base, '/api/login/start', { label: 'Craig team', replaceId: 'ct' })).json();
    const out = await (await post(base, '/api/login/finish', { loginId: s.loginId, pastedCode: 'c#S' })).json();
    assert.equal(out.ok, true);
    assert.equal((await credstore.getAccount('ct')).label, 'Craig team');
  } finally { await close(); }
});
