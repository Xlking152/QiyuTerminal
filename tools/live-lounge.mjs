import {client,evidence} from './live-clients.mjs';
import {Host} from '../src/extension-host.mjs';
import {AgentRegistry,AgentAdapters} from '../src/agent-registry.mjs';
import {nativeLounge} from '../src/native-lounge.mjs';
import {createLounge} from '../src/lounge.mjs';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const role=process.argv[3];
assert(['codex','dsh'].includes(role));
async function verify(){
 if(fs.existsSync(path.join(evidence,'slot-'+(role==='codex'?1:2))))throw Error();
 const marker=crypto.randomUUID().slice(0,8);
 let profile,room;
 for(const slot of (role==='codex'?[1,5]:[2,6])){
  const host=new Host(path.join(evidence,role+'-real-lounge.sqlite'));
  const adapters=new AgentAdapters();
  const agents=new AgentRegistry({host,adapters});
  const lounge=createLounge(host,agents);
  let sent=false;
  const prompt=slot<=2?'请记住本次私聊的临时校验码 '+marker+'，只回复这个码。':'本次私聊上条消息中的临时校验码是什么？只回复码。';
  try{
   adapters.register({id:'verify.'+role,host:1,label:role,protocol:'managed',capabilities:['probe','text'],nativeSession:(...args)=>nativeLounge(...args,role),
    create(){
     const c=client(role,()=>{
      assert.equal(sent,false);
      fs.writeFileSync(path.join(evidence,'slot-'+slot),new Date().toISOString(),{flag:'wx'});
      sent=true;
     });
     const probe=c.probe.bind(c);
     c.probe=async()=>{const r=await probe();return {ok:r.ok,capabilities:r.ok?['text']:[]}};
     return c;
    },
    async invoke(c,{signal,session,payload,id}){
     assert.equal(id,profile.id);
     assert.equal(!!session.sessionId,slot>=5);
     const text=slot<=2?payload.text:'本机闲聊，不使用工具。'+prompt;
     if(slot>=5)assert(!text.includes(marker));
     return c.run({...session,signal,mode:'casual',access:'read-only',prompt:text,onApproval:async()=>false});
    }});
   if(!profile){
    const p=await agents.manage({operation:'create',adapterId:'verify.'+role});
    profile=await agents.manage({operation:'enable',id:p.id,revision:p.revision});
   }
   await agents.manage({operation:'probe',id:profile.id,revision:profile.revision});
   room??=await lounge({operation:'create',title:'临时校验',members:[profile.id]});
   const [result]=await lounge({operation:'send',id:room,text:prompt});
   const last=(await lounge({operation:'history',id:room})).at(-1);
   const ok=sent&&result.status==='sent'&&last.author===profile.id&&last.body.includes(marker);
   console.log({slot,sent,status:result.status,matched:ok});
   if(!ok)throw Error();
  }finally{agents.close();host.db.close()}
 }
}
verify().catch(()=>{console.log('verification incomplete');process.exitCode=1});
