import { MEALS, QUANTITY_UNITS } from './core/contracts.js';

const NUTRIENT_SCHEMA_PROPS = Object.freeze({
  kcal: { type: 'number', minimum: 0, description: 'Calories in kcal' },
  protein: { type: 'number', minimum: 0, description: 'Protein in grams' },
  carbs: { type: 'number', minimum: 0, description: 'Carbohydrates in grams' },
  fat: { type: 'number', minimum: 0, description: 'Total fat in grams' },
  fiber: { type: 'number', minimum: 0, description: 'Dietary fiber in grams' },
  sugar: { type: 'number', minimum: 0, description: 'Sugars in grams (cannot exceed carbs)' },
  saturatedFat: { type: 'number', minimum: 0, description: 'Saturated fat in grams (cannot exceed fat)' },
  sodium: { type: 'number', minimum: 0, description: 'Sodium in grams' },
});

function buildOpenApiSpec(serverOrigin) {
  return {
    openapi: '3.1.0',
    info: {
      title: 'openGym Nutrition Assistant API',
      version: '1.0.0',
      description: 'Read and log nutrition entries, water intake, custom foods, recipes, and goals in openGym.',
    },
    servers: [{ url: serverOrigin }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'openGym personal AI bearer token',
        },
      },
      schemas: {
        Quantity: {
          type: 'object',
          properties: {
            amount: { type: 'number', exclusiveMinimum: 0 },
            unit: { type: 'string', enum: [...QUANTITY_UNITS] },
            portionId: { type: 'string' },
          },
          required: ['amount', 'unit'],
        },
        Nutrients: {
          type: 'object',
          properties: NUTRIENT_SCHEMA_PROPS,
        },
        DishItem: {
          type: 'object',
          properties: {
            foodId: { type: 'string', description: 'Personal or catalog food ID' },
            recipeId: { type: 'string', description: 'Personal recipe ID' },
            barcode: { type: 'string', description: 'Product barcode digits' },
            amount: { type: 'number', exclusiveMinimum: 0 },
            unit: { type: 'string', enum: [...QUANTITY_UNITS] },
            portionId: { type: 'string' },
            name: { type: 'string', description: 'Dish name for quick-add or new personal food' },
            brand: { type: 'string' },
            kcal: { type: 'number', minimum: 0 },
            protein: { type: 'number', minimum: 0 },
            carbs: { type: 'number', minimum: 0 },
            fat: { type: 'number', minimum: 0 },
            fiber: { type: 'number', minimum: 0 },
            sugar: { type: 'number', minimum: 0 },
            saturatedFat: { type: 'number', minimum: 0 },
            sodium: { type: 'number', minimum: 0 },
            referenceGrams: { type: 'number', exclusiveMinimum: 0 },
            saveToPersonalFoods: { type: 'boolean' },
            note: { type: 'string' },
          },
        },
      },
    },
    paths: {
      '/api/nutrition/assistant/day': {
        get: {
          operationId: 'getNutritionDay',
          summary: 'Get nutrition day details',
          description: 'Returns meals, entries, macro totals, remaining targets, active goal, and hydration for a date.',
          parameters: [
            { name: 'date', in: 'query', required: false, schema: { type: 'string' }, description: 'ISO date YYYY-MM-DD (defaults to user today)' },
            { name: 'isTrainingDay', in: 'query', required: false, schema: { type: 'boolean' }, description: 'Optional training-day override' },
          ],
          responses: {
            200: { description: 'Nutrition day summary', content: { 'application/json': { schema: { type: 'object' } } } },
            400: { description: 'Invalid date parameter' },
            401: { description: 'Missing or invalid bearer token' },
          },
        },
      },
      '/api/nutrition/assistant/summary': {
        get: {
          operationId: 'getNutritionSummary',
          summary: 'Get multi-day nutrition summary and TDEE',
          description: 'Returns daily intake, logged-day averages, recent bodyweight, dynamic TDEE estimate, and goal calibration.',
          parameters: [
            { name: 'days', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 90 }, description: 'Days to summarize (1..90, default 14)' },
            { name: 'endDate', in: 'query', required: false, schema: { type: 'string' }, description: 'End ISO date YYYY-MM-DD (defaults to user today)' },
          ],
          responses: {
            200: { description: 'Multi-day nutrition summary', content: { 'application/json': { schema: { type: 'object' } } } },
            400: { description: 'Invalid query parameters' },
            401: { description: 'Missing or invalid bearer token' },
          },
        },
      },
      '/api/nutrition/assistant/foods/search': {
        get: {
          operationId: 'searchFoods',
          summary: 'Search foods and recipes',
          description: 'Searches personal custom/saved foods, recipes, recent meals, and optionally the food catalog by query or barcode.',
          parameters: [
            { name: 'q', in: 'query', required: false, schema: { type: 'string' }, description: 'Search text query' },
            { name: 'barcode', in: 'query', required: false, schema: { type: 'string' }, description: 'EAN/UPC barcode digits' },
            { name: 'meal', in: 'query', required: false, schema: { type: 'string', enum: [...MEALS] }, description: 'Meal context for habit ranking' },
            { name: 'includeCatalog', in: 'query', required: false, schema: { type: 'string', enum: ['0', '1'] }, description: 'Include catalog results (default 1)' },
            { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 50 }, description: 'Max results (default 15)' },
          ],
          responses: {
            200: { description: 'Matching foods and recipes', content: { 'application/json': { schema: { type: 'object' } } } },
            401: { description: 'Missing or invalid bearer token' },
          },
        },
      },
      '/api/nutrition/assistant/entries': {
        post: {
          operationId: 'logDishes',
          summary: 'Log dishes to a meal',
          description: 'Logs 1 to 25 dishes into a meal using foodId, recipeId, barcode, or direct/estimated macros.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['meal', 'items'],
                  properties: {
                    date: { type: 'string', description: 'ISO date YYYY-MM-DD' },
                    meal: { type: 'string', enum: [...MEALS] },
                    items: { type: 'array', minItems: 1, maxItems: 25, items: { $ref: '#/components/schemas/DishItem' } },
                  },
                },
              },
            },
          },
          responses: {
            200: { description: 'Dishes logged with updated day summary', content: { 'application/json': { schema: { type: 'object' } } } },
            400: { description: 'Validation error' },
            401: { description: 'Missing or invalid bearer token' },
            403: { description: 'Token lacks nutrition:write scope' },
          },
        },
      },
      '/api/nutrition/assistant/entries/{id}': {
        put: {
          operationId: 'updateDishEntry',
          summary: 'Update a logged food entry',
          description: 'Updates date, meal, note, quantity, or quick-add macros on an existing food entry.',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Food entry ID' },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    date: { type: 'string' },
                    meal: { type: 'string', enum: [...MEALS] },
                    note: { type: 'string' },
                    amount: { type: 'number', exclusiveMinimum: 0 },
                    unit: { type: 'string', enum: [...QUANTITY_UNITS] },
                    portionId: { type: 'string' },
                    quantity: { $ref: '#/components/schemas/Quantity' },
                    name: { type: 'string' },
                    ...NUTRIENT_SCHEMA_PROPS,
                  },
                },
              },
            },
          },
          responses: {
            200: { description: 'Updated entry and day summary', content: { 'application/json': { schema: { type: 'object' } } } },
            400: { description: 'Validation error' },
            401: { description: 'Missing or invalid bearer token' },
            403: { description: 'Token lacks nutrition:write scope' },
            404: { description: 'Entry not found' },
          },
        },
        delete: {
          operationId: 'deleteDishEntry',
          summary: 'Delete a logged entry',
          description: 'Deletes a logged food or water entry by ID.',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'Entry ID' },
          ],
          responses: {
            200: { description: 'Entry deleted with updated day summary', content: { 'application/json': { schema: { type: 'object' } } } },
            401: { description: 'Missing or invalid bearer token' },
            403: { description: 'Token lacks nutrition:write scope' },
            404: { description: 'Entry not found' },
          },
        },
      },
      '/api/nutrition/assistant/water': {
        post: {
          operationId: 'logWater',
          summary: 'Log water intake',
          description: 'Logs water intake in milliliters for a date.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['ml'],
                  properties: {
                    date: { type: 'string', description: 'ISO date YYYY-MM-DD' },
                    ml: { type: 'number', exclusiveMinimum: 0, description: 'Water volume in ml' },
                  },
                },
              },
            },
          },
          responses: {
            200: { description: 'Water logged with updated hydration totals', content: { 'application/json': { schema: { type: 'object' } } } },
            400: { description: 'Validation error' },
            401: { description: 'Missing or invalid bearer token' },
            403: { description: 'Token lacks nutrition:write scope' },
          },
        },
      },
      '/api/nutrition/assistant/foods': {
        post: {
          operationId: 'savePersonalFood',
          summary: 'Create or update a personal food',
          description: 'Saves a custom food record with nutrition facts and optional portions.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name'],
                  properties: {
                    id: { type: 'string' },
                    name: { type: 'string' },
                    brand: { type: 'string' },
                    barcode: { type: 'string' },
                    reference: {
                      type: 'object',
                      properties: {
                        amount: { type: 'number', exclusiveMinimum: 0 },
                        unit: { type: 'string', enum: ['g', 'ml'] },
                      },
                    },
                    nutrients: { $ref: '#/components/schemas/Nutrients' },
                    portions: { type: 'array', items: { type: 'object' } },
                    densityGPerMl: { type: 'number', exclusiveMinimum: 0 },
                  },
                },
              },
            },
          },
          responses: {
            200: { description: 'Saved personal food', content: { 'application/json': { schema: { type: 'object' } } } },
            400: { description: 'Validation error' },
            401: { description: 'Missing or invalid bearer token' },
            403: { description: 'Token lacks nutrition:write scope' },
          },
        },
      },
      '/api/nutrition/assistant/recipes': {
        post: {
          operationId: 'saveRecipe',
          summary: 'Create or update a recipe',
          description: 'Saves a multi-ingredient recipe and returns the recipe and its computed snapshot.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['name', 'ingredients'],
                  properties: {
                    id: { type: 'string' },
                    name: { type: 'string' },
                    yield: {
                      type: 'object',
                      properties: {
                        servings: { type: 'number', exclusiveMinimum: 0 },
                        grams: { type: 'number', exclusiveMinimum: 0 },
                        ml: { type: 'number', exclusiveMinimum: 0 },
                      },
                    },
                    ingredients: { type: 'array', minItems: 1, items: { type: 'object' } },
                  },
                },
              },
            },
          },
          responses: {
            200: { description: 'Saved recipe and computed snapshot', content: { 'application/json': { schema: { type: 'object' } } } },
            400: { description: 'Validation error' },
            401: { description: 'Missing or invalid bearer token' },
            403: { description: 'Token lacks nutrition:write scope' },
          },
        },
      },
      '/api/nutrition/assistant/goals': {
        post: {
          operationId: 'setNutritionGoals',
          summary: 'Set daily nutrition goals',
          description: 'Saves daily macro and hydration goals and automatically closes overlapping prior goals.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['targets'],
                  properties: {
                    id: { type: 'string' },
                    mode: { type: 'string', enum: ['custom', 'maintenance', 'bulk', 'cut'] },
                    start: { type: 'string', description: 'Start ISO date YYYY-MM-DD' },
                    end: { type: ['string', 'null'], description: 'Optional end ISO date YYYY-MM-DD' },
                    targets: { $ref: '#/components/schemas/Nutrients' },
                    trainingTargets: { $ref: '#/components/schemas/Nutrients' },
                    waterTargetMl: { type: 'number', exclusiveMinimum: 0 },
                  },
                },
              },
            },
          },
          responses: {
            200: { description: 'Saved goal and adjusted prior goals', content: { 'application/json': { schema: { type: 'object' } } } },
            400: { description: 'Validation error' },
            401: { description: 'Missing or invalid bearer token' },
            403: { description: 'Token lacks nutrition:write scope' },
          },
        },
      },
    },
  };
}

function hasWriteScope(auth) {
  if (auth?.scopeSet instanceof Set) return auth.scopeSet.has('nutrition:write');
  if (Array.isArray(auth?.scopes)) return auth.scopes.includes('nutrition:write');
  return false;
}

function parseBoolParam(val) {
  if (val == null || val === '') return undefined;
  const s = String(val).trim().toLowerCase();
  if (s === '1' || s === 'true') return true;
  if (s === '0' || s === 'false') return false;
  return undefined;
}

/**
 * Creates ChatGPT Custom GPT Actions / REST assistant routes under `/api/nutrition/assistant/*`.
 */
export function createNutritionOpenApiRoutes({
  aiAuth,
  aiService,
  origin,
  json,
  readBody,
}) {
  const serverOrigin = new URL(origin).origin;
  const openApiDocument = buildOpenApiSpec(serverOrigin);

  const handle = (writeRequired, fn) => async (req, res) => {
    const auth = await aiAuth.authenticateBearer(req);
    const user = auth?.user ?? (auth?.uid ? { id: auth.uid, sv: auth.sv || 0 } : null);
    if (!auth || auth.ok === false || !user) {
      req.resume();
      const www = typeof aiAuth.wwwAuthenticateHeader === 'function'
        ? aiAuth.wwwAuthenticateHeader()
        : 'Bearer realm="openGym"';
      return json(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': www });
    }
    if (writeRequired && !hasWriteScope(auth)) {
      req.resume();
      return json(res, 403, { error: 'forbidden', code: 'insufficient_scope', requiredScope: 'nutrition:write' });
    }
    try {
      const result = await fn(req, { auth, user });
      return json(res, 200, result);
    } catch (error) {
      if (error?.clientGone) throw error;
      req.resume();
      const status = Number.isInteger(error?.status) ? error.status : 500;
      return json(res, status, {
        error: error?.message || error?.code || 'internal error',
        code: error?.code || 'nutrition-error',
        ...(error?.extra && typeof error.extra === 'object' ? error.extra : {}),
      });
    }
  };

  return {
    'GET /api/nutrition/assistant/openapi.json': (req, res) => {
      req.resume();
      return json(res, 200, openApiDocument);
    },

    'GET /api/nutrition/assistant/day': handle(false, async (req, { auth, user }) => {
      const params = new URL(req.url, 'http://x').searchParams;
      return aiService.getDay({
        user,
        auth,
        date: params.get('date') ?? undefined,
        isTrainingDay: parseBoolParam(params.get('isTrainingDay')),
      });
    }),

    'GET /api/nutrition/assistant/summary': handle(false, async (req, { auth, user }) => {
      const params = new URL(req.url, 'http://x').searchParams;
      return aiService.getSummary({
        user,
        auth,
        days: params.get('days') ?? undefined,
        endDate: params.get('endDate') ?? undefined,
      });
    }),

    'GET /api/nutrition/assistant/foods/search': handle(false, async (req, { auth, user }) => {
      const params = new URL(req.url, 'http://x').searchParams;
      const includeCatalog = parseBoolParam(params.get('includeCatalog'));
      return aiService.searchFoods({
        user,
        auth,
        query: params.get('q') ?? params.get('query') ?? '',
        barcode: params.get('barcode') ?? '',
        meal: params.get('meal') ?? undefined,
        includeCatalog: includeCatalog === undefined ? true : includeCatalog,
        limit: params.get('limit') ?? undefined,
      });
    }),

    'POST /api/nutrition/assistant/entries': handle(true, async (req, { auth, user }) => {
      const body = await readBody(req);
      return aiService.logDishes({
        user,
        auth,
        date: body.date,
        meal: body.meal,
        items: body.items,
      });
    }),

    'PUT /api/nutrition/assistant/entries/{id}': handle(true, async (req, { auth, user }) => {
      const id = req.aiEntryId || new URL(req.url, 'http://x').searchParams.get('id');
      const body = await readBody(req);
      return aiService.updateEntry({ user, auth, id, patch: body });
    }),

    'DELETE /api/nutrition/assistant/entries/{id}': handle(true, async (req, { auth, user }) => {
      req.resume();
      const id = req.aiEntryId || new URL(req.url, 'http://x').searchParams.get('id');
      return aiService.deleteEntry({ user, auth, id });
    }),

    'POST /api/nutrition/assistant/water': handle(true, async (req, { auth, user }) => {
      const body = await readBody(req);
      return aiService.logWater({ user, auth, date: body.date, ml: body.ml });
    }),

    'POST /api/nutrition/assistant/foods': handle(true, async (req, { auth, user }) => {
      const body = await readBody(req);
      return aiService.savePersonalFood({ user, auth, input: body });
    }),

    'POST /api/nutrition/assistant/recipes': handle(true, async (req, { auth, user }) => {
      const body = await readBody(req);
      return aiService.saveRecipe({ user, auth, input: body });
    }),

    'POST /api/nutrition/assistant/goals': handle(true, async (req, { auth, user }) => {
      const body = await readBody(req);
      return aiService.setGoals({ user, auth, input: body });
    }),
  };
}
