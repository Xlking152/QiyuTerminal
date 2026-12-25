import {randomUUID,createHash} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import fs from 'node:fs';
import path from 'node:path';
import {EmbeddingRuntime} from './embedding-runtime.mjs';
import {EmbeddingIndex,embeddingChunkFingerprint,embeddingChunkSetHash} from './embedding-index.mjs';
import {DEFAULT_EMBEDDING_MODEL,embeddingConfigHash} from './embedding-model.mjs';
import {collectRetrievalSources,retrieveLibrary} from './retrieval-adapter.mjs';
import {buildChunks,evidenceAllowed,sourceAliases} from './retrieval-engine.mjs';
import {libraryRecords} from './role-memory-library.mjs';
import {focusRetrievalQuery} from './retrieval-query.mjs';
import {privateDatabaseFile,scopedDatabaseFile} from './sqlite-store.mjs';
import {listTopics,retireTopics,saveTopic,topicCandidates,topicPreviewReferences,topicVector} from './topic-recall.mjs';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const roles=['codex','dsh'];
const defaults=()=>({version:0,semanticEnabled:true,modelId:DEFAULT_EMBEDDING_MODEL.key});

/** Trusted local service owns authorization and derived indexes. Constructors never infer. */
export class SemanticRetrievalManager {
 constructor({root,core,now=Date.now}){
  Object.assign(this,{root,core,now});this.roles=core.memory?.roles||roles;
  this.runtime=new EmbeddingRuntime({root,now});
  this.indexes=new Map(this.roles.map(role=>[role,new EmbeddingIndex({root,role,now})]));
  this.jobs=new Map();this.errors=new Map();this.previews=new Map();this.queryCache=new Map();
  this.queued=new Map();this.checked=new Map();this.pauseState=new Map();this.retryAt=new Map();
  this.scopeEpoch=randomUUID();this.sourceRevision=0;this.closed=false;
 }
 role(role){if(!this.roles.includes(role))throw new Error('检索角色无效。');return role;}
 owner(actorId){this.core.soul.owner(actorId);}
 options(role){return {...defaults(),...this.core.data.getSetting('semantic-retrieval:'+this.role(role),{})};}
 paused(role){
  if(!this.pauseState.has(role)){
   const {data}=this.core,setting=data.getSetting('semantic-index-paused:'+role,null);
   const prior=setting===null?data.db.prepare("SELECT json_extract(payload,'$.operation') AS operation FROM settings WHERE key LIKE ? ORDER BY json_extract(payload,'$.at') DESC, rowid DESC LIMIT 1").get('semantic-index-request:'+role+':%'):null;
   this.pauseState.set(role,setting===true||prior?.operation==='pause');
  }
  return this.pauseState.get(role);
 }
 setPaused(role,value){
  this.core.data.setSetting('semantic-index-paused:'+role,value);this.pauseState.set(role,value);
 }
 scopeRevision(){
  const {data,policy}=this.core;
  const groups=data.listGroups().map(group=>[group.id,group.generation,group.enabled]);
  return hash([this.scopeEpoch,this.sourceRevision,data.getSetting('cross-group-memory-policy',null),groups,policy.snapshot()]);
 }
 status({role='codex'}={}){
  const settings=this.options(role),runtime=this.runtime.status(),job=this.jobs.get(role);
  let raw;try{raw=this.indexes.get(role).status();}catch{raw={state:'error',revision:null,activeGeneration:null,indexedCount:null,pendingCount:null,reason:'向量索引读取失败，关键词检索可继续使用。'};}
  const model={id:DEFAULT_EMBEDDING_MODEL.key,name:DEFAULT_EMBEDDING_MODEL.key,revision:DEFAULT_EMBEDDING_MODEL.revision,device:'cpu',dimension:runtime.dimensions,filesReady:runtime.installed,state:runtime.status,error:runtime.reason||runtime.lastError||null};
  const paused=this.paused(role),state=paused?'paused':job?'building':this.queued.has(role)?'queued':this.errors.has(role)?'failed':raw.state;
  return {retrievalVersion:2,settings,scopeRevision:this.scopeRevision(),keywordEnabled:this.core.data.getSetting('memory-retrieval-enabled',true)!==false,models:[{id:model.id,name:model.name,adapter:DEFAULT_EMBEDDING_MODEL.adapter,revision:model.revision,available:runtime.installed}],model,index:{...raw,role,state,paused,indexed:raw.indexedCount,pending:raw.pendingCount,error:this.errors.get(role)||(!job?raw.reason:null),progress:job?.progress||null},lastPreview:this.lastPreview?.get(role)||null};
 }
 collect({role,groupId=this.core.data.mainGroupId,audience='owner-ui',task,includeArchive=true,kind,conversationId}={}){
  if(!task&&audience==='owner-ui')task={requesterId:this.core.data.ownerId};
  this.role(role);const records=libraryRecords(this.core.soul,{role,groupId,audience,includeCards:true});
  const source=collectRetrievalSources(this.core.soul,{role,groupId,audience,task,includeArchive,kind},records);
  const aliases=sourceAliases(source.rows);
  const valid=(row,phase='semantic-candidate')=>!this.closed&&source.validate(row,phase)&&evidenceAllowed(row,source.scope,aliases,this.now());
  const rows=source.rows.filter(row=>valid(row)),chunks=buildChunks(rows);
  const topics=kind?[]:topicCandidates(this.core.soul,{role,groupId,audience,task,conversationId},chunks);
  const topicChunks=topics.map(topicVector),topicVersions=new Map(topicChunks.map((chunk,index)=>[chunk.id,topics[index]])),byId=new Map(chunks.map(chunk=>[chunk.id,chunk]));
  const validateTopic=(chunk,phase)=>topicVersions.has(chunk.id)&&listTopics(this.core.data.db,role).some(row=>row.id===topicVersions.get(chunk.id).id&&row.version===chunk.sourceVersion)&&topicVersions.get(chunk.id).refs.every(ref=>{const sourceChunk=byId.get(ref.id);return sourceChunk&&valid(sourceChunk.row,phase);});
  return {...source,records,rows,chunks,topicChunks,valid,validateChunk:chunk=>valid(chunk.row,'semantic-final'),freshValidateChunk:chunk=>valid(chunk.row,'semantic-commit-'+randomUUID()),
   validateIndexChunk:(chunk,phase)=>topicVersions.has(chunk.id)?validateTopic(chunk,phase):valid(chunk.row,phase)};
 }
 async prepare(input,{preview=false}={}){
  const started=performance.now(),role=this.role(input.role),focus=focusRetrievalQuery(input.query||input.task?.prompt||''),settings=this.options(role),index=this.indexes.get(role);
  const base={state:'disabled',reason:'语义召回尚未启用，当前使用关键词检索。',focus,scores:null,generation:null,timings:{encodeMs:0,searchMs:0,rankMs:0,totalMs:0,coldStart:false,cacheHit:false}};
  if(!preview&&!settings.semanticEnabled)return base;
  if(!focus.queries.length)return {...base,state:'no-query',reason:'没有当前问题，不为旧历史额外调用向量模型。'};
  let state;try{state=index.status();}catch{return {...base,state:'fallback',reason:'向量索引读取失败，当前使用关键词检索。'};}
  base.generation=state.activeGeneration;
  if(!state.activeGeneration)return {...base,state:state.state,reason:this.errors.get(role)||'向量索引尚未就绪，本轮使用关键词检索。'};
  const availability=this.runtime.status();if(!availability.installed)return {...base,state:availability.status,reason:availability.reason};
  const key=hash([role,input.groupId,input.audience,input.conversationId,input.includeArchive!==false,embeddingConfigHash(),focus.text]);
  let encoded,cacheHit=false;const cached=this.queryCache.get(key);
  try{
   if(cached&&cached.expiresAt>this.now()){encoded=cached.result;cacheHit=true;}
   else{encoded=await this.runtime.encode(focus.queries.map((text,i)=>({id:'query-'+i,text})),{kind:'query',timeoutMs:preview?20000:2000});this.queryCache.set(key,{result:encoded,expiresAt:this.now()+60000});if(this.queryCache.size>32)this.queryCache.delete(this.queryCache.keys().next().value);}
   if(this.closed)throw new Error('检索服务已关闭。');
   if(!preview&&this.options(role).version!==settings.version)return {...base,reason:'检索配置已更新，本轮沿用关键词结果。'};
   const fresh=this.collect(input);
   const result=index.search(encoded.items.flatMap(item=>item.fragments),{allowedChunks:[...fresh.chunks,...fresh.topicChunks],validate:chunk=>fresh.validateIndexChunk(chunk,'semantic-search'),configHash:encoded.configHash});
   return {...base,state:result.status,reason:result.status==='ready'?null:'当前代次没有可用向量。',scores:Object.fromEntries(result.scores),generation:result.generation,timings:{loadMs:cacheHit?0:Number(encoded.timings?.loadMs||0),encodeMs:cacheHit?0:Number(encoded.timings?.encodeMs||0),searchMs:result.elapsedMs,rankMs:0,totalMs:performance.now()-started,coldStart:cacheHit?false:Boolean(encoded.coldStart),cacheHit}};
  }catch(error){return {...base,state:'fallback',reason:String(error.message||'本机向量检索失败。'),timings:{...base.timings,totalMs:performance.now()-started}};}
 }
 async preview(input,{actorId}={}){
  this.owner(actorId);const role=this.role(input.role),settings=this.options(role);
  if(input.expectedVersion!==settings.version)throw new Error('检索设置已变化，请刷新后预览。');
  if(typeof input.query!=='string'||!input.query.trim()||input.query.length>12000)throw new Error('请输入不超过12000字符的当前问题。');
  const started=performance.now(),scope={role,groupId:this.core.data.mainGroupId,audience:'owner-ui',query:input.query,task:{requesterId:this.core.data.ownerId,prompt:input.query}},semantic=await this.prepare(scope,{preview:true});
  const collection=this.collect(scope),rankAt=performance.now();
  const found=retrieveLibrary(this.core.soul,{...scope,query:semantic.focus.text,semantic,recordTrace:true,budget:16000,applyTopics:false},collection.records);
  const rankMs=(found.trace.rankMs||0)+(found.trace.supplement?.rankMs||0),previewId=randomUUID();
  const parts=found.selectedChunks||[];
  const ranked=new Map([...(found.trace.supplement?.ranked||[]),...(found.trace.ranked||[])].map(row=>[row.chunkId,row]));
  const superseded=new Set(parts.flatMap(chunk=>chunk.corrections).filter(link=>['retracts','supersedes'].includes(link.type)).map(link=>link.targetId));
  const records=parts.map(chunk=>{
   const score=ranked.get(chunk.id),isMemory=chunk.recordType==='memory';
   const author=chunk.row.correctedBy==='owner'?'主人修订':chunk.role==='user'?chunk.authorId?'QQ '+chunk.authorId:'作者未知':chunk.role;
   const time=chunk.time||(Number.isFinite(chunk.createdAt)?new Date(chunk.createdAt).toISOString():null);
   const methods=[...(score?.parts?.keywordRank||score?.parts?.lexical>0||score?.parts?.phrase?['keyword']:[]),...(score?.parts?.semanticMatched?['semantic']:[])];
   const state=chunk.historical||superseded.has(chunk.sourceId)?'已被取代或撤回的旧记录':chunk.needsReview?'待核对':isMemory?'整理记忆':chunk.corrections.length?'更正记录':'归档原文';
   return {id:chunk.id,title:chunk.title||(isMemory?'记忆片段':'原文记录'),content:chunk.content,author,time,sourceId:chunk.sourceId,version:chunk.sourceVersion,methods,corrections:chunk.corrections,state,sourceType:chunk.recordType,associable:!chunk.historical&&!superseded.has(chunk.sourceId)&&chunk.needsReview!=='unresolved-correction'&&chunk.row.libraryType!=='card'&&!chunk.row.personaCore};
  });
  const scopeRevision=this.scopeRevision(),expiresAt=Math.min(this.now()+300000,found.expiresAt??Infinity);
  const ready=semantic.state==='ready'&&records.some(record=>record.methods.includes('semantic'));
  const semanticState=semantic.state==='ready'&&!ready?{state:'no-match',reason:'本轮没有能在预算内展示的语义结果，可换个具体问题再预览。'}:{state:semantic.state,reason:semantic.reason};
  const result={previewId,role,focus:semantic.focus,records,timings:{...semantic.timings,searchMs:semantic.timings.searchMs+Math.max(0,performance.now()-rankAt-rankMs),rankMs,totalMs:performance.now()-started},semantic:semanticState,scopeRevision,expiresAt,indexGeneration:semantic.generation,settingsVersion:settings.version,retrievalTraceId:found.trace.id};
  const selected=new Set(records.filter(record=>record.associable).map(record=>record.id));
  this.previews.set(previewId,{role,scopeRevision,query:semantic.focus.text.slice(0,1200),expiresAt,refs:topicPreviewReferences(parts.filter(chunk=>selected.has(chunk.id)))});
  for(const [id,item]of this.previews)if(item.expiresAt<=this.now())this.previews.delete(id);
  if(this.previews.size>32)this.previews.delete(this.previews.keys().next().value);
  this.lastPreview||=new Map();this.lastPreview.set(role,{at:this.now(),timings:result.timings,semantic:result.semantic,records:records.length});return result;
 }
 save(input,{actorId}={}){
  this.owner(actorId);const role=this.role(input.role),before=this.options(role);
  if(input.expectedVersion!==before.version)throw new Error('检索配置版本已变化，请刷新后保存。');
  if(input.modelId&&input.modelId!==DEFAULT_EMBEDDING_MODEL.key)throw new Error('模型尚未登记；新模型需要独立修订和全量重建，不接受任意下载地址。');
  if(typeof input.semanticEnabled!=='boolean')throw new Error('自动语义召回开关无效。');
  this.core.data.setSetting('semantic-retrieval:'+role,{version:before.version+1,semanticEnabled:input.semanticEnabled,modelId:DEFAULT_EMBEDDING_MODEL.key});return this.status({role});
 }
 topics({role},actorId){
  this.owner(actorId);
  return listTopics(this.core.data.db,this.role(role)).filter(entry=>entry.expiresAt==null||entry.expiresAt>this.now()).map(({id,version,title,aliases,refs,expiresAt})=>({id,version,title,aliases,refs,expiresAt}));
 }
 changeTopic(input,actorId){
  this.owner(actorId);
  const role=this.role(input.role),preview=this.previews.get(input.previewId);
  const result=saveTopic(this.core.soul,input,preview,input.operation==='save'?this.collect({role}):null,this.scopeRevision());
  if(result.changed){
   this.checked.delete(role);
   if(input.id)try{this.indexes.get(role).invalidate(['topic-'+input.id]);}catch{}
  }
  return {...result,associations:this.topics({role},actorId)};
 }
 index(input,{actorId}={}){
  this.owner(actorId);
  const role=this.role(input.role),settings=this.options(role),index=this.indexes.get(role),state=index.status();
  if(!['build','pause','resume','rebuild'].includes(input.operation)||typeof input.requestId!=='string'||!input.requestId||input.requestId.length>120)throw new Error('索引操作或请求编号无效。');
  const digest=hash(input),ledger='semantic-index-request:'+role+':'+input.requestId,receipt=this.core.data.getSetting(ledger,null);
  if(receipt){if(receipt.digest!==digest)throw new Error('重复编号对应不同操作。');return this.status({role});}
  if(input.expectedVersion!==settings.version||input.operation!=='pause'&&input.indexRevision!==state.revision)throw new Error('设置或索引状态已变化，请刷新后再操作。');
  if(input.operation==='pause'){
   this.setPaused(role,true);this.queued.delete(role);
   this.jobs.get(role)?.controller.abort(new Error('主人暂停索引。'));
   if(state.candidateGeneration&&['building','interrupted'].includes(state.state))index.pause({generation:state.candidateGeneration});
  }else{
   if(this.jobs.has(role))throw new Error('该助手的索引正在建立，请先暂停。');
   const available=this.runtime.status();if(!available.installed)throw new Error(available.reason);
   this.setPaused(role,false);this.retryAt.delete(role);this.checked.delete(role);
   this.queued.set(role,{force:input.operation==='rebuild'});this.pump();
  }
  this.core.data.setSetting(ledger,{operation:input.operation,digest,at:this.now()});return this.status({role});
 }
 sourceStamp(role){
  const {config,data}=this.core;
  const files=[privateDatabaseFile(config,role),path.join(this.root,'记忆资料',role==='codex'?'Codex':'DSH','记忆.sqlite'),path.join(this.root,'.local','databases','personal.sqlite'),...data.listGroups().filter(group=>group.enabled).map(group=>scopedDatabaseFile(config,group.id))];
  return hash([this.scopeRevision(),files.flatMap(file=>[file,file+'-wal'].map(value=>{
   try{const stat=fs.statSync(value);return [stat.size,stat.mtimeMs];}catch{return null;}
  }))]);
 }
 maintain(){
  if(this.closed)return;
  this.retireTopics();
  if(!this.runtime.status().installed)return;
  for(const role of this.roles){
   if(this.paused(role)||this.jobs.has(role)||this.queued.has(role)||(this.retryAt.get(role)||0)>this.now())continue;
   const stamp=this.sourceStamp(role),previous=this.checked.get(role);
   if(previous?.stamp===stamp&&previous.until>this.now())continue;
   this.queued.set(role,{stamp});
  }
  this.pump();
 }
 pump(){
  if(this.closed||this.jobs.size||!this.queued.size||!this.runtime.status().installed)return;
  const [role,options]=this.queued.entries().next().value;
  this.queued.delete(role);
  if(this.paused(role)){this.pump();return;}
  this.startBuild(role,options);
 }
 startBuild(role,{force=false,stamp}={}){
  const index=this.indexes.get(role),controller=new AbortController(),job={controller,progress:null};this.jobs.set(role,job);this.errors.delete(role);
  job.promise=Promise.resolve().then(async()=>{
   if(controller.signal.aborted||this.closed)return;
   const startStamp=stamp||this.sourceStamp(role),collection=this.collect({role}),chunks=[...collection.chunks.filter(c=>!c.needsReview),...collection.topicChunks],current=index.status();
   const until=Math.min(this.now()+300000,...chunks.map(chunk=>chunk.row.expiresAt??Infinity));
   const unchanged=current.state==='ready'&&current.configHash===embeddingConfigHash()&&current.expectedHash===embeddingChunkSetHash(chunks)&&current.indexedCount===chunks.length;
   if(!force&&unchanged){this.checked.set(role,{stamp:startStamp,until});return;}
   const generation=index.prepare(chunks,{force,expectedGeneration:current.candidateGeneration||current.activeGeneration}).generation;
   const pending=index.pending(chunks,{generation});
   job.progress={completed:chunks.length-pending.length,total:chunks.length};
   for(const chunk of pending){
    if(controller.signal.aborted||this.closed)throw controller.signal.reason||new Error('索引已停止。');
    const encoded=await this.runtime.encode([{id:chunk.id,text:[chunk.title,chunk.content].filter(Boolean).join('\n')}],{kind:'document',signal:controller.signal,priority:'index'});
    if(controller.signal.aborted||this.closed)throw controller.signal.reason||new Error('索引已停止。');
    const phase='semantic-commit-'+this.sourceStamp(role);
    if(!index.commit(chunk,{...encoded.items[0],dimensions:encoded.dimensions,configHash:encoded.configHash},{generation,validate:item=>collection.validateIndexChunk(item,phase)}))throw new Error('索引材料或代次已变化，等待下一次更新。');
    job.progress.completed++;
    await new Promise(resolve=>setTimeout(resolve,0));
   }
   if(controller.signal.aborted||this.closed)return;
   const fresh=this.collect({role}),latest=new Map([...fresh.chunks.filter(c=>!c.needsReview),...fresh.topicChunks].map(c=>[c.id,embeddingChunkFingerprint(c)]));
   // New arrivals can be processed in the next batch. Changes to this batch cannot pass.
   if(!index.complete({generation,chunks,validate:chunk=>latest.get(chunk.id)===embeddingChunkFingerprint(chunk)}))throw new Error('资料已变化或批次不完整，保留原索引。');
   this.checked.set(role,{stamp:startStamp,until});this.retryAt.delete(role);
  }).catch(error=>{
   if(!controller.signal.aborted&&!this.closed){this.errors.set(role,String(error.message||'索引失败。'));this.retryAt.set(role,this.now()+60000);}
   try{const state=index.status();if(state.state==='building')index.pause({generation:state.candidateGeneration});}catch{}
  }).finally(()=>{if(this.jobs.get(role)===job)this.jobs.delete(role);this.pump();});
 }
 invalidate(scope={}){
  this.queryCache.clear();
  if(scope.reason!=='update'){this.previews.clear();this.sourceRevision++;}
  if(scope.recordId&&['delete','withdrawal'].includes(scope.reason))try{this.retireTopics(scope);}catch{}
  for(const role of scope.role?[scope.role]:this.roles){
   if(!this.roles.includes(role))continue;
   this.checked.delete(role);
   try{if(scope.recordId)this.indexes.get(role).invalidate([scope.recordId]);}
   catch{this.errors.set(role,'索引更新失败。检索仍会重新核对有效来源。');}
  }
 }
 retireTopics(scope={}){
  for(const row of retireTopics(this.core.data.db,{now:this.now(),role:scope.role,recordId:scope.recordId})){
   this.checked.delete(row.role);
   try{this.indexes.get(row.role).invalidate(['topic-'+row.id]);}catch{}
  }
 }
 async close(){
  this.closed=true;this.queued.clear();for(const job of this.jobs.values())job.controller.abort(new Error('记忆服务停止。'));
  this.queryCache.clear();this.previews.clear();this.runtime.close();
  await Promise.allSettled([...this.jobs.values()].map(job=>job.promise));
 }
}
