import test from 'node:test';
import assert from 'node:assert/strict';
import {createSeedData,createBlankCard,loadRpgState,saveRpgState,createCampaign} from '../src/desktop/ui/rpg-store.mjs';
import {assistantName,assistantCaption,setAssistantIdentities} from '../src/desktop/ui/assistant-names.mjs';
import {Host} from '../src/extension-host.mjs';
import {AgentRegistry,AgentAdapters} from '../src/agent-registry.mjs';
test('fresh client has empty user and campaign state and no active connections',()=>{
 const h=new Host();
 try{
  const a=new AgentRegistry({host:h,adapters:new AgentAdapters()});
  assert.deepEqual(a.ids(),[]);assert.deepEqual(h.list(),[]);assert.equal(h.live.size,0);
 }finally{h.db.close()}
 const d=createSeedData();
 for(const items of [d.universes,d.campaigns,d.cards,d.dicePresets,d.session.initiative,d.session.recentReceipts])assert.deepEqual(items,[]);
 for(const value of [d.session.campaignId,d.session.boundRoomId,d.session.mcpSecret,d.session.activeSpeakerCardId])assert.equal(value,'');
 assert.equal(d.session.running,false);assert.equal(d.session.mcpStatus.connected,false);assert.equal(d.session.mode,'offline');
});
test('new user content survives reloading a blank or previously populated client',()=>{
 const values=new Map(),storage={getItem:k=>values.get(k)||null,setItem:(k,v)=>values.set(k,v)};
 const first=loadRpgState(storage);assert.equal(first.cards.length,0);
 const c=createBlankCard({name:'本地创建的卡片'});first.cards.push(c);
 const camp=createCampaign(first,{title:'测试团'});saveRpgState(first,storage);
 const after=loadRpgState(storage);assert.equal(after.cards[0].name,c.name);assert.equal(after.campaigns[0].id,camp.id);
});
test('identity uses the engine unless a user supplied their own name',()=>{
 setAssistantIdentities();for(const [id,name] of [['codex','Codex'],['dsh','DSH'],['gemini','Gemini']]){
  assert.equal(assistantName(id),name);assert.equal(assistantCaption(id),name)
 }
 setAssistantIdentities({codex:{name:'测试账号'}});assert.equal(assistantName('codex'),'测试账号');
 setAssistantIdentities();
});
