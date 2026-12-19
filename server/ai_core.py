#!/usr/bin/env python3
"""豆格 AI 对话可运行参考：Python 3.10+ / SQLite；默认本机演示，不调用外部服务。"""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit
import argparse, json, sqlite3, tempfile, time, uuid, threading, struct, zlib
from concurrent.futures import ThreadPoolExecutor

SCHEMA = """
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL,
  selected TEXT, selection_rev INTEGER NOT NULL DEFAULT 0,
  seq INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
  role TEXT NOT NULL CHECK(role IN('user','assistant')),
  content TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
  request_id TEXT NOT NULL, input_json TEXT NOT NULL,
  message_id TEXT NOT NULL REFERENCES messages(id),
  status TEXT NOT NULL CHECK(status IN(
     'awaiting_confirmation','queued','running','ready','failed','canceled','unknown')),
  updated REAL NOT NULL, UNIQUE(session_id,request_id)
);
CREATE INDEX IF NOT EXISTS jobs_queue ON jobs(status,updated);
CREATE TABLE IF NOT EXISTS versions (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
  parent_id TEXT REFERENCES versions(id), job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id),
  asset TEXT NOT NULL, spec_json TEXT NOT NULL, created REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  session_id TEXT NOT NULL REFERENCES sessions(id), seq INTEGER NOT NULL,
  kind TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(session_id,seq)
);
CREATE TABLE IF NOT EXISTS pins (
  session_id TEXT NOT NULL REFERENCES sessions(id), name TEXT NOT NULL,
  value TEXT NOT NULL, source_id TEXT NOT NULL REFERENCES messages(id),
  PRIMARY KEY(session_id,name)
);
CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id),
  image BLOB NOT NULL
);
"""
class Problem(Exception):
    def __init__(self, status, code):
        self.status, self.code = status, code
        super().__init__(code)

def uid():
    return uuid.uuid4().hex

def dump(obj):
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",",":"))

def string(x, n):
    if not isinstance(x,str) or not x.strip() or len(x)>n:
        raise Problem(422,"invalid_text")
    return x.strip()

def integer(x, low, high):
    if type(x) is not int or not low <= x <= high:
        raise Problem(422,"invalid_number")
    return x

def event(c, sid, kind, body):
    c.execute("UPDATE sessions SET seq=seq+1 WHERE id=?",(sid,))
    seq=c.execute("SELECT seq FROM sessions WHERE id=?",(sid,)).fetchone()[0]
    c.execute("INSERT INTO events VALUES (?,?,?,?)",(sid,seq,kind,dump(body)))

def png_fixture(tone):
    # An actual PNG for repeatable tests, not model output or a MARD chart.
    def chunk(kind,data):
        return struct.pack(">I",len(data))+kind+data+struct.pack(">I",zlib.crc32(kind+data))
    rows=[]
    for y in range(32):
        row=bytearray([0])
        for x in range(32):
            inside=(x-16)**2+(y-16)**2<115
            row.extend((tone,132,90,255) if inside else (0,0,0,0))
        rows.append(bytes(row))
    return b"\x89PNG\r\n\x1a\n"+chunk(b'IHDR',struct.pack('>IIBBBBB',32,32,8,6,0,0,0))+chunk(b'IDAT',zlib.compress(b''.join(rows)))+chunk(b'IEND',b'')

class Core:
    def __init__(self,path):
        self.path=path
        with self.tx() as c:
            c.executescript(SCHEMA)

    @contextmanager
    def tx(self,write=True):
        c=sqlite3.connect(self.path,timeout=8,isolation_level=None)
        c.row_factory=sqlite3.Row
        c.execute("PRAGMA foreign_keys=ON")
        c.execute("BEGIN IMMEDIATE" if write else "BEGIN")
        try:
            yield c
            c.commit()
        except BaseException:
            c.rollback()
            raise
        finally:
            c.close()

    def owned(self,c,owner,sid):
        s=c.execute("SELECT * FROM sessions WHERE id=? AND owner=?",(sid,owner)).fetchone()
        if not s: raise Problem(404,"not_found")
        return s

    def job(self,c,owner,jid):
        j=c.execute("SELECT j.* FROM jobs j JOIN sessions s ON s.id=j.session_id WHERE j.id=? AND s.owner=?",(jid,owner)).fetchone()
        if not j: raise Problem(404,"not_found")
        return j

    def create(self,owner,title):
        sid=uid()
        with self.tx() as c:
            c.execute("INSERT INTO sessions(id,owner,title) VALUES(?,?,?)",(sid,owner,string(title,80)))
        return {"sessionId":sid,"selectionRev":0}

    def list_sessions(self,owner):
        with self.tx(False) as c:
            return {"sessions":[dict(r) for r in c.execute(
                "SELECT id AS sessionId,title FROM sessions WHERE owner=? ORDER BY rowid DESC LIMIT 50",(owner,))]}

    def submit(self,owner,sid,body):
        if set(body)-{"requestId","text","intent","baseVersionId","size","colors"}:
            raise Problem(422,"unsupported_fields")
        intent=body.get("intent")
        if intent not in ("generate","remix","transform"):
            raise Problem(422,"choose_intent")
        base=body.get("baseVersionId")
        if base is not None: base=string(base,128)
        if intent!="generate" and base is None: raise Problem(422,"choose_base_version")
        if intent=="generate" and base is not None: raise Problem(422,"use_remix_for_base")
        req=string(body.get("requestId"),100)
        params={"text":string(body.get("text"),1000),"intent":intent,"baseVersionId":base,
                "size":integer(body.get("size",24),16,128),"colors":integer(body.get("colors",8),2,48)}
        with self.tx() as c:
            self.owned(c,owner,sid)
            old=c.execute("SELECT * FROM jobs WHERE session_id=? AND request_id=?",(sid,req)).fetchone()
            if old:
                if json.loads(old["input_json"])["params"]!=params: raise Problem(409,"idempotency_conflict")
                return {"jobId":old["id"],"status":old["status"]}
            if base and not c.execute("SELECT 1 FROM versions WHERE id=? AND session_id=?",(base,sid)).fetchone():
                raise Problem(404,"base_not_found")
            history=[{k:m[k] for k in ("role","content")} for m in c.execute(
                "SELECT role,substr(content,1,240) AS content FROM messages WHERE session_id=? ORDER BY rowid DESC LIMIT 6",(sid,))]
            pins={x["name"]:x["value"] for x in c.execute("SELECT * FROM pins WHERE session_id=?",(sid,))}
            snapshot={"params":params,"recent":list(reversed(history)),"pins":pins,
                      "provider":"fixture","templateVersion":"douge-brief-v1"}
            mid,jid=uid(),uid()
            status="queued" if intent=="transform" else "awaiting_confirmation"
            c.execute("INSERT INTO messages VALUES(?,?,?,?)",(mid,sid,"user",params["text"]))
            c.execute("INSERT INTO jobs VALUES(?,?,?,?,?,?,?)",(jid,sid,req,dump(snapshot),mid,status,time.time()))
            event(c,sid,"message.created",{"messageId":mid,"jobId":jid,"role":"user","text":params["text"]})
            event(c,sid,"job."+status,{"jobId":jid,"intent":intent,"baseVersionId":base,
                                       "provider":"fixture","mayBill":False})
        return {"jobId":jid,"messageId":mid,"status":status}

    def action(self,owner,jid,action):
        with self.tx() as c:
            j=self.job(c,owner,jid)
            status=j["status"]
            if action=="confirm":
                if status=="awaiting_confirmation": status="queued"
                elif status not in ("queued","running","ready"): raise Problem(409,"not_confirmable")
            elif action=="cancel":
                if status in ("awaiting_confirmation","queued","running","unknown"): status="canceled"
                elif status!="canceled": raise Problem(409,"not_cancelable")
            if status!=j["status"]:
                c.execute("UPDATE jobs SET status=?,updated=? WHERE id=?",(status,time.time(),jid))
                event(c,j["session_id"],"job."+status,{"jobId":jid,"providerStopGuaranteed":False} if status=="canceled" else {"jobId":jid})
            return {"jobId":jid,"status":status}

    def claim(self):
        with self.tx() as c:
            j=c.execute("SELECT * FROM jobs WHERE status='queued' ORDER BY updated,id LIMIT 1").fetchone()
            if not j:return None
            c.execute("UPDATE jobs SET status='running',updated=? WHERE id=?",(time.time(),j["id"]))
            event(c,j["session_id"],"job.running",{"jobId":j["id"]})
            return dict(j)

    def fail(self,j):
        with self.tx() as c:
            x=c.execute("UPDATE jobs SET status='failed',updated=? WHERE id=? AND status='running'",(time.time(),j["id"]))
            if x.rowcount: event(c,j["session_id"],"job.failed",{"jobId":j["id"],"code":"fixture_failure"})

    def recover(self):
        # Run only once at startup of the sole worker in this reference.
        # Interrupted attempts are explicitly not put back into the paid queue.
        with self.tx() as c:
            for j in c.execute("SELECT id,session_id FROM jobs WHERE status='running'").fetchall():
                c.execute("UPDATE jobs SET status='unknown',updated=? WHERE id=?",(time.time(),j["id"]))
                event(c,j["session_id"],"job.unknown",{"jobId":j["id"],"code":"worker_interrupted"})

    def finish(self,j):
        p=json.loads(j["input_json"])["params"]
        image=None if p["intent"]=="transform" else png_fixture(130+sum(map(ord,p["text"]))%100)
        sid=j["session_id"]
        with self.tx() as c:
            live=c.execute("SELECT status FROM jobs WHERE id=?",(j["id"],)).fetchone()
            if not live or live["status"]!="running":return False
            if image is None:
                asset=c.execute("SELECT asset FROM versions WHERE id=? AND session_id=?",(p["baseVersionId"],sid)).fetchone()["asset"]
            else:
                asset=uid()
                c.execute("INSERT INTO assets VALUES (?,?,?)",(asset,sid,image))
            version=uid()
            cfg={"size":p["size"],"colors":p["colors"],"engineVersion":"client-runner","draftKind":"bead_config"}
            c.execute("INSERT INTO versions VALUES (?,?,?,?,?,?,?)",(version,sid,p["baseVersionId"],j["id"],asset,dump(cfg),time.time()))
            c.execute("UPDATE jobs SET status='ready',updated=? WHERE id=?",(time.time(),j["id"]))
            event(c,sid,"candidate.ready",{"jobId":j["id"],"versionId":version,"parentId":p["baseVersionId"],
                      "assetId":asset,"chartConfig":cfg,"fixture":True,"billed":False})
            mid=uid()
            msg="图纸参数已更新，沿用原图。" if image is None else "演示候选已就绪。"
            c.execute("INSERT INTO messages VALUES(?,?,?,?)",(mid,sid,"assistant",msg))
            event(c,sid,"message.created",{"messageId":mid,"jobId":j["id"],"role":"assistant","text":msg})
            return True

    def select(self,owner,sid,vid,revision):
        with self.tx() as c:
            s=self.owned(c,owner,sid)
            if revision!=s["selection_rev"]:raise Problem(409,"stale_selection")
            if type(vid) is not str or not c.execute("SELECT 1 FROM versions WHERE id=? AND session_id=?",(vid,sid)).fetchone():
                raise Problem(404,"version_not_found")
            revision+=1
            c.execute("UPDATE sessions SET selected=?,selection_rev=? WHERE id=?",(vid,revision,sid))
            out={"selectedVersionId":vid,"selectionRev":revision}
            event(c,sid,"selection.changed",out)
            return out

    def memory(self,owner,sid,body):
        name=body.get("name")
        if name not in ("subject","palette","lockedRegions","printNotes"):raise Problem(422,"unsupported_memory")
        with self.tx() as c:
            self.owned(c,owner,sid)
            if body.get("value") is None:
                c.execute("DELETE FROM pins WHERE session_id=? AND name=?",(sid,name))
            else:
                source=body.get("sourceMessageId")
                if not c.execute("SELECT 1 FROM messages WHERE id=? AND session_id=? AND role='user'",(source,sid)).fetchone():
                    raise Problem(404,"source_not_found")
                c.execute("INSERT INTO pins VALUES(?,?,?,?) ON CONFLICT(session_id,name) DO UPDATE SET value=excluded.value,source_id=excluded.source_id",
                          (sid,name,string(body["value"],280),source))
            event(c,sid,"memory.changed",{"name":name,"deleted":body.get("value") is None})
        return {"ok":True}

    def state(self,owner,sid,after):
        with self.tx(False) as c:
            s=self.owned(c,owner,sid)
            rows=c.execute("SELECT * FROM events WHERE session_id=? AND seq>? ORDER BY seq LIMIT 100",(sid,after)).fetchall()
            return {"sessionId":sid,"title":s["title"],"selectedVersionId":s["selected"],"selectionRev":s["selection_rev"],
                    "cursor":rows[-1]["seq"] if rows else min(after,s["seq"]),"lastSeq":s["seq"],
                    "events":[{"seq":r["seq"],"type":r["kind"],"payload":json.loads(r["body"])} for r in rows],
                    "memory":[dict(x) for x in c.execute("SELECT name,value,source_id AS sourceMessageId FROM pins WHERE session_id=?",(sid,))]}

    def asset(self,owner,key):
        with self.tx(False) as c:
            a=c.execute("SELECT image FROM assets a JOIN sessions s ON s.id=a.session_id WHERE a.id=? AND s.owner=?",(key,owner)).fetchone()
            if not a:raise Problem(404,"asset_not_found")
            return a["image"]

def serve(core,port):
    core.recover()
    stop=threading.Event()
    def worker():
        while not stop.wait(.08):
            j=core.claim()
            if j is None: continue
            try:
                time.sleep(.18)
                core.finish(j)
            except Exception:
                core.fail(j)
    threading.Thread(target=worker,daemon=True).start()
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*_): pass  # Do not log prompts, asset URLs, or credentials.
        def reply(self,code,value,mime="application/json; charset=utf-8"):
            data=value if isinstance(value,bytes) else dump(value).encode()
            self.send_response(code)
            self.send_header("Content-Type",mime)
            self.send_header("Cache-Control","no-store")
            self.send_header("X-Content-Type-Options","nosniff")
            self.send_header("Content-Length",str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        def execute(self):
            try:
                host=self.headers.get("Host")
                if host not in (f"127.0.0.1:{port}",f"localhost:{port}"):
                    raise Problem(403,"local_only")
                origin=self.headers.get("Origin")
                if origin and origin!="http://"+host:raise Problem(403,"same_origin_only")
                addr=urlsplit(self.path)
                parts=addr.path.strip("/").split("/")
                owner="local-demo"  # Only this loopback fixture. Real owner comes from an auth session.
                body={}
                if self.command=="POST":
                    if self.headers.get("X-Douge-Demo")!="1":raise Problem(403,"demo_header_required")
                    if self.headers.get("Content-Type","").split(";")[0]!="application/json":
                        raise Problem(415,"json_required")
                    try:
                        n=int(self.headers.get("Content-Length","0"))
                        if not 0<n<=64*1024:raise Problem(413,"request_size")
                        body=json.loads(self.rfile.read(n))
                    except (ValueError, UnicodeError):
                        raise Problem(400,"malformed_json")
                    if not isinstance(body,dict): raise Problem(422,"json_object_required")
                match (self.command,parts):
                    case ("POST",["v1","sessions"]):
                        return self.reply(201,core.create(owner,body.get("title")))
                    case ("GET",["v1","sessions"]):
                        return self.reply(200,core.list_sessions(owner))
                    case ("GET",["v1","sessions",sid]):
                        try: after=int(parse_qs(addr.query).get("after",["0"])[0])
                        except ValueError: raise Problem(400,"invalid_cursor")
                        return self.reply(200,core.state(owner,sid,max(after,0)))
                    case ("POST",["v1","sessions",sid,"messages"]):
                        return self.reply(202,core.submit(owner,sid,body))
                    case ("POST",["v1","sessions",sid,"selection"]):
                        return self.reply(200,core.select(owner,sid,body.get("versionId"),integer(body.get("expectedRevision"),0,2**31-1)))
                    case ("POST",["v1","sessions",sid,"memory"]):
                        return self.reply(200,core.memory(owner,sid,body))
                    case ("POST",["v1","jobs",jid,action]) if action in ("confirm","cancel"):
                        return self.reply(200,core.action(owner,jid,action))
                    case ("GET",["v1","assets",assetid]):
                        return self.reply(200,core.asset(owner,assetid),"image/png")
                    case _:
                        raise Problem(404,"not_found")
            except Problem as e:
                self.reply(e.status,{"error":e.code})
            except (BrokenPipeError, ConnectionResetError):
                pass
            except Exception:
                self.reply(500,{"error":"internal_error"})
        do_GET=execute
        do_POST=execute
    try:
        with ThreadingHTTPServer(("127.0.0.1",port),Handler) as server:
            print("豆格架构演示仅本机开放： http://127.0.0.1:"+str(port),flush=True)
            server.serve_forever()
    finally:
        stop.set()

def test():
    def fails(code,fn):
        try: fn()
        except Problem as e:
            assert e.code==code,(code,e.code)
        else: raise AssertionError(code)
    with tempfile.TemporaryDirectory() as t:
        core=Core(t+"/test.sqlite")
        owner="owner-a"
        sid=core.create(owner,"橘猫挂件")["sessionId"]
        other=core.create("owner-b","另一件作品")["sessionId"]
        req={"requestId":"turn-1","intent":"generate","text":"橘猫挂件","size":24,"colors":8}
        queued=core.submit(owner,sid,req)
        j=queued["jobId"]
        assert core.claim() is None
        print("PASS 01 未确认不派发")
        with ThreadPoolExecutor(max_workers=6) as pool:
            ids=list(pool.map(lambda _: core.submit(owner,sid,req)["jobId"],range(12)))
        assert set(ids)=={j}
        fails("idempotency_conflict",lambda:core.submit(owner,sid,{**req,"text":"不同内容"}))
        print("PASS 02 并发去重、请求号串用拒绝")
        core.memory(owner,sid,{"name":"subject","value":"橘猫","sourceMessageId":queued["messageId"]})
        core.action(owner,j,"confirm"); core.action(owner,j,"confirm")
        first=core.claim(); assert core.claim() is None
        assert core.finish(first) and not core.finish(first)
        st=core.state(owner,sid,0)
        v1=next(e["payload"] for e in st["events"] if e["type"]=="candidate.ready")
        assert st["selectedVersionId"] is None
        assert core.asset(owner,v1["assetId"]).startswith(b"\x89PNG\r\n\x1a\n")
        print("PASS 03 候选输出是真 PNG、完成只提交一次且不抢预览")
        core.select(owner,sid,v1["versionId"],0)
        fails("stale_selection",lambda:core.select(owner,sid,v1["versionId"],0))
        fails("not_found",lambda:core.state(owner,other,0))
        fails("asset_not_found",lambda:core.asset("owner-b",v1["assetId"]))
        fails("base_not_found",lambda:core.submit("owner-b",other,{**req,"requestId":"foreign","intent":"remix","baseVersionId":v1["versionId"]}))
        print("PASS 04 版本 CAS 与跨项目读取、改图隔离")
        n=core.submit(owner,sid,{**req,"requestId":"adjust","intent":"transform","baseVersionId":v1["versionId"],"colors":6})
        assert n["status"]=="queued"
        low=core.claim()
        snap=json.loads(low["input_json"]);assert snap["pins"]=={"subject":"橘猫"}
        core.memory(owner,sid,{"name":"subject","value":None})
        assert core.state(owner,sid,0)["memory"]==[] and snap["pins"]=={"subject":"橘猫"}
        assert core.finish(low)
        delta=core.state(owner,sid,st["cursor"])
        v2=next(e["payload"] for e in delta["events"] if e["type"]=="candidate.ready")
        assert v2["assetId"]==v1["assetId"] and v2["parentId"]==v1["versionId"] and v2["chartConfig"]["colors"]==6
        assert delta["selectedVersionId"]==v1["versionId"]
        print("PASS 05 减色复用原图、版本谱系和可撤销记忆")
        canceled=core.submit(owner,sid,{**req,"requestId":"cancel"})["jobId"]
        core.action(owner,canceled,"confirm")
        late=core.claim()
        core.action(owner,canceled,"cancel")
        assert not core.finish(late)
        assert not any(e["type"]=="candidate.ready" and e["payload"]["jobId"]==canceled for e in core.state(owner,sid,0)["events"])
        print("PASS 06 取消后丢弃迟到结果")
        lost=core.submit(owner,sid,{**req,"requestId":"interruption"})["jobId"]
        core.action(owner,lost,"confirm"); assert core.claim()["id"]==lost
        core=Core(t+"/test.sqlite"); core.recover()
        assert core.claim() is None
        assert any(e["type"]=="job.unknown" for e in core.state(owner,sid,delta["cursor"])["events"])
        print("PASS 07 重启未知状态，不自动重发")
        fresh=core.state(owner,sid,0)
        assert [e["seq"] for e in fresh["events"]]==list(range(1,1+fresh["lastSeq"]))
        assert core.state(owner,sid,fresh["cursor"])["events"]==[]
        print("PASS 08 事务事件游标连续与回放无重复")

if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--self-test",action="store_true")
    parser.add_argument("--serve",action="store_true")
    parser.add_argument("--db",default="douge-ai-demo.sqlite")
    parser.add_argument("--port",type=int,default=8764)
    a=parser.parse_args()
    if a.self_test:test()
    elif a.serve:serve(Core(a.db),a.port)
    else: parser.print_help()
