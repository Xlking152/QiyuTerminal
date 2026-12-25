export const librarySourcesTable=db=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='role_library_sources'").get());
export function librarySourceRows({data,policy,role,ids=[],now=Date.now()}){
 if(!ids.length||!librarySourcesTable(data.db))return [];
 const rows=[];
 for(const id of ids){const row=data.db.prepare('SELECT payload FROM role_library_sources WHERE id=? AND deleted_at IS NULL').get(id);if(!row)continue;const value=JSON.parse(row.payload),group=data.getGroup(value.groupId);if(value.libraryRole!==role||!group?.enabled||group.generation!==value.generation||value.expiresAt&&value.expiresAt<=now||!policy.inspect(value.text,{context:'memory'}).allowed)continue;rows.push(value);}
 return rows;
}
