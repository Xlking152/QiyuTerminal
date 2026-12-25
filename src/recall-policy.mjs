// A turn is issued by the controller, never by the model or a search string.
export function needsRecall(text=''){
 const q=String(text).trim();
 if(!q||/不用查|别查|不要检索|无需回忆|不要回忆/.test(q))return false;
 return /还记得|帮我回忆|回忆一下|回顾一下|记忆里查|检索记忆|查(?:找|一下)?(?:之前|上次|历史|过去)|(?:上次|之前|以前|当时|那天|昨天).{0,30}(?:说过什么|聊了什么|怎么|为什么|还记得|在哪|哪一|是什么|约定)|do you remember|recall our/i.test(q);
}
// One QQ task can be revisited for media, discussion and handoff.
export function createRecallGate(){
 const seenByRole=new Map(),turns=new Set();
 return (role,task)=>{
  if(!seenByRole.has(role))seenByRole.set(role,new WeakSet());const seen=seenByRole.get(role);
  if(!task||typeof task!=='object'||seen.has(task)||!needsRecall(task.prompt))return false;
  const message=task.sourceMessageId??task.sourceMessageIds?.at(-1);
  if(message!=null&&task.groupId){
   const id=JSON.stringify([role,task.groupId,task.conversationId||'',String(message)]);
   if(turns.has(id))return false;
   turns.add(id);if(turns.size>2048)turns.delete(turns.values().next().value);
  }
  seen.add(task);
  return true;
 };
}
export function anchor(core,role,groupId,audience){
 const main=String(groupId)===String(core.data.mainGroupId);
 if(!main||!core.data.getGroup(String(groupId))?.enabled)return {text:'',refs:[]};
 const cards=core.soul.cards({roles:[role],audience}).filter(c=>c.kind==='core'&&c.state==='confirmed'&&
  (!c.sourceRefs?.length||core.soul.validSources(c.sourceRefs))&&core.policy.inspect(c.content,{context:'memory'}).allowed);
 return packAnchor(cards,role);
}
export function packAnchor(cards,role){
 const refs=[];let text='';
 for(const c of cards){
  if(c.role&&c.role!==role||c.state!=='confirmed'||c.kind!=='core'||c.visibility==='source-private'||c.expiresAt&&c.expiresAt<=Date.now())continue;
  const line='['+role+':'+c.id+'@'+c.version+'] '+c.content;
  if(Buffer.byteLength(text+line+'\n')>2048)continue;
  text+=line+'\n';refs.push({id:c.id,version:c.version});
 }
 return {text,refs};
}
// The current turn and explicitly referenced media stay separate. Historical
// rows are already policy-filtered, and are only optional background here.
export function casualBackground(rows, detailed, maxRows) {
 if(detailed)return rows.slice(-maxRows);
 return rows.slice(-4).map(row=>({
  ...row,text:String(row.text??'').slice(0,380),primaryText:String(row.primaryText??'').slice(0,380)
 }));
}

// An ordinary turn must not hydrate the entire archive as a side effect
// of restoring a durable session. Only confirm reads of this exact channel.
export function currentTurnSources(archive,scope) {
 const ids=(scope.currentSourceIds||[]).filter(x=>x!=null).map(String);
 if(!ids.length)return [];
 return archive.sourcesFor({role:scope.role,groupId:scope.groupId,ids,
   currentOnly:true,privateOnly:Boolean(scope.conversationId)})
  .filter(row=>Boolean(row.privateRole)===Boolean(scope.conversationId)&&
   (!row.privateRole||row.privateRole===scope.role)&&ids.includes(String(row.sourceMessageId)))
  .map(row=>archive.source(row));
}
