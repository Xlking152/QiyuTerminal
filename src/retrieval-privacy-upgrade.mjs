import {evidenceAllowed,sourceAliases} from './retrieval-engine.mjs';
import {privateSignaturesForRole} from './retrieval-adapter.mjs';

/** Retire only affected external histories; never restart a turn or touch main IDs. */
export function applyRetrievalPrivacyUpgrade({data,soul,terminal,native,now=Date.now}){
 if(data.getSetting('retrieval-content-privacy-version',0)>=1)return;
 const retired=[];
 for(const group of data.listGroups().filter(g=>g.kind==='temporary'&&g.enabled)){
  const rows=soul.archive.load(group.id).rows.filter(r=>r.memoryEligible),aliases=sourceAliases(rows);
  for(const role of ['codex','dsh']){
   const scope={role,groupId:group.id,audience:'qq',home:false,privateSignatures:privateSignaturesForRole(soul,role)};
   if(!rows.some(r=>!evidenceAllowed(r,scope,aliases,now())))continue;
   const change={role,groupId:group.id,reason:'检索升级：旧上下文可能含私密或来源不明引用，按内容权限收紧退役'};
   terminal.invalidate(change);native.invalidate(change);retired.push({role,groupId:group.id});
  }
 }
 data.setSetting('retrieval-content-privacy-upgrade',{at:now(),retired});
 data.setSetting('retrieval-content-privacy-version',1);
}
