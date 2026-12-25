import {qqArgs,qqThread,verifyQQThread} from '../src/providers/qq-codex-policy.mjs';
const locked=process.argv.includes('--locked');
// Offline capability check. No account, external model, real thread or group input.
import {createServer} from 'node:http';
import {spawn,execFileSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {resolveCodexCommand} from '../src/providers/codex-command.mjs';

const {file,args}=await resolveCodexCommand({bin:process.env.CODEX_BIN||'codex',cwd:process.cwd()});
const base=path.resolve('build-local');
mkdirSync(base,{recursive:true});
const dir=mkdtempSync(path.join(base,'qq-probe-')),home=path.join(dir,'home'),cwd=path.join(dir,'empty');
mkdirSync(home);mkdirSync(cwd);
const env={CODEX_HOME:home,HOME:home,USERPROFILE:home};
for(const k of ['Path','SystemRoot','TEMP','TMP','ComSpec','PATHEXT'])if(process.env[k])env[k]=process.env[k];
const opts={cwd,env,windowsHide:true};
const exec=(...a)=>execFileSync(file,[...args,...a],{...opts,timeout:10000,encoding:'utf8'});
console.log(exec('--version').trim());
exec('app-server','generate-json-schema','--experimental','--out',path.join(dir,'schema'));
const schema=JSON.parse(readFileSync(path.join(dir,'schema/v2/ThreadStartParams.json')));
const supports=Object.hasOwn(schema.properties,'isolatedDynamicTools');
console.log({supports});
const marker='QQ_PROBE_NO_INHERIT_02';
writeFileSync(path.join(cwd,'AGENTS.md'),marker);
const server=createServer();
await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
const url='http://127.0.0.1:'+server.address().port+'/v1';
writeFileSync(path.join(home,'config.toml'),`model_provider="qq_fixture"
model="gpt-5.4"
${locked?'[mcp_servers.qq_fixture_mcp]\ncommand="qiyu-nonexistent-stub"\nrequired=true':''}
[analytics]
enabled=false
[model_providers.qq_fixture]
name="Offline fixture"
base_url="${url}"
wire_api="responses"
requires_openai_auth=false
request_max_retries=0
stream_max_retries=0
`);
const child=spawn(file,[...args,'app-server','--listen','stdio://',...(locked?qqArgs:[])],{...opts,stdio:'pipe'});
const exit=once(child,'exit');
const stopped=exit.then(()=>{throw Error('fixture process stopped before verification')});
child.stderr.resume();
const lines=createInterface({input:child.stdout});
const send=m=>child.stdin.write(JSON.stringify(m)+'\n');
let seq=0;
function rpc(method,params){
 const id=++seq;
 return Promise.race([stopped,new Promise((resolve,reject)=>{
  const handler=line=>{
   const m=JSON.parse(line);
   if(m.id!==id||m.method)return;
   lines.off('line',handler);
   if(m.error)reject(Error(method+' rejected '+m.error.code+' '+String(m.error.message).slice(0,160)));else resolve(m.result)
  };
  lines.on('line',handler);send({id,method,params})
 })])
}
const body=new Promise(resolve=>server.on('request',async(req,res)=>{
 if(!req.url.endsWith('/responses')||req.method!=='POST'){res.writeHead(404).end();return}
 const chunks=[];for await(const x of req)chunks.push(x);
 const bytes=Buffer.concat(chunks);
 const text=(req.headers['content-encoding']==='zstd'?(await import('node:zlib')).zstdDecompressSync(bytes):bytes).toString();
 res.writeHead(400).end('offline probe stopped');
 resolve(JSON.parse(text))
}));
const deadline=setTimeout(()=>child.kill(),9000);
try{
 await rpc('initialize',{clientInfo:{name:'qq_probe',version:'1.0'},capabilities:{experimentalApi:true}});
 send({method:'initialized',params:{}});
 const policy=locked?'untrusted':'never';
 const config=locked?(await rpc('config/read',{includeLayers:false,cwd})).config:null;
 const start=await rpc('thread/start',locked?{...qqThread(config,cwd),modelProvider:'qq_fixture'}:{ephemeral:true,isolatedDynamicTools:true,dynamicTools:[],environments:[],cwd,modelProvider:'qq_fixture',sandbox:'read-only',approvalPolicy:'never'});
 console.log({ephemeral:start.thread.ephemeral,provider:start.modelProvider,isolatedFlag:start.isolatedDynamicTools,sourceCount:start.instructionSources?.length});
 if(start.modelProvider!=='qq_fixture'||!start.thread.ephemeral)throw Error('fixture rejected');
 if(locked)verifyQQThread(start,cwd,home,'qq_fixture');
 await rpc('turn/start',{threadId:start.thread.id,input:[{type:'text',text:'synthetic probe'}],environments:[],approvalPolicy:policy,sandboxPolicy:{type:'readOnly',networkAccess:false}});
 const request=await Promise.race([body,stopped]);
 const tools=request.tools?.map(x=>x.name||x.type);
 const inherited=JSON.stringify(request).includes(marker);
 console.log({tools,inherited});
 if(locked){
  if(inherited||!tools?.includes('qq_operation')||tools.some(x=>!['qq_operation','message_user'].includes(x)))throw Error('Unexpected tool surface or project instructions');
  console.log('QQ restricted tool check passed. Native account not tested.')
 }else if(!supports||start.isolatedDynamicTools!==true||!Array.isArray(tools)||tools.length||inherited||start.instructionSources?.length){console.log('BLOCKED');process.exitCode=2}
 else console.log('Offline empty-tool check passed. Native account not tested.');
}finally{
 clearTimeout(deadline);child.kill();lines.close();server.closeAllConnections();server.close()
}
