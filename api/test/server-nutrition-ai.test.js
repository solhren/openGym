import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { boundPort } from './helpers.mjs';
import { origin, scope } from './nutrition-fixtures.mjs';
import { createNutritionLocalStore } from '../../frontend/src/lib/nutrition/local-store.js';
import { nutritionIdbBackend } from '../../frontend/src/lib/nutrition/local-store-idb.js';
import { transactionalIdb } from '../../frontend/src/lib/nutrition/local-storage.test-util.js';
import { createNutritionSync } from '../../frontend/src/lib/nutrition/sync.js';

let missing;
try {
  for (const name of ['@simplewebauthn/server', 'web-push', 'undici']) import.meta.resolve(name);
} catch (error) {
  missing = 'Locked API npm dependencies are unavailable: ' + error.code;
}
const requireHttp = process.env.NUTRITION_REQUIRE_HTTP_TESTS === '1';
const testOptions = { skip: !requireHttp && missing };

async function startRealServer(t) {
  if (missing) throw new Error(missing);
  const probe = http.createServer();
  try {
    await new Promise((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', resolve);
    });
    await new Promise(resolve => probe.close(resolve));
  } catch (error) {
    if (!requireHttp && ['EPERM', 'EACCES'].includes(error.code)) {
      t.skip(`Loopback sockets unavailable: ${error.code}`);
      return null;
    }
    throw error;
  }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gym-nutrition-ai-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const secret = 'nutrition-ai-real-server-secret-value';
  fs.writeFileSync(path.join(dataDir, 'secret'), secret, { mode: 0o600 });
  fs.writeFileSync(
    path.join(dataDir, 'db.json'),
    JSON.stringify({
      users: [
        { id: 'alice', name: 'Alice', sv: 0 },
        { id: 'bob', name: 'Bob', sv: 0 },
      ],
      creds: [],
      subs: [],
      invites: [],
    }),
    { mode: 0o600 }
  );

  // Seed bodyweight + reminder timezone state for TDEE & default today resolution.
  const bodyweight = Array.from({ length: 12 }, (_, i) => ({
    d: `2026-10-${String(i * 2 + 1).padStart(2, '0')}`,
    w: 75 - i * 0.08,
    t: Date.now(),
  }));
  fs.writeFileSync(
    path.join(dataDir, 'state-alice.json'),
    JSON.stringify({
      unit: 'kg',
      reminder: { on: false, time: '08:00', tz: 'Europe/Paris' },
      bodyweight,
      routines: [],
      workouts: [],
    })
  );

  const child = spawn(process.execPath, ['server.js'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { ...process.env, PORT: '0', DATA_DIR: dataDir, ORIGIN: origin, RP_ID: 'gym.example.com' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGKILL'));
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  const base = `http://127.0.0.1:${await boundPort(child, () => log)}`;

  const signCookie = (uid = 'alice', exp = Date.now() + 86400000, version = 0) => {
    const payload = `${uid}:${exp}:${version}`;
    return payload + '.' + crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  };

  return { dataDir, base, signCookie, origin };
}

test('real server: OAuth 2.1 DCR + PKCE S256 consent + refresh rotation + MCP read/write + CAS mobile sync', testOptions, async t => {
  const srv = await startRealServer(t);
  if (!srv) return;
  const { base, signCookie } = srv;

  // Lazy auth store creation: no nutrition-ai-auth.json on boot before first AI setup.
  assert.equal(fs.existsSync(path.join(srv.dataDir, 'nutrition-ai-auth.json')), false);

  // 1. OAuth 2.1 Discovery & 401 challenge on /api/nutrition/mcp
  const prm = await (await fetch(base + '/.well-known/oauth-protected-resource')).json();
  assert.equal(prm.resource, `${origin}/api/nutrition/mcp`);
  assert.deepEqual(prm.authorization_servers, [origin]);

  const asm = await (await fetch(base + '/.well-known/oauth-authorization-server')).json();
  assert.equal(asm.authorization_endpoint, `${origin}/api/oauth/authorize`);
  assert.equal(asm.token_endpoint, `${origin}/api/oauth/token`);
  assert.equal(asm.registration_endpoint, `${origin}/api/oauth/register`);
  assert.ok(asm.code_challenge_methods_supported.includes('S256'));

  const unauthMcp = await fetch(base + '/api/nutrition/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
  });
  assert.equal(unauthMcp.status, 401);
  assert.match(unauthMcp.headers.get('www-authenticate') || '', /resource_metadata="https:\/\/gym\.example\.com\/\.well-known\/oauth-protected-resource"/);

  // 2. Dynamic Client Registration (RFC 7591)
  const regRes = await fetch(base + '/api/oauth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Claude',
      redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
      token_endpoint_auth_method: 'none',
    }),
  });
  assert.equal(regRes.status, 201);
  const reg = await regRes.json();
  assert.ok(reg.client_id);

  // 3. OAuth Consent page & PKCE authorization code flow
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const authParams = new URLSearchParams({
    response_type: 'code',
    client_id: reg.client_id,
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope: 'nutrition:read nutrition:write',
    state: 'xyz-state',
  });

  // Logged-out visitor receives Passkey sign-in HTML page
  const anonPage = await fetch(`${base}/api/oauth/authorize?${authParams}`);
  assert.equal(anonPage.status, 200);
  const anonHtml = await anonPage.text();
  assert.match(anonHtml, /passkey-btn/);

  // Signed-in user receives consent card with CSRF nonce
  const cookieHeader = `__Host-gymsid=${signCookie('alice')}`;
  const consentPage = await fetch(`${base}/api/oauth/authorize?${authParams}`, {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(consentPage.status, 200);
  const consentHtml = await consentPage.text();
  const csrfMatch = /name="csrf"\s+value="([^"]+)"/.exec(consentHtml);
  assert.ok(csrfMatch, 'consent HTML must include CSRF token');

  // Tampered CSRF rejected
  const badApprove = await fetch(`${base}/api/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Cookie: cookieHeader,
      Origin: origin,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      csrf: 'forged-csrf',
      client_id: reg.client_id,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz-state',
      scope: 'nutrition:read nutrition:write',
      action: 'approve',
    }).toString(),
  });
  assert.equal(badApprove.status, 403);

  // Valid approve -> 302 redirect with auth code
  const approveRes = await fetch(`${base}/api/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Cookie: cookieHeader,
      Origin: origin,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      csrf: csrfMatch[1],
      client_id: reg.client_id,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz-state',
      scope: 'nutrition:read nutrition:write',
      action: 'approve',
    }).toString(),
  });
  assert.equal(approveRes.status, 302);
  const callbackUrl = new URL(approveRes.headers.get('location'));
  assert.equal(callbackUrl.origin, 'https://claude.ai');
  assert.equal(callbackUrl.searchParams.get('state'), 'xyz-state');
  const code = callbackUrl.searchParams.get('code');
  assert.ok(code && code.startsWith('og_code_'));

  // Exchange auth code via form-urlencoded with PKCE S256
  const tokRes = await fetch(`${base}/api/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: reg.client_id,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      code,
      code_verifier: verifier,
    }).toString(),
  });
  assert.equal(tokRes.status, 200);
  const tok = await tokRes.json();
  assert.ok(tok.access_token.startsWith('og_oa_'));
  assert.ok(tok.refresh_token.startsWith('og_or_'));

  // Auth code cannot be replayed
  const replayRes = await fetch(`${base}/api/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: reg.client_id,
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      code,
      code_verifier: verifier,
    }).toString(),
  });
  assert.equal(replayRes.status, 400);

  // Refresh token rotates both tokens
  const refRes = await fetch(`${base}/api/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: reg.client_id,
      refresh_token: tok.refresh_token,
    }).toString(),
  });
  assert.equal(refRes.status, 200);
  const rotated = await refRes.json();
  assert.notEqual(rotated.access_token, tok.access_token);
  assert.notEqual(rotated.refresh_token, tok.refresh_token);

  // Old OAuth access token no longer authenticates
  const staleMcp = await fetch(base + '/api/nutrition/mcp', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tok.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(staleMcp.status, 401);

  // 4. MCP Streamable HTTP session lifecycle + tools
  const mcpCall = async (payload, sessionId = null) => {
    const res = await fetch(base + '/api/nutrition/mcp', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${rotated.access_token}`,
        'Content-Type': 'application/json',
        ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
      },
      body: JSON.stringify(payload),
    });
    return { res, sessionId: res.headers.get('mcp-session-id'), data: res.status === 202 ? null : await res.json() };
  };

  // Authenticated GET /api/nutrition/mcp -> 405 per Streamable HTTP spec
  const getMcp = await fetch(base + '/api/nutrition/mcp', {
    headers: { Authorization: `Bearer ${rotated.access_token}` },
  });
  assert.equal(getMcp.status, 405);

  const init = await mcpCall({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Claude', version: '1.0' } },
  });
  assert.equal(init.res.status, 200);
  assert.ok(init.sessionId);
  assert.equal(init.data.result.protocolVersion, '2025-06-18');
  assert.ok(init.data.result.capabilities.tools);

  const notif = await mcpCall({ jsonrpc: '2.0', method: 'notifications/initialized' }, init.sessionId);
  assert.equal(notif.res.status, 202);

  const listed = await mcpCall({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, init.sessionId);
  const toolNames = listed.data.result.tools.map(t => t.name);
  assert.ok(toolNames.includes('get_nutrition_day'));
  assert.ok(toolNames.includes('log_dishes'));
  assert.equal(listed.data.result.tools.find(t => t.name === 'get_nutrition_day').annotations.readOnlyHint, true);
  assert.equal(listed.data.result.tools.find(t => t.name === 'delete_dish_entry').annotations.destructiveHint, true);

  const toolCall = async (id, name, args) => {
    const r = await mcpCall({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, init.sessionId);
    assert.equal(r.res.status, 200);
    assert.equal(r.data.result.isError, false, r.data.result.content?.[0]?.text);
    return r.data.result.structuredContent;
  };

  // Set goals
  const goalRes = await toolCall(3, 'set_nutrition_goals', {
    mode: 'cut',
    start: '2026-10-01',
    targets: { kcal: 2200, protein: 160, carbs: 220, sugar: 45, fat: 70, fiber: 30 },
    waterTargetMl: 2800,
  });
  assert.equal(goalRes.goal.targets.kcal, 2200);

  // Save custom food & recipe
  const customFoodRes = await toolCall(4, 'save_personal_food', {
    name: 'Skyr Nature',
    brand: 'Siggi',
    reference: { amount: 100, unit: 'g' },
    nutrients: { kcal: 62, protein: 11, carbs: 4, sugar: 4, fat: 0.2, fiber: 0 },
    portions: [{ id: 'pot', label: 'Pot 150g', amount: 150, unit: 'g' }],
  });
  assert.equal(customFoodRes.food.name, 'Skyr Nature');

  // Log dishes: personal food + estimated dish (missing fiber)
  const logged = await toolCall(5, 'log_dishes', {
    date: '2026-10-12',
    meal: 'lunch',
    items: [
      { foodId: customFoodRes.food.id, amount: 1, unit: 'portion', portionId: 'pot' },
      { name: 'Poulet grillé et riz basmati', kcal: 640, protein: 48, carbs: 72, sugar: 3, fat: 14, note: 'estimé resto' },
    ],
  });
  assert.equal(logged.loggedEntries.length, 2);
  assert.equal(logged.day.knownTotals.kcal, 733);
  assert.equal(logged.day.totals.fiber, null);
  assert.equal(logged.day.knownTotals.fiber, 0);
  assert.equal(logged.day.missing.fiber, 1);
  assert.equal(logged.day.totals.sugar, 9);

  // Log water
  const waterRes = await toolCall(6, 'log_water', { date: '2026-10-12', ml: 500 });
  assert.equal(waterRes.hydration.waterMl, 500);
  assert.equal(waterRes.hydration.waterRemainingMl, 2300);

  // Cross-month update & delete
  const skyrEntryId = logged.loggedEntries[0].id;
  const moved = await toolCall(7, 'update_dish_entry', {
    id: skyrEntryId,
    date: '2026-11-02',
    meal: 'snack',
  });
  assert.equal(moved.day.date, '2026-11-02');
  assert.equal(moved.movedFromId, skyrEntryId);
  assert.notEqual(moved.entry.id, skyrEntryId);
  assert.ok(moved.day.meals.snack.entries.some(e => e.id === moved.entry.id));

  const dayOct = await toolCall(8, 'get_nutrition_day', { date: '2026-10-12' });
  assert.equal(dayOct.meals.lunch.entries.length, 1);

  const deleted = await toolCall(9, 'delete_dish_entry', { id: moved.entry.id });
  assert.equal(deleted.deleted, true);

  // Search & Summary/TDEE
  const searched = await toolCall(10, 'search_foods', { query: 'Skyr', includeCatalog: false });
  assert.ok(searched.items.some(i => i.id === customFoodRes.food.id));

  const summary = await toolCall(11, 'get_nutrition_summary', { days: 14, endDate: '2026-10-23' });
  assert.equal(summary.daily.length, 14);
  assert.equal(summary.daysCount, 14);
  assert.ok(summary.tdee);

  // 5. Mobile CAS Sync Interoperability: mobile client pulls all AI publications cleanly!
  const memory = transactionalIdb();
  const localStore = await createNutritionLocalStore({
    ...scope,
    deviceId: 'mobile-phone-1',
    backend: nutritionIdbBackend({ idb: memory.idb }),
  });
  t.after(() => localStore.close());
  const transport = async (route, opts = {}) => {
    const res = await fetch(base + route, {
      method: opts.method || 'GET',
      headers: {
        Cookie: cookieHeader,
        Origin: origin,
        'Content-Type': 'application/json',
      },
      ...(opts.body ? { body: opts.body } : {}),
    });
    const data = await res.json();
    if (!res.ok) throw Object.assign(new Error(data.error || 'http'), { status: res.status, data });
    return data;
  };
  const sync = createNutritionSync({
    store: localStore,
    transport,
    getSession: () => ({ userId: 'alice', serverOrigin: origin, epoch: 1 }),
  });
  const syncResult = await sync.run();
  assert.equal(syncResult.status, 'synced');
  const pulledDay = await localStore.readDay('2026-10-12');
  assert.equal(pulledDay.entries.length, 2); // 1 food entry + 1 water entry
  assert.ok(pulledDay.entries.some(e => e.snapshot.name === 'Poulet grillé et riz basmati'));
});

test('real server: ChatGPT OpenAPI 3.1 + Personal AI Tokens + read-only scope + revocation', testOptions, async t => {
  const srv = await startRealServer(t);
  if (!srv) return;
  const { base, signCookie } = srv;
  const cookieHeader = `__Host-gymsid=${signCookie('alice')}`;

  // 1. OpenAPI 3.1 schema publicly accessible for ChatGPT "Import from URL"
  const schemaRes = await fetch(base + '/api/nutrition/assistant/openapi.json');
  assert.equal(schemaRes.status, 200);
  const spec = await schemaRes.json();
  assert.equal(spec.openapi, '3.1.0');
  assert.equal(spec.servers[0].url, origin);
  assert.ok(spec.paths['/api/nutrition/assistant/entries'].post);

  // ChatGPT enforces a 300-char ceiling on operation descriptions/summaries
  for (const pathItem of Object.values(spec.paths)) {
    for (const op of Object.values(pathItem)) {
      assert.ok((op.description || '').length <= 300, `Description too long on ${op.operationId}`);
    }
  }

  // 2. UI Token Management requires openGym session cookie/bearer (401 without)
  assert.equal((await fetch(base + '/api/nutrition/ai-tokens')).status, 401);

  const createRw = await (await fetch(base + '/api/nutrition/ai-tokens', {
    method: 'POST',
    headers: { Cookie: cookieHeader, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'ChatGPT Plus', scope: 'nutrition:read nutrition:write' }),
  })).json();
  assert.ok(createRw.token.startsWith('og_nutr_'));

  const createRo = await (await fetch(base + '/api/nutrition/ai-tokens', {
    method: 'POST',
    headers: { Cookie: cookieHeader, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Viewer', scopes: 'nutrition:read' }),
  })).json();
  assert.ok(createRo.token.startsWith('og_nutr_'));
  assert.equal(createRo.record.scope, 'nutrition:read');

  // 3. ChatGPT REST Assistant log + read + read-only enforcement
  const logRes = await fetch(base + '/api/nutrition/assistant/entries', {
    method: 'POST',
    headers: { Authorization: `Bearer ${createRw.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      date: '2026-10-15',
      meal: 'breakfast',
      items: [{ name: 'Café au lait + Tartines', kcal: 320, protein: 9, carbs: 42, sugar: 8, fat: 11, fiber: 3 }],
    }),
  });
  assert.equal(logRes.status, 200);
  const loggedBody = await logRes.json();
  assert.equal(loggedBody.day.totals.kcal, 320);

  // Cookie authentication alone is NOT accepted on assistant bearer routes (only Bearer AI tokens!)
  const cookieRejected = await fetch(base + '/api/nutrition/assistant/day?date=2026-10-15', {
    headers: { Cookie: cookieHeader },
  });
  assert.equal(cookieRejected.status, 401);

  // Read-only token can read /day, cannot POST /entries
  const roRead = await fetch(base + '/api/nutrition/assistant/day?date=2026-10-15', {
    headers: { Authorization: `Bearer ${createRo.token}` },
  });
  assert.equal(roRead.status, 200);
  assert.equal((await roRead.json()).totals.kcal, 320);

  const roWrite = await fetch(base + '/api/nutrition/assistant/entries', {
    method: 'POST',
    headers: { Authorization: `Bearer ${createRo.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ date: '2026-10-15', meal: 'lunch', items: [{ name: 'Test', kcal: 100 }] }),
  });
  assert.equal(roWrite.status, 403);

  // 4. Token revocation removes token immediately
  const delTok = await fetch(`${base}/api/nutrition/ai-tokens/${createRo.record.id}`, {
    method: 'DELETE',
    headers: { Cookie: cookieHeader, Origin: origin },
  });
  assert.equal(delTok.status, 200);
  const roAfterRevoke = await fetch(base + '/api/nutrition/assistant/day?date=2026-10-15', {
    headers: { Authorization: `Bearer ${createRo.token}` },
  });
  assert.equal(roAfterRevoke.status, 401);

  // 5. "Sign out everywhere" invalidates remaining personal AI tokens too
  const logoutAll = await fetch(base + '/api/logout/all', {
    method: 'POST',
    headers: { Cookie: cookieHeader, Origin: origin, 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(logoutAll.status, 200);
  const rwAfterLogoutAll = await fetch(base + '/api/nutrition/assistant/day?date=2026-10-15', {
    headers: { Authorization: `Bearer ${createRw.token}` },
  });
  assert.equal(rwAfterLogoutAll.status, 401);
});
