import crypto from 'node:crypto';
import { MEALS, QUANTITY_UNITS } from './core/contracts.js';

const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze(['2025-06-18', '2025-03-26', '2024-11-05']);
const MAX_RPC_BODY_BYTES = 512 * 1024;

const NUTRIENT_PROPS = Object.freeze({
  kcal: { type: 'number', minimum: 0, description: 'Calories in kcal' },
  protein: { type: 'number', minimum: 0, description: 'Protein in grams' },
  carbs: { type: 'number', minimum: 0, description: 'Carbohydrates in grams' },
  fat: { type: 'number', minimum: 0, description: 'Total fat in grams' },
  fiber: { type: 'number', minimum: 0, description: 'Dietary fiber in grams' },
  sugar: { type: 'number', minimum: 0, description: 'Sugars in grams (cannot exceed carbs)' },
  saturatedFat: { type: 'number', minimum: 0, description: 'Saturated fat in grams (cannot exceed fat)' },
  sodium: { type: 'number', minimum: 0, description: 'Sodium in grams' },
});

const TOOLS = Object.freeze([
  {
    name: 'get_nutrition_day',
    description: 'Read a full nutrition day including meals, food entries, macro totals, remaining targets, active goal, and hydration.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        date: { type: 'string', description: 'ISO date YYYY-MM-DD (defaults to user today in their timezone)' },
        isTrainingDay: { type: 'boolean', description: 'Optional override for training-day target selection' },
      },
    },
    annotations: {
      title: 'Get Nutrition Day',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'get_nutrition_summary',
    description: 'Read multi-day nutrition trends, averages over logged days, recent bodyweight entries, dynamic TDEE estimate, and goal calibration.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        days: { type: 'integer', minimum: 1, maximum: 90, description: 'Number of days to summarize (1..90, default 14)' },
        endDate: { type: 'string', description: 'End ISO date YYYY-MM-DD (defaults to user today)' },
      },
    },
    annotations: {
      title: 'Get Nutrition Summary & TDEE',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'search_foods',
    description: 'Search personal custom/saved foods, recipes, recent meals, and optionally the food catalog by text query or barcode.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Search text (food or brand name)' },
        barcode: { type: 'string', description: 'EAN/UPC barcode digits (8 or 12-14 digits)' },
        meal: { type: 'string', enum: [...MEALS], description: 'Target meal used for habit ranking (default lunch)' },
        includeCatalog: { type: 'boolean', description: 'Also search external/local food catalog (default true)' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum results to return (1..50, default 15)' },
      },
    },
    annotations: {
      title: 'Search Foods & Recipes',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'log_dishes',
    description: 'Log 1 to 25 dishes into a meal using personal foodId/recipeId, barcode, or direct/estimated macros (with optional saveToPersonalFoods).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['meal', 'items'],
      properties: {
        date: { type: 'string', description: 'ISO date YYYY-MM-DD (defaults to user today)' },
        meal: { type: 'string', enum: [...MEALS], description: 'Target meal slot' },
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 25,
          description: 'Dishes to log',
          items: {
            type: 'object',
            properties: {
              foodId: { type: 'string', description: 'Existing personal or catalog food ID' },
              recipeId: { type: 'string', description: 'Existing recipe ID' },
              barcode: { type: 'string', description: 'Product barcode to look up and log' },
              amount: { type: 'number', exclusiveMinimum: 0, description: 'Quantity amount' },
              unit: { type: 'string', enum: [...QUANTITY_UNITS], description: 'Quantity unit' },
              portionId: { type: 'string', description: 'Portion ID when unit is portion' },
              name: { type: 'string', description: 'Dish name for quick-add or new personal food' },
              brand: { type: 'string', description: 'Optional brand name' },
              kcal: { type: 'number', minimum: 0, description: 'Calories for direct/estimated dish' },
              protein: NUTRIENT_PROPS.protein,
              carbs: NUTRIENT_PROPS.carbs,
              fat: NUTRIENT_PROPS.fat,
              fiber: NUTRIENT_PROPS.fiber,
              sugar: NUTRIENT_PROPS.sugar,
              saturatedFat: NUTRIENT_PROPS.saturatedFat,
              sodium: NUTRIENT_PROPS.sodium,
              referenceGrams: { type: 'number', exclusiveMinimum: 0, description: 'Reference mass/volume when saving a personal food' },
              saveToPersonalFoods: { type: 'boolean', description: 'Save direct dish into personal custom foods library' },
              note: { type: 'string', description: 'Optional entry note' },
            },
          },
        },
      },
    },
    annotations: {
      title: 'Log Dishes',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'update_dish_entry',
    description: 'Update an existing logged food entry (date, meal, note, quantity, or quick-add macros).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Food entry ID to update' },
        date: { type: 'string', description: 'New ISO date YYYY-MM-DD' },
        meal: { type: 'string', enum: [...MEALS], description: 'New meal slot' },
        note: { type: 'string', description: 'Updated note' },
        amount: { type: 'number', exclusiveMinimum: 0, description: 'New quantity amount' },
        unit: { type: 'string', enum: [...QUANTITY_UNITS], description: 'New quantity unit' },
        portionId: { type: 'string', description: 'New portionId when unit is portion' },
        quantity: {
          type: 'object',
          properties: {
            amount: { type: 'number', exclusiveMinimum: 0 },
            unit: { type: 'string', enum: [...QUANTITY_UNITS] },
            portionId: { type: 'string' },
          },
        },
        name: { type: 'string', description: 'Updated name (quick-add entries only)' },
        kcal: NUTRIENT_PROPS.kcal,
        protein: NUTRIENT_PROPS.protein,
        carbs: NUTRIENT_PROPS.carbs,
        fat: NUTRIENT_PROPS.fat,
        fiber: NUTRIENT_PROPS.fiber,
        sugar: NUTRIENT_PROPS.sugar,
      },
    },
    annotations: {
      title: 'Update Dish Entry',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'delete_dish_entry',
    description: 'Delete a logged food or water entry by ID.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Entry ID to delete' },
      },
    },
    annotations: {
      title: 'Delete Dish Entry',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'log_water',
    description: 'Log water intake in milliliters for a date.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['ml'],
      properties: {
        date: { type: 'string', description: 'ISO date YYYY-MM-DD (defaults to user today)' },
        ml: { type: 'number', exclusiveMinimum: 0, description: 'Water volume in milliliters (> 0)' },
      },
    },
    annotations: {
      title: 'Log Water Intake',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'save_personal_food',
    description: 'Create or update a personal custom food with nutrition facts and optional portions.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        id: { type: 'string', description: 'Existing custom food ID to update (omit to create new)' },
        name: { type: 'string', description: 'Food name' },
        brand: { type: 'string', description: 'Optional brand name' },
        barcode: { type: 'string', description: 'Optional barcode' },
        reference: {
          type: 'object',
          required: ['amount', 'unit'],
          properties: {
            amount: { type: 'number', exclusiveMinimum: 0 },
            unit: { type: 'string', enum: ['g', 'ml'] },
          },
          description: 'Reference mass or volume (default 100g)',
        },
        nutrients: {
          type: 'object',
          properties: NUTRIENT_PROPS,
          description: 'Nutrients per reference amount',
        },
        portions: {
          type: 'array',
          items: {
            type: 'object',
            required: ['label', 'amount', 'unit'],
            properties: {
              id: { type: 'string' },
              label: { type: 'string' },
              amount: { type: 'number', exclusiveMinimum: 0 },
              unit: { type: 'string', enum: ['g', 'ml'] },
            },
          },
        },
        densityGPerMl: { type: 'number', exclusiveMinimum: 0, description: 'Optional density in g/ml' },
      },
    },
    annotations: {
      title: 'Save Personal Food',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'save_recipe',
    description: 'Create or update a multi-ingredient recipe from personal foods or inline foods.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'ingredients'],
      properties: {
        id: { type: 'string', description: 'Existing recipe ID to update (omit to create new)' },
        name: { type: 'string', description: 'Recipe name' },
        yield: {
          type: 'object',
          required: ['servings'],
          properties: {
            servings: { type: 'number', exclusiveMinimum: 0, description: 'Number of servings produced' },
            grams: { type: 'number', exclusiveMinimum: 0, description: 'Optional cooked yield in grams' },
            ml: { type: 'number', exclusiveMinimum: 0, description: 'Optional cooked yield in milliliters' },
          },
        },
        ingredients: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              foodId: { type: 'string', description: 'Personal food ID' },
              food: { type: 'object', description: 'Inline Food object if not referencing foodId' },
              amount: { type: 'number', exclusiveMinimum: 0 },
              unit: { type: 'string', enum: [...QUANTITY_UNITS] },
              portionId: { type: 'string' },
              quantity: {
                type: 'object',
                properties: {
                  amount: { type: 'number', exclusiveMinimum: 0 },
                  unit: { type: 'string', enum: [...QUANTITY_UNITS] },
                  portionId: { type: 'string' },
                },
              },
            },
          },
        },
      },
    },
    annotations: {
      title: 'Save Recipe',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'set_nutrition_goals',
    description: 'Set nutrition and hydration goals for a date range, automatically closing overlapping prior goals.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['targets'],
      properties: {
        id: { type: 'string', description: 'Optional goal ID to update' },
        mode: { type: 'string', enum: ['custom', 'maintenance', 'bulk', 'cut'], description: 'Goal mode (default custom)' },
        start: { type: 'string', description: 'Start ISO date YYYY-MM-DD (defaults to user today)' },
        end: { type: ['string', 'null'], description: 'Optional end ISO date YYYY-MM-DD' },
        targets: {
          type: 'object',
          properties: NUTRIENT_PROPS,
          description: 'Base daily nutrient targets',
        },
        trainingTargets: {
          type: 'object',
          properties: NUTRIENT_PROPS,
          description: 'Optional training-day nutrient target overrides',
        },
        waterTargetMl: { type: 'number', exclusiveMinimum: 0, description: 'Optional daily hydration target in ml' },
      },
    },
    annotations: {
      title: 'Set Nutrition Goals',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
]);

const WRITE_TOOLS = new Set([
  'log_dishes',
  'update_dish_entry',
  'delete_dish_entry',
  'log_water',
  'save_personal_food',
  'save_recipe',
  'set_nutrition_goals',
]);

class RpcHttpError extends Error {
  constructor(status, rpcCode, message) {
    super(message);
    this.status = status;
    this.rpcCode = rpcCode;
  }
}

export async function readRpcBody(req, limit = MAX_RPC_BODY_BYTES) {
  const type = String(req.headers['content-type'] || '').toLowerCase();
  if (!/^application\/json(?:\s*;.*)?$/.test(type) || req.headers['content-encoding']) {
    req.resume();
    throw new RpcHttpError(415, -32600, 'Content-Type must be application/json');
  }

  const bytes = await new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', chunk => {
      size += chunk.length;
      if (over) {
        if (size > 2 * limit) req.destroy();
        return;
      }
      if (size > limit) {
        over = true;
        chunks.length = 0;
        reject(new RpcHttpError(413, -32600, 'Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!over) resolve(Buffer.concat(chunks));
    });
    req.on('error', err => reject(Object.assign(err, { clientGone: true })));
    req.on('aborted', () => reject(Object.assign(new Error('client aborted'), { clientGone: true })));
  });

  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new RpcHttpError(400, -32700, 'Invalid UTF-8');
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RpcHttpError(400, -32700, 'Parse error');
  }

  const isPlainObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) throw new RpcHttpError(400, -32600, 'Empty JSON-RPC batch');
    return parsed;
  }
  if (!isPlainObj(parsed)) {
    throw new RpcHttpError(400, -32600, 'Invalid JSON-RPC request');
  }
  return parsed;
}

function signSessionId(secret, uid) {
  const payload = Buffer.from(`${uid}:${Date.now()}:${crypto.randomBytes(8).toString('hex')}`, 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', String(secret)).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySessionId(secret, headerValue, uid) {
  if (typeof headerValue !== 'string' || !headerValue.includes('.')) return false;
  const parts = headerValue.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  const expected = crypto.createHmac('sha256', String(secret)).update(payload).digest('base64url');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    const decoded = Buffer.from(payload, 'base64url').toString('utf8');
    const [sessionUid] = decoded.split(':');
    return sessionUid === uid;
  } catch {
    return false;
  }
}

function hasWriteScope(auth) {
  if (auth?.scopeSet instanceof Set) return auth.scopeSet.has('nutrition:write');
  if (Array.isArray(auth?.scopes)) return auth.scopes.includes('nutrition:write');
  return false;
}

function rpcOk(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcErr(id, code, message, data) {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

/**
 * Creates MCP Streamable HTTP route handlers (`POST`, `GET`, `DELETE /api/nutrition/mcp`).
 */
export function createNutritionMcpRoutes({
  aiAuth,
  aiService,
  secret,
  json,
  version = '1.4.4',
}) {
  const authenticate = async (req, res) => {
    const auth = await aiAuth.authenticateBearer(req);
    const user = auth?.user ?? (auth?.uid ? { id: auth.uid, sv: auth.sv || 0 } : null);
    if (!auth || auth.ok === false || !user) {
      req.resume();
      const www = typeof aiAuth.wwwAuthenticateHeader === 'function'
        ? aiAuth.wwwAuthenticateHeader()
        : 'Bearer realm="openGym"';
      json(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': www });
      return null;
    }
    return { auth, user };
  };

  const invokeTool = async ({ name, args, user, auth }) => {
    const a = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    switch (name) {
      case 'get_nutrition_day':
        return aiService.getDay({ user, auth, date: a.date, isTrainingDay: a.isTrainingDay });
      case 'get_nutrition_summary':
        return aiService.getSummary({ user, auth, days: a.days, endDate: a.endDate });
      case 'search_foods':
        return aiService.searchFoods({
          user,
          auth,
          query: a.query,
          barcode: a.barcode,
          meal: a.meal,
          includeCatalog: a.includeCatalog,
          limit: a.limit,
        });
      case 'log_dishes':
        return aiService.logDishes({ user, auth, date: a.date, meal: a.meal, items: a.items });
      case 'update_dish_entry': {
        const { id, ...patch } = a;
        return aiService.updateEntry({ user, auth, id, patch });
      }
      case 'delete_dish_entry':
        return aiService.deleteEntry({ user, auth, id: a.id });
      case 'log_water':
        return aiService.logWater({ user, auth, date: a.date, ml: a.ml });
      case 'save_personal_food':
        return aiService.savePersonalFood({ user, auth, input: a });
      case 'save_recipe':
        return aiService.saveRecipe({ user, auth, input: a });
      case 'set_nutrition_goals':
        return aiService.setGoals({ user, auth, input: a });
      default:
        return null;
    }
  };

  const handleMessage = async (msg, { user, auth, responseHeaders }) => {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return rpcErr(msg?.id ?? null, -32600, 'Invalid Request');
    }

    const isNotification = !Object.hasOwn(msg, 'id') || msg.id === undefined;
    const { id, method, params } = msg;

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return isNotification ? null : rpcOk(id, {});
    }

    if (isNotification) {
      return null;
    }

    if (method === 'initialize') {
      const requestedVersion = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : SUPPORTED_PROTOCOL_VERSIONS[0];
      responseHeaders['Mcp-Session-Id'] = signSessionId(secret, user.id);
      return rpcOk(id, {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: 'opengym-nutrition',
          version,
        },
      });
    }

    if (method === 'ping') {
      return rpcOk(id, {});
    }

    if (method === 'tools/list') {
      return rpcOk(id, { tools: TOOLS });
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      if (typeof toolName !== 'string' || !TOOLS.some(t => t.name === toolName)) {
        return rpcErr(id, -32602, `Unknown tool: ${String(toolName ?? '')}`);
      }
      if (WRITE_TOOLS.has(toolName) && !hasWriteScope(auth)) {
        return rpcOk(id, {
          content: [{ type: 'text', text: 'Forbidden: token lacks nutrition:write scope' }],
          isError: true,
        });
      }
      try {
        const result = await invokeTool({ name: toolName, args: params?.arguments, user, auth });
        return rpcOk(id, {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
          isError: false,
        });
      } catch (error) {
        const text = error?.message || error?.code || 'Tool execution failed';
        return rpcOk(id, {
          content: [{ type: 'text', text }],
          isError: true,
        });
      }
    }

    return rpcErr(id, -32601, `Method not found: ${method}`);
  };

  return {
    'POST /api/nutrition/mcp': async (req, res) => {
      const authed = await authenticate(req, res);
      if (!authed) return;

      const sessionHeader = req.headers['mcp-session-id'];
      const responseHeaders = {};
      if (sessionHeader !== undefined) {
        if (!verifySessionId(secret, sessionHeader, authed.user.id)) {
          req.resume();
          return json(res, 404, { error: 'invalid session' });
        }
        responseHeaders['Mcp-Session-Id'] = sessionHeader;
      }

      let payload;
      try {
        payload = await readRpcBody(req, MAX_RPC_BODY_BYTES);
      } catch (error) {
        if (error?.clientGone) throw error;
        const status = error instanceof RpcHttpError ? error.status : 400;
        const rpcCode = error instanceof RpcHttpError ? error.rpcCode : -32700;
        return json(res, status, rpcErr(null, rpcCode, error?.message || 'Bad request'), responseHeaders);
      }

      if (Array.isArray(payload)) {
        const responses = [];
        for (const item of payload) {
          const reply = await handleMessage(item, { ...authed, responseHeaders });
          if (reply !== null) responses.push(reply);
        }
        if (responses.length === 0) {
          res.writeHead(202, { 'Cache-Control': 'no-store', ...responseHeaders });
          res.end();
          return;
        }
        return json(res, 200, responses, responseHeaders);
      }

      const reply = await handleMessage(payload, { ...authed, responseHeaders });
      if (reply === null) {
        res.writeHead(202, { 'Cache-Control': 'no-store', ...responseHeaders });
        res.end();
        return;
      }
      return json(res, 200, reply, responseHeaders);
    },

    'GET /api/nutrition/mcp': async (req, res) => {
      const authed = await authenticate(req, res);
      if (!authed) return;
      req.resume();
      return json(res, 405, { error: 'method not allowed' }, { Allow: 'POST, DELETE, OPTIONS' });
    },

    'DELETE /api/nutrition/mcp': async (req, res) => {
      const authed = await authenticate(req, res);
      if (!authed) return;
      req.resume();
      return json(res, 200, { ok: true });
    },
  };
}
