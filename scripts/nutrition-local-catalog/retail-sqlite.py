"""Independent OFF runtime generation. Build offline; serve immutable SQLite only.

Food payloads and immutable identifiers come from the already validated reference
generation. No nutrition calculation, guessed unit, account access or networking.
"""
import hashlib,json,os,re,resource,shutil,signal,sqlite3,stat,sys,time,unicodedata,uuid
from pathlib import Path

MAX_DB=3*1024**3
MAX_ROWS=1000000
MAX_FRAME=256*1024
PAGE_SIZE=16384

def need(ok,code='invalid-retail-catalogue'):
 if not ok:raise ValueError(code)

def reserve(directory):
 free=shutil.disk_usage(directory).free
 memory=next(int(v.split()[1])*1024 for v in Path('/proc/meminfo').read_text().splitlines()if v.startswith('MemAvailable:'))
 need(free>=int(20.25*1024**3)and memory>=int(2.25*1024**3),'retail-resource-reserve')
 return {'freeDiskBytes':free,'availableMemoryBytes':memory}

def digest(path):
 h=hashlib.sha256()
 with open(path,'rb')as f:
  for chunk in iter(lambda:f.read(1024**2),b''):h.update(chunk)
 return h.hexdigest()

def fold(value):
 return ''.join(c for c in unicodedata.normalize('NFKD',value).casefold()if not unicodedata.combining(c)).replace('œ','oe').replace('æ','ae')

def barcode_key(code):
 need(type(code)is str and re.fullmatch(r'(?:[0-9]{8}|[0-9]{12,14})',code)and set(code)!={'0'},'invalid-barcode')
 valid=sum(int(d)*(3 if i%2==0 else 1)for i,d in enumerate(reversed(code[:-1])))%10==(10-int(code[-1]))%10
 return code.zfill(14)if valid else'exact:'+code

def json_bytes(path,max_bytes=65536):
 fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW)
 try:
  st=os.fstat(fd);need(stat.S_ISREG(st.st_mode)and 0<st.st_size<=max_bytes)
  wire=os.read(fd,max_bytes+1);need(len(wire)==st.st_size and len(wire)<=max_bytes)
  return wire
 finally:os.close(fd)

def load_json(path,max_bytes=65536):return json.loads(json_bytes(path,max_bytes))

def write_json(path,value):
 with path.open('x')as f:
  os.fchmod(f.fileno(),0o444);json.dump(value,f,ensure_ascii=False,separators=(',',':'),sort_keys=True);f.flush();os.fsync(f.fileno())

def build(source,output):
 source,output=Path(source).absolute(),Path(output).absolute()
 need(not output.exists()and not output.is_symlink(),'new-retail-workspace-required');reserve(output.parent)
 m=load_json(source/'current.json')
 need(m.get('format')=='opengym-off-reference-proof'and m.get('complete')is True and m.get('fullDumpVerified')is True and m.get('productionAllowed')is False)
 need(re.fullmatch(r'reference-[a-f0-9]{32}\.sqlite',m.get('file',''))and 0<m['accepted']<=m['rows']<=MAX_ROWS)
 file=source/m['file'];need(not file.is_symlink()and file.stat().st_size==m['bytes']and digest(file)==m['sha256'],'reference-integrity')
 need(shutil.disk_usage(output.parent).free>=int(20.25*1024**3)+MAX_DB,'retail-build-disk-budget')
 output.mkdir(mode=0o755);start=time.monotonic();last=[0]
 path=output/('retail-'+uuid.uuid4().hex+'.sqlite');db=sqlite3.connect(path)
 def guard():
  if time.monotonic()-last[0]>2:
   reserve(output);need(time.monotonic()-start<900,'retail-build-deadline');last[0]=time.monotonic()
  return 0
 db.set_progress_handler(guard,100000)
 try:
  # DTO + search metadata exceed half a 4 KiB page for many rows. Larger pages
  # avoid wasting one page per product, without increasing the 3 GiB ceiling.
  db.executescript(f'PRAGMA page_size={PAGE_SIZE};PRAGMA cache_size=-16384;PRAGMA temp_store=FILE;PRAGMA mmap_size=0;PRAGMA max_page_count={MAX_DB//PAGE_SIZE};CREATE TABLE products(rowid INTEGER PRIMARY KEY,id TEXT NOT NULL UNIQUE,code TEXT NOT NULL,name TEXT NOT NULL,brand TEXT NOT NULL,folded TEXT NOT NULL,brandfold TEXT NOT NULL,payload TEXT NOT NULL);CREATE VIRTUAL TABLE products_fts USING fts5(name,brand,terms,content="",tokenize="unicode61 remove_diacritics 2",prefix="3 4");')
  db.create_function('fold',1,fold,deterministic=True)
  db.execute('ATTACH DATABASE ? AS source',(file.resolve().as_uri()+'?mode=ro&immutable=1',))
  db.execute('''INSERT INTO products(id,code,name,brand,folded,brandfold,payload)
    SELECT 'off:'||key,code,json_extract(payload,'$.food.name'),json_extract(payload,'$.food.brand'),
    fold(json_extract(payload,'$.food.name')),fold(json_extract(payload,'$.food.brand')),
    json_object('id','off:'||key,'code',code,'name',json_extract(payload,'$.food.name'),
      'brand',json_extract(payload,'$.food.brand'),'language',NULL,'food',json(json_extract(payload,'$.food')),
      'reference',json(json_extract(payload,'$.food.reference')),'validationStatus','validated',
      'issues',json('[]'),'warnings',json('[]'),'source',json(json_extract(payload,'$.food.source')))
    FROM source.records WHERE status='accepted' ORDER BY key''')
  count,max_payload=db.execute('SELECT count(*),max(length(cast(payload AS BLOB)))FROM products').fetchone()
  need(count==m['accepted']and max_payload<=12000,'retail-row-or-payload-limit')
  db.execute('INSERT INTO products_fts(rowid,name,brand,terms) SELECT rowid,name,brand,folded||" "||brandfold FROM products')
  db.execute('CREATE INDEX search_rank_idx ON products(rowid,folded,brandfold,name)');db.commit()
  db.execute("INSERT INTO products_fts(products_fts) VALUES('integrity-check')")
  need(db.execute('PRAGMA integrity_check').fetchone()[0]=='ok','retail-integrity');db.commit()
 finally:db.close()
 need(path.stat().st_size<=MAX_DB,'retail-database-limit');os.chmod(path,0o444)
 manifest={'format':'opengym-off-retail-sqlite-v1','version':1,'complete':True,'file':path.name,'bytes':path.stat().st_size,'sha256':digest(path),'rows':count,'pageSize':PAGE_SIZE,'literalOnly':True,'provider':'open-food-facts','referenceSourceSha256':m['sha256'],'sourceAttestation':m['sourceAttestation'],'license':'ODbL-1.0','contentLicense':'DbCL-1.0','attribution':'Open Food Facts contributors','seconds':time.monotonic()-start,'resources':reserve(output)}
 write_json(output/'current.json',manifest)
 return manifest

class Reader:
 def __init__(self,directory,expected):
  directory=Path(directory);need(directory.is_absolute()and directory.resolve()==directory and not directory.is_symlink())
  wire=json_bytes(directory/'current.json')
  need(re.fullmatch('[a-f0-9]{64}',expected)and hashlib.sha256(wire).hexdigest()==expected,'retail-manifest-integrity')
  m=json.loads(wire);self.manifest=m;self.fd=None;self.db=None
  need(m.get('format')=='opengym-off-retail-sqlite-v1'and m.get('complete')is True and m.get('version')==1 and m.get('literalOnly')is True and 0<m['rows']<=MAX_ROWS)
  need(re.fullmatch(r'retail-[a-f0-9]{32}\.sqlite',m.get('file',''))and 0<m['bytes']<=MAX_DB and re.fullmatch('[a-f0-9]{64}',m.get('sha256','')))
  try:
   self.fd=os.open(directory/m['file'],os.O_RDONLY|os.O_NOFOLLOW);before=os.fstat(self.fd)
   need(stat.S_ISREG(before.st_mode)and before.st_nlink==1 and before.st_size==m['bytes'])
   h=hashlib.sha256()
   with os.fdopen(os.dup(self.fd),'rb')as f:
    for chunk in iter(lambda:f.read(1024**2),b''):h.update(chunk)
   after=os.fstat(self.fd);need(h.hexdigest()==m['sha256']and before.st_mtime_ns==after.st_mtime_ns,'retail-database-integrity')
   self.db=sqlite3.connect(f'file:/proc/self/fd/{self.fd}?mode=ro&immutable=1',uri=True)
   self.db.executescript('PRAGMA query_only=ON;PRAGMA trusted_schema=OFF;PRAGMA cache_size=-8192;PRAGMA mmap_size=0;PRAGMA temp_store=FILE;');self.db.enable_load_extension(False)
   need(self.db.execute('SELECT count(*)FROM products').fetchone()[0]==m['rows'],'retail-count-mismatch')
  except BaseException:self.close();raise
 def close(self):
  if self.db is not None:self.db.close();self.db=None
  if self.fd is not None:os.close(self.fd);self.fd=None
 def read(self,op,args):
  need(type(args)is dict);deadline=time.monotonic()+2
  self.db.set_progress_handler(lambda:int(time.monotonic()>deadline),1000)
  if op=='inspect':need(not args);return self.manifest
  need(re.fullmatch('[a-z]{2}',args.get('lc','fr')))
  if op in('product','barcode'):
   field='id'if op=='product'else'code';need(set(args)<={field,'lc'}and type(args.get(field))is str)
   id=args[field]if op=='product'else'off:'+barcode_key(args[field])
   need(re.fullmatch(r'off:(?:[0-9]{14}|exact:(?:[0-9]{8}|[0-9]{12,14}))',id))
   row=self.db.execute('SELECT payload FROM products WHERE id=?',(id,)).fetchone();value=json.loads(row[0])if row else None
   return ([value]if value else[])if op=='barcode'else value
  need(op=='search'and set(args)<={'q','offset','limit','lc'})
  q,offset,limit=args.get('q'),args.get('offset',0),args.get('limit',20)
  need(type(q)is str and 2<=len(q)<=120 and not re.search(r'[\x00-\x1f\x7f]',q)and type(offset)is int and 0<=offset<=400 and type(limit)is int and 0<=limit<=20)
  tokens=re.findall(r'[^\W_]+',fold(q));need(1<=len(tokens)<=8 and all(len(t)<=40 for t in tokens))
  expression=' AND '.join('"'+t+'"*'for t in tokens)
  count=self.db.execute('SELECT count(*)FROM products_fts WHERE products_fts MATCH ?',(expression,)).fetchone()[0]
  ids=self.db.execute('SELECT p.rowid FROM products_fts JOIN products p INDEXED BY search_rank_idx ON p.rowid=products_fts.rowid WHERE products_fts MATCH ? ORDER BY (p.folded=?)DESC,(p.brandfold=?)DESC,bm25(products_fts,2,1,0.2),p.name,p.rowid LIMIT ? OFFSET ?',(expression,fold(q),fold(q),limit,offset)).fetchall()if limit else[]
  products=[json.loads(self.db.execute('SELECT payload FROM products WHERE rowid=?',(i,)).fetchone()[0])for(i,)in ids]
  return {'count':count,'products':products}

def serve(directory,expected):
 reader=Reader(directory,expected)
 try:
  for raw in iter(lambda:sys.stdin.buffer.readline(4097),b''):
   need(len(raw)<=4096 and raw.endswith(b'\n'));request=json.loads(raw)
   need(type(request)is dict and set(request)=={'v','id','op','args'}and request['v']==1 and type(request['id'])is int and request['id']>0)
   frame={'v':1,'id':request['id']}
   try:frame.update(ok=True,result=reader.read(request['op'],request['args']))
   except(ValueError,sqlite3.Error):frame.update(ok=False,error='catalogue-read-refused')
   wire=json.dumps(frame,ensure_ascii=False,allow_nan=False,separators=(',',':')).encode();need(len(wire)<MAX_FRAME)
   sys.stdout.buffer.write(wire+b'\n');sys.stdout.buffer.flush()
 finally:reader.close()

if __name__=='__main__':
 try:
  resource.setrlimit(resource.RLIMIT_AS,(256*1024**2,256*1024**2))
  need(len(sys.argv)==4 and sys.argv[1]in('build','serve'))
  if sys.argv[1]=='build':print(json.dumps(build(sys.argv[2],sys.argv[3])))
  else:serve(sys.argv[2],sys.argv[3])
 except Exception as e:
  print(json.dumps({'error':str(e)if type(e)is ValueError else type(e).__name__,**({'sqliteCode':e.sqlite_errorname,'diagnostic':str(e)}if isinstance(e,sqlite3.Error)and hasattr(e,'sqlite_errorname')else{})}),file=sys.stderr);sys.exit(1)
