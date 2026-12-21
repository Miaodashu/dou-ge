import { createServer } from 'node:http';
import { problem } from './core.mjs';
import { inspectImageBytes } from '../security.mjs';
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const isLoopbackHost=/^(127\.0\.0\.1|localhost)(:\d{1,5})?$/;
const cookie='douge_platform_dev';
async function body(req) {
  if(req.headers['content-type']?.split(';')[0]!=='application/json') throw problem('json_required',415);
  let n=0;
  const chunks=[];
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    n+=chunk.length;
    if(n>4096) {req.resume();throw problem('body_too_large',413);}
    chunks.push(chunk);
  }
  try {return JSON.parse(Buffer.concat(chunks));}catch{throw problem('invalid_json',400);}
}
export function platformServer(app,{origin}) {
  const allowed=new URL(origin);
  if(allowed.protocol!=='http:' || !isLoopbackHost.test(allowed.host) || allowed.origin!==origin) throw Error('Local preview requires a numerical or localhost origin');
  return createServer({requestTimeout:10_000,headersTimeout:8_000},async(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'");
    const json=(status,data)=>res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(data));
    try {
      if(!['127.0.0.1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress) || !isLoopbackHost.test(req.headers.host??'')) return json(403,{error:'loopback_only'});
      if(req.headers['sec-fetch-site'] && !['same-origin','none'].includes(req.headers['sec-fetch-site'])) return json(403,{error:'same_origin_only'});
      if(req.method==='POST' && (req.headers.origin!==origin || req.headers['x-douge-platform']!=='1')) return json(403,{error:'same_origin_only'});
      const path=req.url??'';
      const token=req.headers.cookie?.split(';').map(x=>x.trim()).find(x=>x.startsWith(cookie+'='))?.slice(cookie.length+1);
      const owner=await app.owner(token);
      if(req.method==='POST' && path==='/api/platform/dev/session') {
        if(process.env.NODE_ENV==='production' && process.env.DOUGE_ALLOW_DEV_SESSION!=='1') return json(403,{error:'dev_session_disabled'});
        if(!owner) res.setHeader('Set-Cookie',cookie+'='+await app.session()+'; Path=/api/platform; HttpOnly; SameSite=Strict; Max-Age=86400');
        return json(201,{});
      }
      if(!owner)return json(401,{error:'session_required'});
      if(req.method==='GET' && path==='/api/platform/quota')return json(200,await app.quota(owner));
      if(req.method==='POST' && path==='/api/platform/jobs') {
        const data=await body(req);
        if(!data || typeof data!=='object' || Object.keys(data).length!==1 || !Object.hasOwn(data,'prompt')) return json(400,{error:'invalid_request'});
        return json(202,await app.create(owner,req.headers['idempotency-key'],data.prompt));
      }
      if(req.method==='GET' && path==='/api/platform/jobs')return json(200,{jobs:await app.list(owner)});
      const [,,base,kind,id,...rest]=path.split('/');
      if(req.method==='GET' && base==='platform' && uuid.test(id??'') && !rest.length) {
        if(kind==='jobs') {const j=await app.get(owner,id);if(j)return json(200,j);}
        if(kind==='assets') {
          const png=await app.asset(owner,id);
          if(png){
            const info=inspectImageBytes(png);
            return res.writeHead(200,{'Content-Type':info.ok?info.mime:'image/png','Content-Length':png.length}).end(png);
          }
        }
      }
      return json(404,{error:'not_found'});
    } catch(e) {
      if(!res.headersSent) return json(e.status??500,{error:e.status?e.code:'internal_error'});
      res.destroy();
    }
  });
}
