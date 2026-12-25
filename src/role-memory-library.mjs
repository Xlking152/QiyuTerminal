import {retrieveLibrary} from './retrieval-adapter.mjs';
import {createHash} from 'node:crypto';
import {memoryVisible,memoryScope} from './memory-visibility.mjs';

export const libraryHash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const libraryTerms=query=>[...new Set((String(query||'').toLowerCase().match(/[a-z0-9_-]{2,}|[\u4e00-\u9fff]+/g)||[]).flatMap(w=>/[\u4e00-\u9fff]/.test(w)&&w.length>2?Array.from({length:w.length-1},(_,i)=>w.slice(i,i+2)):[w]))].slice(0,100);
export function libraryTimeWindow(query,now=Date.now()){
 const text=String(query||''),day=86400000,offset=28800000,today=Math.floor((now+offset)/day)*day-offset;
 if(/前天/.test(text))return [today-2*day,today-day];
 if(/昨天|昨晚/.test(text))return [today-day,today];
 if(/今天|今日/.test(text))return [today,today+day];
 const date=text.match(/(20\d{2})[-年/](\d{1,2})[-月/](\d{1,2})日?/);if(!date)return null;
 const start=Date.UTC(Number(date[1]),Number(date[2])-1,Number(date[3]))-offset,check=new Date(start+offset);
 return check.getUTCFullYear()===Number(date[1])&&check.getUTCMonth()+1===Number(date[2])&&check.getUTCDate()===Number(date[3])?[start,start+day]:null;
}
export function libraryScore(entry,terms,window){
 const text=(entry.title+' '+entry.content).toLowerCase();let score=terms.reduce((n,w)=>n+(text.includes(w)?1:0),0);
 if(window){const times=[entry.createdAt,entry.updatedAt,...(entry.sourceRefs||[]).map(r=>r.createdAt)].filter(Number.isFinite);if(times.some(t=>t>=window[0]&&t<window[1]))score+=Math.max(10,terms.length);}
 return score;
}
export const libraryHome=(soul,role,groupId,audience)=>role==='codex'&&(audience==='desktop'||audience==='owner-ui'||String(groupId)===soul.mainGroupId)||
 role==='dsh'&&(audience==='desktop'||audience==='home'||audience==='owner-ui'||String(groupId)===soul.mainGroupId);

export function roleEntries(soul,{role='codex',groupId=soul.mainGroupId,audience='owner-ui',kind}={}){
 if(!['codex','dsh'].includes(role))throw new Error('记忆角色无效。');
 const scope={role,groupId,mainGroupId:soul.mainGroupId};
 const rows=soul.db(role).prepare("SELECT payload FROM soul_entries WHERE status='active' AND (expires_at IS NULL OR expires_at>?) ORDER BY updated_at DESC,id").all(soul.now());
 return rows.map(r=>JSON.parse(r.payload)).filter(e=>{
  const group=soul.data.getGroup(e.groupId);
  const retained=role==='codex'&&e.portable,home=libraryHome(soul,role,groupId,audience);
  if(!group||!retained&&(!group.enabled||group.generation!==e.generation)||kind&&e.kind!==kind||!memoryVisible(e,audience,scope)||!soul.valid(e))return false;
  if(role==='dsh'&&audience!=='owner-ui'&&!(e.generalApproval?.version===e.version)){
   const wanted=String(home?soul.mainGroupId:groupId);
   if(String(e.groupId)!==wanted||(e.sourceRefs||[]).some(ref=>ref.groupId&&String(ref.groupId)!==wanted))return false;
  }
  if(!home&&!(e.generalApproval?.version===e.version)){
   const visited=new Set(),pending=[...(e.dependencies||[])];
   while(pending.length){const ref=pending.pop();if(visited.has(ref.id))continue;visited.add(ref.id);const record=soul.entry(ref.id,role);if(!record||!memoryVisible(record,audience,scope))return false;pending.push(...(record.dependencies||[]));}
  }
  return true;
 });
}
export function roleNotes(soul,{role='codex',groupId=soul.mainGroupId,audience='owner-ui'}={}){
 const home=libraryHome(soul,role,groupId,audience);
 return soul.db(role).prepare("SELECT * FROM notes WHERE status='confirmed' AND (expires_at IS NULL OR expires_at>?) ORDER BY updated_at DESC,id").all(soul.now()).filter(r=>{
  const group=soul.data.getGroup(r.group_id);if(r.role!==role||!group?.enabled||soul.deleted(r.id,role)||soul.memory.isDeleted?.(r.id)||!soul.policy.inspect(r.content,{context:'memory'}).allowed)return false;
  if(role==='dsh'&&audience!=='owner-ui'&&String(r.group_id)!==String(home?soul.mainGroupId:groupId)&&!(r.scope==='global'&&r.cross_group_approved===1&&r.owner_related===0))return false;
  return home||r.scope==='global'&&r.cross_group_approved===1&&r.owner_related===0||r.group_id===String(groupId)&&r.scope==='group';
 }).map(r=>({id:r.id,role,kind:'confirmed',libraryType:'note',state:'confirmed',title:r.title,content:r.content,version:r.version,groupId:r.group_id,projectId:r.project_id,scope:r.scope,sources:JSON.parse(r.sources),personaCore:r.persona_core===1,ownerRelated:r.owner_related===1,origin:'terminal-confirmed',visibility:r.scope==='global'&&r.cross_group_approved?'general':r.group_id===soul.mainGroupId?'owner':'group',updatedAt:r.updated_at,expiresAt:r.expires_at}));
}
export function libraryRecords(soul,scope={}){
 const visible=roleEntries(soul,scope),entriesById=new Map(visible.map(e=>[e.id,e.version]));
 const entries=visible.map(e=>({...soul.publicEntry(e),graphRefs:scope.graph&&e.role==='codex'&&(e.dependencies||[]).filter(ref=>entriesById.get(ref.id)===ref.version).map(ref=>({targetId:ref.id,targetVersion:ref.version,type:'reference'})),libraryType:'entry',visibility:memoryScope(e,soul.mainGroupId),origin:e.origin||(e.sourceRefs?.some(s=>s.privateRole)?'qq-private':'qq-group')}));
 const notes=roleNotes(soul,scope);
 const role=scope.role||'codex',home=libraryHome(soul,role,scope.groupId||soul.mainGroupId,scope.audience||'owner-ui');
 const cards=scope.includeCards?soul.cards({roles:home?['owner',role]:[role],audience:scope.audience}).filter(card=>card.state==='confirmed'&&!card.legacy&&(home||card.role===role&&card.kind==='core'&&card.scope==='global')).map(card=>({...card,libraryType:'card',origin:'terminal-profile',visibility:card.scope==='global'?'general':'owner',sources:card.sources||card.sourceRefs?.map(ref=>ref.id)||[],sourceRefs:undefined,relations:undefined})):[];
 return [...entries,...notes,...cards].sort((a,b)=>(b.updatedAt||0)-(a.updatedAt||0)||a.id.localeCompare(b.id));
}
export function libraryPage(soul,{role='codex',query='',kind='',origin='',groupId='',projectId='',visibility='',order='desc',cursor=null,limit=30}={}){
 if(typeof query!=='string'||query.length>1000||!Number.isSafeInteger(limit)||limit<1||limit>50)throw new Error('全库检索参数无效。');
 if(!['desc','asc'].includes(order))throw new Error('记忆排序方式无效。');
 const terms=libraryTerms(query),all=libraryRecords(soul,{role,audience:'owner-ui',graph:true});
 const filtered=all.filter(e=>(!kind||e.kind===kind)&&(!origin||e.origin===origin)&&(!groupId||e.groupId===groupId)&&(!projectId||e.projectId===projectId)&&(!visibility||e.visibility===visibility)&&(!terms.length||terms.some(w=>(e.title+' '+e.content).toLowerCase().includes(w))));
 const ordered=order==='asc'?filtered.slice().sort((a,b)=>(a.updatedAt||0)-(b.updatedAt||0)||a.id.localeCompare(b.id)):filtered;
 const revision=libraryHash(all.map(e=>[e.id,e.version,e.visibility,e.updatedAt]));
 const filterHash=libraryHash({role,query,kind,origin,groupId,projectId,visibility,order});
 if(cursor&&(cursor.revision!==revision||cursor.filterHash!==filterHash||!Number.isSafeInteger(cursor.offset)||cursor.offset<0))throw new Error('记忆库或筛选条件已变化，请刷新第一页。');
 const offset=cursor?.offset||0,records=ordered.slice(offset,offset+limit);
 return {role,records,total:ordered.length,revision,origins:[...new Set(all.map(e=>e.origin))],groups:[...new Set(all.map(e=>e.groupId))],projects:[...new Set(all.map(e=>e.projectId).filter(Boolean))],nextCursor:offset+limit<ordered.length?{revision,filterHash,offset:offset+limit}:null};
}
export function libraryContext(soul,{role='codex',groupId,audience='qq',task,kind,excludedIds=[],semantic,includeArchive=true,conversationId}={}){
 const records=[...roleEntries(soul,{role,groupId,audience,kind}),...roleNotes(soul,{role,groupId,audience}).filter(e=>!e.personaCore&&!excludedIds.includes(e.id))];
 return retrieveLibrary(soul,{role,groupId,audience,task,query:semantic?.focus?.text||task?.prompt||task?.sourceContext||'',kind,semantic,includeArchive,conversationId},records);
}
