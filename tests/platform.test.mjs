import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { install, platform } from '../server/platform/core.mjs';
import { platformServer } from '../server/platform/http.mjs';
const url=process.env.DOUGE_PLATFORM_TEST_DB_URL;
if(!url)throw Error('Set DOUGE_PLATFORM_TEST_DB_URL to a local PostgreSQL connection string (isolated schema is created).');
const connect=new URL(url);
if(!['127.0.0.1','localhost'].includes(connect.hostname)) throw Error('Use local PostgreSQL for the tests.');
const admin=new pg.Pool({connectionString:url});
const schema='douge_test_'+process.pid+'_'+Date.now();
await admin.query('CREATE SCHEMA '+schema);
const pool=new pg.Pool({connectionString:url,options:'-c search_path='+schema,max:12});
const directory=await mkdtemp(join(tmpdir(),'douge-private-'));
const createApp=(options={})=>platform(pool,{directory,leaseMs:12_000,...options});
const app=createApp();
await install(pool);
async function owner(service=app){return service.owner(await service.session());}
async function phase(id){return (await pool.query('select phase from douge_platform_jobs where id=$1',[id])).rows[0].phase;}
async function calls(id){return Number((await pool.query('select count(*) from douge_platform_mock_dispatch where job=$1',[id])).rows[0].count);}
async function expire(){await pool.query("update douge_platform_jobs set lease_until=clock_timestamp()-interval '1 sec' where phase in ('dispatch','received')");}
const key=n=>'contract-request-'+n;
test.after(async()=>{await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();await rm(directory,{recursive:true,force:true});});
test('real concurrent transactions prevent overspend; replay and payload mismatch',async()=>{
  const u=await owner();
  const replay=await Promise.all(Array.from({length:5},()=>app.create(u,key(1),'猫')));
  assert.equal(new Set(replay.map(j=>j.id)).size,1);
  await assert.rejects(app.create(u,key(1),'狗'),{code:'idempotency_conflict'});
  const race=await Promise.allSettled(Array.from({length:8},(_,i)=>app.create(u,key(i+10),'猫')));
  assert.equal(race.filter(x=>x.status==='fulfilled').length,4);
  assert.deepEqual(await app.quota(u),{available:0,held:50,spent:0,price:10});
  await Promise.all(Array.from({length:10},()=>app.step()));
  assert.deepEqual(await app.quota(u),{available:0,held:0,spent:50,price:10});
  assert.equal(await calls(replay[0].id),1);
});
test('provider receipt lost: recover unknown and release without another submission',async()=>{
  const interrupted=createApp({fail:async(name)=>{if(name==='accepted')throw Error('provider receipt dropped');}});
  const u=await owner(), j=await app.create(u,key(30),'白猫');
  await assert.rejects(interrupted.step(),/receipt dropped/);
  assert.equal(await phase(j.id),'dispatch');
  await expire();
  await app.step();
  assert.equal((await app.get(u,j.id)).status,'unknown');
  assert.equal(await calls(j.id),1);
  assert.deepEqual(await app.quota(u),{available:50,held:0,spent:0,price:10});
});
test('retry copy and finalize separately, with expired vendor link after writing',async()=>{
  let where='before-store';
  const interrupted=createApp({fail:async(name)=>{if(where===name)throw Error(name);}});
  const u=await owner(), j=await app.create(u,key(40),'橘猫');
  await interrupted.step();
  assert.equal(await phase(j.id),'received');
  assert.equal(await app.asset(u,j.id),null);
  assert.equal((await app.quota(u)).held,10);
  await expire();
  where='after-store';
  await interrupted.step();
  assert.equal((await app.quota(u)).spent,0);
  await pool.query("update douge_platform_jobs set mock_expires=clock_timestamp()-interval '1 sec' where id=$1",[j.id]);
  await expire();
  await app.step();
  assert.equal((await app.get(u,j.id)).status,'succeeded');
  assert.equal(await calls(j.id),1);
  assert.deepEqual(await app.quota(u),{available:40,held:0,spent:10,price:10});
  assert.equal((await app.asset(u,j.id)).subarray(1,4).toString(),'PNG');
  const other=await owner();
  assert.equal(await app.get(other,j.id),undefined);
  assert.equal(await app.asset(other,j.id),null);
});
test('stale worker cannot capture over a replacement claim',async()=>{
  let reached,unblock;
  const checkpoint=new Promise(r=>{reached=r;});
  const blocked=new Promise(r=>{unblock=r;});
  const stale=createApp({fail:async name=>{if(name==='after-store'){reached();await blocked;}}});
  const u=await owner(),j=await app.create(u,key(50),'小挂件');
  const pending=stale.step();
  await Promise.race([checkpoint,pending.then(()=>{throw Error('did not reach checkpoint');})]);
  try {
    await expire();
    await app.step();
  } finally {unblock();}
  await pending;
  assert.equal(await calls(j.id),1);
  assert.equal((await app.quota(u)).spent,10);
  assert.equal((await pool.query("select count(*)::int as n from douge_platform_ledger where job=$1 and kind in ('capture','release')",[j.id])).rows[0].n,1);
});
test('definite storage failure releases after bounded retries',async()=>{
  const interrupted=createApp({fail:async name=>{if(name==='before-store')throw Error('disk was unavailable');}});
  const u=await owner(),j=await app.create(u,key(60),'兔子');
  for(let i=0;i<4;i++){await interrupted.step();await expire();}
  assert.equal((await app.get(u,j.id)).status,'failed');
  assert.equal(await calls(j.id),1);
  assert.deepEqual(await app.quota(u),{available:50,held:0,spent:0,price:10});
});
test('HTTP session, owner boundary, status recovery, and asset after restart',async()=>{
  const origin='http://127.0.0.1:5173';
  const server=platformServer(app,{origin});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const root='http://127.0.0.1:'+server.address().port+'/api/platform';
  const headers={origin,'x-douge-platform':'1'};
  const cookie=async()=>{
    const r=await fetch(root+'/dev/session',{method:'POST',headers});
    assert.equal(r.status,201);
    const data=r.headers.get('set-cookie');
    assert.ok(data.includes('HttpOnly'));
    return data.split(';')[0];
  };
  try {
    assert.equal((await fetch(root+'/dev/session',{method:'POST'})).status,403);
    assert.equal((await fetch(root+'/quota')).status,401);
    const a=await cookie(),b=await cookie();
    const req={method:'POST',headers:{...headers,cookie:a,'content-type':'application/json','idempotency-key':key(70)},body:JSON.stringify({prompt:'小狐狸'})};
    const r=await fetch(root+'/jobs',req);
    assert.equal(r.status,202);
    const j=await r.json();
    assert.equal((await (await fetch(root+'/jobs',req)).json()).id,j.id);
    await createApp().step(); // prior app's in-memory state is not needed
    assert.equal((await fetch(root+'/jobs/'+j.id,{headers:{cookie:b}})).status,404);
    const done=await (await fetch(root+'/jobs/'+j.id,{headers:{cookie:a}})).json();
    assert.equal(done.status,'succeeded');
    assert.equal((await fetch(root+'/assets/'+j.id,{headers:{cookie:b}})).status,404);
    const image=await fetch(new URL(done.assetUrl,root),{headers:{cookie:a}});
    assert.equal(image.status,200);
    assert.equal(image.headers.get('cache-control'),'no-store');
    assert.equal(Buffer.from(await image.arrayBuffer()).subarray(1,4).toString(),'PNG');
  } finally { await new Promise(r=>server.close(r)); }
});


test('private platform storage stays outside the static root and Vite denies legacy files', async () => {
  const { defaultPrivateDir, privateDirectory } = await import('../server/platform/private-dir.mjs');
  const { relative, sep } = await import('node:path');
  assert.ok(relative(process.cwd(), defaultPrivateDir).startsWith('..' + sep));
  await assert.rejects(privateDirectory(process.cwd()), /outside/);
  assert.equal(await privateDirectory(directory), await (await import('node:fs/promises')).realpath(directory));
  for (const config of [await import('../vite.config.mjs'), await import('./vite.acceptance.config.mjs')]) {
    for (const rule of ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/data/platform-private/**'])
      assert.ok(config.default.server.fs.deny.includes(rule), rule);
  }
});
