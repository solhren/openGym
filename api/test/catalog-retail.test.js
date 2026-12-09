import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openRetailCatalogue, combineRetailCatalogue } from '../nutrition/catalog-retail.js';
import { createPublicCatalogRelay, experimentalCatalogRelay } from '../nutrition/catalog-local.js';
import { CatalogHttpError } from '../nutrition/food-catalog.js';
import { nutrientsForQuantity } from '../nutrition/core/calculate.js';
import { catalogBarcodeKey } from '../shared/nutrition-catalog-identity.js';
import { normalizeLocalProduct } from '../../frontend/src/lib/nutrition/catalog/local-product.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const retailSqliteScript = path.resolve(testDir, '../../scripts/nutrition-local-catalog/retail-sqlite.py');
const sha256Hex = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function makeTempRoot(t) {
  const minBytes = 24 * 1024 ** 3;
  const hasSpace = dir => {
    try {
      fs.accessSync(dir, fs.constants.W_OK);
      const stat = fs.statfsSync(dir);
      return Number(stat.bavail) * Number(stat.bsize) >= minBytes;
    } catch {
      return false;
    }
  };
  const parent = [os.tmpdir(), '/var/tmp', testDir].find(hasSpace) ?? testDir;
  const root = fs.mkdtempSync(path.join(parent, 'catalog-retail-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeSyntheticFood(code, name, unit) {
  const key = catalogBarcodeKey(code);
  assert.ok(key, `valid barcode key for ${code}`);
  const id = `off:${key}`;
  return {
    key,
    code,
    food: {
      schemaVersion: 1,
      kind: 'food',
      id,
      name,
      brand: 'Fixture',
      reference: { amount: 100, unit },
      nutrients: { kcal: 100, protein: 2, carbs: 10, fat: 5 },
      portions: [
        {
          id: 'off-serving',
          label: `1 portion (25 ${unit})`,
          amount: 25,
          unit,
          grams: unit === 'g' ? 25 : null,
          source: 'open-food-facts-serving',
        },
      ],
      source: {
        kind: 'open-food-facts',
        externalId: code,
        url: `https://world.openfoodfacts.org/product/${code}`,
        license: {
          id: 'ODbL-1.0',
          url: 'https://opendatacommons.org/licenses/odbl/1-0/',
          attribution: 'Open Food Facts contributors',
        },
        contentLicense: 'DbCL-1.0',
        offReference: {
          kind: 'raw-jsonl',
          policy: 'coherent-as-sold-input-set-v1',
          preparation: 'as_sold',
          source: 'packaging',
          captureConflict: false,
          originalCode: code,
          rowSha256: 'a'.repeat(64),
          captureSha256: 'b'.repeat(64),
          per: unit === 'ml' ? '100ml' : '100g',
        },
      },
    },
  };
}

function buildRetailGeneration(root) {
  const sourceDir = path.join(root, 'reference-source');
  const catalogueRoot = path.join(root, 'catalogues');
  const generationName = 'retail-gen-1';
  const generationDir = path.join(catalogueRoot, generationName);
  fs.mkdirSync(sourceDir, { recursive: true });
  fs.mkdirSync(catalogueRoot, { recursive: true });

  const refFileName = `reference-${'0'.repeat(32)}.sqlite`;
  const refPath = path.join(sourceDir, refFileName);
  const rows = [
    makeSyntheticFood('3017620422003', 'Pâte à tartiner', 'g'),
    makeSyntheticFood('5449000000996', 'Coca-Cola', 'ml'),
    makeSyntheticFood('00036000291452', 'Lait nature', 'ml'),
  ];

  execFileSync(
    'python3',
    [
      '-c',
      [
        'import json, sqlite3, sys',
        'db = sqlite3.connect(sys.argv[1])',
        'db.execute("CREATE TABLE records(key TEXT PRIMARY KEY, code TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL)")',
        'rows = json.loads(sys.stdin.read())',
        'for r in rows:',
        '    db.execute("INSERT INTO records VALUES (?, ?, ?, ?)", (r["key"], r["code"], "accepted", json.dumps({"food": r["food"]}, ensure_ascii=False)))',
        'db.commit()',
        'db.close()',
      ].join('\n'),
      refPath,
    ],
    { input: JSON.stringify(rows), stdio: ['pipe', 'pipe', 'pipe'] }
  );

  const refBytes = fs.readFileSync(refPath);
  fs.writeFileSync(
    path.join(sourceDir, 'current.json'),
    JSON.stringify({
      format: 'opengym-off-reference-proof',
      complete: true,
      fullDumpVerified: true,
      productionAllowed: false,
      file: refFileName,
      rows: rows.length,
      accepted: rows.length,
      bytes: refBytes.length,
      sha256: sha256Hex(refBytes),
      sourceAttestation: { kind: 'synthetic-test-fixture' },
    })
  );

  execFileSync('python3', [retailSqliteScript, 'build', sourceDir, generationDir], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const manifestBytes = fs.readFileSync(path.join(generationDir, 'current.json'));
  const manifestSha256 = sha256Hex(manifestBytes);
  fs.writeFileSync(
    path.join(catalogueRoot, 'off-fr-sqlite.json'),
    JSON.stringify({
      format: 'opengym-off-retail-pointer',
      version: 1,
      directory: generationName,
      manifestSha256,
    })
  );

  return { catalogueRoot, generationDir, generationName, manifestSha256 };
}

test('real SQLite worker searches accents/prefixes, preserves validated foods and portions, paginates, and rejects oversized offsets', async t => {
  const root = makeTempRoot(t);
  const { catalogueRoot } = buildRetailGeneration(root);
  const retail = await openRetailCatalogue(catalogueRoot);
  assert.ok(retail);
  t.after(() => retail.close());

  for (const [q, expectedId, expectedUnit] of [
    ['pate tart', 'off:03017620422003', 'g'],
    ['Coca-Cola', 'off:05449000000996', 'ml'],
    ['lait', 'off:00036000291452', 'ml'],
  ]) {
    const res = await retail.search({ q, lc: 'fr', offset: 0, limit: 20 });
    assert.equal(res.count, 1);
    assert.equal(res.products.length, 1);
    const normalized = normalizeLocalProduct(res.products[0]);
    assert.equal(normalized.id, expectedId);
    assert.equal(normalized.validationStatus, 'validated');
    assert.equal(normalized.food.reference.unit, expectedUnit);
    assert.equal(
      nutrientsForQuantity(normalized.food, { amount: 2, unit: 'portion', portionId: 'off-serving' }).kcal,
      50
    );
  }

  const allFixture = await retail.search({ q: 'Fixture', lc: 'fr', offset: 0, limit: 20 });
  assert.equal(allFixture.count, 3);
  assert.equal(allFixture.products.length, 3);
  for (const row of allFixture.products) {
    const normalized = normalizeLocalProduct(row);
    assert.equal(normalized.validationStatus, 'validated');
    assert.equal(
      nutrientsForQuantity(normalized.food, { amount: 2, unit: 'portion', portionId: 'off-serving' }).kcal,
      50
    );
  }

  const found = await retail.product('off:00036000291452');
  assert.ok(found);
  assert.equal(normalizeLocalProduct(found).name, 'Lait nature');
  assert.equal(await retail.product('off:99999999999999'), null);

  const page1a = await retail.search({ q: 'Fixture', lc: 'fr', offset: 0, limit: 2 });
  const page1b = await retail.search({ q: 'Fixture', lc: 'fr', offset: 0, limit: 2 });
  const page2 = await retail.search({ q: 'Fixture', lc: 'fr', offset: 2, limit: 2 });
  assert.deepEqual(
    page1a.products.map(p => p.id),
    page1b.products.map(p => p.id)
  );
  assert.equal(page1a.products.length, 2);
  assert.equal(page2.products.length, 1);
  assert.deepEqual(
    new Set([...page1a.products, ...page2.products].map(p => p.id)),
    new Set(['off:03017620422003', 'off:05449000000996', 'off:00036000291452'])
  );

  await assert.rejects(
    retail.search({ q: 'Fixture', lc: 'fr', offset: 401, limit: 20 }),
    error => error instanceof CatalogHttpError && error.status === 503
  );
});

test('combineRetailCatalogue retains Ciqual pagination, resolves OFF IDs & barcodes, throws 404 on unknown barcode, and never calls fetch', async t => {
  const root = makeTempRoot(t);
  const { catalogueRoot } = buildRetailGeneration(root);
  const retail = await openRetailCatalogue(catalogueRoot);
  assert.ok(retail);

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = () => {
    fetchCalls++;
    throw new Error('External fetch forbidden');
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const ciqualItems = Array.from({ length: 23 }, (_, idx) => ({
    id: `ciqual:${1000 + idx}`,
    name: `Ciqual Fixture ${idx + 1}`,
  }));
  const ciqualManifest = {
    format: 'opengym-public-food-catalog',
    schemaVersion: 1,
    provider: 'ciqual',
    sha256: 'c'.repeat(64),
    rows: ciqualItems.length,
    literalOnly: true,
  };
  const mockCiqualCatalog = {
    inspect: async () => ciqualManifest,
    close: async () => {},
    search: async ({ q, page }) => {
      const items = q === 'Fixture' ? ciqualItems : [];
      const start = (page - 1) * 20;
      return {
        products: items.slice(start, start + 20),
        count: items.length,
        page,
        catalogueVersion: ciqualManifest.sha256,
      };
    },
    product: async id => ciqualItems.find(item => item.id === id) ?? null,
  };

  const ciqualRelay = createPublicCatalogRelay({ catalog: mockCiqualCatalog, registry: true });
  await ciqualRelay.warm();
  const combined = combineRetailCatalogue(ciqualRelay, retail);
  t.after(() => combined.close());

  assert.equal(combined.capabilities.provider, 'multi');

  const page1 = await combined.read('search', '/api/nutrition/catalog/search?q=Fixture&lc=fr&page=1');
  const page2 = await combined.read('search', '/api/nutrition/catalog/search?q=Fixture&lc=fr&page=2');
  assert.equal(page1.body.count, 26);
  assert.equal(page1.body.products.length, 20);
  assert.equal(page2.body.count, 26);
  assert.equal(page2.body.products.length, 6);
  const allCombinedIds = [...page1.body.products, ...page2.body.products].map(p => p.id);
  assert.equal(new Set(allCombinedIds).size, 26);
  assert.ok(allCombinedIds.includes('ciqual:1022'));
  assert.ok(allCombinedIds.includes('off:03017620422003'));

  const byBarcode = await combined.read('product', '/api/nutrition/catalog/product?code=036000291452&lc=fr');
  assert.equal(byBarcode.status, 200);
  assert.equal(normalizeLocalProduct(byBarcode.body.product).id, 'off:00036000291452');

  const byOffId = await combined.read('product', '/api/nutrition/catalog/product?id=off:05449000000996&lc=fr');
  assert.equal(byOffId.status, 200);
  assert.equal(normalizeLocalProduct(byOffId.body.product).name, 'Coca-Cola');

  const byCiqualId = await combined.read('product', '/api/nutrition/catalog/product?id=ciqual:1005&lc=fr');
  assert.equal(byCiqualId.status, 200);
  assert.equal(byCiqualId.body.product.id, 'ciqual:1005');

  await assert.rejects(
    combined.read('product', '/api/nutrition/catalog/product?code=4006381333931&lc=fr'),
    error => error instanceof CatalogHttpError && error.status === 404
  );

  const nonRegistryRelay = createPublicCatalogRelay({ catalog: mockCiqualCatalog });
  await nonRegistryRelay.warm();
  await assert.rejects(
    nonRegistryRelay.read('product', '/api/nutrition/catalog/product?id=off:05449000000996&lc=fr'),
    { code: 'catalog-invalid-query' }
  );

  const registryPath = path.join(catalogueRoot, 'registry.json');
  fs.writeFileSync(
    registryPath,
    JSON.stringify({
      format: 'opengym-public-catalogue-registry',
      version: 1,
      catalogues: [
        {
          id: 'ciqual-2025',
          kind: 'ciqual-local',
          directory: 'ciqual-2025',
          enabled: true,
          catalogueSha256: ciqualManifest.sha256,
        },
      ],
    })
  );
  const registryRelay = await experimentalCatalogRelay({
    environment: {
      NODE_ENV: 'production',
      DATA_DIR: '/data',
      OPENGYM_SELF_HOSTED_CATALOG: '1',
      NUTRITION_LOCAL_CATALOG: '1',
      NUTRITION_LOCAL_CATALOG_KIND: 'public-registry',
      OPENGYM_CATALOG_REGISTRY: registryPath,
    },
    dataDir: '/data',
    loadPublic: async () => ({ createPublicCatalog: async () => mockCiqualCatalog }),
  });
  try {
    assert.equal(registryRelay.capabilities.provider, 'multi');
    const regProduct = await registryRelay.read('product', '/api/nutrition/catalog/product?id=off:03017620422003&lc=fr');
    assert.equal(normalizeLocalProduct(regProduct.body.product).name, 'Pâte à tartiner');
  } finally {
    await registryRelay.close();
  }
  assert.equal(fetchCalls, 0);
});

test('invalid pointers and corrupt SQLite files fail closed; missing addon returns null', async t => {
  const root = makeTempRoot(t);

  const emptyDir = path.join(root, 'empty');
  fs.mkdirSync(emptyDir);
  assert.equal(await openRetailCatalogue(emptyDir), null);

  const invalidPointerDir = path.join(root, 'bad-pointer');
  fs.mkdirSync(invalidPointerDir);
  fs.writeFileSync(
    path.join(invalidPointerDir, 'off-fr-sqlite.json'),
    JSON.stringify({
      format: 'opengym-off-retail-pointer',
      version: 1,
      directory: '../private',
      manifestSha256: 'a'.repeat(64),
    })
  );
  await assert.rejects(openRetailCatalogue(invalidPointerDir));

  const corruptDir = path.join(root, 'corrupt');
  const corruptGen = path.join(corruptDir, 'retail-corrupt');
  fs.mkdirSync(corruptGen, { recursive: true });
  const sqliteName = `retail-${'1'.repeat(32)}.sqlite`;
  const corruptBytes = Buffer.from('not-a-valid-sqlite-database');
  fs.writeFileSync(path.join(corruptGen, sqliteName), corruptBytes);
  const corruptManifest = JSON.stringify({
    format: 'opengym-off-retail-sqlite-v1',
    version: 1,
    complete: true,
    file: sqliteName,
    bytes: corruptBytes.length,
    sha256: sha256Hex(corruptBytes),
    rows: 1,
    pageSize: 16384,
    literalOnly: true,
    provider: 'open-food-facts',
  });
  fs.writeFileSync(path.join(corruptGen, 'current.json'), corruptManifest);
  fs.writeFileSync(
    path.join(corruptDir, 'off-fr-sqlite.json'),
    JSON.stringify({
      format: 'opengym-off-retail-pointer',
      version: 1,
      directory: 'retail-corrupt',
      manifestSha256: sha256Hex(Buffer.from(corruptManifest)),
    })
  );
  await assert.rejects(openRetailCatalogue(corruptDir));
});
