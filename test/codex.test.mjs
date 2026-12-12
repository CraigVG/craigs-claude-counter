import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { codexEntry, codexTier, createCodexSource, findCodexBin, findCodexHomes, readCodex } from '../src/codex.mjs';
import { tierWeight, computeFleet, DEFAULT_WEIGHTS } from '../src/fleet.mjs';

const live = {
  account: { type: 'chatgpt', email: 'craig@example.com', planType: 'pro' },
  rateLimits: {
    accountId: 'acct-1', planType: 'pro', ordinaryUsageAllowed: true,
    primary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: 1793082774 },
    secondary: null,
    credits: { hasCredits: true, unlimited: false, balance: '46491.5797560000' },
  },
};

test('codexEntry maps the weekly window, an optional 5h window and credits', () => {
  const e = codexEntry(live);
  assert.equal(e.id, 'codex:acct-1');
  assert.equal(e.provider, 'codex');
  assert.equal(e.label, 'Codex · craig@example.com');
  assert.equal(e.tier, 'Codex Pro');
  assert.equal(e.usage.weekly.pct, 7);
  assert.equal(e.usage.weekly.resetsAt, new Date(1793082774 * 1000).toISOString());
  assert.equal(e.usage.session, null);
  assert.equal(e.usage.credits.balance, 46491.579756);
  const both = codexEntry({ ...live, rateLimits: { ...live.rateLimits, primary: { usedPercent: 40, windowDurationMins: 300, resetsAt: 1793000000 }, secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1793082774 } } });
  assert.equal(both.usage.session.pct, 40);
  assert.equal(both.usage.weekly.pct, 12);
  assert.equal(codexTier('plus'), 'Codex Plus');
});

test('a Codex Pro week counts like Max 20x, never like Claude Pro, and the override wins', () => {
  assert.equal(tierWeight('Codex Pro').weight, 7);
  assert.equal(tierWeight('Codex Plus').weight, 1);
  assert.equal(tierWeight('Pro').weight, 1);
  assert.equal(tierWeight('Codex Pro', { ...DEFAULT_WEIGHTS, codex: 3.5 }).weight, 3.5);
  const claude = { id: 'c', label: 'c', tier: 'Pro', usage: { session: { pct: 0 }, weekly: { pct: 100, resetsAt: null } } };
  const f = computeFleet([claude, codexEntry(live)]);
  assert.equal(f.weightTotal, 8);
  assert.equal(f.usedPct, Math.round(((100 * 1 + 7 * 7) / 8) * 10) / 10);
});

test('createCodexSource caches, shares one run, serves stale on failure, and hides Codex when absent', async () => {
  let runs = 0, fail = false;
  const read = async () => { runs++; await new Promise((r) => setTimeout(r, 5)); if (fail) throw new Error('boom'); return live; };
  const src = createCodexSource({ read, ttlMs: 60_000, random: () => 0.5 });
  const [a, b] = await Promise.all([src.get(), src.get()]);
  assert.equal(runs, 1);
  assert.equal(a[0].usage.weekly.pct, 7);
  assert.deepEqual(a, b);
  await src.get();
  assert.equal(runs, 1, 'cached');
  const src2 = createCodexSource({ read: async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); } });
  assert.deepEqual(await src2.get(), []);
  assert.equal(src2.status()[0].unavailable, 'codex CLI not found');
  const src3 = createCodexSource({ read: async () => { if (fail) throw new Error('timed out'); return live; }, ttlMs: 0 });
  await src3.get();
  fail = true;
  const stale = await src3.get();
  assert.equal(stale[0].stale, true);
  assert.match(stale[0].message, /timed out/);
});

test('a failed read stays marked stale between retries, and clears on the next good read', async () => {
  let fail = false, t = 1_000_000;
  const realNow = Date.now; Date.now = () => t;
  try {
    const src = createCodexSource({ read: async () => { if (fail) throw new Error('boom'); return live; }, ttlMs: 1000, random: () => 0.5 });
    await src.get();
    fail = true; t += 5000;
    assert.equal((await src.get())[0].stale, true);
    t += 10_000; // inside the one-minute retry wait: still old data, still marked
    const again = await src.get();
    assert.equal(again[0].stale, true);
    assert.match(again[0].message, /cached 1m ago; boom/);
    fail = false; t += 61_000;
    assert.equal((await src.get())[0].stale, undefined);
  } finally { Date.now = realNow; }
});

test('findCodexBin falls back to the CLI bundled in ChatGPT.app, and names the Pro Max plan', () => {
  const bundled = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
  assert.equal(findCodexBin({}, (p) => p === bundled), bundled);
  assert.equal(findCodexBin({}, (p) => p === bundled || p === '/opt/homebrew/bin/codex'), '/opt/homebrew/bin/codex');
  assert.equal(findCodexBin({ CLAUDE_USAGE_CODEX_BIN: '/x/codex' }, () => false), '/x/codex');
  assert.equal(codexTier('promax'), 'Codex Pro Max');
  assert.equal(codexTier('prolite'), 'Codex Pro Lite');
  assert.deepEqual(tierWeight('Codex Pro Max'), { weight: 7, assumed: false });
});

test('readCodex speaks JSON-RPC to the app server and stops it', async () => {
  let killed = false;
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough();
    child.kill = () => { killed = true; };
    child.stdin.on('data', (d) => {
      for (const line of String(d).split('\n').filter(Boolean)) {
        const m = JSON.parse(line);
        const result = m.method === 'initialize' ? {} : m.method === 'account/read' ? { account: live.account } : { rateLimits: live.rateLimits };
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\n');
      }
    });
    return child;
  };
  const out = await readCodex({ bin: 'codex', spawnImpl, timeoutMs: 2000 });
  assert.equal(out.account.email, 'craig@example.com');
  assert.equal(out.rateLimits.primary.usedPercent, 7);
  assert.equal(killed, true);
});

test('findCodexHomes: ~/.codex plus each signed-in ~/.codex-*, or the configured list', () => {
  const home = '/Users/x';
  const fs = { home, readdir: () => ['.codex', '.codex-t3', '.codex-agent', '.codex-ddb', '.config'], exists: (p) => p === '/Users/x/.codex-t3/auth.json' || p === '/Users/x/.codex-ddb/auth.json' };
  assert.deepEqual(findCodexHomes({}, fs), ['/Users/x/.codex', '/Users/x/.codex-ddb', '/Users/x/.codex-t3']);
  assert.deepEqual(findCodexHomes({}, { ...fs, readdir: () => { throw new Error('EACCES'); } }), ['/Users/x/.codex']);
  assert.deepEqual(findCodexHomes({ CODEX_HOME: '/opt/c' }, fs), ['/opt/c']);
  assert.deepEqual(findCodexHomes({ CODEX_HOME: '/opt/c', CLAUDE_USAGE_CODEX_HOMES: '~/.codex, ~/.codex-ddb,,~/.codex' }, fs), ['/Users/x/.codex', '/Users/x/.codex-ddb']);
});

test('createCodexSource: one row per ChatGPT account across homes, fresh read wins, homes listed', async () => {
  const acct = (email, pct, extra = {}) => ({ account: { email, planType: 'promax' }, rateLimits: { primary: { usedPercent: pct, windowDurationMins: 10080, resetsAt: 1797000000 }, ...extra } });
  const failing = new Set();
  const calls = [];
  const by = { '/h/.codex': acct('a@x.com', 100), '/h/.codex-ddb': acct('b@x.com', 0), '/h/.codex-t3': acct('a@x.com', 100) };
  const read = async ({ codexHome }) => { calls.push(codexHome); if (failing.has(codexHome)) throw new Error('down'); return by[codexHome]; };
  let homes = ['/h/.codex', '/h/.codex-ddb', '/h/.codex-t3'];
  const src = createCodexSource({ homes: () => homes, read, ttlMs: 0 });
  const rows = await src.get();
  assert.deepEqual(rows.map((r) => [r.email, r.usage.weekly.pct, r.codexHomes.length]), [['a@x.com', 100, 2], ['b@x.com', 0, 1]]);
  assert.deepEqual(calls.sort(), ['/h/.codex', '/h/.codex-ddb', '/h/.codex-t3']);
  // The first home of an account fails after a good read: its stale copy loses to the fresh one.
  failing.add('/h/.codex');
  const again = await src.get();
  assert.equal(again.length, 2);
  assert.equal(again[0].stale, undefined);
  // A home that never read well adds no row; a new home is picked up on the next get.
  homes = [...homes, '/h/.codex-new'];
  failing.add('/h/.codex-new');
  assert.equal((await src.get()).length, 2);
  assert.equal(src.status().length, 4);
});
