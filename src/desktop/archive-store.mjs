// Owner-only imports are kept outside model context, executable tasks and live rooms.
export function archiveStore(db){
 db.exec(`CREATE TABLE IF NOT EXISTS library_archive(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, profile TEXT NOT NULL, scope TEXT NOT NULL,
  source TEXT NOT NULL, version INTEGER NOT NULL, changed INTEGER NOT NULL, expires INTEGER,
  original TEXT NOT NULL, annotation TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 1);
  CREATE INDEX IF NOT EXISTS library_kind ON library_archive(kind,profile,changed)`);
 db.exec('CREATE TABLE IF NOT EXISTS library_edits(id TEXT,revision INTEGER,payload TEXT,PRIMARY KEY(id,revision))');
 const live='(expires IS NULL OR expires>?)';
 return v=>{
  const now=Date.now();
  if(v.operation==='list'){
   if(!['memory','project'].includes(v.kind))throw Error('无效分类');
   const profile=v.kind==='memory'?v.profile:'';
   return db.prepare('SELECT id,scope,source,version,changed,revision,annotation,original FROM library_archive WHERE kind=? AND profile=? AND '+live+' ORDER BY changed DESC,rowid DESC LIMIT 100 OFFSET ?')
    .all(v.kind,profile,now,Number.isSafeInteger(v.offset)&&v.offset>0?v.offset:0).map(({original,...r})=>({...JSON.parse(original),...JSON.parse(db.prepare('SELECT payload FROM library_edits WHERE id=? ORDER BY revision DESC LIMIT 1').get(r.id)?.payload||'{}'),...r}));
  }
  if(v.operation==='delete'&&v.confirm===true){
   db.exec('BEGIN IMMEDIATE');
   try{
    const result=db.prepare("UPDATE library_archive SET expires=?,original='{}',annotation='',revision=revision+1 WHERE kind='memory' AND profile=? AND id=? AND revision=? AND json_extract(original,'$.origin')='补充记忆' AND "+live).run(now,v.profile,v.id,v.revision,now);
    if(!result.changes)throw Error('原生记忆只读或版本已变化');
    db.prepare('DELETE FROM library_edits WHERE id=?').run(v.id);
    db.exec('COMMIT');return true;
   }catch(e){db.exec('ROLLBACK');throw e}
  }
  if(v.operation==='edit'&&v.confirm===true){
   const row=db.prepare('SELECT kind FROM library_archive WHERE id=? AND profile=? AND revision=? AND json_extract(original,\'$.origin\') IS NOT \'原生资料纳入\' AND '+live).get(v.id,v.profile||'',v.revision,now);
   const field=row?.kind==='project'?'workspace':row?.kind==='memory'?'content':null;
   if(!field||typeof v.title!=='string'||!v.title.trim()||v.title.length>200||typeof v.value!=='string'||!v.value.trim()||v.value.length>16000)throw Error('请核对资料和版本');
   db.exec('BEGIN IMMEDIATE');
   try{
    if(!db.prepare('UPDATE library_archive SET revision=revision+1 WHERE id=? AND revision=?').run(v.id,v.revision).changes)throw Error('资料已更新');
    db.prepare('INSERT INTO library_edits VALUES(?,?,?)').run(v.id,v.revision+1,JSON.stringify({title:v.title.trim(),[field]:v.value.trim()}));
    db.exec('COMMIT');return true;
   }catch(e){db.exec('ROLLBACK');throw e}
  }
  if(v.operation==='annotate'&&v.confirm===true&&typeof v.text==='string'&&v.text.length<=4000){
   const result=db.prepare("UPDATE library_archive SET annotation=?,revision=revision+1 WHERE id=? AND profile=? AND revision=? AND kind!='account' AND "+live)
    .run(v.text.trim(),v.id,v.profile||'',v.revision,now);
   if(result.changes===1)return true;
  }
  throw Error('请重新核对归属、有效期与版本');
 };
}
