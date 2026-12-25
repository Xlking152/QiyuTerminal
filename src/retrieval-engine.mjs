import {createHash,createHmac,randomBytes,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {performance} from 'node:perf_hooks';
import {RETRIEVAL_PROFILE} from './retrieval-profile.mjs';

export const RETRIEVAL_SCHEMA=1;
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const traceSecret=randomBytes(32);
const normalize=value=>String(value||'').normalize('NFKC').toLowerCase();
export function privateSignatures(texts){
 const signatures=new Map();for(const value of texts){const text=normalize(value);if(text.length<4)continue;const length=Math.min(16,text.length),set=signatures.get(length)||new Set();for(let i=0;i<=text.length-length;i++)set.add(text.slice(i,i+length));signatures.set(length,set);}return signatures;
}
export function matchesPrivateContent(value,signatures){
 const text=normalize(value);for(const [length,set]of signatures||[])for(let i=0;i<=text.length-length;i++)if(set.has(text.slice(i,i+length)))return true;return false;
}
const stop=new Set(['你们','我们','什么','哪些','这个','那个','一下','时候','可以','是否','怎么','如何','帮我','的吗','了什','的是','我想','知道','告诉','关于','之前','后来','当时','现在','后面','记得','记忆','是吗','对吗','在吗']);
export function retrievalTerms(value){
 const words=normalize(value).match(/[a-z0-9_-]{2,}|[\u4e00-\u9fff]+/g)||[];
 return [...new Set(words.flatMap(w=>/[\u4e00-\u9fff]/.test(w)?w.length<2?[]:Array.from({length:w.length-1},(_,i)=>w.slice(i,i+2)):[w]))].filter(w=>!stop.has(w)).slice(0,100);
}
export function queryPlan(query,now=Date.now()){
 const text=normalize(query),day=86400000,today=Math.floor((now+28800000)/day)*day-28800000;
 let window=null,timeBasis=null;
 const relative=/前天/.test(text)?-2:/昨天|昨晚/.test(text)?-1:/今天|今日/.test(text)?0:null;
 if(relative!==null){window=[today+relative*day,today+(relative+1)*day];timeBasis='relative-shanghai';}
 const date=text.match(/(?:(20\d{2})[-年/])?(\d{1,2})[-月/](\d{1,2})日?/);
 if(date){const year=Number(date[1]||new Date(now+28800000).getUTCFullYear()),start=Date.UTC(year,Number(date[2])-1,Number(date[3]))-28800000,d=new Date(start+28800000);if(d.getUTCFullYear()===year&&d.getUTCMonth()+1===Number(date[2])&&d.getUTCDate()===Number(date[3])){window=[start,start+day];timeBasis=date[1]?'explicit-date-shanghai':'inferred-year-shanghai';}}
 const phrases=[...text.matchAll(/[“「『"]([^”」』"\n]{4,300})[”」』"]/g)].map(m=>m[1]);
 if(text.length>=2&&text.length<=120&&retrievalTerms(text).length)phrases.push(text.replace(/[?？。!！]+$/g,''));
 const identifiers=[...text.matchAll(/\b[\w-]*[a-f0-9]{8,}[\w-]*\b|\b\d{5,}\b/gu)].map(match=>match[0]);
 return {terms:retrievalTerms(text),phrases:[...new Set(phrases)],identifiers,window,timeBasis,authorHint:/codex|gpt/i.test(text)&&!/dsh|deepseek/i.test(text)?'codex':/dsh|deepseek/i.test(text)&&!/codex|gpt/i.test(text)?'dsh':null};
}

const privateText=/(?:私聊|保密|别外传|不要外传|仅限本人|我的(?:电话|住址|密码|身份证)|(?:api[_-]?key|access[_-]?token|password|密码|令牌)\s*[:=：])/iu;
/** Content taint is inherited, including nested quotes. Unknown quotes fail closed. */
export function contentRestriction(row,byAlias=new Map(),visited=new Set()){
 if(visited.has(row.id))return 'owner';visited.add(row.id);
 if(row.visibility==='source-private')return 'source-private';
 if(row.privateRole||row.desktopRole||row.visibility==='owner'||privateText.test(row.text||row.content||''))return 'owner';
 if((row.sourceRefs||[]).some(ref=>ref.privateRole||ref.desktopRole||ref.nativeRole)||(row.sources||[]).some(ref=>typeof ref==='string'&&/^(?:desktop-src-|private-arc-|native-src-|share-src-)/.test(ref)))return 'owner';
 const walk=(value,depth=0)=>{
  if(!value||typeof value!=='object')return false;
  if(depth>8)return true;
  if(value.unknownSource||value.privateRole||value.desktopRole||value.conversationId||['owner','source-private'].includes(value.visibility)||value.channel==='private'||value.message_type==='private'||value.groupId&&String(value.groupId)!==String(row.groupId)||privateText.test(value.text||''))return true;
  const alias=String(value.id||value.messageId||'');
  if(alias){const original=byAlias.get(alias);if(!original||String(original.groupId)!==String(row.groupId)||contentRestriction(original,byAlias,new Set(visited))!=='group')return true;}
  else if(value.text)return true;
  return ['reply','forwards','nodes'].some(key=>Array.isArray(value[key])?value[key].some(v=>walk(v,depth+1)):value[key]&&walk(value[key],depth+1));
 };
 if(row.retrieval?.unknownSource||row.retrieval?.privateDependency||walk(row.retrieval?.reply)||(row.retrieval?.forwards||[]).some(v=>walk(v)))return 'owner';
 return 'group';
}
export function evidenceAllowed(row,scope,byAlias=new Map(),now=Date.now()){
 if(!row||!row.id||row.deleted||row.status==='deleted'||row.status==='invalidated'||row.expiresAt!=null&&row.expiresAt<=now||row.memoryEligible===false)return false;
 if(row.recordType==='memory'&&row.role!==scope.role&&!(scope.home&&row.libraryType==='card'&&row.role==='owner'))return false;
 if(!scope.home&&matchesPrivateContent((row.text||row.content||'')+' '+(row.title||''),scope.privateSignatures))return false;
 const restriction=contentRestriction(row,byAlias);
 if(restriction==='source-private')return scope.audience==='desktop'?Boolean(row.desktopRole||['codex-desktop','codex-native-import','dsh-desktop'].includes(row.origin)):!row.desktopRole&&!['codex-desktop','codex-native-import','dsh-desktop'].includes(row.origin)&&scope.home;
 if(restriction==='owner')return Boolean(scope.home);
 if(scope.home)return true;
 if(row.recordType==='memory'&&row.generalApproved)return true;
 return String(row.groupId)===String(scope.groupId)||(scope.allowedGroupIds||[]).includes(String(row.groupId));
}
export function sourceAliases(rows){const map=new Map();for(const row of rows)for(const id of [row.id,...(row.qqMessageIds||[]),row.role==='user'?row.sourceMessageId:null].filter(Boolean)){const key=String(id),prior=map.get(key);map.set(key,prior&&prior.id!==row.id?{...row,visibility:'owner',aliasAmbiguous:true}:row);}return map;}
const aliases=sourceAliases;
const retractCue=/(?:我(?:明确)?(?:收回|撤回)|更正|纠正|改为|不再认为|之前.{0,24}(?:说错|不对))/u;
const authorKey=row=>row.role==='user'?row.userId?'qq:'+row.userId:null:row.role;
const channelKey=row=>row.privateRole?'private:'+row.privateRole:row.desktopRole?'desktop:'+row.desktopRole+':'+row.sessionId:'group:'+row.groupId;
function spans(text){
 const bullets=[...text.matchAll(/^(?:[ \t]*[-*]|[ \t]*\d+[.、])\s+.+/gm)];
 if(bullets.length>1){const lead=bullets[0].index;return bullets.map((m,i)=>({spans:[...(lead?[{start:0,end:lead}]:[]),{start:m.index,end:i+1<bullets.length?bullets[i+1].index:text.length}],pending:false}));}
 // Do not invent semantic boundaries for multi-topic prose or anaphora.
 return [{spans:[{start:0,end:text.length}],pending:/\n\s*\n/.test(text)}];
}
export function buildChunks(rows){
 const byAlias=aliases(rows),chunks=[];
 for(const row of rows){
  const text=String(row.text??row.content??'');if(!text.trim())continue;
  const explicit=row.retrieval?.corrections||row.corrections||[],links=[];let unresolved=false;
  for(const link of explicit){
   const target=byAlias.get(String(link.targetId));
   if(!['retracts','supersedes','clarifies'].includes(link.type)||!target||target.aliasAmbiguous||target.id===row.id||channelKey(target)!==channelKey(row)||link.targetVersion!==(target.version||target.fingerprint)||['retracts','supersedes'].includes(link.type)&&(!authorKey(row)||authorKey(target)!==authorKey(row))){unresolved=true;continue;}
   links.push({type:link.type,targetId:target.id,targetVersion:link.targetVersion,by:row.id});
  }
  if(retractCue.test(text)&&!links.length){
   const target=byAlias.get(String(row.retrieval?.reply?.id||row.retrieval?.reply?.messageId||''));
   if(target&&!target.aliasAmbiguous&&target.id!==row.id&&authorKey(row)&&authorKey(target)===authorKey(row)&&channelKey(target)===channelKey(row))links.push({type:/收回|撤回/.test(text)?'retracts':'supersedes',targetId:target.id,targetVersion:target.version||target.fingerprint,by:row.id});
   else unresolved=true;
  }
  const eventId='evt-'+digest([channelKey(row),row.sourceMessageId||row.id]).slice(0,24);
  // A correction is indivisible; its target is joined when a retrieval bundle is built.
  for(const part of links.length||unresolved?[{spans:[{start:0,end:text.length}],pending:false}]:spans(text)){
   const content=part.spans.map(s=>text.slice(s.start,s.end)).join('\n');
   chunks.push({id:'chunk-'+digest([row.id,row.version||row.fingerprint,part.spans]).slice(0,28),schema:RETRIEVAL_SCHEMA,eventId,sourceId:row.id,sourceVersion:row.version||row.fingerprint,role:row.role,authorId:row.userId||null,createdAt:row.createdAt??row.updatedAt??null,time:row.time||null,timeBasis:row.recordType==='memory'?'memory-recorded-time':'stored-source-time',title:row.title||'',content,spans:part.spans,corrections:links,needsReview:unresolved?'unresolved-correction':part.pending?'unsegmented-prose':null,kind:row.kind,recordType:row.recordType||'archive',row});
  }
  for(const previous of row.retrieval?.revisions||[]){
   chunks.push({id:'chunk-'+digest([row.id,previous.version,'revision']).slice(0,28),schema:RETRIEVAL_SCHEMA,eventId:'evt-'+digest([channelKey(row),row.id,previous.version,'revision']).slice(0,24),sourceId:row.id,sourceVersion:previous.version,role:row.role,authorId:null,createdAt:previous.createdAt??previous.updatedAt??null,time:null,timeBasis:'historical-memory-recorded-time',title:previous.title,content:previous.content,spans:[{start:0,end:previous.content.length}],sourceText:previous.content,corrections:[],historical:previous,needsReview:null,kind:row.kind,recordType:'memory',row});
  }
 }
 return chunks;
}
function rank(chunks,plan,strategy,profile,semantic){
 const terms=plan.terms,df=new Map(terms.map(t=>[t,chunks.filter(c=>normalize(c.title+' '+c.content).includes(t)).length]));
 let fts=new Map();
 if(strategy==='fts'&&terms.length){
  // Query-scoped, memory-only generation: no persisted private text or stale index.
  const db=new DatabaseSync(':memory:');
  try{db.exec('BEGIN; CREATE VIRTUAL TABLE evidence USING fts5(title,body);');const insert=db.prepare('INSERT INTO evidence(rowid,title,body) VALUES(?,?,?)');chunks.forEach((c,i)=>insert.run(i+1,retrievalTerms(c.title).join(' '),retrievalTerms(c.content).join(' ')));db.exec('COMMIT');const match=terms.map(t=>'"'+t.replaceAll('"','""')+'"').join(' OR ');fts=new Map(db.prepare('SELECT rowid,bm25(evidence) score FROM evidence WHERE evidence MATCH ?').all(match).map(r=>[Number(r.rowid)-1,-r.score]));}finally{db.close();}
 }
 const lexical=chunks.map((chunk,i)=>{
  const text=normalize(chunk.title+' '+chunk.content),matched=terms.filter(t=>text.includes(t));
  const lexical=matched.reduce((sum,t)=>sum+Math.log(1+(chunks.length+1)/(df.get(t)+1)),0)/Math.sqrt(Math.max(1,retrievalTerms(text).length));
  const exactId=plan.identifiers.some(id=>[chunk.sourceId,chunk.row.sourceMessageId,chunk.authorId].some(value=>normalize(value)===id));
  const phrase=exactId?2:plan.phrases.some(p=>text.includes(p))?1:0;
  const sourceTime=chunk.recordType==='archive'&&plan.window&&Number.isFinite(chunk.createdAt)&&chunk.createdAt>=plan.window[0]&&chunk.createdAt<plan.window[1]?1:0;
  const author=plan.authorHint===chunk.role?1:0;
  const score=(strategy==='fts'?(fts.get(i)||0):lexical)+phrase*profile.phraseWeight+sourceTime*profile.timeWeight+author*profile.authorWeight;
  return {chunk,matched:matched.length,score,parts:{lexical,lexicalScore:score,fts:fts.get(i)||0,phrase,time:sourceTime,author}};
 }).filter(r=>r.matched>0||r.parts.phrase).sort((a,b)=>b.score-a.score||a.chunk.id.localeCompare(b.chunk.id));
 if(!semantic?.scores||semantic.state!=='ready')return lexical;
 const vector=chunks.map(chunk=>({chunk,score:semantic.scores[chunk.id]})).filter(r=>Number.isFinite(r.score)).sort((a,b)=>b.score-a.score||a.chunk.id.localeCompare(b.chunk.id));
 const fused=new Map();
 lexical.forEach((row,index)=>fused.set(row.chunk.id,{...row,score:1/(60+index+1),parts:{...row.parts,keywordRank:index+1}}));
 vector.forEach((row,index)=>{const entry=fused.get(row.chunk.id)||{chunk:row.chunk,matched:0,score:0,parts:{lexical:0,lexicalScore:0,phrase:0,time:0,author:0}};entry.score+=1/(60+index+1);Object.assign(entry.parts,{semanticMatched:true,cosine:row.score,semanticRank:index+1});fused.set(row.chunk.id,entry);});
 return [...fused.values()].sort((a,b)=>b.parts.phrase-a.parts.phrase||b.score-a.score||a.chunk.id.localeCompare(b.chunk.id));
}
export function renderEvidence(chunks){
 const corrections=chunks.flatMap(c=>c.corrections),affected=new Map();for(const r of corrections)affected.set(r.targetId,[...(affected.get(r.targetId)||[]),r]);
 return chunks.map(c=>{
  const who=c.role==='user'?c.authorId?'QQ '+c.authorId:'作者身份未知':c.role;
  const attribution=c.recordType==='memory'?'记忆归属 '+c.role+((c.historical||c.row).correctedBy==='owner'?' · 本版由主人纠正':''):'作者 '+who;
  const channel=c.recordType==='memory'?'记忆记录':c.row.privateRole?'本人私聊 '+c.row.privateRole:c.row.desktopRole?'本机桌面 '+c.row.desktopRole:'群 '+c.row.groupId;
  const date=c.time|| (Number.isFinite(c.createdAt)?new Date(c.createdAt).toISOString():'时间未知');
  const replacements=(affected.get(c.sourceId)||[]).filter(r=>r.type==='retracts'||r.type==='supersedes');
  const state=c.historical?'历史版本，已由 '+c.sourceId+'@'+c.row.version+' 取代，不作为现行结论':replacements.length?'历史判断，已被撤回或取代，不作为现行结论':c.corrections.length?'更正记录':c.needsReview?'待核对，勿据此断言当前结论':'原文证据';
  const revision=c.historical||c.row;
  return `[${c.id} · 来源 ${c.sourceId}@${c.sourceVersion} · ${channel} · ${attribution} · ${date} · ${c.timeBasis} · ${state}]\n${c.title?c.title+'\n':''}${c.content}${c.recordType==='memory'&&Number.isFinite(revision.updatedAt)?'\n本版更新时间：'+new Date(revision.updatedAt).toISOString():''}${!c.historical&&c.row.supersedesVersion?'\n修订关系：supersedes '+c.sourceId+'@'+c.row.supersedesVersion+'；旧版保存在修订记录中。':''}${c.corrections.length?'\n更正关系：'+c.corrections.map(r=>`${r.type} ${r.targetId}@${r.targetVersion}`).join('；'):''}`;
 }).join('\n\n');
}
/** Caller supplies already authorized rows; validate is called again before publication. */
export function matchTopicAssociation(topics,query,selected,semantic,now){
 const plan=queryPlan(query,now);
 if(!plan.terms.length||!topics.length)return null;
 const hints=topics.map(topic=>({id:topic.id,topic,title:[topic.title,...topic.aliases].join(' '),content:topic.query,row:{}}));
 const lexical=rank(hints,plan,'keyword',RETRIEVAL_PROFILE);
 const focused=normalize(query);
 const explicit=topics.find(topic=>[topic.title,...topic.aliases].some(label=>retrievalTerms(label).length>=2&&focused.includes(normalize(label))));
 if(explicit)return explicit;
 const best=lexical.find(row=>row.matched>=2&&row.parts.lexicalScore>=RETRIEVAL_PROFILE.minimumScore);
 if(best)return best.chunk.topic;
 if(semantic?.state!=='ready')return null;
 const selectedIds=new Set(selected.map(chunk=>chunk.id));
 const scored=topics.map(topic=>({topic,score:semantic.scores?.['topic-'+topic.id+'@'+topic.version]})).filter(item=>Number.isFinite(item.score)).sort((a,b)=>b.score-a.score);
 return scored.slice(0,RETRIEVAL_PROFILE.maxEvents).find(item=>item.topic.refs.some(ref=>selectedIds.has(ref.id)))?.topic||null;
}

export function searchEvidence({rows,query,scope,budget=4000,now=Date.now(),strategy=RETRIEVAL_PROFILE.strategy,profile=RETRIEVAL_PROFILE,validate=()=>true,semantic,preferred=[]}){
 const started=performance.now(),plan=queryPlan(query,now),byAlias=aliases(rows),filtered={};
 const blocked=new Set(rows.filter(row=>!evidenceAllowed(row,scope,byAlias,now)||!validate(row,'candidate')).map(r=>r.id));
 const relations=buildChunks(rows).flatMap(c=>c.corrections.map(r=>[c.sourceId,r.targetId]));
 let changed=true;while(changed){changed=false;for(const [a,b]of relations)if(blocked.has(a)!==blocked.has(b)){blocked.add(a);blocked.add(b);changed=true;}}
 const live=rows.filter(row=>{const allowed=!blocked.has(row.id);if(!allowed)filtered['scope-or-invalid']=(filtered['scope-or-invalid']||0)+1;return allowed;});
 const chunks=buildChunks(live),rankStarted=performance.now();let ranked,fallback=null;
 try{ranked=rank(chunks,plan,strategy,profile,semantic);}catch(error){if(strategy!=='fts'||!/no such module: fts5/i.test(error.message))throw error;fallback='fts5-unavailable-local-keyword';strategy='keyword';ranked=rank(chunks,plan,strategy,profile,semantic);}
 if(preferred.length){
  const wanted=new Set(preferred),existing=new Set(ranked.map(row=>row.chunk.id));
  for(const chunk of chunks)if(wanted.has(chunk.id)&&!existing.has(chunk.id))ranked.push({chunk,score:0,parts:{lexicalScore:0,phrase:0}});
  for(const candidate of ranked)if(wanted.has(candidate.chunk.id))candidate.parts.topicAssociation=true;
  ranked.sort((a,b)=>(b.parts.phrase||0)-(a.parts.phrase||0)||Number(Boolean(b.parts.topicAssociation))-Number(Boolean(a.parts.topicAssociation))||b.score-a.score);
 }
 const rankMs=performance.now()-rankStarted;
 const bestLexical=ranked.reduce((best,r)=>Math.max(best,r.parts.lexicalScore||0),0);
 const bySource=new Map();for(const c of chunks)bySource.set(c.sourceId,[...(bySource.get(c.sourceId)||[]),c]);
 const parent=new Map(chunks.map(c=>[c.eventId,c.eventId]));const find=id=>{let n=id;while(parent.get(n)!==n)n=parent.get(n);return n;};
 for(const c of chunks)for(const link of c.corrections)for(const target of bySource.get(link.targetId)||[])if(!target.historical)parent.set(find(target.eventId),find(c.eventId));
 const bundles=new Map();for(const c of chunks){const id=find(c.eventId);bundles.set(id,[...(bundles.get(id)||[]),c]);}
 const selected=[],decisions=[],seen=new Set();let remaining=budget,events=0;
 for(const candidate of ranked){const id=find(candidate.chunk.eventId);if(seen.has(id))continue;seen.add(id);let bundle=bundles.get(id);
  if(candidate.chunk.historical){const current=(bySource.get(candidate.chunk.sourceId)||[]).find(c=>!c.historical);if(current)bundle=[...bundle,...bundles.get(find(current.eventId))];}
  bundle=[...new Map(bundle.map(c=>[c.id,c])).values()].sort((a,b)=>(a.createdAt||0)-(b.createdAt||0)||a.id.localeCompare(b.id));if(bundle.every(c=>selected.some(s=>s.id===c.id)))continue;let reason='selected';
  if(!candidate.parts.topicAssociation&&!candidate.parts.semanticMatched&&((candidate.parts.lexicalScore??candidate.score)<profile.minimumScore||(candidate.parts.lexicalScore??candidate.score)<bestLexical*(profile.minimumRelativeScore||0)))reason='below-calibrated-score';
  else if(events>=profile.maxEvents)reason='calibrated-event-limit';
  else if(bundle.some(c=>!evidenceAllowed(c.row,scope,byAlias,now)||!validate(c.row,'before-output')))reason='changed-before-output';
  else if(renderEvidence(bundle).length+2>remaining)reason='whole-event-budget';
  if(reason==='selected'){remaining-=renderEvidence(bundle).length+2;selected.push(...bundle);events++;}
  decisions.push({eventId:id,score:candidate.score,parts:candidate.parts,sourceIds:[...new Set(bundle.map(c=>c.sourceId))],reason});
 }
 // Validate the entire dependency closure once more; never emit half a correction/event.
 const uniqueSelected=[...new Map(selected.map(c=>[c.id,c])).values()];
 const final=uniqueSelected.some(c=>!validate(c.row,'final')||!evidenceAllowed(c.row,scope,byAlias,now))?[]:uniqueSelected;
 const trace={id:'retrieval-'+randomUUID(),schema:RETRIEVAL_SCHEMA,at:now,generation:digest(live.map(r=>[r.id,r.version||r.fingerprint,r.expiresAt,r.visibility])),queryFingerprint:createHmac('sha256',traceSecret).update(String(query)).digest('hex'),parse:{termCount:plan.terms.length,phraseCount:plan.phrases.length,timeBasis:plan.timeBasis,hasAuthorHint:!!plan.authorHint,sensitive:matchesPrivateContent(query,scope.privateSignatures)||privateText.test(query)},strategy:semantic?.state==='ready'?'hybrid-rrf':strategy,semantic:semantic?{state:semantic.state,reason:semantic.reason,generation:semantic.generation,timings:semantic.timings}:null,fallback,inputCount:rows.length,eligibleCount:live.length,chunkCount:chunks.length,filtered,ranked:ranked.map(r=>({chunkId:r.chunk.id,sourceId:r.chunk.sourceId,score:r.score,parts:r.parts})),decisions,selected:final.map(c=>c.id),characters:final.length?budget-remaining:0,rankMs,elapsedMs:performance.now()-started};
 return {chunks:final,liveChunks:chunks,text:renderEvidence(final),rows:[...new Map(final.map(c=>[c.row.id,c.row])).values()],trace};
}
