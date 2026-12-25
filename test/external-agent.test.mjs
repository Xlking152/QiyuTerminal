import {test} from 'node:test';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {WebSocketServer} from 'ws';
import {Host} from '../src/extension-host.mjs';
import {AgentRegistry,AgentAdapters} from '../src/agent-registry.mjs';
import {externalPackages} from '../src/external-packages.mjs';
import {createLounge} from '../src/lounge.mjs';

test('independent websocket adapter registers, talks, detaches and retains transcript',async t=>{
 const server=new WebSocketServer({host:'127.0.0.1',port:0});
 await once(server,'listening');
 const host=new Host(),agents=new AgentRegistry({host,adapters:new AgentAdapters()});
 const store=externalPackages(host,agents),lounge=createLounge(host,agents);
 t.after(async()=>{await store.close();server.close();host.db.close()});
 const manifest={schemaVersion:2,id:'fixture.text',version:'1.0.0',host:'^2.0.0',name:'offline',endpoint:'ws://127.0.0.1:'+server.address().port+'/agent',type:'Capability',permissions:['network.loopback'],dependencies:[],slots:['detail'],capabilities:['chat']};
 const secret=crypto.randomUUID();
 server.on('connection',ws=>ws.on('message',raw=>{
  const {id,method,params}=JSON.parse(raw);
  if(method==='initialize')ws.send(JSON.stringify({jsonrpc:'2.0',id,result:{id:manifest.id,version:manifest.version,tools:['chat']}}));
  else{
   assert.equal(params.name,'chat');
   assert.ok(params.arguments.text.includes(secret));
   ws.send(JSON.stringify({jsonrpc:'2.0',id,result:{text:'fixture received'}}));
  }
 }));
 await store.manage({operation:'install',manifest});
 const [info]=await store.manage({operation:'list'});
 await store.manage({...info,operation:'enable'});
 const a=await agents.manage({operation:'create',adapterId:manifest.id});
 const p=await agents.manage({operation:'enable',id:a.id,revision:a.revision});
 await agents.manage({operation:'probe',id:a.id,revision:p.revision});
 const id=await lounge({operation:'create',title:'Test',members:[p.id]});
 const result=await lounge({operation:'send',id,text:secret});
 assert.equal(result[0].status,'sent');
 await store.manage({...info,operation:'uninstall'});
 await assert.rejects(lounge({operation:'send',id,text:secret}));
 assert.equal((await lounge({operation:'history',id}))[1].body,'fixture received');
 assert.equal(agents.profile(p.id).id,p.id);
});
