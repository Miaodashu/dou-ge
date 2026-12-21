import pg from 'pg';
import { platform, install } from './core.mjs';
import { platformServer } from './http.mjs';
import { setTimeout } from 'node:timers/promises';
import { resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
const mode=process.argv[2];
if(!['api','worker'].includes(mode)||process.env.DOUGE_PLATFORM_LOCAL!=='1'||!process.env.DOUGE_PLATFORM_DB_URL)
  throw Error('Opt-in local only: DOUGE_PLATFORM_LOCAL=1 and DOUGE_PLATFORM_DB_URL are required');
const db=new URL(process.env.DOUGE_PLATFORM_DB_URL);
if(!['postgres:','postgresql:'].includes(db.protocol)||!['127.0.0.1','localhost'].includes(db.hostname))
  throw Error('Use a disposable local PostgreSQL instance for the mock');
const workspace=fileURLToPath(new URL('../..',import.meta.url));
const directory=resolve(process.env.DOUGE_PLATFORM_PRIVATE_DIR??'data/platform-private');
const underWorkspace=relative(workspace,directory);
if(!underWorkspace || (!underWorkspace.startsWith('..')&&!isAbsolute(underWorkspace)&&!underWorkspace.startsWith('data/'))) {
  throw Error('Private files must be outside the project or under the blocked data/ directory');
}
const pool=new pg.Pool({connectionString:db.href,max:5,statement_timeout:8000,connectionTimeoutMillis:3000});
pool.on('error',()=>{if(!closed)console.error('PostgreSQL idle connection was lost; retrying on demand.');});
let closed=false, api;
const shut=()=>{closed=true;api?.close();};
process.once('SIGINT',shut); process.once('SIGTERM',shut);
try {
  await install(pool);
  const providerConfig =
    process.env.DOUGE_PLATFORM_PROVIDER && process.env.DOUGE_PLATFORM_API_KEY
      ? {
          service: process.env.DOUGE_PLATFORM_PROVIDER,
          apiKey: process.env.DOUGE_PLATFORM_API_KEY,
          model: process.env.DOUGE_PLATFORM_MODEL,
          price: process.env.DOUGE_PLATFORM_PRICE
            ? Number(process.env.DOUGE_PLATFORM_PRICE)
            : undefined,
        }
      : null;
  const app=platform(pool,{
    directory:resolve(process.env.DOUGE_PLATFORM_PRIVATE_DIR??'data/platform-private'),
    providerConfig,
  });
  if(mode==='api') {
    api=platformServer(app,{origin:process.env.DOUGE_PLATFORM_ORIGIN??'http://127.0.0.1:5173'});
    await new Promise((ok,bad)=>{
      api.on('error',bad).once('close',ok).listen(Number(process.env.DOUGE_PLATFORM_API_PORT??8789),'127.0.0.1',()=>console.log('Douge mock API ready'));
    });
  } else {
    while(!closed) {
      try {if(!await app.step()) await setTimeout(300);}
      catch {console.error('Mock worker step interrupted; it will recover from the database checkpoint.'); await setTimeout(500);}
    }
  }
} finally { await pool.end(); }
