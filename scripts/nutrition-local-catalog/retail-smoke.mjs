// Real catalogue smoke, no server listener, user storage or external providers.
import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const app=path.resolve(process.argv[2]??'/app'),directory=path.resolve(process.argv[3]??'/catalogues');
const {experimentalCatalogRelay}=await import(pathToFileURL(path.join(app,'api/nutrition/catalog-local.js')));
const {normalizeLocalProduct}=await import(pathToFileURL(path.join(app,'frontend/src/lib/nutrition/catalog/local-product.js')));
const {nutrientsForQuantity}=await import(pathToFileURL(path.join(app,'api/nutrition/core/calculate.js'))).catch(()=>import(pathToFileURL(path.join(app,'frontend/src/lib/nutrition/calculate.js'))));
globalThis.fetch=()=>{throw new Error('External food requests forbidden')};
const environment={NODE_ENV:'production',DATA_DIR:'/data',OPENGYM_SELF_HOSTED_CATALOG:'1',NUTRITION_LOCAL_CATALOG:'1',NUTRITION_LOCAL_CATALOG_KIND:'public-registry',OPENGYM_CATALOG_REGISTRY:path.join(directory,'registry.json')};
const start=performance.now(),relay=await experimentalCatalogRelay({environment,dataDir:'/data'}),report={initializationMs:performance.now()-start,queries:[],barcodes:[],providerRequests:0,realDevice:false};
try{
 assert.equal(relay.capabilities.provider,'multi');
 for(const q of ['Nutella','Coca-Cola','lait','riz','pâtes','yaourt']){
  const tick=performance.now(),result=await relay.read('search',`?q=${encodeURIComponent(q)}&lc=fr&page=1`);
  assert.ok(result.body.products.length>0&&result.body.products.length<=20);
  for(const row of result.body.products){const p=normalizeLocalProduct(row);if(p.food)nutrientsForQuantity(p.food,{amount:50,unit:p.food.reference.unit});}
  report.queries.push({q,count:result.body.count,returned:result.body.products.length,ms:performance.now()-tick});
 }
 for(const code of ['3017620422003','5449000000996']){
  try{
   const r=await relay.read('product',`?code=${code}&lc=fr`),p=normalizeLocalProduct(r.body.product);assert.ok(p.food);report.barcodes.push({code,found:true,name:p.name,reference:p.reference});
  }catch(e){if(e.status!==404)throw e;report.barcodes.push({code,found:false});}
 }
 assert.ok(report.barcodes.some(row=>row.found),'At least one known branded barcode must resolve');
 console.log(JSON.stringify({complete:true,...report}));
}finally{await relay.close();}
