import {randomUUID,createHash} from 'node:crypto';

// Explicit DDL for the separately approved migration. No automatic installation.
export const relationSchema=`CREATE TABLE qiyu_relations_v1(
 id TEXT PRIMARY KEY, version INTEGER NOT NULL, active INTEGER NOT NULL,
 payload TEXT NOT NULL, updated_at INTEGER NOT NULL) STRICT`;
export function available(db){
 return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='qiyu_relations_v1'").get());
}
const types=new Set(['related','cites','follows']);
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
function resolve(rows,ref,now){
 const record=rows.find(r=>r.role==='codex'&&r.id===ref.id&&r.version===ref.version);
 if(!record||record.expiresAt&&record.expiresAt<=now||record.visibility==='source-private'||!record.sources?.length)
  throw new Error('节点、来源或权限已变化，请重新选择。');
 return record;
}
function validate(rows,{from,to,type,evidence},now){
 if(!types.has(type)||from.id===to.id||typeof evidence!=='string'||!evidence)throw new Error('请选择两个节点、关系及依据。');
 const a=resolve(rows,from,now),b=resolve(rows,to,now);
 if(!a.sources.includes(evidence)||!a.groupId||!a.visibility||a.groupId!==b.groupId||a.projectId!==b.projectId||a.visibility!==b.visibility)
  throw new Error('需要同范围的两个节点和起点的有效来源。');
 return hash([a.visibility,a.projectId,a.groupId,a.sources,b.sources,a.version,b.version]);
}
export function validRelations(db,rows,now){
 if(!available(db))return [];
 const edges=[];
 for(const row of db.prepare('SELECT payload FROM qiyu_relations_v1 WHERE active=1').all()){
  try{const e=JSON.parse(row.payload);if(validate(rows,e,now)===e.scope)edges.push(e)}catch{ /* stale or invalid links never authorize a read */ }
 }
 return edges;
}
export function neighbors(edges,seeds){
 const starts=new Set(seeds),out=new Set();
 for(const {from,to} of edges){
  if(starts.has(from.id))out.add(to.id);
  if(starts.has(to.id))out.add(from.id);
 }
 return [...out].filter(id=>!starts.has(id)).slice(0,6);
}
export function neighborhood(rows,links,{id,version,offset=0},now=Date.now()){
 if(!Number.isSafeInteger(offset)||offset<0)throw new Error('分页位置无效');
 const map=new Map(rows.filter(r=>r.role==='codex'&&(!r.expiresAt||r.expiresAt>now)).map(r=>[r.id,r]));
 const root=map.get(id);
 if(!root||root.version!==version)throw new Error('记忆已变化，请刷新。');
 const ids=new Set();
 function connect(a,b){
  if(a.id===b.id||a.id!==id&&b.id!==id||map.get(a.id)?.version!==a.version||map.get(b.id)?.version!==b.version)return;
  ids.add(a.id===id?b.id:a.id);
 }
 for(const e of links)connect(e.from,e.to);
 for(const r of map.values())for(const ref of [...(r.graphRefs||[]),...(r.corrections||[])])
  connect(r,{id:ref.targetId,version:ref.targetVersion});
 const page=[...ids].sort().slice(offset,offset+6);
 const visible=new Set([id,...page]);
 return {role:'codex',records:[root,...page.map(k=>map.get(k))],edges:links.filter(e=>visible.has(e.from.id)&&visible.has(e.to.id)),nextOffset:ids.size>offset+6?offset+6:null};
}
export class Relations{
 #pending=new Map();
 constructor(db,records,now=Date.now){Object.assign(this,{db,records,now})}
 preview({from,to,type,evidence,remove=false}){
  if(!available(this.db))throw new Error('关系存储尚未启用。');
  const now=this.now(),rows=this.records();
  const ref=r=>({id:r.id,version:r.version});
  const e={from:ref(from),to:ref(to),type,evidence};
  e.scope=validate(rows,e,now);
  e.id=hash([type,...(type==='related'?[from.id,to.id].sort():[from.id,to.id])]);
  const row=this.db.prepare('SELECT * FROM qiyu_relations_v1 WHERE id=?').get(e.id);
  if(typeof remove!=="boolean")throw new Error("关系操作无效。");
  if(remove&&(!row?.active||JSON.parse(row.payload).evidence!==evidence||hash(JSON.parse(row.payload).from)!==hash(e.from)||JSON.parse(row.payload).scope!==e.scope))throw new Error('关联不存在或已变化。');
  if(!remove&&row?.active&&JSON.parse(row.payload).scope===e.scope)throw new Error('该关系已经存在。');
  e.version=(row?.version||0)+1;
  const token=randomUUID(),expiresAt=now+300000;
  for(const [k,v] of this.#pending)if(v.expiresAt<=now)this.#pending.delete(k);
  if(this.#pending.size>=64)throw new Error('待确认关系过多，请稍后再试。');
  this.#pending.set(token,{e,remove,expiresAt});
  return {previewId:token,expiresAt,version:e.version};
 }
 confirm(token){
  const item=this.#pending.get(token),now=this.now();
  if(!item||now>=item.expiresAt)throw new Error('预览已失效。');
  if(item.saved)return item.saved;
  const {e,remove}=item;
  if(validate(this.records(),e,now)!==e.scope)throw new Error('来源已变化。');
  const prior=this.db.prepare("SELECT version FROM qiyu_relations_v1 WHERE id=?").get(e.id);
  if((prior?.version||0)!==e.version-1)throw new Error("关系版本冲突。");
  const result=this.db.prepare(`INSERT INTO qiyu_relations_v1 VALUES(?,?,?,?,?)
   ON CONFLICT(id) DO UPDATE SET version=excluded.version,active=excluded.active,payload=excluded.payload,updated_at=excluded.updated_at
   WHERE version=excluded.version-1`).run(e.id,e.version,remove?0:1,remove?'{}':JSON.stringify(e),now);
  if(!result.changes)throw new Error('关系版本冲突。');
  return item.saved={id:e.id,version:e.version,active:!remove};
 }
}

// Called inside the staging database transaction, before the restored library goes live.
export function intersectRestoredRelations(current,stage){
 const live=available(current);
 if(!available(stage)){
  if(!live)return;
  stage.exec(relationSchema);
 }
 const rows=db=>db.prepare('SELECT * FROM qiyu_relations_v1').all();
 const latest=new Map((live?rows(current):[]).map(row=>[row.id,row]));
 const mark=stage.prepare("INSERT OR REPLACE INTO qiyu_relations_v1(id,version,active,payload,updated_at) VALUES(?,?,0,'{}',?)");
 for(const row of rows(stage)){
  const now=latest.get(row.id);
  latest.delete(row.id);
  if(row.active===1&&now?.active===1&&now.version===row.version&&now.payload===row.payload)continue;
  mark.run(row.id,Math.max(row.version,now?.version||0),Math.max(row.updated_at,now?.updated_at||0));
 }
 for(const row of latest.values())mark.run(row.id,row.version,row.updated_at);
}
