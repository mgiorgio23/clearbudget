/**
 * ClearBudget — Chase (Plaid) & Encrypted Cloud Sync Backend (Cloudflare Worker)
 *
 * Single-file ES module — paste directly into Cloudflare Workers Dashboard!
 *
 * Required KV Namespace Binding:
 *   PLAID_KV   -> your Cloudflare KV namespace (stores Plaid token/cursor & encrypted budget sync)
 *
 * Required Encrypted Secrets (Settings -> Variables and Secrets):
 *   APP_PASSCODE     -> a strong random passcode you pick (only you know it)
 *
 * Optional Encrypted Secrets (only required for Chase / Plaid Sync):
 *   PLAID_CLIENT_ID  -> from Plaid Dashboard (Developers -> Keys)
 *   PLAID_SECRET     -> from Plaid Dashboard (Production secret for Trial plan)
 *
 * Optional Plaintext Variables:
 *   ALLOWED_ORIGIN   -> defaults to "https://mgiorgio23.github.io" (comma-separated for multiple)
 *   PLAID_ENV        -> "production" (default) or "sandbox"
 *   INCLUDE_PENDING  -> "true" to let daily cron queue pending charges (default "false")
 *   ENABLE_REFRESH   -> "true" (default, free on Plaid Trial) calls /transactions/refresh
 *                       to ask Chase for fresh updates; set "false" if ever moving to a paid plan
 *
 * Optional Cron Trigger (Settings -> Trigger Events -> Cron Triggers):
 *   0 14 * * *       -> runs daily at 6:00 AM PST (14:00 UTC)
 *   0,30 * * * *     -> runs every 30 min (safe on Cloudflare free tier & Plaid Trial)
 */

const DEFAULT_ORIGIN = 'https://mgiorgio23.github.io';
const KV_ITEM_KEY = 'active_item_v1';
const KV_QUEUE_KEY = 'pending_queue_v1';
const KV_SYNC_KEY = 'budget_sync_v1';
const MAX_QUEUE_ITEMS = 1000;
const MAX_SYNC_BYTES = 5 * 1024 * 1024;
const REFRESH_COOLDOWN_MS = 5 * 60 * 1000;

function plaidBaseUrl(env) {
  const mode = String(env.PLAID_ENV || 'production').toLowerCase();
  if (mode === 'sandbox') return 'https://sandbox.plaid.com';
  return 'https://production.plaid.com';
}

function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGIN || DEFAULT_ORIGIN)
    .split(',')
    .map(o => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

function corsHeaders(request, env) {
  const allowed = allowedOrigins(env);
  const reqOrigin = (request.headers.get('Origin') || '').replace(/\/+$/, '');
  const allowOrigin = allowed.includes(reqOrigin) ? reqOrigin : (allowed[0] || DEFAULT_ORIGIN);
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function jsonResponse(body, status, request, env) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...corsHeaders(request, env),
    },
  });
}

function timingSafeEqualStr(a, b) {
  const enc = new TextEncoder();
  const ab = enc.encode(String(a || ''));
  const bb = enc.encode(String(b || ''));
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] || 0) ^ (bb[i] || 0);
  }
  return diff === 0;
}

function isAuthorized(request, env) {
  const expected = env.APP_PASSCODE;
  if (!expected || typeof expected !== 'string' || expected.length < 6) {
    return false;
  }
  const auth = request.headers.get('Authorization') || '';
  const match = auth.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  return timingSafeEqualStr(match[1].trim(), expected);
}

async function plaidPost(env, path, payload) {
  const url = `${plaidBaseUrl(env)}${path}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: env.PLAID_CLIENT_ID,
      secret: env.PLAID_SECRET,
      ...payload,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error_message || data.display_message || `Plaid HTTP ${res.status}`);
    err.status = res.status;
    err.plaidCode = data.error_code || null;
    throw err;
  }
  return data;
}

function isTransferOrPayment(tx) {
  const primary = String(tx.personal_finance_category?.primary || '').toUpperCase();
  if (primary === 'TRANSFER_IN' || primary === 'TRANSFER_OUT' || primary === 'LOAN_PAYMENTS') {
    return true;
  }
  const name = `${tx.name || ''} ${tx.merchant_name || ''}`.toUpperCase();
  if (/\b(PAYMENT THANK YOU|AUTOMATIC PAYMENT|ONLINE PAYMENT|MOBILE PAYMENT|TRANSFER (TO|FROM)|CHASE CREDIT CRD|AUTOPAY)\b/.test(name)) {
    return true;
  }
  return false;
}

function mapPlaidCategory(tx, isIncome) {
  if (isIncome) return 'income';
  const primary = String(tx.personal_finance_category?.primary || '').toUpperCase();
  const detailed = String(tx.personal_finance_category?.detailed || '').toUpperCase();
  const legacy = (Array.isArray(tx.category) ? tx.category.join(' ') : '').toLowerCase();

  if (primary === 'FOOD_AND_DRINK') return 'food';
  if (primary === 'RENT_AND_UTILITIES') {
    if (/RENT|MORTGAGE/.test(detailed) || /rent|mortgage/.test(legacy)) return 'housing';
    return 'bills';
  }
  if (primary === 'HOME_IMPROVEMENT') return 'housing';
  if (primary === 'TRANSPORTATION' || primary === 'TRAVEL') return 'transport';
  if (primary === 'ENTERTAINMENT' || primary === 'GENERAL_MERCHANDISE' || primary === 'PERSONAL_CARE') return 'fun';
  if (primary === 'MEDICAL') return 'bills';
  if (primary === 'GENERAL_SERVICES') return 'bills';
  if (primary === 'LOAN_PAYMENTS') return 'bills';
  if (primary === 'INCOME') return 'income';
  if (/grocer|food|coffee|restaurant|dining/.test(legacy)) return 'food';
  if (/rent|mortgage/.test(legacy)) return 'housing';
  if (/gas|uber|lyft|transit|travel|air|parking/.test(legacy)) return 'transport';
  return 'other';
}

function normalizeTransaction(tx) {
  // Plaid convention: positive = outflow (expense), negative = inflow (income/refund)
  const rawAmt = Number(tx.amount) || 0;
  const isIncome = rawAmt < 0;
  const date = String(tx.authorized_date || tx.date || '').slice(0, 10);
  const month = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date.slice(0, 7) : null;
  const name = String(tx.merchant_name || tx.name || 'Transaction').trim();
  const isTransfer = isTransferOrPayment(tx);
  const category = mapPlaidCategory(tx, isIncome);
  return {
    transaction_id: tx.transaction_id,
    date,
    month,
    name,
    original_name: tx.name || name,
    amount: Math.round(Math.abs(rawAmt) * 100) / 100,
    type: isIncome ? 'income' : 'expense',
    category,
    pending: !!tx.pending,
    is_transfer: isTransfer,
    account_id: tx.account_id || null,
  };
}

function frequencyMonthlyFactor(freq) {
  const f = String(freq || 'MONTHLY').toUpperCase();
  if (f === 'WEEKLY') return 52 / 12;
  if (f === 'BIWEEKLY') return 26 / 12;
  if (f === 'SEMI_MONTHLY') return 2;
  if (f === 'ANNUALLY') return 1 / 12;
  return 1;
}

function normalizeRecurringStream(stream, type) {
  const isIncome = type === 'income';
  const lastAmt = Math.abs(Number(stream.last_amount?.amount) || 0);
  const avgAmt = Math.abs(Number(stream.average_amount?.amount) || lastAmt);
  const freq = String(stream.frequency || 'MONTHLY').toUpperCase();
  const monthlyEq = Math.round(lastAmt * frequencyMonthlyFactor(freq) * 100) / 100;
  const pctChange = avgAmt > 0 ? Math.round(((lastAmt - avgAmt) / avgAmt) * 100) : 0;
  const name = String(stream.merchant_name || stream.description || 'Recurring Item').trim();
  const category = mapPlaidCategory({
    personal_finance_category: stream.personal_finance_category,
    category: stream.category,
  }, isIncome);
  return {
    stream_id: stream.stream_id,
    name,
    description: stream.description || name,
    type,
    category,
    frequency: freq,
    last_amount: Math.round(lastAmt * 100) / 100,
    average_amount: Math.round(avgAmt * 100) / 100,
    monthly_equivalent: monthlyEq,
    price_change_pct: pctChange,
    is_active: stream.is_active !== false,
    status: stream.status || 'MATURE',
    last_date: stream.last_date || null,
    next_date: stream.predicted_next_date || null,
  };
}

function validateRedirectUri(raw, env) {
  if (!raw || typeof raw !== 'string') return undefined;
  try {
    const allowed = new Set(allowedOrigins(env));
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:' && allowed.has(parsed.origin)) {
      return `${parsed.origin}${parsed.pathname}`;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function readBudgetSync(env) {
  const stored = await env.PLAID_KV.get(KV_SYNC_KEY, 'json');
  if (stored && typeof stored === 'object' && stored.envelope && typeof stored.envelope === 'object') {
    return {
      revision: Number(stored.revision) || 1,
      updated_at: typeof stored.updated_at === 'string' ? stored.updated_at : null,
      device_id: typeof stored.device_id === 'string' ? stored.device_id : null,
      envelope: stored.envelope,
    };
  }
  return null;
}

function validateEncryptedEnvelope(envObj) {
  if (!envObj || typeof envObj !== 'object') return false;
  if (envObj.v !== 1) return false;
  if (envObj.alg !== 'AES-GCM') return false;
  if (envObj.kdf !== 'PBKDF2-SHA256') return false;
  const iter = Number(envObj.iter);
  if (!Number.isFinite(iter) || iter < 100000 || iter > 2000000) return false;
  if (typeof envObj.salt !== 'string' || envObj.salt.length < 16 || envObj.salt.length > 128) return false;
  if (typeof envObj.iv !== 'string' || envObj.iv.length < 12 || envObj.iv.length > 64) return false;
  if (typeof envObj.ct !== 'string' || envObj.ct.length < 16) return false;
  return true;
}

async function readQueue(env) {
  const q = await env.PLAID_KV.get(KV_QUEUE_KEY, 'json');
  if (q && typeof q === 'object' && Array.isArray(q.transactions)) {
    return {
      transactions: q.transactions,
      accounts: Array.isArray(q.accounts) ? q.accounts : [],
      last_cron_sync: q.last_cron_sync || null,
      last_cron_error: q.last_cron_error || null,
    };
  }
  return { transactions: [], accounts: [], last_cron_sync: null, last_cron_error: null };
}

function mergeIntoQueue(existingQueue, incomingTx, removedIds, accounts) {
  const removedSet = new Set(removedIds || []);
  const byId = new Map();
  for (const tx of existingQueue.transactions || []) {
    if (tx?.transaction_id && !removedSet.has(tx.transaction_id)) {
      byId.set(tx.transaction_id, tx);
    }
  }
  for (const tx of incomingTx || []) {
    if (tx?.transaction_id && !removedSet.has(tx.transaction_id)) {
      byId.set(tx.transaction_id, tx);
    }
  }
  let merged = [...byId.values()];
  if (merged.length > MAX_QUEUE_ITEMS) {
    merged = merged.slice(-MAX_QUEUE_ITEMS);
  }
  return {
    transactions: merged,
    accounts: Array.isArray(accounts) && accounts.length > 0 ? accounts : (existingQueue.accounts || []),
    last_cron_sync: new Date().toISOString(),
    last_cron_error: null,
  };
}

function isRefreshEnabled(env) {
  return String(env.ENABLE_REFRESH ?? 'true').toLowerCase() !== 'false';
}

async function triggerPlaidRefresh(env, stored) {
  if (!isRefreshEnabled(env)) {
    return { refreshed: false, skipped: 'disabled', refresh_error: null };
  }
  const lastMs = stored.last_refresh_at ? Date.parse(stored.last_refresh_at) : 0;
  if (lastMs && Date.now() - lastMs < REFRESH_COOLDOWN_MS) {
    return { refreshed: false, skipped: 'cooldown', refresh_error: null };
  }
  try {
    await plaidPost(env, '/transactions/refresh', {
      access_token: stored.access_token,
    });
    stored.last_refresh_at = new Date().toISOString();
    return { refreshed: true, skipped: null, refresh_error: null };
  } catch (err) {
    return {
      refreshed: false,
      skipped: null,
      refresh_error: err.plaidCode || err.message || 'Refresh failed',
    };
  }
}

async function runPlaidSync(env, stored, { fullResync = false, includePending = false, triggerRefresh = false } = {}) {
  let cursor = fullResync ? null : (stored.cursor || null);
  let added = [];
  let modified = [];
  let removedIds = [];
  let accounts = [];
  let hasMore = true;
  let attempts = 0;

  while (hasMore && attempts < 10) {
    attempts++;
    try {
      const reqPayload = {
        access_token: stored.access_token,
        count: 250,
      };
      if (cursor) reqPayload.cursor = cursor;
      const page = await plaidPost(env, '/transactions/sync', reqPayload);
      if (Array.isArray(page.accounts) && page.accounts.length > 0) {
        accounts = page.accounts.map(a => ({
          account_id: a.account_id,
          name: a.name,
          mask: a.mask || null,
          type: a.type,
          subtype: a.subtype,
        }));
      }
      added.push(...(page.added || []));
      modified.push(...(page.modified || []));
      removedIds.push(...(page.removed || []).map(r => r.transaction_id));
      cursor = page.next_cursor;
      hasMore = !!page.has_more;
    } catch (err) {
      if (err.plaidCode === 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' && attempts < 3) {
        added = [];
        modified = [];
        removedIds = [];
        cursor = fullResync ? null : (stored.cursor || null);
        continue;
      }
      throw err;
    }
  }

  let refreshInfo = { refreshed: false, skipped: null, refresh_error: null };
  if (triggerRefresh) {
    refreshInfo = await triggerPlaidRefresh(env, stored);
  }

  stored.cursor = cursor;
  stored.last_sync = new Date().toISOString();
  await env.PLAID_KV.put(KV_ITEM_KEY, JSON.stringify(stored));

  const normalized = [...added, ...modified]
    .filter(tx => includePending || !tx.pending)
    .map(normalizeTransaction)
    .filter(tx => tx.month);

  return {
    accounts,
    transactions: normalized,
    removed_ids: removedIds,
    last_sync: stored.last_sync,
    refreshed: refreshInfo.refreshed,
    refresh_error: refreshInfo.refresh_error,
  };
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (!env.APP_PASSCODE || !env.PLAID_KV) {
      return jsonResponse(
        { error: 'Worker missing configuration. Check APP_PASSCODE secret and PLAID_KV binding.' },
        500, request, env
      );
    }

    if (!isAuthorized(request, env)) {
      return jsonResponse({ error: 'Unauthorized — check your App Passcode in ClearBudget Settings.' }, 401, request, env);
    }

    try {
      // GET /health — check connection, Plaid status & encrypted Cloud Sync metadata
      if (path === '/health' && request.method === 'GET') {
        const [stored, queue, syncRec] = await Promise.all([
          env.PLAID_KV.get(KV_ITEM_KEY, 'json'),
          readQueue(env),
          readBudgetSync(env),
        ]);
        return jsonResponse({
          ok: true,
          env: String(env.PLAID_ENV || 'production').toLowerCase(),
          plaid_configured: Boolean(env.PLAID_CLIENT_ID && env.PLAID_SECRET),
          linked: !!(stored && stored.access_token),
          institution: stored?.institution_name || null,
          last_sync: stored?.last_sync || null,
          queued_count: queue.transactions.length,
          last_cron_sync: queue.last_cron_sync,
          last_cron_error: queue.last_cron_error,
          cloud_sync: {
            has_data: Boolean(syncRec),
            revision: syncRec ? syncRec.revision : 0,
            updated_at: syncRec ? syncRec.updated_at : null,
            device_id: syncRec ? syncRec.device_id : null,
            encrypted: true,
          },
        }, 200, request, env);
      }

      // GET /budget/state — returns the client-encrypted budget envelope (Worker never sees plaintext)
      if (path === '/budget/state' && request.method === 'GET') {
        const syncRec = await readBudgetSync(env);
        if (!syncRec) {
          return jsonResponse({
            ok: true,
            exists: false,
            revision: 0,
            updated_at: null,
            device_id: null,
            envelope: null,
          }, 200, request, env);
        }
        return jsonResponse({
          ok: true,
          exists: true,
          revision: syncRec.revision,
          updated_at: syncRec.updated_at,
          device_id: syncRec.device_id,
          envelope: syncRec.envelope,
        }, 200, request, env);
      }

      // POST /budget/state — stores an encrypted budget envelope with optimistic revision conflict checking
      if (path === '/budget/state' && request.method === 'POST') {
        const rawText = await request.text();
        if (rawText.length > MAX_SYNC_BYTES) {
          return jsonResponse({ error: 'Encrypted budget payload is too large.' }, 413, request, env);
        }
        let body = null;
        try { body = JSON.parse(rawText); } catch { body = null; }
        if (!body || !validateEncryptedEnvelope(body.envelope)) {
          return jsonResponse({ error: 'Invalid encrypted sync envelope.' }, 400, request, env);
        }
        const existing = await readBudgetSync(env);
        const baseRev = Number(body.base_revision) || 0;
        const force = Boolean(body.force);
        if (existing && !force && baseRev !== existing.revision) {
          return jsonResponse({
            error: 'Budget was updated on another device.',
            conflict: true,
            revision: existing.revision,
            updated_at: existing.updated_at,
            device_id: existing.device_id,
            envelope: existing.envelope,
          }, 409, request, env);
        }
        const nextRev = existing ? existing.revision + 1 : 1;
        const updatedAt = new Date().toISOString();
        const deviceId = typeof body.device_id === 'string' ? body.device_id.slice(0, 64) : null;
        await env.PLAID_KV.put(KV_SYNC_KEY, JSON.stringify({
          revision: nextRev,
          updated_at: updatedAt,
          device_id: deviceId,
          envelope: body.envelope,
        }));
        return jsonResponse({
          ok: true,
          revision: nextRev,
          updated_at: updatedAt,
          device_id: deviceId,
        }, 200, request, env);
      }

      // Plaid-specific routes below require PLAID_CLIENT_ID and PLAID_SECRET
      if (!env.PLAID_CLIENT_ID || !env.PLAID_SECRET) {
        return jsonResponse(
          { error: 'Chase Sync is not configured on this Worker. Add PLAID_CLIENT_ID and PLAID_SECRET secrets in Cloudflare.' },
          500, request, env
        );
      }

      // POST /link-token — creates a Plaid Link token (supports update mode to avoid burning Trial slots)
      if (path === '/link-token' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const stored = await env.PLAID_KV.get(KV_ITEM_KEY, 'json');
        const redirectUri = validateRedirectUri(body.redirect_uri, env);

        const payload = {
          user: { client_user_id: 'clearbudget-owner' },
          client_name: 'ClearBudget',
          country_codes: ['US'],
          language: 'en',
        };
        if (redirectUri) payload.redirect_uri = redirectUri;

        if (body.update && stored?.access_token) {
          payload.access_token = stored.access_token;
        } else {
          payload.products = ['transactions'];
          payload.transactions = { days_requested: 730 };
        }

        const data = await plaidPost(env, '/link/token/create', payload);
        return jsonResponse({ link_token: data.link_token, expiration: data.expiration }, 200, request, env);
      }

      // POST /exchange — exchanges public_token once and saves access_token safely in KV
      if (path === '/exchange' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        if (!body.public_token) {
          return jsonResponse({ error: 'Missing public_token' }, 400, request, env);
        }
        const existing = await env.PLAID_KV.get(KV_ITEM_KEY, 'json');
        if (existing?.access_token && !body.force_replace) {
          return jsonResponse(
            {
              error: 'An account is already linked. Use Re-verify (Update mode) to avoid using an extra Plaid Trial Item slot.',
              already_linked: true,
            },
            409, request, env
          );
        }
        const exchanged = await plaidPost(env, '/item/public_token/exchange', {
          public_token: body.public_token,
        });
        await env.PLAID_KV.put(KV_ITEM_KEY, JSON.stringify({
          access_token: exchanged.access_token,
          item_id: exchanged.item_id,
          institution_name: body.institution_name || 'Connected Bank',
          cursor: null,
          linked_at: new Date().toISOString(),
          last_sync: null,
        }));
        return jsonResponse({
          ok: true,
          institution: body.institution_name || 'Connected Bank',
        }, 200, request, env);
      }

      // POST /sync — pulls new transactions via /transactions/sync (paginated)
      if (path === '/sync' && request.method === 'POST') {
        const stored = await env.PLAID_KV.get(KV_ITEM_KEY, 'json');
        if (!stored?.access_token) {
          return jsonResponse({ error: 'No bank account linked yet. Tap Connect Chase first.' }, 400, request, env);
        }

        const body = await request.json().catch(() => ({}));
        const result = await runPlaidSync(env, stored, {
          fullResync: !!body.full_resync,
          includePending: !!body.include_pending,
          triggerRefresh: body.refresh !== false,
        });
        const queue = await readQueue(env);

        return jsonResponse({
          ok: true,
          institution: stored.institution_name || 'Connected Bank',
          accounts: result.accounts,
          transactions: result.transactions,
          removed_ids: result.removed_ids,
          last_sync: result.last_sync,
          queued_count: queue.transactions.length,
          refreshed: result.refreshed,
          refresh_error: result.refresh_error,
        }, 200, request, env);
      }

      // POST /refresh — asks Plaid to check Chase for fresh updates right now (free on Trial, 5m cooldown)
      if (path === '/refresh' && request.method === 'POST') {
        const stored = await env.PLAID_KV.get(KV_ITEM_KEY, 'json');
        if (!stored?.access_token) {
          return jsonResponse({ error: 'No bank account linked yet. Tap Connect Chase first.' }, 400, request, env);
        }
        const info = await triggerPlaidRefresh(env, stored);
        if (info.refreshed) {
          await env.PLAID_KV.put(KV_ITEM_KEY, JSON.stringify(stored));
        }
        return jsonResponse({ ok: true, ...info, last_refresh_at: stored.last_refresh_at || null }, 200, request, env);
      }

      // POST /recurring — detects recurring bills & subscriptions (included free on Plaid Trial)
      if (path === '/recurring' && request.method === 'POST') {
        const stored = await env.PLAID_KV.get(KV_ITEM_KEY, 'json');
        if (!stored?.access_token) {
          return jsonResponse({ error: 'No bank account linked yet. Tap Connect Chase first.' }, 400, request, env);
        }
        try {
          const data = await plaidPost(env, '/transactions/recurring/get', {
            access_token: stored.access_token,
          });
          const outflows = (data.outflow_streams || []).map(s => normalizeRecurringStream(s, 'expense'));
          const inflows = (data.inflow_streams || []).map(s => normalizeRecurringStream(s, 'income'));
          return jsonResponse({
            ok: true,
            pending: false,
            institution: stored.institution_name || 'Connected Bank',
            streams: [...outflows, ...inflows],
            updated_at: new Date().toISOString(),
          }, 200, request, env);
        } catch (err) {
          if (err.plaidCode === 'PRODUCT_NOT_READY') {
            return jsonResponse({
              ok: true,
              pending: true,
              message: 'Plaid is still analyzing your recurring bills—try again in a few minutes.',
              streams: [],
              updated_at: new Date().toISOString(),
            }, 200, request, env);
          }
          throw err;
        }
      }

      // POST /balances — fetches real-time account balances & net worth (included free on Plaid Trial)
      if (path === '/balances' && request.method === 'POST') {
        const stored = await env.PLAID_KV.get(KV_ITEM_KEY, 'json');
        if (!stored?.access_token) {
          return jsonResponse({ error: 'No bank account linked yet. Tap Connect Chase first.' }, 400, request, env);
        }
        const data = await plaidPost(env, '/accounts/balance/get', {
          access_token: stored.access_token,
        });
        let assets = 0;
        let liabilities = 0;
        const accounts = (data.accounts || []).map(a => {
          const current = Number(a.balances?.current) || 0;
          const available = a.balances?.available !== null && a.balances?.available !== undefined ? Number(a.balances.available) : null;
          const limit = a.balances?.limit !== null && a.balances?.limit !== undefined ? Number(a.balances.limit) : null;
          const type = String(a.type || '').toLowerCase();
          if (type === 'credit' || type === 'loan') liabilities += current;
          else assets += current;
          return {
            account_id: a.account_id,
            name: a.name || a.official_name || 'Account',
            official_name: a.official_name || null,
            mask: a.mask || null,
            type,
            subtype: a.subtype || null,
            current: Math.round(current * 100) / 100,
            available: available !== null ? Math.round(available * 100) / 100 : null,
            limit: limit !== null ? Math.round(limit * 100) / 100 : null,
            currency: a.balances?.iso_currency_code || 'USD',
          };
        });
        assets = Math.round(assets * 100) / 100;
        liabilities = Math.round(liabilities * 100) / 100;
        return jsonResponse({
          ok: true,
          institution: stored.institution_name || 'Connected Bank',
          accounts,
          assets,
          liabilities,
          net_worth: Math.round((assets - liabilities) * 100) / 100,
          updated_at: new Date().toISOString(),
        }, 200, request, env);
      }

      // GET /queue — returns transactions parked by the daily Cron Trigger
      if (path === '/queue' && request.method === 'GET') {
        const stored = await env.PLAID_KV.get(KV_ITEM_KEY, 'json');
        const queue = await readQueue(env);
        return jsonResponse({
          ok: true,
          institution: stored?.institution_name || 'Connected Bank',
          accounts: queue.accounts,
          transactions: queue.transactions,
          last_cron_sync: queue.last_cron_sync,
          last_cron_error: queue.last_cron_error,
        }, 200, request, env);
      }

      // POST /queue/ack — clears reviewed transactions from the daily queue
      if (path === '/queue/ack' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const queue = await readQueue(env);
        if (body.clear_all) {
          queue.transactions = [];
        } else if (Array.isArray(body.ids) && body.ids.length > 0) {
          const ackSet = new Set(body.ids);
          queue.transactions = queue.transactions.filter(t => !ackSet.has(t.transaction_id));
        }
        await env.PLAID_KV.put(KV_QUEUE_KEY, JSON.stringify(queue));
        return jsonResponse({ ok: true, queued_count: queue.transactions.length }, 200, request, env);
      }

      // POST /reset-cursor — lets you re-pull transaction history without consuming a new Item slot
      if (path === '/reset-cursor' && request.method === 'POST') {
        const stored = await env.PLAID_KV.get(KV_ITEM_KEY, 'json');
        if (!stored?.access_token) {
          return jsonResponse({ error: 'No bank account linked yet.' }, 400, request, env);
        }
        stored.cursor = null;
        await env.PLAID_KV.put(KV_ITEM_KEY, JSON.stringify(stored));
        return jsonResponse({ ok: true }, 200, request, env);
      }

      return jsonResponse({ error: 'Not found' }, 404, request, env);
    } catch (err) {
      return jsonResponse({
        error: err.message || 'Server error',
        plaid_code: err.plaidCode || null,
      }, err.status && err.status >= 400 && err.status < 600 ? err.status : 500, request, env);
    }
  },

  // Cloudflare Cron Trigger handler — syncs ready updates and asks Plaid to refresh Chase for next run
  async scheduled(_event, env, ctx) {
    const job = (async () => {
      if (!env.PLAID_CLIENT_ID || !env.PLAID_SECRET || !env.PLAID_KV) return;
      const stored = await env.PLAID_KV.get(KV_ITEM_KEY, 'json');
      if (!stored?.access_token) return;
      const queue = await readQueue(env);
      try {
        const includePending = String(env.INCLUDE_PENDING || '').toLowerCase() === 'true';
        const result = await runPlaidSync(env, stored, {
          fullResync: false,
          includePending,
          triggerRefresh: true,
        });
        const updated = mergeIntoQueue(queue, result.transactions, result.removed_ids, result.accounts);
        await env.PLAID_KV.put(KV_QUEUE_KEY, JSON.stringify(updated));
      } catch (err) {
        queue.last_cron_sync = new Date().toISOString();
        queue.last_cron_error = err.plaidCode || err.message || 'Scheduled sync failed';
        await env.PLAID_KV.put(KV_QUEUE_KEY, JSON.stringify(queue));
      }
    })();
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(job);
    } else {
      await job;
    }
  },
};
