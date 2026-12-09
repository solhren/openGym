import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { catalogBarcodeKey, isCiqualId } from '../shared/nutrition-catalog-identity.js';
import { CatalogHttpError } from './food-catalog.js';

const retailClientURL = new URL('../../scripts/nutrition-local-catalog/retail-catalog-client.mjs', import.meta.url);

const filename = 'off-fr-starter.json';
const limit = 24 * 1024 * 1024;
const hash = value => createHash('sha256').update(value).digest('hex');
const tokens = value => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

export async function openRetailCatalogue(directory) {
  const pointer = await openSqlitePointer(directory);
  if (pointer) return pointer;
  let file;
  try {
    file = await open(join(directory, filename), constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error('invalid-retail-catalogue-file');
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) throw new Error('retail-catalogue-changed');
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead)));
    const { normalizeLocalProduct } = await import('../../frontend/src/lib/nutrition/catalog/local-product.js');
    if (data.format !== 'opengym-off-fr-starter-v1' || !Array.isArray(data.products) ||
        !data.products.length || data.products.length > 10000) throw new Error('invalid-retail-catalogue');
    const products = new Map();
    for (const product of data.products) {
      normalizeLocalProduct(product);
      if (!product.id.startsWith('off:') || products.has(product.id)) throw new Error('invalid-retail-product-id');
      products.set(product.id, { product, terms: tokens(product.name + ' ' + product.brand) });
    }
    return { version: hash(bytes.subarray(0, bytesRead)), products,
      async search({q, offset = 0, limit = 20}) {
        const query = tokens(q), rows = [...products.values()].filter(entry => query.every(token => entry.terms.some(term => term.startsWith(token))));
        return { count: rows.length, products: rows.slice(offset, offset + limit).map(row => row.product) };
      },
      async product(id) { return products.get(id)?.product ?? null; },
      async close() {} };

  } finally {
    await file.close();
  }
}

async function openSqlitePointer(directory) {
  let file;
  try { file = await open(join(directory, 'off-fr-sqlite.json'), constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  let pointer;
  try {
    const st = await file.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size > 4096) throw new Error('invalid-retail-pointer');
    const bytes = Buffer.alloc(st.size + 1);
    const {bytesRead} = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== st.size) throw new Error('retail-pointer-changed');
    pointer = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0,bytesRead)));
    if (Object.keys(pointer).sort().join(',') !== 'directory,format,manifestSha256,version' ||
        pointer.format !== 'opengym-off-retail-pointer' || pointer.version !== 1 ||
        typeof pointer.directory !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(pointer.directory) ||
        !/^[a-f0-9]{64}$/.test(pointer.manifestSha256)) throw new Error('invalid-retail-pointer');
  } finally { await file.close(); }
  const { createPublicCatalog: createRetailSqlite } = await import(retailClientURL);
  const catalog = await createRetailSqlite({directory: join(directory, pointer.directory), manifestSha256: pointer.manifestSha256});
  try {
    const manifest = await catalog.inspect();
    if (manifest.format !== 'opengym-off-retail-sqlite-v1' || manifest.complete !== true ||
        !Number.isSafeInteger(manifest.rows) || manifest.rows < 1 || manifest.rows > 1000000) throw new Error('invalid-retail-sqlite');
    const safe = async (operation, options) => {
      try { return await operation(); }
      catch (error) { throw new CatalogHttpError(options?.signal?.aborted ? 409 : error.code === 'worker-busy' ? 429 : 503,
        options?.signal?.aborted ? 'catalog-request-cancelled' : 'catalog-local-unavailable', undefined, 'local-off'); }
    };
    return {version: manifest.sha256,
      search(args, options) { return safe(() => catalog.search(args, options), options); },
      product(id, options) { return safe(() => catalog.product(id, options), options); },
      close: () => catalog.close()};
  } catch (error) { await catalog.close(); throw error; }
}

export function combineRetailCatalogue(ciqual, retail) {
  return {
    ...ciqual,
    capabilities: { ...ciqual.capabilities, provider: 'multi' },
    async close() { await Promise.allSettled([ciqual.close(), retail.close()]); },
    async read(kind, input, options) {
      const params = new URL(input, 'http://local').searchParams;
      if (kind === 'product' && !isCiqualId(params.get('id'))) {
        const id = params.get('id') ?? 'off:' + catalogBarcodeKey(params.get('code'));
        try {
          return await ciqual.read(kind, input, options);
        } catch (error) {
          if (!(error instanceof CatalogHttpError) || error.status !== 404) throw error;
          const product = await retail.product(id, {lc:params.get('lc') ?? 'fr', ...options});
          if (!product) throw error;
          return { status: 200, body: { format: 'opengym-local-food-catalog', schemaVersion: 1, product },
            headers: { 'Cache-Control': 'no-store', 'X-openGym-Catalog-Source': 'local-off' } };
        }
      }
      if (kind !== 'search') return ciqual.read(kind, input, options);

      const firstPage = new URL(input, 'http://local');
      // Validate the original request before replacing its page.
      const current = await ciqual.read(kind, input, options);
      const { page, count, catalogueVersion } = current.body;
      const q = params.get('q'), lc = params.get('lc') ?? 'fr';
      const matching = await retail.search({q,lc,offset:0,limit:0}, options);
      const paired = Math.min(count, matching.count);
      const total = count + matching.count;
      const indexes = Array.from({ length: Math.min(20, Math.max(0, total - (page - 1) * 20)) }, (_, offset) => {
        const position = (page - 1) * 20 + offset;
        if (position < 2 * paired) return { off: position % 2 === 1, index: Math.floor(position / 2) };
        return { off: matching.count > count, index: position - paired };
      });
      const pages = new Map([[page, current.body.products]]);
      const offIndexes = indexes.filter(item => item.off).map(item => item.index);
      const offStart = offIndexes.length ? Math.min(...offIndexes) : 0;
      const offProducts = offIndexes.length ? (await retail.search({q,lc,offset:offStart,limit:Math.max(...offIndexes)-offStart+1},options)).products : [];
      const products = [];
      for (const { off, index } of indexes) {
        if (off) { products.push(offProducts[index-offStart]); continue; }
        const sourcePage = 1 + Math.floor(index / 20);
        if (!pages.has(sourcePage)) {
          firstPage.searchParams.set('page', String(sourcePage));
          const response = await ciqual.read(kind, firstPage.href, options);
          pages.set(sourcePage, response.body.products);
        }
        products.push(pages.get(sourcePage)[index % 20]);
      }
      return { ...current, body: { ...current.body, products, count: total,
        catalogueVersion: hash(catalogueVersion + retail.version) } };
    }
  };
}
