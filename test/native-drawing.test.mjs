import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {Host} from '../src/extension-host.mjs';
import {createLounge} from '../src/lounge.mjs';
import {localWork} from '../src/local-work.mjs';
import {artIntent,chooseArtist} from '../src/image-intent.mjs';
import {agyFile,imagesTurn} from '../src/native-images.mjs';
import {qqArt,qqEngineAllowed,qqArtIntent} from '../src/desktop/qq-art.mjs';

const codex='builtin.codex-desktop',star='local.agy';
const people=[{id:'a',name:'甲',adapter:codex,ready:true},{id:'b',name:'乙',adapter:star,ready:true},{id:'c',name:'丙',adapter:'builtin.dsh',ready:true}];
const png='iVBORw0KGgo=';

test('only direct, addressed drawing requests select a matching verified native account',()=>{
 for(const text of ['怎么画一只猫？','不要画一张海报','例如，给我画一只猫','帮我写绘画提示词','今天去看画展'])assert.equal(artIntent(text),undefined);
 for(const [text,id,engine] of [['/Images 星云','a','images'],['/NanoBanana 月亮','b','star'],['/Nano Banana 木船','b','star'],
  ['乙，画一只猫','b','star'],['甲，画一朵花','a','images'],['大家，帮我画一张海报','a','images']]){
  const r=chooseArtist(artIntent(text,people),people);
  assert.equal(r.artist,id);assert.equal(r.engine,engine);
 }
 assert.throws(()=>chooseArtist(artIntent('乙，帮我画一只猫',people),people,'a'));
 assert.throws(()=>chooseArtist(artIntent('/Images 茶壶'),people.slice(1)));
 assert.throws(()=>chooseArtist(artIntent('/NanoBanana 茶壶'),people.slice(0,1)));
 for(const offline of ['只用本地画一幅画','/Images 不联网画一只猫','请离线生成一张图']){
  const request=artIntent(offline);
  assert.equal(request.blocked,true);assert.throws(()=>chooseArtist(request,people));
 }
});
test('QQ drawing is limited to the addressed native adapter and supported channel policy',()=>{
 assert.equal(qqEngineAllowed('star',star,{privacy:'public'}),true);
 assert.equal(qqEngineAllowed('images',star,{privacy:'public'}),false);
 assert.equal(qqEngineAllowed('images',codex,{privacy:'unknown'}),false);
 assert.equal(qqEngineAllowed('other',codex),false);
 const a={id:'a',qq:'100'},g={privacy:'standard',speakers:['a'],mention:true};
 assert.equal(qqArtIntent({text:'/Images tea'},a,'甲',g),undefined);
 assert.equal(qqArtIntent({text:'/Images tea',mentions:['100']},a,'甲',g).engine,'images');
 assert.equal(qqArtIntent({text:'甲，画一朵花',segments:[{}]},a,'甲',g),undefined);
});
test('QQ actual handler checks owner, account, scope before approval and delivery',async()=>{
 const a={id:'a',binding:'b'},q={owner:'1',toolLock:{mode:'manual'}},g={privacy:'standard',id:'g',speakers:['a']};
 let approvals=0,calls=0,deliveries=0,change=false;
 const agents={active:()=>true,current:()=>({id:'b',adapterId:codex}),profile:()=>({revision:1}),invoke:async(_,req)=>{
  calls++;await req.payload.visual.capture({generatedImages:[{status:'completed',result:png}]});
  if(change)g.privacy='private';
 }};
 const run=(u,engine)=>qqArt({a,g,q,agents,u,intent:{engine,prompt:'draw'},source:'s',signal:new AbortController().signal,current:()=>true,
  client:{groupMembership:async()=>({joined:true}),send:async msg=>{assert.equal(msg.groupId,g.id);deliveries++}},
  lock:{session:()=>({close(){},approve:async()=>{approvals++;return true}})}});
 await run('2','images');await run('1','unsupported');await run('1','star');
 assert.deepEqual([approvals,calls,deliveries],[0,0,0]);
 await run('1','images');assert.deepEqual([approvals,calls,deliveries],[1,1,1]);
 change=true;await assert.rejects(run('1','images'));assert.equal(deliveries,1);
});

async function fixture(t){
 const host=new Host(),dir=fs.mkdtempSync(path.join(os.tmpdir(),'qiyu-native-')),calls=[];
 t.after(()=>{host.db.close();fs.rmSync(dir,{recursive:true,force:true})});
 const agents={config:()=>({chatWorkspace:dir}),ids:()=>people.map(p=>p.id),active:()=>true,read:id=>people.find(p=>p.id===id),
  profile:id=>({id,revision:1}),current:p=>({id:'b-'+p.id,adapterId:people.find(x=>x.id===p.id).adapter}),
  checks:new Map(people.map(p=>[p.id,{capabilities:['text']}])),
  invoke:async(id,r)=>{
   assert.equal(r.operation,'art');calls.push([id,r.payload.text]);
   if(id==='b')return {image:{bytes:Buffer.from(png,'base64'),extension:'png',mimeType:'image/png'}};
   await r.payload.visual.capture({generatedImages:[{status:'completed',result:png}]});
  }};
 const work=localWork(host,agents);
 const lounge=createLounge(host,agents,dir);
 const id=await lounge({operation:'create',title:'测试会话',members:['a','b','c'],revisions:{a:1},confirm:true});
 const send=(text,requestId=randomUUID())=>lounge({operation:'send',text,id,chatMode:'chat',requestId,roundLimit:8});
 const latest=async()=> (await work({operation:'list'}))[0];
 return {agents,host,work,send,latest,lounge,id,calls,dir};
}
test('lounge quick art invokes one selected artist and returns an image without a task',async t=>{
 const {send,calls,latest}=await fixture(t);
 const id=randomUUID();
 const a=await send('甲，画一只猫',id);assert.equal(a[0].files.length,1);
 await assert.rejects(send('甲，画一只猫',id));
 const b=await send('乙，画一张海报');assert.equal(b[0].files.length,1);
 assert.deepEqual(calls.map(x=>x[0]),['a','b']);assert.equal(await latest(),undefined);
});

test('missing, blocked and mismatched drawing requests do not invoke another provider',async t=>{
 const {send,calls}=await fixture(t);
 for (const request of ['/Images','甲，/NanoBanana 测试','帮我用本地画一张海报','丙，画一只猫'])await assert.rejects(send(request));
 assert.deepEqual(calls,[]);
 const turn=imagesTurn(()=>{});
 await assert.rejects(turn.capture({text:'done',generatedImages:[]}));
 assert.equal(turn.output(),undefined);
});
test('AGY only accepts a unique new image in one session',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'art-test-')),id=randomUUID(),dir=path.join(root,'brain',id);
 fs.mkdirSync(dir,{recursive:true});
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 fs.writeFileSync(path.join(dir,'test.png'),Buffer.from('iVBORw0KGgo=','base64'));
 assert.equal((await agyFile(root,id,Date.now())).extension,'png');
 await assert.rejects(agyFile(root,id,Date.now()+8000));
 fs.copyFileSync(path.join(dir,'test.png'),path.join(dir,'two.png'));
 await assert.rejects(agyFile(root,id,Date.now()));
 await assert.rejects(agyFile(root,'../other',0));
});
