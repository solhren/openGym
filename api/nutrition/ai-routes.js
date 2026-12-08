import fs from 'node:fs';
import { nutritionExecutor, nutritionLimits } from './executor.js';
import { createAiAuth, clearUserAiAuthFile, PUBLIC_OAUTH_CLIENT_ID } from './ai-auth.js';
import { createNutritionAiService } from './ai-service.js';
import { createNutritionMcpRoutes } from './ai-mcp.js';
import { createNutritionOpenApiRoutes } from './ai-openapi.js';

const PACKAGE_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '1.4.4';
  } catch {
    return '1.4.4';
  }
})();

export { clearUserAiAuthFile, PUBLIC_OAUTH_CLIENT_ID };

/**
 * Registers all Nutrition AI connector routes:
 * - OAuth 2.1 metadata, DCR, consent flow, token & revocation endpoints
 * - Streamable HTTP MCP server (/api/nutrition/mcp) for Claude & Google Gemini
 * - ChatGPT Custom GPT Actions OpenAPI 3.1 schema & REST endpoints (/api/nutrition/assistant/*)
 * - Signed-in management endpoints (/api/nutrition/ai-tokens*)
 */
export function nutritionAiRoutes({
  dataDir,
  origin,
  secret,
  getUsers,
  readSession,
  readBody,
  readState,
  limitAddress,
  audit,
  json,
  passwordLoginEnabled = () => false,
  getCatalogRelay = () => null,
  executor = nutritionExecutor({ dataDir, limits: nutritionLimits() }),
  version = PACKAGE_VERSION,
}) {
  const aiAuth = createAiAuth({
    dataDir,
    origin,
    secret,
    getUsers,
    readSession,
    limitAddress,
    audit,
    json,
    passwordLoginEnabled,
  });

  const aiService = createNutritionAiService({
    executor,
    origin,
    readState,
    getCatalogRelay,
  });

  const mcpRoutes = createNutritionMcpRoutes({
    aiAuth,
    aiService,
    secret,
    json,
    version,
  });

  const openApiRoutes = createNutritionOpenApiRoutes({
    aiAuth,
    aiService,
    origin,
    json,
    readBody,
  });

  return {
    ...aiAuth.oauthRoutes,
    ...mcpRoutes,
    ...openApiRoutes,

    'GET /api/nutrition/ai-tokens': async (req, res) => {
      const user = readSession(req);
      if (!user) return json(res, 401, { error: 'not signed in' });
      return json(res, 200, aiAuth.listUserAuth(user.id));
    },

    'POST /api/nutrition/ai-tokens': async (req, res) => {
      const user = readSession(req);
      if (!user) return json(res, 401, { error: 'not signed in' });
      const body = await readBody(req);
      try {
        const created = aiAuth.createPersonalToken(
          user,
          {
            name: body.name,
            scope: Array.isArray(body.scopes) ? body.scopes.join(' ') : (body.scope ?? body.scopes),
            expiresInDays: body.expiresInDays,
          },
          req
        );
        return json(res, 200, created);
      } catch (err) {
        return json(res, Number.isInteger(err?.status) ? err.status : 400, {
          error: err?.message || 'invalid token request',
          ...(err?.code ? { code: err.code } : {}),
        });
      }
    },

    'DELETE /api/nutrition/ai-tokens/{id}': async (req, res) => {
      const user = readSession(req);
      if (!user) return json(res, 401, { error: 'not signed in' });
      const id = req.aiTokenId || new URL(req.url, 'http://x').searchParams.get('id') || '';
      const revoked = aiAuth.revokeUserAuth(user, id, req);
      if (!revoked) return json(res, 404, { error: 'token not found', code: 'not-found' });
      return json(res, 200, { ok: true, id });
    },
  };
}
