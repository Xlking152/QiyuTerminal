// Test-only generated records. A fresh client starts with no stored game data.
import {createBlankCard,createSeedData,switchActiveCampaign} from '../../src/desktop/ui/rpg-store.mjs';
export function createRpgFixture(){
 const state=createSeedData();
 const docs=kind=>[1,2].map(i=>({id:kind+i,title:'测试文档 '+i,content:'测试字段 '+i,gmOnly:false}));
 for(const [id,ruleset,number] of [['ih','infinite-horror','一'],['pf','pf1e','二'],['co','coc7e','三']]){
  const card=createBlankCard({name:'测试角色'+number,ruleset});
  card.id='fixture-card-'+id;
  card.inSession=id==='ih';
  if(id==='ih')card.system.forms.push({...structuredClone(card.system.forms[0]),id:'alternate',formName:'备用形态'});
  state.cards.push(card);
  if(id==='co')continue;
  const universeId='fixture-world-'+id;
  state.universes.push({id:universeId,name:'测试世界 '+id,ruleset,docs:docs('u'+id)});
  state.campaigns.push({id:'fixture-'+id,title:'测试团 '+id,ruleset,type:'short',gmOwnerId:'user',linkUniverse:true,universeId,prepDocs:docs('c'+id),chapters:[]});
 }
 switchActiveCampaign(state,'fixture-ih');
 Object.assign(state.session,{mode:'demo',running:true,syncDiceToRpgmap:true});
 return state;
}
