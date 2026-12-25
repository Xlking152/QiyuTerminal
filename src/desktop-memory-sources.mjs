import {sourceTables} from './role-library-schema.mjs';
const has=db=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='desktop_memory_sources'").get());
function retiredHistoryMetadata(ref) {
 const {id,groupId,generation,createdAt,expiresAt,sourceMessageId,retiredAt} = ref;
 const locations = (ref.locations || []).map(({projectId,kind,id}) => ({projectId,kind,id}));
 return {id,groupId,generation,createdAt,expiresAt,sourceMessageId,locations,retiredAt};
}
export function desktopSourceRows({data,policy,role='codex',ids,now=Date.now()}){
 if(role!=='codex'||!has(data.db))return [];
 const requested=ids?.length?new Set(ids):null,group=data.getGroup(data.mainGroupId);
 if(!group?.enabled)return [];
 return data.db.prepare('SELECT payload FROM desktop_memory_sources WHERE deleted_at IS NULL AND (expires_at IS NULL OR expires_at>?) ORDER BY created_at,id').all(now).map(r=>JSON.parse(r.payload)).filter(r=>(requested?requested.has(r.id):r.retained)&&r.generation===group.generation&&policy.inspect(r.text,{context:'memory'}).allowed);
}
export class DesktopMemorySources{
 constructor({data,policy,now=Date.now}){Object.assign(this,{data,policy,now});data.db.exec(sourceTables);
  const olderReceipts = data.db.prepare(`SELECT payload FROM desktop_memory_sessions
   WHERE EXISTS (SELECT 1 FROM json_each(payload,'$.retiredHistorySources') r WHERE json_type(r.value,'$.fingerprint') IS NOT NULL)`).all();
  for (const item of olderReceipts) this.putSession(JSON.parse(item.payload));
 }
 putSession(row){
  if (row.retiredHistorySources?.length) row.retiredHistorySources=row.retiredHistorySources.map(retiredHistoryMetadata);
  this.data.db.prepare('INSERT INTO desktop_memory_sessions(id,payload) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload').run(row.id,JSON.stringify(row));return row;
 }
 invalidate({role,recordId}={}){if(role&&role!=='codex')return;for(const raw of this.data.db.prepare('SELECT payload FROM desktop_memory_sessions').all()){const row=JSON.parse(raw.payload);if(!(row.loaded?.length||row.loadedCards?.length||row.personalVersion!==undefined))continue;if(recordId&&!(recordId==='legacy-personal'&&row.personalVersion!==undefined)&&!row.loaded?.some(r=>r.id===recordId||r.entryId&&'included-'+r.entryId===recordId)&&!row.loadedCards?.some(r=>r.id===recordId))continue;row.blocked=true;row.blockedReason='曾加载的记忆或资料被纠正、撤回，请新开Codex对话；原客户端历史未被删除。';delete row.ticket;this.putSession(row);}}
 cleanup(){this.data.db.prepare('DELETE FROM desktop_memory_sources WHERE expires_at<=? AND deleted_at IS NULL').run(this.now());}
}
