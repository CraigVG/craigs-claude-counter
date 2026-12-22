// Tiny HTTP server: serves the dashboard page and a small JSON API.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadConfig, REFRESH_SKEW_MS } from './config.mjs';
import { createCredStore, newAccountId } from './credstore.mjs';
import * as oauthLib from './oauth.mjs';
import * as usageLib from './usage.mjs';
import { createCodexSource, findCodexHomes } from './codex.mjs';
import { createGeminiSource } from './gemini.mjs';
import { createHistory, startUsagePoller, parseTime, parseStep, summarize, toCsv, usageFromRecord, latestPerAccount, fleetHistory } from './history.mjs';
import { computeFleet, DEFAULT_WEIGHTS } from './fleet.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(__dirname, '..', 'web');

// Single-flight token refresh per account. Concurrent callers share one refresh
// promise so a rotating refresh token is never spent twice — Anthropic rotates
// refresh tokens and revokes the whole chain if one is reused (reuse detection),
// which is what silently killed all accounts before this guard existed.
export async function refreshAccount(account, { oauth, credstore, locks }) {
  if (locks && locks.has(account.id)) return locks.get(account.id);
  const p = (async () => {
    let tokens;
    try {
      tokens = await oauth.refresh({ refreshToken: account.refreshToken });
    } catch (e) {
      // 400/401 means the refresh token itself is dead -> the user must re-login.
      if (e.status === 400 || e.status === 401) e.needsRelogin = true;
      throw e;
    }
    const updated = {
      ...account,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken || account.refreshToken,
      expiresAt: tokens.expiresAt,
      refreshExpiresAt: tokens.refreshExpiresAt ?? account.refreshExpiresAt ?? null,
    };
    await credstore.putAccount(updated);
    return updated;
  })();
  if (locks) {
    locks.set(account.id, p);
    p.catch(() => {}).finally(() => { if (locks.get(account.id) === p) locks.delete(account.id); });
  }
  return p;
}

// When a login has to be signed in again. Logins have died 27.1-28.2 days after sign-in (measured 2026-09-08 to
// 2026-10-15), so without the endpoint's own refresh_token_expires_in the due date is sign-in + 27 days.
export const DEFAULT_LOGIN_LIFE_MS = 27 * 24 * 60 * 60_000;
export function loginInfo(account) {
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const loggedInAt = num(account && account.loggedInAt);
  const refreshExpiresAt = num(account && account.refreshExpiresAt);
  const reloginDueAt = refreshExpiresAt ?? (loggedInAt !== null ? loggedInAt + DEFAULT_LOGIN_LIFE_MS : null);
  const dueSource = refreshExpiresAt !== null ? 'endpoint' : loggedInAt !== null ? 'sign-in + 27 d' : null;
  return { loggedInAt, refreshExpiresAt, reloginDueAt, dueSource };
}

// Refresh an account's token if it is missing or close to expiry. Persists the
// new token via credstore.putAccount. Returns the (possibly updated) account.
export async function ensureFresh(account, { oauth, credstore, now = Date.now(), skewMs = REFRESH_SKEW_MS, locks } = {}) {
  const fresh = account.expiresAt && account.expiresAt - now > skewMs;
  if (fresh) return account;
  if (!account.refreshToken) {
    const err = new Error('no refresh token');
    err.needsRelogin = true;
    throw err;
  }
  return refreshAccount(account, { oauth, credstore, locks });
}

// Proactively keep tokens alive so accounts stay logged in even when the
// dashboard is never opened. Refreshes any token within `refreshWithinMs` of
// expiry, on a timer, through the single-flight lock. Returns a stop function.
// When `usage` is given, also re-reads each account's plan tier from the
// profile endpoint once per `tierEveryMs` (default daily), so a plan change or
// a label fix lands without a re-login. Token refresh is never skipped for it.
// Bump when prettyTier's mapping changes, so stored plan labels are re-read at
// the next tick instead of waiting out the daily check (2: Ultra / Max rename).
export const TIER_RULES = 2;

// Identity guard. A row whose label is an email address must hold that
// address's login. On 2026-12-03 the "dev-3@" row held dev-4@'s login (a
// Re-login while the browser was signed in as dev-4@), showed dev-4@'s
// numbers, and the Hive moved its fleet onto a seat that was really at 100%.
// Free-text labels ("Craig team") are not checked.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export function expectedEmail(label) {
  const s = typeof label === 'string' ? label.trim() : '';
  return EMAIL_RE.test(s) ? s.toLowerCase() : null;
}
// null when the login matches its label (or the label is not an email, or the
// profile gave no email); otherwise { expected, actual } in lower case.
export function identityMismatchFor(label, profileEmail) {
  const expected = expectedEmail(label);
  const actual = typeof profileEmail === 'string' && profileEmail.trim() ? profileEmail.trim().toLowerCase() : null;
  if (!expected || !actual || expected === actual) return null;
  return { expected, actual };
}

export function startBackgroundRefresh({ credstore, oauth, usage, locks, intervalMs = 30 * 60_000, refreshWithinMs = 60 * 60_000, tierEveryMs = 24 * 60 * 60_000, log = () => {} }) {
  const tick = async () => {
    let accounts = [];
    try { accounts = await credstore.listAccounts(); } catch { return; }
    const now = Date.now();
    for (let a of accounts) {
      if (!a.refreshToken) continue;
      if (!a.expiresAt || a.expiresAt - now <= refreshWithinMs) {
        try {
          a = await refreshAccount(a, { oauth, credstore, locks });
          const due = loginInfo(a).reloginDueAt;
          log(`kept ${a.label} logged in` + (due !== null ? `; login due in ${Math.round((due - Date.now()) / 3_600_000)} h` : ''));
        }
        catch (e) { log(`refresh failed for ${a.label}: ${e.needsRelogin ? 'needs re-login' : (e.message || e)}`); continue; }
      }
      // An email-labelled row never identity-checked (or whose last check was
      // lost to a racing token write) is checked now, not at the next daily tier check.
      const identityDue = expectedEmail(a.label) && !a.identityCheckedAt;
      if (!usage || !a.accessToken || (!identityDue && a.tierCheckedAt && a.tierRules === TIER_RULES && now - a.tierCheckedAt < tierEveryMs)) continue;
      try {
        const profile = await usage.fetchProfile(a.accessToken);
        const latest = await credstore.getAccount(a.id); // refreshed tokens may have landed meanwhile
        if (!latest) continue;
        if (profile.tier && profile.tier !== latest.tier) log(`${a.label} plan is now ${profile.tier} (was ${latest.tier || 'unknown'})`);
        const next = { ...latest, tier: profile.tier || latest.tier || null, tierCheckedAt: now, tierRules: TIER_RULES };
        if (expectedEmail(latest.label) && profile.email) {
          const mm = identityMismatchFor(latest.label, profile.email);
          next.identityCheckedAt = now;
          if (mm) {
            next.identityMismatch = { ...mm, checkedAt: now };
            log(`IDENTITY MISMATCH: row ${latest.label} (${latest.id}) holds the login of ${mm.actual}; its usage is withheld until a Re-login as ${mm.expected}`);
          } else {
            if (latest.identityMismatch) log(`${latest.label} login matches its label again`);
            delete next.identityMismatch;
          }
        }
        await credstore.putAccount(next);
      } catch (e) { log(`plan check failed for ${a.label}: ${e.message || e}`); }
    }
  };
  const timer = setInterval(() => { tick().catch(() => {}); }, intervalMs);
  if (timer.unref) timer.unref();
  tick().catch(() => {}); // run once at startup
  return () => clearInterval(timer);
}

// Run at most `limit` upstream calls at once; the rest wait their turn. The
// usage endpoint's rate limit covers every account from one machine (all 15
// got a 429 in the same instant when fired together), so a restart or a
// cold cache must not send one call per account in a single burst.
export function makeGate(limit = 3) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= limit || !queue.length) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve().then(fn).then(resolve, reject).finally(() => { active--; next(); });
  };
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); next(); });
}

const MAX_COOLDOWN_MS = 15 * 60_000;

// Build the aggregate payload for one account, isolating all failures.
// Uses an in-memory cache so the upstream endpoint is hit at most once per
// account per cacheTtl, and serves the last-known value (stale) on errors.
// Each fresh value lives a random 75-125% of cacheTtl, so accounts drift
// apart instead of all expiring (and refetching) in the same second.
// Concurrent callers for one account share a single upstream call (inflight),
// and `gate` caps upstream calls in flight across accounts.
async function accountUsage(account, deps) {
  const { inflight } = deps;
  if (!inflight) return accountUsageOnce(account, deps);
  const pending = inflight.get(account.id);
  if (pending) return pending;
  const p = accountUsageOnce(account, deps);
  inflight.set(account.id, p);
  try { return await p; } finally { inflight.delete(account.id); }
}

async function accountUsageOnce(account, deps) {
  const { oauth, credstore, usage, thresholds, cache, locks, cacheTtl = 180_000, cooldownMs = 120_000, now = Date.now(), gate = (fn) => fn(), random = Math.random } = deps;
  const jitter = () => 0.75 + 0.5 * random();
  const base = { id: account.id, label: account.label, tier: account.tier || null, login: loginInfo(account) };
  // A row holding another account's login must not report numbers: they are
  // the other account's, and the Hive selector would trust them.
  const mm = account.identityMismatch;
  if (mm && mm.actual) {
    return { ...base, error: `login belongs to ${mm.actual}`, message: `this row is ${mm.expected} but holds the login of ${mm.actual}; Re-login signed in as ${mm.expected}`, usage: null, identityMismatch: mm };
  }
  const cached = cache && cache.get(account.id);
  // Permanent auth failure: surface it (with dimmed last-known data) instead of
  // silently serving stale cache forever.
  const needsRelogin = () => ({ ...base, error: 'needs_relogin', message: 'sign in again', usage: (cached && cached.usage) || null, stale: !!(cached && cached.usage) });

  const serveStale = (extra) => cached && cached.usage
    ? { ...base, usage: cached.usage, stale: true, staleAgeMs: Date.now() - cached.fetchedAt, ...extra }
    : null;

  // Circuit breaker: if upstream recently 429'd this account, don't call it
  // again until the cooldown passes — serve last-known data instead.
  if (cached && cached.cooldownUntil && now < cached.cooldownUntil) {
    const secs = Math.ceil((cached.cooldownUntil - now) / 1000);
    return serveStale({ status: 429, message: `rate-limited; retrying in ~${secs}s` })
      || { ...base, error: 'rate_limited', message: `rate-limited; retrying in ~${secs}s` };
  }

  // Serve a fresh cache hit without touching upstream.
  if (cached && cached.usage && now < (cached.expiresAt ?? cached.fetchedAt + cacheTtl)) {
    return { ...base, usage: cached.usage, cachedAgeMs: now - cached.fetchedAt };
  }

  const storeOk = (u) => {
    const t = Date.now();
    if (cache) cache.set(account.id, { usage: u, fetchedAt: t, expiresAt: t + Math.round(cacheTtl * jitter()) });
    return u;
  };
  // Back off harder on repeated 429s (cooldown, 2x, 4x ... up to 15 min), with
  // jitter so accounts that failed together do not all retry together.
  const tripCooldown = () => {
    if (!cache) return;
    const prev = cache.get(account.id) || {};
    const strikes = (prev.strikes || 0) + 1;
    const wait = Math.min(MAX_COOLDOWN_MS, cooldownMs * 2 ** (strikes - 1)) * jitter();
    cache.set(account.id, { ...prev, strikes, cooldownUntil: Date.now() + Math.round(wait) });
  };
  const fetchUsage = (token) => gate(() => usage.fetchUsage(token, { thresholds }));

  try {
    let acct;
    try {
      acct = await ensureFresh(account, { oauth, credstore, locks });
    } catch (e) {
      if (e.needsRelogin) return needsRelogin();
      // Transient refresh failure (network / 5xx): keep last-known data.
      return serveStale({ message: `cached; refresh ${e.status || 'error'}` })
        || { ...base, error: 'fetch_failed', status: e.status || null, message: String(e.message || e) };
    }
    try {
      const u = storeOk(await fetchUsage(acct.accessToken));
      return { ...base, usage: u };
    } catch (e) {
      // One retry after a forced refresh on 401.
      if (e.status === 401 && acct.refreshToken) {
        try {
          const updated = await refreshAccount(acct, { oauth, credstore, locks });
          const u = storeOk(await fetchUsage(updated.accessToken));
          return { ...base, usage: u };
        } catch (e2) {
          if (e2.needsRelogin) return needsRelogin();
          return serveStale({ status: e2.status || 401, message: 'cached; re-auth failed' })
            || { ...base, error: 'fetch_failed', status: e2.status || null, message: String(e2.message || e2) };
        }
      }
      // 429 / 5xx / network: prefer last-known value over an error.
      if (e.status === 429) {
        tripCooldown();
        const ri = e.rateInfo || {};
        const c = cache && cache.get(account.id);
        console.log(`[usage] 429 for ${account.label || account.id} (strike ${c?.strikes ?? 1}, cooling ${c?.cooldownUntil ? Math.round((c.cooldownUntil - Date.now()) / 1000) : '?'}s; retry-after ${ri.retryAfterMs == null ? 'none' : Math.round(ri.retryAfterMs / 1000) + 's'})`);
      }
      return serveStale({ status: e.status || null, message: `cached; upstream ${e.status || 'error'}` })
        || { ...base, error: e.status === 429 ? 'rate_limited' : 'fetch_failed', status: e.status || null, message: String(e.message || e) };
    }
  } catch (e) {
    return serveStale({ message: 'cached; unexpected error' })
      || { ...base, error: 'unknown', message: String(e.message || e) };
  }
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve) => {
    let buf = '';
    req.on('data', (c) => {
      buf += c;
      if (buf.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(buf ? JSON.parse(buf) : {});
      } catch {
        resolve({});
      }
    });
  });
}

// deps: { config, credstore, oauth, usage, logins(Map), history }
export function createServer(deps = {}) {
  const config = deps.config || loadConfig();
  const credstore = deps.credstore || createCredStore(config.keychainService);
  const oauth = deps.oauth || oauthLib;
  const usage = deps.usage || usageLib;
  const logins = deps.logins || new Map(); // loginId -> {verifier, state, label}
  const usageCache = deps.usageCache || new Map(); // accountId -> {usage, fetchedAt}
  const refreshLocks = deps.refreshLocks || new Map(); // accountId -> in-flight refresh promise
  const inflight = deps.inflight || new Map(); // accountId -> in-flight usage fetch (shared by concurrent callers)
  const gate = deps.gate || makeGate(config.upstreamConcurrency ?? 3); // caps upstream usage calls in flight
  const random = deps.random || Math.random;
  const thresholds = { warnPct: config.warnPct, critPct: config.critPct };
  // Codex usage, one entry per ChatGPT account across the Codex homes
  // (separate from `accounts`; see src/codex.mjs). Tests pass none.
  const codex = deps.codex !== undefined ? deps.codex
    : (config.codexEnabled ? createCodexSource({ homes: () => findCodexHomes(), ttlMs: config.cacheTtlMs ?? 180_000, thresholds, log: (m) => console.log(m) }) : null);
  // Gemini usage through the Antigravity CLI (see src/gemini.mjs), same shape.
  const gemini = deps.gemini !== undefined ? deps.gemini
    : (config.geminiEnabled ? createGeminiSource({ ttlMs: config.cacheTtlMs ?? 180_000, thresholds, log: (m) => console.log(m) }) : null);
  const weights = { ...DEFAULT_WEIGHTS, ...(config.codexWeight ? { codex: config.codexWeight } : {}), ...(config.geminiWeight ? { gemini: config.geminiWeight } : {}) };
  // Usage history store (null when no dir is configured, e.g. in tests).
  const history = deps.history !== undefined ? deps.history
    : (config.historyDir ? createHistory({ dir: config.historyDir, retentionDays: config.historyRetentionDays, log: (m) => console.log(`[history] ${m}`) }) : null);

  // Warm the usage cache from the history log so a restart shows last-known
  // numbers (tagged "cached") instead of blanks while the startup burst of
  // upstream calls rides out the 429 cooldown. Seeds are stamped with their
  // sample time, so they never count as fresh; the first live fetch replaces them.
  const seedMaxAgeMs = deps.seedMaxAgeMs ?? 24 * 60 * 60_000;
  const seeded = (async () => {
    if (!history) return 0;
    try {
      const now = Date.now();
      const latest = latestPerAccount(await history.query({ since: now - seedMaxAgeMs, now, limit: 0 }));
      let n = 0;
      for (const [id, r] of latest) {
        if (usageCache.has(id)) continue;
        const usage = usageFromRecord(r, thresholds);
        if (!usage) continue;
        usageCache.set(id, { usage, fetchedAt: Date.parse(r.ts), seeded: true });
        n++;
      }
      if (n) console.log(`[history] seeded last-known usage for ${n} account(s) from the log`);
      return n;
    } catch (e) { console.log(`[history] seed skipped: ${e.message || e}`); return 0; }
  })();

  // The same aggregate GET /api/usage returns; also what the history poller logs.
  const collectUsage = async () => {
    await seeded;
    const accounts = await credstore.listAccounts();
    const results = await Promise.all(
      accounts.map((a) => accountUsage(a, { oauth, credstore, usage, thresholds, cache: usageCache, locks: refreshLocks, inflight, gate, random, cacheTtl: config.cacheTtlMs, cooldownMs: config.rateLimitCooldownMs })),
    );
    const codexEntries = codex ? await codex.get().catch(() => []) : [];
    const geminiEntries = gemini ? await gemini.get().catch(() => []) : [];
    // `fleet` folds the Claude accounts (not Codex or Gemini: the agents that
    // draw on the fleet cannot use those) into one capacity-weighted
    // picture (see src/fleet.mjs). `weights` lets the page use the same ones.
    return {
      generatedAt: new Date().toISOString(), thresholds, accounts: results, codex: codexEntries, gemini: geminiEntries,
      fleet: computeFleet(results, { ...thresholds, weights }), weights,
    };
  };

  // Shared query parsing for the history routes.
  const historyQuery = (url) => {
    const now = Date.now();
    const q = url.searchParams;
    const since = parseTime(q.get('since') || '24h', now);
    const until = parseTime(q.get('until'), now) ?? now;
    if (since == null) return { error: 'bad since (use 24h, 7d, or an ISO time)' };
    return { account: q.get('account') || null, since, until, step: parseStep(q.get('step')), limit: q.has('limit') ? Number(q.get('limit')) : 5000, now };
  };

  const handler = async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    try {
      if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
        const html = await readFile(join(WEB_DIR, 'index.html'), 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(html);
      }

      // The fleet aggregation and board ordering modules, shared with the
      // browser so the page recomputes countdowns, demo data and column sorts
      // with the exact server logic.
      if (req.method === 'GET' && (path === '/fleet.mjs' || path === '/board.mjs' || path === '/usage-chart.mjs')) {
        const js = await readFile(join(__dirname, path.slice(1)), 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(js);
      }

      if (req.method === 'GET' && path === '/api/usage') {
        return sendJson(res, 200, await collectUsage());
      }

      // Usage history (written by the background poller). Filters: account
      // (id or label substring), since/until (24h, 7d, ISO), step (downsample:
      // one sample per account per bucket, e.g. 1h), limit (most recent N).
      // format=json (default) | jsonl | csv.
      if (req.method === 'GET' && path === '/api/history') {
        if (!history) return sendJson(res, 404, { error: 'history disabled' });
        const q = historyQuery(url);
        if (q.error) return sendJson(res, 400, { error: q.error });
        const records = await history.query(q);
        const format = url.searchParams.get('format') || 'json';
        if (format === 'jsonl') {
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' });
          return res.end(records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : ''));
        }
        if (format === 'csv') {
          res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store' });
          return res.end(toCsv(records));
        }
        return sendJson(res, 200, {
          since: new Date(q.since).toISOString(), until: new Date(q.until).toISOString(),
          step: url.searchParams.get('step') || null, count: records.length, dir: history.dir, records,
        });
      }

      // The fleet bar's numbers at every logged poll (see fleetHistory), for
      // the fleet-capacity chart. `step` thins the points; the summary covers
      // every poll in the window.
      if (req.method === 'GET' && path === '/api/history/fleet') {
        if (!history) return sendJson(res, 404, { error: 'history disabled' });
        const q = historyQuery(url);
        if (q.error) return sendJson(res, 400, { error: q.error });
        const records = await history.query({ since: q.since, until: q.until, limit: 0 });
        const intervalMs = config.historyIntervalMs || 300_000;
        const out = fleetHistory(records, { ...thresholds, intervalMs, stepMs: q.step, since: q.since, weights });
        return sendJson(res, 200, {
          since: new Date(q.since).toISOString(), until: new Date(q.until).toISOString(),
          step: url.searchParams.get('step') || null, intervalMs, thresholds, ...out,
        });
      }

      // Per-account statistics over the same window: samples, min/max/avg/latest
      // for session + weekly, per-model, overage delta, time spent at limit.
      if (req.method === 'GET' && path === '/api/history/summary') {
        if (!history) return sendJson(res, 404, { error: 'history disabled' });
        const q = historyQuery(url);
        if (q.error) return sendJson(res, 400, { error: q.error });
        const records = await history.query({ ...q, limit: 0 });
        return sendJson(res, 200, {
          since: new Date(q.since).toISOString(), until: new Date(q.until).toISOString(),
          samples: records.length, intervalMs: config.historyIntervalMs ?? null, thresholds,
          accounts: summarize(records, thresholds),
        });
      }

      if (req.method === 'GET' && path === '/api/accounts') {
        const accounts = await credstore.listAccounts();
        return sendJson(res, 200, accounts.map((a) => ({ id: a.id, label: a.label, tier: a.tier || null, expiresAt: a.expiresAt || null, login: loginInfo(a) })));
      }

      if (req.method === 'POST' && path === '/api/login/start') {
        const { label, replaceId } = await readBody(req);
        const { verifier, challenge } = oauth.generatePkce();
        const state = oauth.generateState();
        const loginId = newAccountId();
        logins.set(loginId, { verifier, state, label: label || 'Account', replaceId: replaceId || null });
        const authorizeUrl = oauth.buildAuthorizeUrl({ challenge, state, oauth: config.oauth });
        return sendJson(res, 200, { loginId, authorizeUrl });
      }

      if (req.method === 'POST' && path === '/api/login/finish') {
        const { loginId, pastedCode } = await readBody(req);
        const pending = logins.get(loginId);
        if (!pending) return sendJson(res, 400, { error: 'unknown loginId' });
        const { code, state } = oauth.parsePastedCode(pastedCode);
        if (!code) return sendJson(res, 400, { error: 'no code found in pasted value' });
        if (state && pending.state && state !== pending.state) {
          return sendJson(res, 400, { error: 'state mismatch' });
        }
        let tokens;
        try {
          tokens = await oauth.exchangeCode({ code, state: state || pending.state, verifier: pending.verifier, oauth: config.oauth });
        } catch (e) {
          return sendJson(res, 400, { error: 'exchange_failed', message: String(e.message || e) });
        }
        logins.delete(loginId);
        // Re-login replaces the existing account in place (no duplicate).
        const id = pending.replaceId || newAccountId();
        // Auto-label from the account profile (email + plan); best-effort.
        let label = pending.label && pending.label !== 'Account' ? pending.label : null;
        let tier = null;
        let identityCheckedAt;
        try {
          const profile = await usage.fetchProfile(tokens.accessToken);
          // Refuse to store another account's login under an email label.
          const mm = identityMismatchFor(label, profile.email);
          if (mm) {
            console.log(`[login] refused: row ${label} (${id}) signed in as ${mm.actual}`);
            return sendJson(res, 409, { error: 'identity_mismatch', expected: mm.expected, actual: mm.actual,
              message: `this row is ${mm.expected} but you signed in as ${mm.actual}. Sign out of claude.ai, sign in as ${mm.expected}, and Re-login again.` });
          }
          label = label || profile.email || 'Account';
          tier = profile.tier;
          if (expectedEmail(label) && profile.email) identityCheckedAt = Date.now();
        } catch {
          // Profile unreachable: save, and the background loop checks identity at its next tick.
          label = label || 'Account';
        }
        await credstore.putAccount({
          id,
          label,
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          expiresAt: tokens.expiresAt,
          refreshExpiresAt: tokens.refreshExpiresAt ?? null,
          loggedInAt: Date.now(),
          tier,
          ...(identityCheckedAt ? { identityCheckedAt } : {}),
        });
        // Clear any stale cache / cooldown / in-flight lock for this account.
        usageCache.delete(id);
        refreshLocks.delete(id);
        return sendJson(res, 200, { ok: true, id, label });
      }

      if (req.method === 'DELETE' && path.startsWith('/api/accounts/')) {
        const id = decodeURIComponent(path.split('/').pop());
        await credstore.deleteAccount(id);
        return sendJson(res, 200, { ok: true });
      }

      sendJson(res, 404, { error: 'not found' });
    } catch (e) {
      sendJson(res, 500, { error: 'server_error', message: String(e.message || e) });
    }
  };

  const server = http.createServer(handler);
  return { server, handler, config, credstore, logins, refreshLocks, history, collectUsage, seeded };
}

// Entry point when run directly.
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const { server, handler, config, credstore, refreshLocks, history, collectUsage } = createServer();
  server.listen(config.port, config.bindHost, () => {
    console.log(`Craig's Claude Counter listening on http://${config.bindHost}:${config.port}`);
  });
  // Also serve on loopback so localhost + the CLI work, without exposing the LAN.
  if (config.bindHost !== '127.0.0.1') {
    const local = http.createServer(handler);
    local.on('error', (e) => { console.error(`loopback listen failed: ${e.message || e}`); process.exit(1); });
    local.listen(config.port, '127.0.0.1', () => {
      console.log(`Also on http://127.0.0.1:${config.port} (local)`);
    });
    // A bad tailnet address must not take the whole engine down: keep serving
    // on loopback (the CLI, widget and local browser still work) and say why.
    server.on('error', (e) => {
      console.error(`tailnet listen on ${config.bindHost} failed (${e.code || e.message}); serving on 127.0.0.1 only`);
    });
  } else {
    server.on('error', (e) => { console.error(`listen failed: ${e.message || e}`); process.exit(1); });
  }
  // Keep accounts logged in even when nobody is viewing the dashboard.
  startBackgroundRefresh({
    credstore,
    oauth: oauthLib,
    usage: usageLib,
    locks: refreshLocks,
    intervalMs: config.bgRefreshIntervalMs,
    refreshWithinMs: config.bgRefreshWithinMs,
    log: (m) => console.log(`[keepalive] ${m}`),
  });
  // Log every account's limits on an interval so there is a record over time
  // even when no dashboard is open (see src/history.mjs, GET /api/history).
  if (history && config.historyIntervalMs > 0) {
    startUsagePoller({
      collect: collectUsage,
      history,
      intervalMs: config.historyIntervalMs,
      log: (m) => console.log(`[history] ${m}`),
    });
    console.log(`[history] logging every ${Math.round(config.historyIntervalMs / 1000)}s to ${history.dir} (keep ${config.historyRetentionDays}d)`);
  }
}
