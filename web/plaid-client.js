/* ClearBudget Plaid Sync Client — talks only to user's private Cloudflare Worker */
(function (global) {
  'use strict';

  const PLAID_LINK_SCRIPT = 'https://cdn.plaid.com/link/v2/stable/link-initialize.js';
  const PENDING_TOKEN_KEY = 'clearbudget_plaid_oauth_token_v1';

  let scriptPromise = null;
  function loadPlaidLinkScript() {
    if (global.Plaid && typeof global.Plaid.create === 'function') {
      return Promise.resolve();
    }
    if (scriptPromise) return scriptPromise;
    scriptPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = PLAID_LINK_SCRIPT;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => {
        scriptPromise = null;
        reject(new Error('Could not load Plaid Link. Check your internet connection and try again.'));
      };
      document.head.appendChild(s);
    });
    return scriptPromise;
  }

  function normalizeWorkerUrl(raw) {
    const u = String(raw || '').trim().replace(/\/+$/, '');
    if (!u) return '';
    if (!/^https:\/\/[a-z0-9.-]+/i.test(u)) {
      throw new Error('Worker URL must start with https://');
    }
    return u;
  }

  async function callWorker(cfg, path, method = 'GET', body = null) {
    const base = normalizeWorkerUrl(cfg?.workerUrl);
    const passcode = String(cfg?.passcode || '').trim();
    if (!base || !passcode) {
      throw new Error('Enter your Worker URL and App Passcode first.');
    }
    const headers = { 'Authorization': `Bearer ${passcode}` };
    const opts = { method, headers, cache: 'no-store' };
    if (body !== null) {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(`${base}${path}`, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Sync server returned HTTP ${res.status}`);
      err.status = res.status;
      err.plaidCode = data.plaid_code || null;
      throw err;
    }
    return data;
  }

  async function checkHealth(cfg) {
    return callWorker(cfg, '/health', 'GET');
  }

  function currentRedirectUri() {
    // Strip query parameters/hash so it matches Plaid's registered Allowed Redirect URI
    return `${window.location.origin}${window.location.pathname}`;
  }

  async function openPlaidLink(cfg, { update = false, receivedRedirectUri = null, onSuccess, onExit }) {
    await loadPlaidLinkScript();
    let linkToken = null;
    let isUpdate = !!update;

    if (receivedRedirectUri) {
      try {
        const saved = localStorage.getItem(PENDING_TOKEN_KEY);
        if (saved && saved.trim().startsWith('{')) {
          const parsed = JSON.parse(saved);
          linkToken = parsed.token || null;
          isUpdate = !!parsed.update;
        } else {
          linkToken = saved || null;
        }
      } catch {}
      if (!linkToken) {
        throw new Error('Could not resume Chase sign-in session. Please tap Connect Chase again.');
      }
    } else {
      const res = await callWorker(cfg, '/link-token', 'POST', {
        update: isUpdate,
        redirect_uri: currentRedirectUri(),
      });
      linkToken = res.link_token;
      try { localStorage.setItem(PENDING_TOKEN_KEY, JSON.stringify({ token: linkToken, update: isUpdate })); } catch {}
    }

    const config = {
      token: linkToken,
      onSuccess: async (publicToken, metadata) => {
        try { localStorage.removeItem(PENDING_TOKEN_KEY); } catch {}
        try {
          if (!isUpdate && publicToken) {
            await callWorker(cfg, '/exchange', 'POST', {
              public_token: publicToken,
              institution_name: metadata?.institution?.name || 'Chase',
            });
          }
          if (onSuccess) onSuccess(metadata);
        } catch (err) {
          if (onExit) onExit(err);
        }
      },
      onExit: (err) => {
        try { localStorage.removeItem(PENDING_TOKEN_KEY); } catch {}
        if (onExit) onExit(err ? new Error(err.display_message || err.error_message || 'Connection cancelled') : null);
      },
    };
    if (receivedRedirectUri) config.receivedRedirectUri = receivedRedirectUri;

    const handler = global.Plaid.create(config);
    handler.open();
  }

  async function syncTransactions(cfg, { fullResync = false, includePending = false } = {}) {
    return callWorker(cfg, '/sync', 'POST', {
      full_resync: fullResync,
      include_pending: includePending,
    });
  }

  async function getQueue(cfg) {
    return callWorker(cfg, '/queue', 'GET');
  }

  async function ackQueue(cfg, { ids = null, clearAll = false } = {}) {
    return callWorker(cfg, '/queue/ack', 'POST', clearAll ? { clear_all: true } : { ids: ids || [] });
  }

  async function getRecurring(cfg) {
    return callWorker(cfg, '/recurring', 'POST', {});
  }

  async function getBalances(cfg) {
    return callWorker(cfg, '/balances', 'POST', {});
  }

  async function resetCursor(cfg) {
    return callWorker(cfg, '/reset-cursor', 'POST', {});
  }

  function hasOAuthRedirect() {
    return new URLSearchParams(window.location.search).has('oauth_state_id');
  }

  function clearOAuthParams() {
    const url = new URL(window.location.href);
    url.searchParams.delete('oauth_state_id');
    window.history.replaceState({}, document.title, url.toString());
  }

  global.ClearBudgetPlaid = {
    normalizeWorkerUrl,
    checkHealth,
    openPlaidLink,
    syncTransactions,
    getQueue,
    ackQueue,
    getRecurring,
    getBalances,
    resetCursor,
    hasOAuthRedirect,
    clearOAuthParams,
  };
})(window);
