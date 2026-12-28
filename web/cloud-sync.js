/* ClearBudget End-to-End Encrypted Cloud Sync Client
 * Encrypts budget state locally in the browser using Web Crypto (AES-256-GCM + PBKDF2-SHA256)
 * before uploading to the user's private Cloudflare Worker. The Sync Passphrase never leaves the device.
 */
(function (global) {
  'use strict';

  const PBKDF2_ITERATIONS = 210000;
  const SETUP_PREFIX = 'CLEARBUDGET-SYNC-V1:';

  class SyncCryptoError extends Error {
    constructor(message) {
      super(message);
      this.name = 'SyncCryptoError';
    }
  }

  function assertCryptoAvailable() {
    if (!global.crypto || !global.crypto.subtle || typeof global.crypto.getRandomValues !== 'function') {
      throw new SyncCryptoError('Web Crypto is unavailable (requires HTTPS or localhost).');
    }
  }

  function bytesToBase64(bytes) {
    const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < arr.length; i += chunk) {
      bin += String.fromCharCode.apply(null, arr.subarray(i, i + chunk));
    }
    return btoa(bin);
  }

  function base64ToBytes(b64) {
    const bin = atob(String(b64 || ''));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }

  async function deriveAesKey(passphrase, saltBytes, iterations) {
    assertCryptoAvailable();
    const clean = String(passphrase || '');
    if (clean.length < 6) {
      throw new SyncCryptoError('Sync Passphrase must be at least 6 characters.');
    }
    const enc = new TextEncoder();
    const baseKey = await global.crypto.subtle.importKey(
      'raw',
      enc.encode(clean),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    return global.crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: saltBytes,
        iterations: Number(iterations) || PBKDF2_ITERATIONS,
        hash: 'SHA-256',
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async function encryptPayload(payloadObj, passphrase) {
    assertCryptoAvailable();
    const salt = global.crypto.getRandomValues(new Uint8Array(16));
    const iv = global.crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveAesKey(passphrase, salt, PBKDF2_ITERATIONS);
    const plaintext = new TextEncoder().encode(JSON.stringify(payloadObj));
    const cipherBuf = await global.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      key,
      plaintext
    );
    return {
      v: 1,
      alg: 'AES-GCM',
      kdf: 'PBKDF2-SHA256',
      iter: PBKDF2_ITERATIONS,
      salt: bytesToBase64(salt),
      iv: bytesToBase64(iv),
      ct: bytesToBase64(new Uint8Array(cipherBuf)),
    };
  }

  async function decryptPayload(envelope, passphrase) {
    assertCryptoAvailable();
    if (!envelope || envelope.v !== 1 || envelope.alg !== 'AES-GCM' || !envelope.salt || !envelope.iv || !envelope.ct) {
      throw new SyncCryptoError('Cloud sync data is malformed.');
    }
    let salt, iv, ct;
    try {
      salt = base64ToBytes(envelope.salt);
      iv = base64ToBytes(envelope.iv);
      ct = base64ToBytes(envelope.ct);
    } catch {
      throw new SyncCryptoError('Cloud sync data is corrupted.');
    }
    const key = await deriveAesKey(passphrase, salt, envelope.iter || PBKDF2_ITERATIONS);
    try {
      const plainBuf = await global.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv },
        key,
        ct
      );
      const text = new TextDecoder().decode(plainBuf);
      return JSON.parse(text);
    } catch {
      throw new SyncCryptoError('Wrong Sync Passphrase — could not decrypt cloud budget.');
    }
  }

  function normalizeWorkerUrl(raw) {
    const u = String(raw || '').trim().replace(/\/+$/, '');
    if (!u) return '';
    if (!/^https?:\/\/[a-z0-9.-]+/i.test(u)) {
      throw new Error('Worker URL must start with https://');
    }
    return u;
  }

  async function requestWorker(cfg, path, method, body, { keepalive = false } = {}) {
    const base = normalizeWorkerUrl(cfg?.workerUrl);
    const passcode = String(cfg?.passcode || '').trim();
    if (!base || !passcode) {
      throw new Error('Enter your Worker URL and App Passcode first.');
    }
    const headers = { Authorization: `Bearer ${passcode}` };
    const opts = { method, headers, cache: 'no-store' };
    if (keepalive) opts.keepalive = true;
    if (body !== null && body !== undefined) {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(`${base}${path}`, opts);
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  async function pullState(cfg) {
    const { ok, status, data } = await requestWorker(cfg, '/budget/state', 'GET');
    if (!ok) {
      const err = new Error(data.error || `Cloud sync error (HTTP ${status})`);
      err.status = status;
      throw err;
    }
    return data;
  }

  async function pushState(cfg, { baseRevision, deviceId, envelope, force = false, keepalive = false }) {
    const { ok, status, data } = await requestWorker(
      cfg,
      '/budget/state',
      'POST',
      {
        base_revision: Number(baseRevision) || 0,
        device_id: deviceId || null,
        envelope,
        force: Boolean(force),
      },
      { keepalive }
    );
    if (status === 409 && data && data.conflict) {
      return {
        conflict: true,
        revision: Number(data.revision) || 0,
        updated_at: data.updated_at || null,
        device_id: data.device_id || null,
        envelope: data.envelope || null,
      };
    }
    if (!ok) {
      const err = new Error(data.error || `Cloud sync error (HTTP ${status})`);
      err.status = status;
      throw err;
    }
    return {
      conflict: false,
      revision: Number(data.revision) || 1,
      updated_at: data.updated_at || new Date().toISOString(),
      device_id: data.device_id || deviceId || null,
    };
  }

  function mergeById(primaryArr, secondaryArr, idKey = 'id') {
    const out = [];
    const seen = new Set();
    for (const item of Array.isArray(primaryArr) ? primaryArr : []) {
      const k = item && item[idKey];
      if (k && !seen.has(k)) {
        seen.add(k);
        out.push(item);
      } else if (!k) {
        out.push(item);
      }
    }
    for (const item of Array.isArray(secondaryArr) ? secondaryArr : []) {
      const k = item && item[idKey];
      if (k && !seen.has(k)) {
        seen.add(k);
        out.push(item);
      }
    }
    return out;
  }

  /**
   * Smart union merge when both iPhone and Mac edited offline.
   * Keeps remote items as base and adds any local-only months, line items, sub-items, bills, and goals.
   */
  function mergeStates(localState, remoteState) {
    const clone = (v) => JSON.parse(JSON.stringify(v));
    const base = clone(remoteState || {});
    const loc = clone(localState || {});

    base.months = base.months && typeof base.months === 'object' ? base.months : {};
    const locMonths = loc.months && typeof loc.months === 'object' ? loc.months : {};
    for (const key of Object.keys(locMonths)) {
      if (!Array.isArray(base.months[key])) {
        base.months[key] = locMonths[key];
      } else {
        const remoteMap = new Map(base.months[key].map(it => [it.id, it]));
        for (const lit of locMonths[key]) {
          if (!lit || !lit.id) continue;
          const rit = remoteMap.get(lit.id);
          if (!rit) {
            base.months[key].push(lit);
          } else {
            // Merge subItems and history by ID if local has extra entries
            if (Array.isArray(lit.subItems) && lit.subItems.length > 0) {
              const before = Array.isArray(rit.subItems) ? rit.subItems.length : 0;
              rit.subItems = mergeById(rit.subItems, lit.subItems, 'id');
              if (rit.subItems.length > before) {
                const addedSum = rit.subItems.slice(before).reduce((s, sub) => s + (Number(sub.amount) || 0), 0);
                rit.amount = Math.round(((Number(rit.amount) || 0) + addedSum) * 100) / 100;
              }
            }
            if (Array.isArray(lit.history) && lit.history.length > 0) {
              rit.history = mergeById(rit.history, lit.history, 'id');
            }
          }
        }
      }
    }

    base.categoryLimits = { ...(loc.categoryLimits || {}), ...(base.categoryLimits || {}) };
    base.goals = mergeById(base.goals, loc.goals, 'id');
    base.recurringManual = mergeById(base.recurringManual, loc.recurringManual, 'id');
    base.recurringHiddenIds = [...new Set([...(base.recurringHiddenIds || []), ...(loc.recurringHiddenIds || [])])];

    // Pick whichever Plaid recurring / balances fetch is newer
    const rRecAt = base.recurringPlaid?.fetchedAt || '';
    const lRecAt = loc.recurringPlaid?.fetchedAt || '';
    if (lRecAt > rRecAt) base.recurringPlaid = loc.recurringPlaid;

    const rBalAt = base.balances?.fetchedAt || '';
    const lBalAt = loc.balances?.fetchedAt || '';
    if (lBalAt > rBalAt) base.balances = loc.balances;

    return base;
  }

  function encodeSetupBundle({ workerUrl, passcode, passphrase }) {
    const cleanUrl = normalizeWorkerUrl(workerUrl);
    const cleanPass = String(passcode || '').trim();
    const cleanPhrase = String(passphrase || '');
    if (!cleanUrl || !cleanPass || cleanPhrase.length < 6) {
      throw new Error('Complete Worker URL, App Passcode, and Sync Passphrase first.');
    }
    const json = JSON.stringify({ v: 1, u: cleanUrl, p: cleanPass, k: cleanPhrase });
    const bytes = new TextEncoder().encode(json);
    const b64 = bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return `${SETUP_PREFIX}${b64}`;
  }

  function decodeSetupBundle(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed.startsWith(SETUP_PREFIX)) {
      throw new Error('Not a valid ClearBudget Setup Code.');
    }
    let b64 = trimmed.slice(SETUP_PREFIX.length).replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    const text = new TextDecoder().decode(base64ToBytes(b64));
    const parsed = JSON.parse(text);
    if (!parsed || parsed.v !== 1 || !parsed.u || !parsed.p || !parsed.k) {
      throw new Error('Setup Code is incomplete.');
    }
    return {
      workerUrl: normalizeWorkerUrl(parsed.u),
      passcode: String(parsed.p).trim(),
      passphrase: String(parsed.k),
    };
  }

  global.ClearBudgetCloudSync = {
    PBKDF2_ITERATIONS,
    SyncCryptoError,
    encryptPayload,
    decryptPayload,
    normalizeWorkerUrl,
    pullState,
    pushState,
    mergeStates,
    encodeSetupBundle,
    decodeSetupBundle,
  };
})(window);
