import {pluginCenter} from '../src/desktop/plugin-center.mjs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {runtimePool,inspectRuntime,matchesWebUi} from '../src/desktop/qq-runtime.mjs';

async function port(){
 const server=net.createServer();
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const n=server.address().port;
 await new Promise(r=>server.close(r));return n
}
async function waitFor(test){
 for(let i=0;i<100;i++){if(test())return;await delay(100)}
 assert.fail('fixture not ready')
}
test('standalone CLI: isolated data, per-instance WebUI, child tree shutdown',{skip:process.platform!=='win32'},async t=>{
 const root=fs.mkdtempSync(path.resolve('tools/.mock-runtime-')),base=path.join(root,'bin','fixture');
 const pool=runtimePool(root,()=>{});
 t.after(async()=>{
  await pool.all();
  assert.equal(path.dirname(fs.realpathSync(root)),path.resolve('tools'));
  assert.ok(path.basename(root).startsWith('.mock-runtime-'));
  fs.rmSync(root,{recursive:true})
 });
 for(const folder of ['chunks','webui'])fs.mkdirSync(path.join(base,folder),{recursive:true});
 function put(name,text){fs.writeFileSync(path.join(base,name),text)}
 put('package.json','{"main":"start.js","version":"fixture"}');
 put('default_config.json','{"ob11":{"connect":[{"type":"ws"}]}}');
 put('webui/index.html','ok');
 put('chunks/settings.js','ob11: "@fixture/plugin-onebot11", "builtin:nt-protocol":"@fixture/plugin-nt-protocol"');
 put('start.js',`
 const fs=require('fs'),cp=require('child_process');
 if(!process.argv.includes('--no-manager'))process.exit(1);
 const ws=JSON.parse(fs.readFileSync('data/instances/default/plugins.json')).entries[0].config.connect[0];
 if(!ws.token||ws.messageFormat!=='array'||!ws.enable||process.argv.includes(ws.token))process.exit(2);
 if(fs.existsSync('integration')){
  const server=new (require('ws').WebSocketServer)({host:ws.host,port:ws.port});
  server.on('connection',(socket,req)=>{
   if(req.headers.authorization!=='Bearer '+ws.token)return socket.close();
   socket.on('message',packet=>{
    const {action,echo}=JSON.parse(packet);
    const data=action==='get_login_info'?{user_id:+fs.readFileSync('integration','utf8')}:action==='get_status'?{online:true}:[];
    socket.send(JSON.stringify({echo,status:'ok',retcode:0,data}))
   })
  })
 }else{
 const child=cp.spawn(process.execPath,['-e',"require('net').createServer().listen("+ws.port+",'127.0.0.1')"],{stdio:'ignore'});
 fs.writeFileSync('pid',String(child.pid));
 }
 require('http').createServer((req,res)=>res.end('ok')).listen(+process.env.LLBOT_WEBUI_PORT,'127.0.0.1');
 `);
 assert.equal(inspectRuntime(root).version,'fixture');
 const a={id:'A',qq:'123456',port:await port(),webPort:await port()};
 const b={id:'B',qq:'234567',port:await port(),webPort:await port()};
 await Promise.all([pool.start(root,a),pool.start(root,b)]);
 await waitFor(()=>pool.state('A').webReady&&pool.state('B').webReady);
 assert.notEqual(pool.get('A').token,pool.get('B').token);
 await assert.rejects(pool.start(root,{...a,id:'C'}),/端口/);
 await pool.stop('A');
 assert.equal(pool.state('B').running,true);
 await pool.start(root,a);
 await waitFor(()=>pool.state('A').webReady);
 const dirs=fs.readdirSync(path.join(root,'.local','qq-instances'));
 assert.equal(dirs.length,2);
 const pids=dirs.map(dir=>+fs.readFileSync(path.join(root,'.local','qq-instances',dir,'pid'),'utf8'));
 pool.get('B').child.kill();
 await waitFor(()=>!pool.state('B').running);
 await pool.all();await delay(200);
 for(const pid of pids)assert.throws(()=>process.kill(pid,0));
 const db=new DatabaseSync(':memory:'),store=new Map();
 db.exec('CREATE TABLE state(id TEXT,k TEXT,v TEXT)');
 const agents={root,ids:()=>['A','B'],profile:id=>id,current:id=>({id,adapterId:'local.api'}),checks:new Map()};
 const plugin=pluginCenter({db,read:(n,k)=>store.get(k),save:(n,k,v)=>store.set(k,v)},agents);
 const run=(operation,v={})=>plugin.manage({operation,...v});
 const state=async()=> (await run('state')).accounts[0];
 const setLogin=value=>dirs.forEach(dir=>fs.writeFileSync(path.join(root,'.local','qq-instances',dir,'integration'),value));
 try{
  await run('toggle');await run('account',a);
  await assert.rejects(run('account',{...b,webPort:a.port}),/重复/);
  await run('runtimePath',{folder:root});
  setLogin('0');
  await run('runtimeStart',a);
  for(let n=0;n<80&&!(await state()).webReady;n++)await delay(100);
  assert.equal(await run('runtimePage',a),a.webPort);
  assert.equal((await state()).online,false);
  setLogin(a.qq);
  for(let n=0;n<130&&!(await state()).online;n++)await delay(100);
  assert.equal((await state()).online,true);
  setLogin(b.qq);
  await run('runtimeRestart',a);
  for(let n=0;n<130&&!(await state()).connectionError;n++)await delay(100);
  assert.match((await state()).connectionError,/不一致/);
  assert.equal((await state()).online,false);
  await run('runtimeShutdown');
  assert.equal((await state()).running,false)
 }finally{await plugin.stop();db.close()}
});

test('matchesWebUi tolerates dynamic WebUI HTML changes while rejecting unrelated services',()=>{
 const index='<!DOCTYPE html><html><head><title>WebUI</title></head><body><div id="root"></div><script src="./assets/index-AAA.js"></script></body></html>';
 assert.equal(matchesWebUi(200,'text/html',index,index),true);
 assert.equal(matchesWebUi(200,'text/html; charset=utf-8','<!DOCTYPE html><html><head><base href="/"><title>WebUI</title></head><body><div id="root"></div><script src="./assets/index-BBB.js"></script></body></html>',index),true);
 assert.equal(matchesWebUi(200,'application/json','{"ok":true}',index),false);
 assert.equal(matchesWebUi(200,'text/html','<!DOCTYPE html><html><head><title>Other App</title></head><body><div id="root"></div></body></html>',index),false);
 assert.equal(matchesWebUi(500,'text/html',index,index),false);
 assert.equal(matchesWebUi(200,'text/plain','ok','ok'),true);
 assert.equal(matchesWebUi(200,'text/plain','nope','ok'),false);
});

test('runtimePool captures sanitized stderr tail when managed instance crashes',{skip:process.platform!=='win32'},async t=>{
 const root=fs.mkdtempSync(path.resolve('tools/.mock-crash-')),base=path.join(root,'bin','fixture');
 const pool=runtimePool(root,()=>{});
 t.after(async()=>{await pool.all();fs.rmSync(root,{recursive:true})});
 for(const folder of ['chunks','webui'])fs.mkdirSync(path.join(base,folder),{recursive:true});
 const put=(name,text)=>fs.writeFileSync(path.join(base,name),text);
 put('package.json','{"main":"start.js","version":"fixture"}');
 put('default_config.json','{"ob11":{"connect":[{"type":"ws"}]}}');
 put('webui/index.html','ok');
 put('chunks/settings.js','ob11: "@fixture/plugin-onebot11", "builtin:nt-protocol":"@fixture/plugin-nt-protocol"');
 put('start.js','if(!process.argv.includes("--no-manager"))process.exit(1);console.error("BOOT_ERR_CODE_42 Bearer secret_abc_999");process.exit(7);');
 const a={id:'CRASH',qq:'123456',port:await port(),webPort:await port()};
 await pool.start(root,a);
 await waitFor(()=>!pool.state('CRASH').running&&Boolean(pool.state('CRASH').runtimeError));
 const st=pool.state('CRASH');
 assert.match(st.runtimeError,/BOOT_ERR_CODE_42/);
 assert.doesNotMatch(st.runtimeError,/secret_abc_999/);
 assert.match(st.stderrTail,/BOOT_ERR_CODE_42/);
});