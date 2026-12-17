"""Local-only trial archive. One short-lived process per request."""
import base64, datetime, hashlib, json, math, os, sqlite3, sys, uuid, zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CODES = list(json.loads((ROOT / 'src/assets/palette.json').read_text()))
FORMAT = 'douge-archive-1'


def encode(x):
    return json.dumps(x, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()


def digest(b):
    return hashlib.sha256(b).hexdigest()


def check(ok, reason='记录格式无效'):
    if not ok:
        raise ValueError(reason)


def validate(r):
    check(isinstance(r,dict))
    for k in ('name','version','id'):
        check(isinstance(r[k],str) and 0<len(r[k])<=1024)
    check(isinstance(r['created'],int) and isinstance(r['time'],(int,float)))
    c=r['config']
    for k in ['w','h','max','ink']:
        check(type(c[k]) is int and (0 if k=='ink' else 1)<=c[k]<=128)
    check(all(isinstance(c['frame'][k],(float,int)) and math.isfinite(c['frame'][k]) for k in ['x','y','zoom']))
    check(type(c['frame'].get('angle',0)) is int and -180<=c['frame'].get('angle',0)<=180)
    check(sorted(r['order'])==[6,7,8] and r.get('choice') in [None,-1,6,7,8])
    check(isinstance(r['issues'],list) and all(isinstance(t,str) for t in r['issues']))
    check(isinstance(r['edits'],dict) and all(k in '012345678' and len(k)==1 for k in r['edits']))
    check(len(r['grids'])==9)
    for g in r['grids']+list(r['edits'].values()):
        check(isinstance(g,list) and len(g)==c['w']*c['h'] and all(type(i) is int and -1<=i<len(CODES) for i in g),'图纸尺寸或色号无效')
    check(not r.get('image') or r['image'].startswith('data:image/png;base64,'))
    return {k:r[k] for k in ['name','id','version','created','time','config','image','order','grids','choice','edits','issues','asset'] if k in r}


def unpack(blob):
    return json.loads(zlib.decompress(blob))


def signature(r):
    return digest(encode({k:v for k,v in r.items() if k not in ('asset','image','id','changes','rev')}))


def connect(folder):
    folder.mkdir(mode=0o700,parents=True,exist_ok=True)
    db=sqlite3.connect(folder/'pindou.db',timeout=20)
    db.execute('PRAGMA foreign_keys=ON')
    check(db.execute('PRAGMA user_version').fetchone()[0] in (0,1),'数据库版本较新，请升级程序')
    db.executescript('''
    CREATE TABLE IF NOT EXISTS assets (id TEXT PRIMARY KEY, body BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS trials (id TEXT PRIMARY KEY, rev INTEGER NOT NULL, payload BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS history (id TEXT, rev INTEGER, payload BLOB, PRIMARY KEY(id,rev));
    CREATE TABLE IF NOT EXISTS retired (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS migrated (id TEXT, fingerprint TEXT, PRIMARY KEY(id,fingerprint));
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    PRAGMA user_version=1;
    ''')
    db.execute("INSERT OR IGNORE INTO meta VALUES ('codes',?)",(encode(CODES).decode(),))
    check(json.loads(db.execute("SELECT value FROM meta WHERE key='codes'").fetchone()[0])==CODES,'色卡顺序有变化，已停止写入')
    db.commit()
    return db


def asset(db,content):
    check(content.startswith((b'\xff\xd8\xff',b'\x89PNG\r\n\x1a\n')) or (content.startswith(b'RIFF') and content[8:12]==b'WEBP'),'原图仅支持 PNG、JPEG 和 WebP')
    key=digest(content)
    db.execute('INSERT OR IGNORE INTO assets VALUES (?,?)',(key,content))
    return key


def save(db,raw,mode):
    r=validate(raw)
    if r.get('asset'):
        check(db.execute('SELECT 1 FROM assets WHERE id=?',(r['asset'],)).fetchone(),'原图缺失')
    key=r['id']
    mark=signature(r)
    if mode=='migrate':
        if db.execute('SELECT 1 FROM retired WHERE id=?',(key,)).fetchone():return 'skipped'
        if not db.execute('INSERT OR IGNORE INTO migrated VALUES (?,?)',(key,mark)).rowcount:return 'skipped'
    existing=db.execute('SELECT rev,payload FROM trials WHERE id=?',(key,)).fetchone()
    if mode=='put':
        check((existing[0] if existing else 0)==raw.get('rev',0),'记录已变更，请重新打开后保存')
    if existing and mode!='put':
        old=unpack(existing[1])
        if signature(old)!=mark:
            key=r['id']=str(uuid.uuid5(uuid.NAMESPACE_URL,key+':'+mark))
            if db.execute('SELECT 1 FROM trials WHERE id=?',(key,)).fetchone():return 'skipped'
            existing=None
        else:
            for field in ('image','asset'):
                if old.get(field):r[field]=old[field]
            if old==r:return 'skipped'
    rev=1
    if existing:
        rev=existing[0]+1
        db.execute('INSERT INTO history VALUES (?,?,?)',(key,*existing))
    payload=zlib.compress(encode(r),3)
    db.execute('INSERT OR REPLACE INTO trials VALUES (?,?,?)',(key,rev,payload))
    check(unpack(db.execute('SELECT payload FROM trials WHERE id=?',(key,)).fetchone()[0])==r,'写入校验失败')
    if mode=='put':return dict(rev=rev,asset=r.get('asset'))
    return 'updated' if existing else ('added' if key==raw['id'] else 'conflicts')


def rows(db):
    return [dict(unpack(b),rev=v) for v,b in db.execute('SELECT rev,payload FROM trials')]


def restore(db,doc,mode):
    check(doc.get('codes')==CODES,'色号表与当前版本不符')
    check(doc.get('format',FORMAT)==FORMAT and isinstance(doc['data'],list))
    if 'checksum' in doc:
        check(digest(encode({k:v for k,v in doc.items() if k!='checksum'}))==doc['checksum'],'备份校验失败')
    for key,b in doc.get('assets',{}).items():
        check(key==asset(db,base64.b64decode(b,validate=True)),'原图校验失败')
    result=dict(added=0,updated=0,skipped=0,conflicts=0)
    for r in doc['data']:
        result[save(db,r,mode)]+=1
    return result


def snapshots(folder):
    return sorted((folder/'backups').glob('*.db'),reverse=True)


def snapshot(db,folder):
    dest=folder/'backups'
    dest.mkdir(mode=0o700,exist_ok=True)
    name=datetime.datetime.now().strftime('%Y%m%d-%H%M%S-%f')
    temp=dest/(name+'.tmp')
    out=sqlite3.connect(temp)
    try:
        db.backup(out)
        check(out.execute('PRAGMA quick_check').fetchone()[0]=='ok','备份完整性校验失败')
    finally:
        out.close()
    temp.replace(dest/(name+'.db'))
    days=set()
    for i,p in enumerate(snapshots(folder)):
        d=p.name[:8]
        if i>=3 and (d in days or len(days)>=7):p.unlink(missing_ok=True)
        days.add(d)


def export(db):
    data=rows(db)
    keys={r['asset'] for r in data if r.get('asset')}
    doc=dict(format=FORMAT,codes=CODES,data=data,assets={k:base64.b64encode(b).decode() for k,b in db.execute('SELECT id,body FROM assets') if k in keys})
    doc['checksum']=digest(encode(doc))
    return doc


def run(folder,action,p):
    db=connect(folder)
    try:
        if action=='list':return rows(db)
        if action=='info':
            return dict(count=db.execute('SELECT count(*) FROM trials').fetchone()[0],assets=db.execute('SELECT count(*) FROM assets').fetchone()[0],backups=[f.name for f in snapshots(folder)])
        if action=='export':return export(db)
        if action=='analysis':
            output=[]
            for r in rows(db):
                changes=[]
                for k,g in r['edits'].items():
                    w=r['config']['w']
                    changes.append({'mode':int(k),'diff':[{'x':i%w+1,'y':i//w+1,'from':x,'to':y} for i,(x,y) in enumerate(zip(r['grids'][int(k)],g)) if x!=y]})
                output.append(dict(id=r['id'],name=r['name'],version=r['version'],config=r['config'],choice=r.get('choice'),issues=r['issues'],changes=changes,asset=r.get('asset')))
            return output
        if action=='restore':
            source=next((f for f in snapshots(folder) if f.name==p['name']),None)
            check(source,'找不到备份')
            old=sqlite3.connect(source.as_uri()+'?mode=ro',uri=True)
            try:
                check(old.execute('PRAGMA quick_check').fetchone()[0]=='ok')
                check(json.loads(old.execute("SELECT value FROM meta WHERE key='codes'").fetchone()[0])==CODES)
                p=export(old)
            finally:old.close()
        if action in ['delete','restore','import'] and db.execute('SELECT 1 FROM trials').fetchone():
            snapshot(db,folder)
        with db:
            db.execute('BEGIN IMMEDIATE')
            if action=='put':
                r=p['row']
                if p.get('original'):r['asset']=asset(db,base64.b64decode(p['original'],validate=True))
                result=save(db,r,'put')
            elif action in ['migrate','restore','import']:
                result=restore(db,p,action)
            elif action=='delete':
                key=p['id']
                check(db.execute('DELETE FROM trials WHERE id=? AND rev=?',(key,p['rev'])).rowcount,'记录已变更')
                db.execute('DELETE FROM history WHERE id=?',(key,))
                db.execute('INSERT OR IGNORE INTO retired VALUES (?)',(key,))
                used={r.get('asset') for r in rows(db)}
                for k, in db.execute('SELECT id FROM assets').fetchall():
                    if k not in used:db.execute('DELETE FROM assets WHERE id=?',(k,))
                result={}
            elif action=='snapshot':result={}
            else:raise ValueError('未知操作')
        if action not in ('migrate','import','restore') or result['added']+result['updated']+result['conflicts']:
            try:snapshot(db,folder)
            except Exception:result['warning']='已写入数据库，但自动备份失败，请检查磁盘空间'
        return result
    finally:db.close()


if __name__=='__main__':
    os.umask(0o077)
    action=sys.argv[1]
    params={} if action in ['list','info','export','analysis','snapshot'] else json.load(sys.stdin)
    print(encode(run(ROOT/'data',action,params)).decode())
