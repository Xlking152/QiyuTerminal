const has=db=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dsh_desktop_memory_sources'").get());

/** Read-only DSH desktop snippets used to validate DSH memory sources. */
export function dshDesktopSourceRows({data,policy,ids,now=Date.now()}){
 if(!data?.db||!has(data.db))return [];
 const requested=ids?.length?new Set(ids):null,group=data.getGroup(data.mainGroupId);
 if(!group?.enabled)return [];
 return data.db.prepare('SELECT payload FROM dsh_desktop_memory_sources WHERE deleted_at IS NULL AND (expires_at IS NULL OR expires_at>?) ORDER BY created_at,id').all(now)
  .map(row=>JSON.parse(row.payload))
  .filter(row=>(requested?requested.has(row.id):row.retained)&&row.desktopRole==='dsh'&&row.audience==='home'&&String(row.groupId)===String(data.mainGroupId)&&row.generation===group.generation&&policy.inspect(row.text,{context:'memory'}).allowed);
}

/** Legacy sources still participate in expiry and withdrawal. There is no
 * client pairing, automatic registration or new desktop conversation here. */
export class DshDesktopMemorySources{
 constructor({data,policy,now=Date.now}){Object.assign(this,{data,policy,now});data.db.exec(`CREATE TABLE IF NOT EXISTS dsh_desktop_memory_sources(id TEXT PRIMARY KEY,payload TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER,deleted_at INTEGER);
  CREATE TABLE IF NOT EXISTS dsh_desktop_memory_sessions(id TEXT PRIMARY KEY,payload TEXT NOT NULL);`);}
 putSession(row){this.data.db.prepare('INSERT INTO dsh_desktop_memory_sessions(id,payload) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload').run(row.id,JSON.stringify(row));return row;}
 invalidate({role,recordId}={}){if(role&&role!=='dsh')return;for(const raw of this.data.db.prepare('SELECT payload FROM dsh_desktop_memory_sessions').all()){const row=JSON.parse(raw.payload);if(!(row.loaded?.length||row.loadedCards?.length))continue;if(recordId&&!row.loaded?.some(r=>r.id===recordId)&&!row.loadedCards?.some(r=>r.id===recordId))continue;row.blocked=true;row.blockedReason='曾加载的DSH记忆或资料被纠正、撤回，请新开DSH对话；原客户端历史未被删除。';delete row.ticket;this.putSession(row);}}
 cleanup(){this.data.db.prepare('DELETE FROM dsh_desktop_memory_sources WHERE expires_at<=? AND deleted_at IS NULL').run(this.now());}
}
