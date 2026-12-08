import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../durable.js';
import { createWindow } from '../rate-limit.js';

export const PUBLIC_OAUTH_CLIENT_ID = 'opengym-nutrition-public';

const STORE_FILENAME = 'nutrition-ai-auth.json';
const ACCESS_TTL_MS = 3600 * 1000; // 1 hour
const REFRESH_TTL_MS = 90 * 24 * 3600 * 1000; // 90 days
const AUTH_CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const CSRF_TTL_MS = 10 * 60 * 1000; // 10 minutes
const LAST_USED_THROTTLE_MS = 5 * 60 * 1000; // 5 minutes
const NON_EXPIRING_MS = 100 * 365 * 24 * 3600 * 1000;

const MAX_AUTH_CODES = 1000;
const MAX_CLIENTS = 200;
const MAX_TOKENS_PER_USER = 20;
const MAX_GRANTS_PER_USER = 20;
const MAX_OAUTH_BODY_BYTES = 64 * 1024;
const MAX_REDIRECT_URIS = 10;

const SCOPE_READ = 'nutrition:read';
const SCOPE_WRITE = 'nutrition:write';
const SCOPE_READ_WRITE = `${SCOPE_READ} ${SCOPE_WRITE}`;

const TRUSTED_PUBLIC_HOSTS = new Set([
  'claude.ai',
  'anthropic.com',
  'gemini.google.com',
  'chatgpt.com',
  'chat.openai.com',
]);

const FORBIDDEN_CUSTOM_SCHEMES = new Set([
  'javascript:',
  'data:',
  'vbscript:',
  'file:',
  'http:',
  'https:',
]);

class OAuthBodyError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

function sha256Hex(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

function timingEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function escHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function emptyState() {
  return { version: 1, tokens: [], clients: [], grants: [] };
}

function storePath(dataDir) {
  return path.join(dataDir, STORE_FILENAME);
}

function readState(dataDir) {
  const file = storePath(dataDir);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, state: emptyState() };
    throw err;
  }
  try {
    const parsed = JSON.parse(raw);
    return {
      exists: true,
      state: {
        version: 1,
        tokens: Array.isArray(parsed?.tokens) ? parsed.tokens : [],
        clients: Array.isArray(parsed?.clients) ? parsed.clients : [],
        grants: Array.isArray(parsed?.grants) ? parsed.grants : [],
      },
    };
  } catch {
    return { exists: true, state: emptyState() };
  }
}

function writeState(dataDir, state) {
  const file = storePath(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWrite(file, JSON.stringify(state, null, 2), 0o600);
}

/**
 * Purges all personal tokens and OAuth grants belonging to `userId` directly
 * from `nutrition-ai-auth.json` without creating the file if absent.
 */
export function clearUserAiAuthFile(dataDir, userId) {
  if (!dataDir || !userId) return false;
  const { exists, state } = readState(dataDir);
  if (!exists) return false;
  const nextTokens = state.tokens.filter(t => t.userId !== userId);
  const nextGrants = state.grants.filter(g => g.userId !== userId);
  if (nextTokens.length === state.tokens.length && nextGrants.length === state.grants.length) {
    return false;
  }
  state.tokens = nextTokens;
  state.grants = nextGrants;
  writeState(dataDir, state);
  return true;
}

function publicTokenView(rec) {
  return {
    id: rec.id,
    name: rec.name,
    prefix: rec.prefix,
    scope: rec.scope,
    createdAt: rec.createdAt,
    lastUsedAt: rec.lastUsedAt ?? null,
    expiresAt: rec.expiresAt ?? null,
  };
}

function publicGrantView(rec) {
  return {
    id: rec.id,
    clientId: rec.clientId,
    clientName: rec.clientName,
    scope: rec.scope,
    createdAt: rec.createdAt,
    lastUsedAt: rec.lastUsedAt ?? null,
    accessExpiresAt: rec.accessExpiresAt,
    refreshExpiresAt: rec.refreshExpiresAt,
  };
}

function normalizePersonalScope(rawScope) {
  if (rawScope === undefined || rawScope === null || String(rawScope).trim() === '') {
    return SCOPE_READ_WRITE;
  }
  const normalized = String(rawScope).trim().replace(/\s+/g, ' ');
  if (normalized === 'read' || normalized === SCOPE_READ) {
    return SCOPE_READ;
  }
  if (
    normalized === 'read_write' ||
    normalized === SCOPE_READ_WRITE ||
    normalized === `${SCOPE_WRITE} ${SCOPE_READ}`
  ) {
    return SCOPE_READ_WRITE;
  }
  throw Object.assign(new Error('invalid scope'), { status: 400, code: 'invalid-scope' });
}

function normalizeOAuthScope(rawScope) {
  const parts = String(rawScope || '').trim().split(/\s+/).filter(Boolean);
  const hasRead = parts.includes(SCOPE_READ) || parts.includes('read');
  const hasWrite = parts.includes(SCOPE_WRITE) || parts.includes('read_write');
  if (hasWrite) return SCOPE_READ_WRITE;
  if (hasRead && !hasWrite && parts.every(p => p === SCOPE_READ || p === 'read')) {
    return SCOPE_READ;
  }
  if (hasRead) return SCOPE_READ;
  return SCOPE_READ_WRITE;
}

function isLoopbackHttp(url) {
  return (
    url.protocol === 'http:' &&
    (url.hostname === 'localhost' || url.hostname === '127.0.0.1') &&
    !url.username &&
    !url.password &&
    !url.hash
  );
}

function isTrustedPublicHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (TRUSTED_PUBLIC_HOSTS.has(host)) return true;
  if (host.endsWith('.claude.ai')) return true;
  if (host.endsWith('.anthropic.com')) return true;
  if (host.endsWith('.google.com')) return true;
  return false;
}

function isAllowedPublicRedirectUri(uri) {
  if (typeof uri !== 'string' || !uri || uri.length > 2048) return false;
  let url;
  try { url = new URL(uri); } catch { return false; }
  if (isLoopbackHttp(url)) return true;
  if (url.protocol === 'https:' && !url.username && !url.password && !url.hash) {
    return isTrustedPublicHost(url.hostname);
  }
  return false;
}

function isAllowedRegisteredRedirectUri(uri) {
  if (typeof uri !== 'string' || !uri || uri.length > 2048) return false;
  let url;
  try { url = new URL(uri); } catch { return false; }
  if (url.protocol === 'https:') {
    return !url.username && !url.password && !url.hash;
  }
  if (url.protocol === 'http:') {
    return isLoopbackHttp(url);
  }
  if (/^[a-z][a-z0-9+.-]*:$/.test(url.protocol) && !FORBIDDEN_CUSTOM_SCHEMES.has(url.protocol)) {
    return !url.hash;
  }
  return false;
}

function formatRedirectOrigin(redirectUri) {
  try {
    const u = new URL(redirectUri);
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.origin;
    return `${u.protocol}//${u.host || ''}`;
  } catch {
    return redirectUri;
  }
}

function parseBasicAuth(req) {
  const header = typeof req?.headers?.authorization === 'string' ? req.headers.authorization.trim() : '';
  const m = /^Basic\s+(\S+)$/i.exec(header);
  if (!m) return null;
  let decoded;
  try {
    decoded = Buffer.from(m[1], 'base64').toString('utf8');
  } catch {
    return { invalid: true };
  }
  const idx = decoded.indexOf(':');
  if (idx < 0) return { invalid: true };
  const rawId = decoded.slice(0, idx);
  const rawSecret = decoded.slice(idx + 1);
  const decodeForm = v => {
    try { return decodeURIComponent(v.replace(/\+/g, ' ')); } catch { return v; }
  };
  return {
    invalid: false,
    clientId: decodeForm(rawId),
    clientSecret: decodeForm(rawSecret),
  };
}

function readOAuthBody(req, { allowedTypes = ['json', 'form'] } = {}) {
  const ctHeader = String(req?.headers?.['content-type'] || '').split(';')[0].trim().toLowerCase();
  const isJson = ctHeader === 'application/json';
  const isForm = ctHeader === 'application/x-www-form-urlencoded';
  if (ctHeader && ((isJson && !allowedTypes.includes('json')) || (isForm && !allowedTypes.includes('form')) || (!isJson && !isForm))) {
    req.resume();
    return Promise.reject(new OAuthBodyError(415, 'invalid_request', 'unsupported content-type'));
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    let over = false;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (over) {
        if (size > 2 * MAX_OAUTH_BODY_BYTES) req.destroy();
        return;
      }
      if (size > MAX_OAUTH_BODY_BYTES) {
        over = true;
        chunks.length = 0;
        reject(new OAuthBodyError(413, 'invalid_request', 'body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (over) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve(Object.create(null));
      if (isJson || (!ctHeader && raw.trimStart().startsWith('{'))) {
        if (!allowedTypes.includes('json')) {
          return reject(new OAuthBodyError(415, 'invalid_request', 'unsupported content-type'));
        }
        let parsed;
        try { parsed = JSON.parse(raw); } catch {
          return reject(new OAuthBodyError(400, 'invalid_request', 'invalid json'));
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(new OAuthBodyError(400, 'invalid_request', 'json object required'));
        }
        return resolve(parsed);
      }
      if (isForm || !ctHeader) {
        if (!allowedTypes.includes('form')) {
          return reject(new OAuthBodyError(415, 'invalid_request', 'unsupported content-type'));
        }
        const out = Object.create(null);
        for (const [k, v] of new URLSearchParams(raw)) {
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
          if (!(k in out)) out[k] = v;
        }
        return resolve(out);
      }
      reject(new OAuthBodyError(400, 'invalid_request', 'invalid request body'));
    });
    req.on('error', err => reject(Object.assign(err, { clientGone: true })));
    req.on('aborted', () => reject(Object.assign(new Error('client aborted'), { clientGone: true })));
  });
}

function htmlResponse(res, status, html, nonce) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': `default-src 'self'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-ancestors 'none'`,
  });
  res.end(html);
}

function basePage({ title, body, nonce }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escHtml(title)}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #0f1115;
      --card: #171a21;
      --fg: #f3f5f8;
      --muted: #9aa4b2;
      --border: #2a303c;
      --accent: #3b82f6;
      --accent-fg: #ffffff;
      --danger: #ef4444;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f6f7f9;
        --card: #ffffff;
        --fg: #111827;
        --muted: #6b7280;
        --border: #e5e7eb;
        --accent: #2563eb;
        --accent-fg: #ffffff;
        --danger: #dc2626;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 20px;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg);
      color: var(--fg);
      line-height: 1.45;
    }
    .card {
      width: 100%;
      max-width: 420px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 24px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.22);
    }
    .brand {
      font-size: 13px;
      font-weight: 600;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      color: var(--muted);
      margin-bottom: 8px;
    }
    h1 {
      margin: 0 0 8px;
      font-size: 20px;
      font-weight: 700;
    }
    p.sub {
      margin: 0 0 18px;
      font-size: 14px;
      color: var(--muted);
    }
    .meta {
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px;
      margin-bottom: 16px;
      font-size: 13px;
    }
    .meta-row {
      display: flex;
      justify-content: space-between;
      gap: 12px;
      padding: 3px 0;
    }
    .meta-label { color: var(--muted); }
    .meta-val { font-weight: 600; word-break: break-all; text-align: right; }
    .scope-list {
      display: grid;
      gap: 8px;
      margin-bottom: 18px;
    }
    .scope-opt {
      display: flex;
      align-items: flex-start;
      gap: 10px;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      cursor: pointer;
      font-size: 14px;
    }
    .scope-opt input { margin-top: 3px; }
    .scope-desc { display: block; font-size: 12px; color: var(--muted); margin-top: 2px; }
    label.field { display: block; font-size: 13px; color: var(--muted); margin-bottom: 6px; }
    input[type="text"], input[type="password"] {
      width: 100%;
      padding: 10px 12px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: transparent;
      color: var(--fg);
      font-size: 15px;
      margin-bottom: 12px;
    }
    .actions {
      display: grid;
      gap: 10px;
      margin-top: 6px;
    }
    .actions.row {
      grid-template-columns: 1fr 1fr;
    }
    button {
      width: 100%;
      padding: 11px 14px;
      border-radius: 10px;
      border: 1px solid var(--border);
      background: transparent;
      color: var(--fg);
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
    }
    button.primary {
      background: var(--accent);
      border-color: var(--accent);
      color: var(--accent-fg);
    }
    button:disabled { opacity: 0.6; cursor: wait; }
    .divider {
      display: flex;
      align-items: center;
      gap: 10px;
      margin: 16px 0;
      color: var(--muted);
      font-size: 12px;
    }
    .divider::before, .divider::after {
      content: "";
      flex: 1;
      height: 1px;
      background: var(--border);
    }
    .err {
      margin-top: 12px;
      color: var(--danger);
      font-size: 13px;
      min-height: 18px;
    }
  </style>
</head>
<body>
  <main class="card">
    ${body}
  </main>
  ${nonce ? `<script nonce="${escHtml(nonce)}"></script>` : ''}
</body>
</html>`;
}

function renderLoginHtml({ clientName, redirectOrigin, passwordEnabled, nonce }) {
  const passwordBlock = passwordEnabled ? `
    <div class="divider">or / oder</div>
    <form id="password-form">
      <label class="field" for="pw-name">Name or e-mail / Name oder E-Mail</label>
      <input id="pw-name" name="name" type="text" autocomplete="username" required>
      <label class="field" for="pw-pass">Password / Passwort</label>
      <input id="pw-pass" name="password" type="password" autocomplete="current-password" required>
      <button type="submit" id="pw-btn">Sign in with password / Mit Passwort anmelden</button>
    </form>` : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>openGym Nutrition — Sign in</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #0f1115; --card: #171a21; --fg: #f3f5f8; --muted: #9aa4b2;
      --border: #2a303c; --accent: #3b82f6; --accent-fg: #ffffff; --danger: #ef4444;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f6f7f9; --card: #ffffff; --fg: #111827; --muted: #6b7280;
        --border: #e5e7eb; --accent: #2563eb; --accent-fg: #ffffff; --danger: #dc2626;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 20px;
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      background: var(--bg); color: var(--fg); line-height: 1.45;
    }
    .card {
      width: 100%; max-width: 420px; background: var(--card); border: 1px solid var(--border);
      border-radius: 16px; padding: 24px; box-shadow: 0 12px 32px rgba(0, 0, 0, 0.22);
    }
    .brand { font-size: 12px; font-weight: 700; letter-spacing: 0.05em; text-transform: uppercase; color: var(--muted); margin-bottom: 8px; }
    h1 { margin: 0 0 8px; font-size: 20px; font-weight: 700; }
    p.sub { margin: 0 0 16px; font-size: 14px; color: var(--muted); }
    .meta { border: 1px solid var(--border); border-radius: 10px; padding: 12px; margin-bottom: 16px; font-size: 13px; }
    .meta-row { display: flex; justify-content: space-between; gap: 12px; padding: 3px 0; }
    .meta-label { color: var(--muted); }
    .meta-val { font-weight: 600; word-break: break-all; text-align: right; }
    label.field { display: block; font-size: 13px; color: var(--muted); margin-bottom: 6px; }
    input[type="text"], input[type="password"] {
      width: 100%; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--border);
      background: transparent; color: var(--fg); font-size: 15px; margin-bottom: 12px;
    }
    button {
      width: 100%; padding: 11px 14px; border-radius: 10px; border: 1px solid var(--border);
      background: transparent; color: var(--fg); font-size: 14px; font-weight: 600; cursor: pointer;
    }
    button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-fg); }
    button:disabled { opacity: 0.6; cursor: wait; }
    .divider { display: flex; align-items: center; gap: 10px; margin: 16px 0; color: var(--muted); font-size: 12px; }
    .divider::before, .divider::after { content: ""; flex: 1; height: 1px; background: var(--border); }
    .err { margin-top: 12px; color: var(--danger); font-size: 13px; min-height: 18px; }
  </style>
</head>
<body>
  <main class="card">
    <div class="brand">openGym Nutrition · OAuth</div>
    <h1>Sign in / Anmelden</h1>
    <p class="sub">Sign in to authorize <strong>${escHtml(clientName)}</strong>.</p>
    <div class="meta">
      <div class="meta-row"><span class="meta-label">Client</span><span class="meta-val">${escHtml(clientName)}</span></div>
      <div class="meta-row"><span class="meta-label">Redirect</span><span class="meta-val">${escHtml(redirectOrigin)}</span></div>
    </div>
    <button type="button" class="primary" id="passkey-btn">Sign in with Passkey / Mit Passkey anmelden</button>
    ${passwordBlock}
    <div id="auth-error" class="err" role="alert"></div>
  </main>
  <script nonce="${escHtml(nonce)}">
    (function () {
      var apiBase = window.location.pathname.replace(/\\/api\\/oauth\\/authorize$/, '');
      var errEl = document.getElementById('auth-error');
      var passkeyBtn = document.getElementById('passkey-btn');
      var pwForm = document.getElementById('password-form');
      var pwBtn = document.getElementById('pw-btn');

      function showError(msg) {
        errEl.textContent = msg || 'Sign-in failed / Anmeldung fehlgeschlagen';
      }
      function b64uToBuf(s) {
        var b64 = s.replace(/-/g, '+').replace(/_/g, '/');
        while (b64.length % 4) b64 += '=';
        var bin = atob(b64);
        var bytes = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return bytes.buffer;
      }
      function bufToB64u(buf) {
        var bytes = new Uint8Array(buf);
        var bin = '';
        for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
        return btoa(bin).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
      }

      passkeyBtn.addEventListener('click', async function () {
        errEl.textContent = '';
        if (!window.PublicKeyCredential || !navigator.credentials) {
          return showError('Passkeys are not supported in this browser.');
        }
        passkeyBtn.disabled = true;
        try {
          var optRes = await fetch(apiBase + '/api/login/options', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: '{}'
          });
          var optData = await optRes.json().catch(function () { return {}; });
          if (!optRes.ok) throw new Error(optData.error || 'Could not start passkey login');
          var pub = optData.options;
          pub.challenge = b64uToBuf(pub.challenge);
          if (Array.isArray(pub.allowCredentials)) {
            pub.allowCredentials = pub.allowCredentials.map(function (c) {
              return Object.assign({}, c, { id: b64uToBuf(c.id) });
            });
          }
          var cred = await navigator.credentials.get({ publicKey: pub });
          if (!cred) throw new Error('Passkey cancelled');
          var payload = {
            cid: optData.cid,
            credential: {
              id: cred.id,
              rawId: bufToB64u(cred.rawId),
              type: cred.type,
              clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
              authenticatorAttachment: cred.authenticatorAttachment || null,
              response: {
                clientDataJSON: bufToB64u(cred.response.clientDataJSON),
                authenticatorData: bufToB64u(cred.response.authenticatorData),
                signature: bufToB64u(cred.response.signature),
                userHandle: cred.response.userHandle ? bufToB64u(cred.response.userHandle) : null
              }
            }
          };
          var verRes = await fetch(apiBase + '/api/login/verify', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          });
          var verData = await verRes.json().catch(function () { return {}; });
          if (!verRes.ok) throw new Error(verData.error || 'Passkey verification failed');
          window.location.href = window.location.href;
        } catch (err) {
          showError(err && err.message ? err.message : 'Passkey login failed');
          passkeyBtn.disabled = false;
        }
      });

      ${passwordEnabled ? `if (pwForm) {
        pwForm.addEventListener('submit', async function (e) {
          e.preventDefault();
          errEl.textContent = '';
          pwBtn.disabled = true;
          try {
            var name = document.getElementById('pw-name').value;
            var password = document.getElementById('pw-pass').value;
            var res = await fetch(apiBase + '/api/login/password', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: name, password: password })
            });
            var data = await res.json().catch(function () { return {}; });
            if (!res.ok) throw new Error(data.error || 'Invalid credentials');
            window.location.href = window.location.href;
          } catch (err) {
            showError(err && err.message ? err.message : 'Sign-in failed');
            pwBtn.disabled = false;
          }
        });
      }` : ''}
    })();
  </script>
</body>
</html>`;
}

function renderConsentHtml({
  user,
  clientId,
  clientName,
  redirectUri,
  redirectOrigin,
  codeChallenge,
  state,
  requestedScope,
  csrf,
  nonce,
}) {
  const defaultReadOnly = requestedScope === SCOPE_READ;
  const body = `
    <div class="brand">openGym Nutrition · Authorize</div>
    <h1>Grant Nutrition access? / Zugriff erlauben?</h1>
    <p class="sub">Signed in as <strong>${escHtml(user.name)}</strong></p>
    <div class="meta">
      <div class="meta-row"><span class="meta-label">Application</span><span class="meta-val">${escHtml(clientName)}</span></div>
      <div class="meta-row"><span class="meta-label">Redirect</span><span class="meta-val">${escHtml(redirectOrigin)}</span></div>
    </div>
    <form method="POST" action="">
      <input type="hidden" name="csrf" value="${escHtml(csrf)}">
      <input type="hidden" name="client_id" value="${escHtml(clientId)}">
      <input type="hidden" name="redirect_uri" value="${escHtml(redirectUri)}">
      <input type="hidden" name="response_type" value="code">
      <input type="hidden" name="code_challenge" value="${escHtml(codeChallenge)}">
      <input type="hidden" name="code_challenge_method" value="S256">
      <input type="hidden" name="state" value="${escHtml(state)}">
      <div class="scope-list">
        <label class="scope-opt">
          <input type="radio" name="scope" value="${escHtml(SCOPE_READ_WRITE)}"${defaultReadOnly ? '' : ' checked'}>
          <span>
            <strong>Read &amp; write nutrition</strong> (<code>${escHtml(SCOPE_READ_WRITE)}</code>)
            <span class="scope-desc">View, log, and update meals and nutrition targets.</span>
          </span>
        </label>
        <label class="scope-opt">
          <input type="radio" name="scope" value="${escHtml(SCOPE_READ)}"${defaultReadOnly ? ' checked' : ''}>
          <span>
            <strong>Read only</strong> (<code>${escHtml(SCOPE_READ)}</code>)
            <span class="scope-desc">View nutrition history and targets without modifying data.</span>
          </span>
        </label>
      </div>
      <div class="actions row">
        <button type="submit" name="action" value="deny">Deny / Ablehnen</button>
        <button type="submit" name="action" value="approve" class="primary">Approve / Erlauben</button>
      </div>
    </form>`;
  return basePage({ title: 'openGym Nutrition — Authorize', body, nonce });
}

function renderErrorHtml({ message, nonce }) {
  const body = `
    <div class="brand">openGym Nutrition · OAuth</div>
    <h1>Invalid authorization request</h1>
    <p class="sub">${escHtml(message)}</p>`;
  return basePage({ title: 'openGym Nutrition — Invalid Request', body, nonce });
}

export function createAiAuth({
  dataDir,
  origin,
  secret,
  getUsers,
  readSession,
  limitAddress,
  audit,
  json,
  passwordLoginEnabled = () => false,
}) {
  const canonicalOrigin = new URL(origin).origin;
  const mcpUrl = `${canonicalOrigin}/api/nutrition/mcp`;
  const openApiUrl = `${canonicalOrigin}/api/nutrition/assistant/openapi.json`;

  const respondJson = typeof json === 'function'
    ? json
    : (res, status, obj, extraHeaders) => {
        res.writeHead(status, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          ...(extraHeaders || {}),
        });
        res.end(JSON.stringify(obj));
      };

  const resolveUsers = () => (typeof getUsers === 'function' ? getUsers() : []) || [];
  const resolveSession = req => (typeof readSession === 'function' ? readSession(req) : null);
  const resolveAddr = req => (typeof limitAddress === 'function' ? limitAddress(req) : (req?.socket?.remoteAddress || 'unknown'));
  const safeAudit = (req, ev, fields = {}) => {
    if (typeof audit !== 'function') return;
    audit(req || { headers: {} }, ev, fields);
  };

  // In-memory authorization codes (single-use, max 1000, 5 min TTL)
  const authCodes = new Map();
  // Rate limit for RFC 7591 dynamic client registration: 20/min per address
  const registerWindow = createWindow({ max: 20, windowMs: 60000 });

  function pruneExpiredAuthCodes(now = Date.now()) {
    for (const [k, rec] of authCodes) {
      if (rec.expiresAt <= now) authCodes.delete(k);
    }
  }

  function putAuthCode(record) {
    const now = Date.now();
    pruneExpiredAuthCodes(now);
    while (authCodes.size >= MAX_AUTH_CODES) {
      authCodes.delete(authCodes.keys().next().value);
    }
    const code = 'og_code_' + crypto.randomBytes(32).toString('base64url');
    authCodes.set(code, { ...record, expiresAt: now + AUTH_CODE_TTL_MS });
    return code;
  }

  function takeAuthCode(code) {
    if (typeof code !== 'string' || !code.startsWith('og_code_')) return null;
    const rec = authCodes.get(code);
    // Strictly single-use: delete immediately on lookup even if caller checks fail later.
    authCodes.delete(code);
    if (!rec || rec.expiresAt <= Date.now()) return null;
    return rec;
  }

  function signConsentCsrf({ userId, sv, clientId, redirectUri, codeChallenge, state }) {
    const exp = Date.now() + CSRF_TTL_MS;
    const nonce = crypto.randomBytes(12).toString('base64url');
    const bind = sha256Hex(JSON.stringify([
      String(userId),
      Number(sv || 0),
      String(clientId),
      String(redirectUri),
      String(codeChallenge),
      String(state || ''),
    ]));
    const payload = `${exp}.${nonce}.${bind}`;
    const sig = crypto.createHmac('sha256', secret).update('oauth-consent:' + payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  function verifyConsentCsrf(token, { userId, sv, clientId, redirectUri, codeChallenge, state }) {
    if (typeof token !== 'string' || !token) return false;
    const parts = token.split('.');
    if (parts.length !== 4) return false;
    const [expStr, nonce, bind, sig] = parts;
    if (!expStr || !nonce || !bind || !sig) return false;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp <= Date.now()) return false;
    const payload = `${expStr}.${nonce}.${bind}`;
    const expectedSig = crypto.createHmac('sha256', secret).update('oauth-consent:' + payload).digest('base64url');
    if (!timingEqualStr(sig, expectedSig)) return false;
    const expectedBind = sha256Hex(JSON.stringify([
      String(userId),
      Number(sv || 0),
      String(clientId),
      String(redirectUri),
      String(codeChallenge),
      String(state || ''),
    ]));
    return timingEqualStr(bind, expectedBind);
  }

  function validateAuthorizeClientAndRedirect(state, clientId, redirectUri) {
    if (!clientId || typeof clientId !== 'string') {
      return { error: 'missing client_id' };
    }
    if (!redirectUri || typeof redirectUri !== 'string') {
      return { error: 'missing redirect_uri' };
    }
    if (clientId === PUBLIC_OAUTH_CLIENT_ID) {
      if (!isAllowedPublicRedirectUri(redirectUri)) {
        return { error: 'redirect_uri is not allowed for the public client' };
      }
      return {
        client: null,
        clientId: PUBLIC_OAUTH_CLIENT_ID,
        clientName: 'openGym Nutrition Assistant',
        redirectUri,
      };
    }
    const client = state.clients.find(c => c.clientId === clientId);
    if (!client) {
      return { error: 'unknown client_id' };
    }
    if (!Array.isArray(client.redirectUris) || !client.redirectUris.includes(redirectUri)) {
      return { error: 'redirect_uri does not match registered client' };
    }
    return {
      client,
      clientId: client.clientId,
      clientName: client.clientName || 'OAuth Client',
      redirectUri,
    };
  }

  function validatePkceAndResponseType({ responseType, codeChallengeMethod, codeChallenge }) {
    if (responseType !== 'code') return 'unsupported response_type';
    if (codeChallengeMethod !== 'S256') return 'code_challenge_method must be S256';
    if (typeof codeChallenge !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
      return 'invalid code_challenge';
    }
    return null;
  }

  function authenticateClient(state, req, body) {
    const basic = parseBasicAuth(req);
    if (basic?.invalid) return { error: 'invalid basic authorization header' };

    const bodyClientId = typeof body?.client_id === 'string' ? body.client_id : '';
    const bodySecret = typeof body?.client_secret === 'string' ? body.client_secret : '';

    if (basic && bodyClientId && basic.clientId !== bodyClientId) {
      return { error: 'conflicting client_id' };
    }

    const clientId = basic ? basic.clientId : bodyClientId;
    const clientSecret = basic ? basic.clientSecret : bodySecret;
    const authMethodUsed = basic ? 'basic' : (bodySecret ? 'post' : 'none');

    if (!clientId) return { error: 'missing client_id' };

    if (clientId === PUBLIC_OAUTH_CLIENT_ID) {
      if (clientSecret) return { error: 'public client cannot authenticate with secret' };
      return { client: null, clientId: PUBLIC_OAUTH_CLIENT_ID, clientName: 'openGym Nutrition Assistant' };
    }

    const client = state.clients.find(c => c.clientId === clientId);
    if (!client) return { error: 'unknown client' };

    const expectedMethod = client.tokenEndpointAuthMethod || 'none';
    if (expectedMethod === 'none') {
      if (clientSecret) return { error: 'unexpected client_secret for public client' };
      return { client, clientId: client.clientId, clientName: client.clientName };
    }
    if (expectedMethod === 'client_secret_basic' && authMethodUsed !== 'basic') {
      return { error: 'client_secret_basic required' };
    }
    if (expectedMethod === 'client_secret_post' && authMethodUsed !== 'post') {
      return { error: 'client_secret_post required' };
    }
    if (!clientSecret || !client.clientSecretHash || !timingEqualStr(sha256Hex(clientSecret), client.clientSecretHash)) {
      return { error: 'invalid client_secret' };
    }
    return { client, clientId: client.clientId, clientName: client.clientName };
  }

  function wwwAuthenticateHeader() {
    return `Bearer realm="openGym Nutrition", resource_metadata="${canonicalOrigin}/.well-known/oauth-protected-resource", scope="${SCOPE_READ_WRITE}"`;
  }

  function authenticateBearer(req) {
    const authHeader = typeof req?.headers?.authorization === 'string' ? req.headers.authorization.trim() : '';
    const m = /^Bearer\s+(\S+)$/i.exec(authHeader);
    if (!m) return null;
    const raw = m[1];
    const isPersonal = raw.startsWith('og_nutr_');
    const isOAuth = raw.startsWith('og_oa_');
    if (!isPersonal && !isOAuth) return null;

    const { exists, state } = readState(dataDir);
    if (!exists) return null;

    const hash = sha256Hex(raw);
    const now = Date.now();
    const rec = isPersonal
      ? state.tokens.find(t => timingEqualStr(t.tokenHash, hash))
      : state.grants.find(g => timingEqualStr(g.accessTokenHash, hash));

    if (!rec) return null;

    if (isPersonal) {
      if (rec.expiresAt != null && rec.expiresAt <= now) return null;
    } else {
      if (!rec.accessExpiresAt || rec.accessExpiresAt <= now) return null;
    }

    const user = resolveUsers().find(u => u.id === rec.userId);
    if (!user || user.disabled || (user.sv || 0) !== rec.sv) return null;

    if (!rec.lastUsedAt || (now - rec.lastUsedAt) >= LAST_USED_THROTTLE_MS) {
      rec.lastUsedAt = now;
      writeState(dataDir, state);
    }

    const scopeString = rec.scope || SCOPE_READ_WRITE;
    const scopes = scopeString.split(/\s+/).filter(Boolean);
    const exp = isPersonal
      ? (typeof rec.expiresAt === 'number' ? rec.expiresAt : (now + NON_EXPIRING_MS))
      : rec.accessExpiresAt;

    return {
      user,
      scopeSet: new Set(scopes),
      scopeString,
      kind: isPersonal ? 'personal' : 'oauth',
      record: isPersonal ? publicTokenView(rec) : publicGrantView(rec),
      exp,
    };
  }

  function listUserAuth(userId) {
    const { state } = readState(dataDir);
    const tokens = state.tokens
      .filter(t => t.userId === userId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(publicTokenView);
    const oauthGrants = state.grants
      .filter(g => g.userId === userId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(publicGrantView);

    return {
      serverOrigin: canonicalOrigin,
      mcpUrl,
      openApiUrl,
      oauthClientId: PUBLIC_OAUTH_CLIENT_ID,
      tokens,
      oauthGrants,
    };
  }

  function createPersonalToken(user, { name, scope, expiresInDays } = {}, req = null) {
    const trimmedName = typeof name === 'string' ? name.trim() : '';
    if (!trimmedName || trimmedName.length > 80) {
      throw Object.assign(new Error('token name must be 1 to 80 characters'), {
        status: 400,
        code: 'invalid-token-name',
      });
    }
    const normalizedScope = normalizePersonalScope(scope);

    let expiresAt = null;
    const now = Date.now();
    if (expiresInDays !== undefined && expiresInDays !== null && expiresInDays !== '') {
      const days = typeof expiresInDays === 'number' ? expiresInDays : Number(expiresInDays);
      if (typeof expiresInDays === 'boolean' || !Number.isInteger(days) || days < 1 || days > 3650) {
        throw Object.assign(new Error('expiresInDays must be an integer between 1 and 3650'), {
          status: 400,
          code: 'invalid-expiry',
        });
      }
      expiresAt = now + days * 24 * 3600 * 1000;
    }

    const { state } = readState(dataDir);
    const userTokens = state.tokens.filter(t => t.userId === user.id);
    if (userTokens.length >= MAX_TOKENS_PER_USER) {
      throw Object.assign(new Error('token limit reached (max 20)'), {
        status: 409,
        code: 'ai-token-limit',
      });
    }

    const raw = 'og_nutr_' + crypto.randomBytes(32).toString('base64url');
    const rec = {
      id: 'tok_' + crypto.randomBytes(12).toString('hex'),
      userId: user.id,
      sv: user.sv || 0,
      name: trimmedName,
      prefix: raw.slice(0, 14),
      tokenHash: sha256Hex(raw),
      scope: normalizedScope,
      createdAt: now,
      lastUsedAt: null,
      expiresAt,
    };

    state.tokens.push(rec);
    writeState(dataDir, state);
    safeAudit(req, 'ai.token.create', { user, msg: rec.id });

    return {
      token: raw,
      record: publicTokenView(rec),
    };
  }

  function revokeUserAuth(user, id, req = null) {
    if (!user || !id || typeof id !== 'string') return false;
    const { exists, state } = readState(dataDir);
    if (!exists) return false;

    const tokIdx = state.tokens.findIndex(t => t.id === id && t.userId === user.id);
    if (tokIdx >= 0) {
      state.tokens.splice(tokIdx, 1);
      writeState(dataDir, state);
      safeAudit(req, 'ai.token.revoke', { user, msg: id });
      return true;
    }

    const grantIdx = state.grants.findIndex(g => g.id === id && g.userId === user.id);
    if (grantIdx >= 0) {
      state.grants.splice(grantIdx, 1);
      writeState(dataDir, state);
      safeAudit(req, 'ai.oauth.revoke', { user, msg: id });
      return true;
    }

    return false;
  }

  function clearUser(userId) {
    if (!userId) return false;
    for (const [code, rec] of authCodes) {
      if (rec.userId === userId) authCodes.delete(code);
    }
    return clearUserAiAuthFile(dataDir, userId);
  }

  const protectedResourceMetadata = (_req, res) => {
    respondJson(res, 200, {
      resource: mcpUrl,
      authorization_servers: [canonicalOrigin],
      scopes_supported: [SCOPE_READ, SCOPE_WRITE],
      bearer_methods_supported: ['header'],
      resource_name: 'openGym Nutrition',
      resource_documentation: openApiUrl,
    });
  };

  const authorizationServerMetadata = (_req, res) => {
    respondJson(res, 200, {
      issuer: canonicalOrigin,
      authorization_endpoint: `${canonicalOrigin}/api/oauth/authorize`,
      token_endpoint: `${canonicalOrigin}/api/oauth/token`,
      revocation_endpoint: `${canonicalOrigin}/api/oauth/revoke`,
      registration_endpoint: `${canonicalOrigin}/api/oauth/register`,
      scopes_supported: [SCOPE_READ, SCOPE_WRITE],
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      code_challenge_methods_supported: ['S256'],
      service_documentation: openApiUrl,
    });
  };

  async function handleRegister(req, res) {
    const wait = registerWindow.take(resolveAddr(req));
    if (wait) {
      req.resume();
      return respondJson(
        res,
        429,
        { error: 'too_many_requests', error_description: 'rate limit exceeded', retryAfter: wait },
        { 'Retry-After': String(wait) }
      );
    }

    let body;
    try {
      body = await readOAuthBody(req, { allowedTypes: ['json'] });
    } catch (err) {
      if (err?.clientGone) throw err;
      return respondJson(res, err.status || 400, {
        error: 'invalid_client_metadata',
        error_description: err.message,
      });
    }

    const redirectUris = body.redirect_uris;
    if (!Array.isArray(redirectUris) || redirectUris.length < 1 || redirectUris.length > MAX_REDIRECT_URIS) {
      return respondJson(res, 400, {
        error: 'invalid_redirect_uri',
        error_description: 'redirect_uris must contain 1 to 10 URIs',
      });
    }
    const cleanUris = [];
    for (const uri of redirectUris) {
      if (!isAllowedRegisteredRedirectUri(uri)) {
        return respondJson(res, 400, {
          error: 'invalid_redirect_uri',
          error_description: 'invalid or disallowed redirect_uri',
        });
      }
      if (!cleanUris.includes(uri)) cleanUris.push(uri);
    }

    const authMethod = body.token_endpoint_auth_method ?? 'none';
    if (!['none', 'client_secret_post', 'client_secret_basic'].includes(authMethod)) {
      return respondJson(res, 400, {
        error: 'invalid_client_metadata',
        error_description: 'unsupported token_endpoint_auth_method',
      });
    }

    if (body.grant_types !== undefined && (!Array.isArray(body.grant_types) || !body.grant_types.includes('authorization_code'))) {
      return respondJson(res, 400, {
        error: 'invalid_client_metadata',
        error_description: 'grant_types must include authorization_code',
      });
    }
    if (body.response_types !== undefined && (!Array.isArray(body.response_types) || !body.response_types.includes('code'))) {
      return respondJson(res, 400, {
        error: 'invalid_client_metadata',
        error_description: 'response_types must include code',
      });
    }

    const rawName = typeof body.client_name === 'string' ? body.client_name.trim() : '';
    const clientName = (rawName || 'OAuth Client').slice(0, 80);

    const { state } = readState(dataDir);
    if (state.clients.length >= MAX_CLIENTS) {
      const usedClientIds = new Set(state.grants.map(g => g.clientId));
      const ranked = state.clients
        .map((c, idx) => ({
          idx,
          used: usedClientIds.has(c.clientId) ? 1 : 0,
          ts: c.lastUsedAt ?? c.createdAt ?? 0,
        }))
        .sort((a, b) => (a.used - b.used) || (a.ts - b.ts));
      const removeCount = state.clients.length - MAX_CLIENTS + 1;
      const toRemove = new Set(ranked.slice(0, removeCount).map(x => x.idx));
      state.clients = state.clients.filter((_, idx) => !toRemove.has(idx));
    }

    const now = Date.now();
    const clientId = 'cli_' + crypto.randomBytes(12).toString('hex');
    let clientSecret = null;
    let clientSecretHash = null;
    if (authMethod !== 'none') {
      clientSecret = 'og_cs_' + crypto.randomBytes(32).toString('base64url');
      clientSecretHash = sha256Hex(clientSecret);
    }

    const client = {
      clientId,
      clientName,
      redirectUris: cleanUris,
      tokenEndpointAuthMethod: authMethod,
      clientSecretHash,
      createdAt: now,
      lastUsedAt: null,
    };

    state.clients.push(client);
    writeState(dataDir, state);
    safeAudit(req, 'ai.oauth.register', { msg: clientId });

    return respondJson(res, 201, {
      client_id: client.clientId,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(now / 1000),
      client_name: client.clientName,
      redirect_uris: client.redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: client.tokenEndpointAuthMethod,
    });
  }

  function handleAuthorizeGet(req, res) {
    const nonce = crypto.randomBytes(16).toString('base64url');
    const url = new URL(req.url, 'http://x');
    const params = url.searchParams;

    const clientId = params.get('client_id') || '';
    const redirectUri = params.get('redirect_uri') || '';
    const responseType = params.get('response_type') || '';
    const codeChallengeMethod = params.get('code_challenge_method') || '';
    const codeChallenge = params.get('code_challenge') || '';
    const stateParam = params.get('state') || '';
    const requestedScope = normalizeOAuthScope(params.get('scope') || '');

    const { state: store } = readState(dataDir);
    const validated = validateAuthorizeClientAndRedirect(store, clientId, redirectUri);
    if (validated.error) {
      return htmlResponse(res, 400, renderErrorHtml({ message: validated.error, nonce }), nonce);
    }

    const pkceErr = validatePkceAndResponseType({ responseType, codeChallengeMethod, codeChallenge });
    if (pkceErr) {
      return htmlResponse(res, 400, renderErrorHtml({ message: pkceErr, nonce }), nonce);
    }

    const redirectOrigin = formatRedirectOrigin(validated.redirectUri);
    const user = resolveSession(req);
    if (!user) {
      const pwEnabled = typeof passwordLoginEnabled === 'function' ? !!passwordLoginEnabled() : false;
      return htmlResponse(
        res,
        200,
        renderLoginHtml({
          clientName: validated.clientName,
          redirectOrigin,
          passwordEnabled: pwEnabled,
          nonce,
        }),
        nonce
      );
    }

    const csrf = signConsentCsrf({
      userId: user.id,
      sv: user.sv || 0,
      clientId: validated.clientId,
      redirectUri: validated.redirectUri,
      codeChallenge,
      state: stateParam,
    });

    return htmlResponse(
      res,
      200,
      renderConsentHtml({
        user,
        clientId: validated.clientId,
        clientName: validated.clientName,
        redirectUri: validated.redirectUri,
        redirectOrigin,
        codeChallenge,
        state: stateParam,
        requestedScope,
        csrf,
        nonce,
      }),
      nonce
    );
  }

  async function handleAuthorizePost(req, res) {
    let body;
    try {
      body = await readOAuthBody(req, { allowedTypes: ['form', 'json'] });
    } catch (err) {
      if (err?.clientGone) throw err;
      return respondJson(res, err.status || 400, { error: 'invalid_request', error_description: err.message });
    }

    const user = resolveSession(req);
    if (!user) {
      return respondJson(res, 401, { error: 'not signed in', code: 'not-signed-in' });
    }

    const clientId = typeof body.client_id === 'string' ? body.client_id : '';
    const redirectUri = typeof body.redirect_uri === 'string' ? body.redirect_uri : '';
    const responseType = typeof body.response_type === 'string' ? body.response_type : '';
    const codeChallengeMethod = typeof body.code_challenge_method === 'string' ? body.code_challenge_method : '';
    const codeChallenge = typeof body.code_challenge === 'string' ? body.code_challenge : '';
    const stateParam = typeof body.state === 'string' ? body.state : '';
    const csrf = typeof body.csrf === 'string' ? body.csrf : '';
    const action = typeof body.action === 'string' ? body.action : '';

    const { state: store } = readState(dataDir);
    const validated = validateAuthorizeClientAndRedirect(store, clientId, redirectUri);
    if (validated.error) {
      return respondJson(res, 400, { error: 'invalid_request', error_description: validated.error });
    }

    const pkceErr = validatePkceAndResponseType({ responseType, codeChallengeMethod, codeChallenge });
    if (pkceErr) {
      return respondJson(res, 400, { error: 'invalid_request', error_description: pkceErr });
    }

    const csrfValid = verifyConsentCsrf(csrf, {
      userId: user.id,
      sv: user.sv || 0,
      clientId: validated.clientId,
      redirectUri: validated.redirectUri,
      codeChallenge,
      state: stateParam,
    });
    if (!csrfValid) {
      return respondJson(res, 403, { error: 'invalid or expired consent token', code: 'invalid-csrf' });
    }

    const target = new URL(validated.redirectUri);
    if (action === 'deny') {
      target.searchParams.set('error', 'access_denied');
      if (stateParam) target.searchParams.set('state', stateParam);
      res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' });
      return res.end();
    }

    if (action !== 'approve') {
      return respondJson(res, 400, { error: 'invalid_request', error_description: 'invalid action' });
    }

    const grantedScope = normalizeOAuthScope(body.scope || '');
    const code = putAuthCode({
      userId: user.id,
      sv: user.sv || 0,
      clientId: validated.clientId,
      clientName: validated.clientName,
      redirectUri: validated.redirectUri,
      codeChallenge,
      scope: grantedScope,
    });

    safeAudit(req, 'ai.oauth.authorize', { user, msg: `${validated.clientId} (${grantedScope})` });

    target.searchParams.set('code', code);
    if (stateParam) target.searchParams.set('state', stateParam);
    res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' });
    return res.end();
  }

  async function handleToken(req, res) {
    let body;
    try {
      body = await readOAuthBody(req, { allowedTypes: ['form', 'json'] });
    } catch (err) {
      if (err?.clientGone) throw err;
      return respondJson(res, err.status || 400, { error: 'invalid_request', error_description: err.message });
    }

    const grantType = typeof body.grant_type === 'string' ? body.grant_type : '';
    const { state } = readState(dataDir);

    if (grantType === 'authorization_code') {
      const rawCode = typeof body.code === 'string' ? body.code : '';
      // Strictly single-use: delete immediately on lookup even if later checks fail.
      const codeRec = takeAuthCode(rawCode);

      const auth = authenticateClient(state, req, body);
      if (auth.error) {
        return respondJson(res, 401, { error: 'invalid_client', error_description: auth.error });
      }
      if (!codeRec) {
        return respondJson(res, 400, { error: 'invalid_grant', error_description: 'invalid or expired authorization code' });
      }
      if (auth.clientId !== codeRec.clientId) {
        return respondJson(res, 400, { error: 'invalid_grant', error_description: 'client_id mismatch' });
      }

      const redirectUri = typeof body.redirect_uri === 'string' ? body.redirect_uri : '';
      if (redirectUri !== codeRec.redirectUri) {
        return respondJson(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
      }

      const codeVerifier = typeof body.code_verifier === 'string' ? body.code_verifier : '';
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)) {
        return respondJson(res, 400, { error: 'invalid_grant', error_description: 'invalid code_verifier' });
      }
      const computedChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
      if (!timingEqualStr(computedChallenge, codeRec.codeChallenge)) {
        return respondJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
      }

      const user = resolveUsers().find(u => u.id === codeRec.userId);
      if (!user || user.disabled || (user.sv || 0) !== codeRec.sv) {
        return respondJson(res, 400, { error: 'invalid_grant', error_description: 'user session invalid' });
      }

      const now = Date.now();
      const userGrants = state.grants.filter(g => g.userId === user.id);
      if (userGrants.length >= MAX_GRANTS_PER_USER) {
        const sortedOldest = userGrants
          .slice()
          .sort((a, b) => ((a.lastUsedAt ?? a.createdAt) - (b.lastUsedAt ?? b.createdAt)));
        const evictIds = new Set(sortedOldest.slice(0, userGrants.length - MAX_GRANTS_PER_USER + 1).map(g => g.id));
        state.grants = state.grants.filter(g => !evictIds.has(g.id));
      }

      const accessToken = 'og_oa_' + crypto.randomBytes(32).toString('base64url');
      const refreshToken = 'og_or_' + crypto.randomBytes(32).toString('base64url');
      const grant = {
        id: 'grt_' + crypto.randomBytes(12).toString('hex'),
        userId: user.id,
        sv: user.sv || 0,
        clientId: auth.clientId,
        clientName: auth.clientName,
        scope: codeRec.scope,
        accessTokenHash: sha256Hex(accessToken),
        refreshTokenHash: sha256Hex(refreshToken),
        createdAt: now,
        lastUsedAt: null,
        accessExpiresAt: now + ACCESS_TTL_MS,
        refreshExpiresAt: now + REFRESH_TTL_MS,
      };

      state.grants.push(grant);
      if (auth.client) auth.client.lastUsedAt = now;
      writeState(dataDir, state);
      safeAudit(req, 'ai.oauth.token', { user, msg: `${auth.clientId} ${grant.id}` });

      return respondJson(res, 200, {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: Math.floor(ACCESS_TTL_MS / 1000),
        refresh_token: refreshToken,
        scope: grant.scope,
      });
    }

    if (grantType === 'refresh_token') {
      const auth = authenticateClient(state, req, body);
      if (auth.error) {
        return respondJson(res, 401, { error: 'invalid_client', error_description: auth.error });
      }

      const rawRefresh = typeof body.refresh_token === 'string' ? body.refresh_token : '';
      if (!rawRefresh.startsWith('og_or_')) {
        return respondJson(res, 400, { error: 'invalid_grant', error_description: 'invalid refresh_token' });
      }

      const refreshHash = sha256Hex(rawRefresh);
      const grant = state.grants.find(g => timingEqualStr(g.refreshTokenHash, refreshHash));
      if (!grant || grant.clientId !== auth.clientId) {
        return respondJson(res, 400, { error: 'invalid_grant', error_description: 'invalid refresh_token' });
      }

      const now = Date.now();
      if (!grant.refreshExpiresAt || grant.refreshExpiresAt <= now) {
        return respondJson(res, 400, { error: 'invalid_grant', error_description: 'refresh_token expired' });
      }

      const user = resolveUsers().find(u => u.id === grant.userId);
      if (!user || user.disabled || (user.sv || 0) !== grant.sv) {
        return respondJson(res, 400, { error: 'invalid_grant', error_description: 'user session invalid' });
      }

      const accessToken = 'og_oa_' + crypto.randomBytes(32).toString('base64url');
      const refreshToken = 'og_or_' + crypto.randomBytes(32).toString('base64url');
      grant.accessTokenHash = sha256Hex(accessToken);
      grant.refreshTokenHash = sha256Hex(refreshToken);
      grant.accessExpiresAt = now + ACCESS_TTL_MS;
      grant.refreshExpiresAt = now + REFRESH_TTL_MS;
      grant.lastUsedAt = now;
      if (auth.client) auth.client.lastUsedAt = now;
      writeState(dataDir, state);
      safeAudit(req, 'ai.oauth.refresh', { user, msg: `${auth.clientId} ${grant.id}` });

      return respondJson(res, 200, {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: Math.floor(ACCESS_TTL_MS / 1000),
        refresh_token: refreshToken,
        scope: grant.scope,
      });
    }

    return respondJson(res, 400, { error: 'unsupported_grant_type' });
  }

  async function handleRevoke(req, res) {
    let body;
    try {
      body = await readOAuthBody(req, { allowedTypes: ['form', 'json'] });
    } catch (err) {
      if (err?.clientGone) throw err;
      return respondJson(res, err.status || 400, { error: 'invalid_request', error_description: err.message });
    }

    const { exists, state } = readState(dataDir);
    const basic = parseBasicAuth(req);
    if (basic?.invalid) {
      return respondJson(res, 401, { error: 'invalid_client', error_description: 'invalid basic header' });
    }

    const hasClientId = Boolean(basic || (typeof body.client_id === 'string' && body.client_id));
    let authClient = null;
    if (hasClientId) {
      const auth = authenticateClient(state, req, body);
      if (auth.error) {
        return respondJson(res, 401, { error: 'invalid_client', error_description: auth.error });
      }
      authClient = auth;
    }

    const rawToken = typeof body.token === 'string' ? body.token : '';
    if (exists && rawToken) {
      const hash = sha256Hex(rawToken);
      const idx = state.grants.findIndex(
        g => timingEqualStr(g.accessTokenHash, hash) || timingEqualStr(g.refreshTokenHash, hash)
      );
      if (idx >= 0) {
        const grant = state.grants[idx];
        const registered = state.clients.find(c => c.clientId === grant.clientId);
        const isConfidential = registered && (registered.tokenEndpointAuthMethod || 'none') !== 'none';
        const allowed = authClient
          ? authClient.clientId === grant.clientId
          : !isConfidential;
        if (allowed) {
          state.grants.splice(idx, 1);
          writeState(dataDir, state);
          safeAudit(req, 'ai.oauth.revoke', { uid: grant.userId, msg: `${grant.clientId} ${grant.id}` });
        }
      }
    }

    return respondJson(res, 200, {});
  }

  const oauthRoutes = {
    'GET /.well-known/oauth-protected-resource': protectedResourceMetadata,
    'GET /.well-known/oauth-protected-resource/api/nutrition/mcp': protectedResourceMetadata,
    'GET /api/oauth/protected-resource': protectedResourceMetadata,
    'GET /.well-known/oauth-authorization-server': authorizationServerMetadata,
    'GET /.well-known/openid-configuration': authorizationServerMetadata,
    'GET /api/oauth/authorization-server': authorizationServerMetadata,
    'POST /api/oauth/register': handleRegister,
    'GET /api/oauth/authorize': handleAuthorizeGet,
    'POST /api/oauth/authorize': handleAuthorizePost,
    'POST /api/oauth/token': handleToken,
    'POST /api/oauth/revoke': handleRevoke,
  };

  return {
    canonicalOrigin,
    mcpUrl,
    openApiUrl,
    wwwAuthenticateHeader,
    authenticateBearer,
    listUserAuth,
    createPersonalToken,
    revokeUserAuth,
    clearUser,
    oauthRoutes,
  };
}
