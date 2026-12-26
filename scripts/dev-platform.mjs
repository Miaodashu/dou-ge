import {spawn} from 'node:child_process';
import {deriveProxyEnv} from '../server/proxy.mjs';
const port=process.env.DOUGE_PLATFORM_WEB_PORT??'5173';
if(!process.env.DOUGE_PLATFORM_DB_URL)throw Error('Missing local DOUGE_PLATFORM_DB_URL; see README.');
const env={...deriveProxyEnv(),DOUGE_PLATFORM_LOCAL:'1',VITE_DOUGE_PLATFORM:'1',DOUGE_PLATFORM_ORIGIN:'http://127.0.0.1:'+port};
const specs=[['node',['server/platform/main.mjs','api']],['node',['server/platform/main.mjs','worker']],['node',['node_modules/vite/bin/vite.js','--host','127.0.0.1','--port',port,'--strictPort']]];
const children=specs.map(([cmd,args])=>spawn(cmd,args,{env,stdio:'inherit'}));
let stopped=false;
function stop(code) {
  if(stopped)return;stopped=true;process.exitCode=code;
  for(const proc of children) if(proc.exitCode===null)proc.kill('SIGTERM');
}
process.once('SIGINT',()=>stop(0));process.once('SIGTERM',()=>stop(0));
for(const proc of children) {
  proc.on('error',error=>{console.error(error.message);stop(1);});
  proc.on('exit',code=>{if(!stopped)stop(code||1);});
}
