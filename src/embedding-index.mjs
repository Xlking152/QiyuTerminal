import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {performance} from 'node:perf_hooks';
import {protectPrivatePathSync} from './private-files.mjs';
import {embeddingHash,embeddingConfigHash,resolveEmbeddingModel,assertManagedEmbeddingPath} from './embedding-model.mjs';

export const embeddingChunkFingerprint=chunk=>embeddingHash({id:chunk.id,sourceId:chunk.sourceId,version:chunk.sourceVersion,text:chunk.content,title:chunk.title||'',spans:chunk.spans,expiresAt:chunk.row?.expiresAt??null,groupId:chunk.row?.groupId??null,generation:chunk.row?.generation??null,visibility:chunk.row?.visibility??null,sourceFingerprint:chunk.row?.fingerprint??null});
export const embeddingChunkSetHash=chunks=>embeddingHash(chunks.map(chunk=>[chunk.id,embeddingChunkFingerprint(chunk)]).sort((a,b)=>a[0].localeCompare(b[0])));
const vectorBytes=values=>Buffer.from(new Float32Array(values).buffer);
const vectorValues=bytes=>{const buffer=Buffer.from(bytes);return Array.from({length:buffer.length/4},(_,index)=>buffer.readFloatLE(index*4));};
const blank=()=>({state:'not-built',generation:null,activeGeneration:null,candidateGeneration:null,revision:0,indexedCount:null,pendingCount:null,totalCount:null,dimensions:null,configHash:null,reason:'尚未建立向量索引。'});

/** Derived role-local index only. No text bodies or authority are persisted here. */
export class EmbeddingIndex{
  constructor({root,role,model,now=Date.now}){
    if(!['codex','dsh'].includes(role))throw new Error('向量索引角色无效。');
    Object.assign(this,{root:path.resolve(root),role,model:resolveEmbeddingModel(model),now});
    this.directory=path.join(this.root,'.local','embedding-indexes',role);this.file=path.join(this.directory,'index.sqlite');
  }
  withDb(write,operation){
    assertManagedEmbeddingPath(this.root,this.file);
    if(!fs.existsSync(this.file)&&!write)return operation(null);
    if(write&&!fs.existsSync(this.directory)){fs.mkdirSync(this.directory,{recursive:true});protectPrivatePathSync(this.directory);}
    const db=new DatabaseSync(this.file,{readOnly:!write});
    try{
      db.exec('PRAGMA busy_timeout=5000;');
      if(write)db.exec(`PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS embedding_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS embedding_generations(id TEXT PRIMARY KEY,config_hash TEXT NOT NULL,state TEXT NOT NULL,revision INTEGER NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,expected_hash TEXT NOT NULL,total INTEGER NOT NULL,dimensions INTEGER,reason TEXT,owner_pid INTEGER);
        CREATE TABLE IF NOT EXISTS embedding_expected(generation TEXT NOT NULL,chunk_id TEXT NOT NULL,source_id TEXT NOT NULL,fingerprint TEXT NOT NULL,PRIMARY KEY(generation,chunk_id));
        CREATE TABLE IF NOT EXISTS embedding_vectors(generation TEXT NOT NULL,chunk_id TEXT NOT NULL,fragment INTEGER NOT NULL,source_id TEXT NOT NULL,source_version TEXT NOT NULL,fingerprint TEXT NOT NULL,expires_at INTEGER,payload TEXT NOT NULL,vector BLOB NOT NULL,PRIMARY KEY(generation,chunk_id,fragment));
        CREATE INDEX IF NOT EXISTS embedding_vectors_source ON embedding_vectors(source_id);`);
      return operation(db);
    }finally{db.close();}
  }
  meta(db,key){return db?.prepare('SELECT value FROM embedding_meta WHERE key=?').get(key)?.value||null;}
  generation(db,id){return id?db.prepare('SELECT * FROM embedding_generations WHERE id=?').get(id):null;}
  prune(db,keep){
    const ids=[...new Set(keep.filter(Boolean))];
    const placeholders=ids.map(()=>'?').join(',');
    for(const table of ['embedding_vectors','embedding_expected','embedding_generations']){
      const key=table==='embedding_generations'?'id':'generation';
      db.prepare(`DELETE FROM ${table} WHERE ${key} NOT IN (${placeholders})`).run(...ids);
    }
  }
  status(){
    return this.withDb(false,db=>{
      if(!db)return blank();const active=this.meta(db,'active'),candidate=this.meta(db,'candidate'),current=this.generation(db,candidate)||this.generation(db,active);
      if(!current)return blank();
      const indexed=db.prepare('SELECT COUNT(DISTINCT chunk_id) AS count FROM embedding_vectors WHERE generation=?').get(current.id).count;
      return {state:current.state==='building'&&current.owner_pid!==process.pid?'interrupted':current.state,generation:current.id,activeGeneration:active,candidateGeneration:candidate,revision:current.revision,indexedCount:indexed,pendingCount:Math.max(0,current.total-indexed),totalCount:current.total,dimensions:current.dimensions,configHash:current.config_hash,expectedHash:current.expected_hash,reason:current.reason||null,createdAt:current.created_at,updatedAt:current.updated_at};
    });
  }
  prepare(chunks,{generation,expectedGeneration,force=false}={}){
    if(!Array.isArray(chunks)||chunks.some(chunk=>!chunk?.id||!chunk.sourceId||typeof chunk.content!=='string'))throw new Error('索引材料无效。');
    return this.withDb(true,db=>{
      const candidate=this.meta(db,'candidate'),active=this.meta(db,'active'),current=candidate||active;
      if(expectedGeneration!==undefined&&expectedGeneration!==current)throw new Error('索引代次已变化，请刷新后再操作。');
      const configHash=embeddingConfigHash(this.model),expectedHash=embeddingChunkSetHash(chunks);
      const prior=generation?this.generation(db,generation):this.generation(db,candidate);
      if(generation&&(!prior||prior.config_hash!==configHash))throw new Error('续建索引不存在或模型配置已变化。');
      if(!force&&prior&&prior.config_hash===configHash&&prior.expected_hash===expectedHash&&['building','paused','interrupted'].includes(prior.state)){
        db.prepare("UPDATE embedding_generations SET state='building',revision=revision+1,updated_at=?,owner_pid=?,reason=NULL WHERE id=?").run(this.now(),process.pid,prior.id);
        return {generation:prior.id,totalCount:chunks.length,resumed:true,configHash};
      }
      const id=randomUUID(),at=this.now();db.exec('BEGIN IMMEDIATE');
      try{
        db.prepare("INSERT INTO embedding_generations(id,config_hash,state,revision,created_at,updated_at,expected_hash,total,owner_pid) VALUES(?,?,'building',1,?,?,?,?,?)").run(id,configHash,at,at,expectedHash,chunks.length,process.pid);
        const insert=db.prepare('INSERT INTO embedding_expected(generation,chunk_id,source_id,fingerprint) VALUES(?,?,?,?)');for(const chunk of chunks)insert.run(id,chunk.id,chunk.sourceId,embeddingChunkFingerprint(chunk));
        // Reuse only exact unchanged chunks encoded by this identical model configuration.
        for(const source of [active,candidate].filter(Boolean)){
          const reusable=this.generation(db,source);
          if(reusable?.config_hash!==configHash||reusable.dimensions==null)continue;
          db.prepare(`INSERT OR IGNORE INTO embedding_vectors SELECT ?,v.chunk_id,v.fragment,v.source_id,v.source_version,v.fingerprint,v.expires_at,v.payload,v.vector FROM embedding_vectors v JOIN embedding_expected e ON e.generation=? AND e.chunk_id=v.chunk_id AND e.fingerprint=v.fingerprint WHERE v.generation=? AND (v.expires_at IS NULL OR v.expires_at>?)`).run(id,id,source,this.now());
          db.prepare('UPDATE embedding_generations SET dimensions=? WHERE id=?').run(reusable.dimensions,id);
        }
        const priorReady=db.prepare("SELECT id FROM embedding_generations WHERE state='ready' AND id<>? ORDER BY updated_at DESC LIMIT 1").get(active||'')?.id;
        this.prune(db,[id,active,priorReady]);
        db.prepare("INSERT INTO embedding_meta(key,value) VALUES('candidate',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(id);db.exec('COMMIT');
      }catch(error){db.exec('ROLLBACK');throw error;}
      return {generation:id,totalCount:chunks.length,resumed:false,configHash};
    });
  }
  pending(chunks,{generation}={}){
    return this.withDb(false,db=>{
      if(!db)return chunks;
      const id=generation||this.meta(db,'candidate');if(!id)return chunks;
      const encoded=new Map(db.prepare('SELECT DISTINCT chunk_id,fingerprint FROM embedding_vectors WHERE generation=?').all(id).map(row=>[row.chunk_id,row.fingerprint]));
      return chunks.filter(chunk=>encoded.get(chunk.id)!==embeddingChunkFingerprint(chunk));
    });
  }
  commit(chunk,encoded,{generation,validate=()=>true}={}){
    if(!encoded?.fragments?.length||!Number.isSafeInteger(encoded.dimensions)||encoded.dimensions<1)return false;
    if(chunk.row?.expiresAt!=null&&chunk.row.expiresAt<=this.now()||!validate(chunk))return false;
    const fingerprint=embeddingChunkFingerprint(chunk);
    return this.withDb(true,db=>{
      const current=this.generation(db,generation);
      if(!current||this.meta(db,'candidate')!==generation||current.state!=='building'||current.config_hash!==encoded.configHash||current.dimensions!=null&&current.dimensions!==encoded.dimensions)return false;
      const expected=db.prepare('SELECT fingerprint FROM embedding_expected WHERE generation=? AND chunk_id=?').get(generation,chunk.id);
      if(expected?.fingerprint!==fingerprint||!validate(chunk))return false;
      for(const fragment of encoded.fragments)if(!Array.isArray(fragment.vector)||fragment.vector.length!==encoded.dimensions||fragment.vector.some(value=>!Number.isFinite(value)))throw new Error('索引向量格式无效。');
      db.exec('BEGIN IMMEDIATE');
      try{
        db.prepare('DELETE FROM embedding_vectors WHERE generation=? AND chunk_id=?').run(generation,chunk.id);
        const insert=db.prepare('INSERT INTO embedding_vectors(generation,chunk_id,fragment,source_id,source_version,fingerprint,expires_at,payload,vector) VALUES(?,?,?,?,?,?,?,?,?)');
        encoded.fragments.forEach((fragment,index)=>insert.run(generation,chunk.id,index,chunk.sourceId,String(chunk.sourceVersion||''),fingerprint,Number.isFinite(chunk.row?.expiresAt)?chunk.row.expiresAt:null,JSON.stringify({spans:chunk.spans||[],tokenStart:fragment.tokenStart,tokenEnd:fragment.tokenEnd,totalTokens:fragment.totalTokens,groupId:chunk.row?.groupId||null,sourceGeneration:chunk.row?.generation??null}),vectorBytes(fragment.vector)));
        db.prepare('UPDATE embedding_generations SET dimensions=?,revision=revision+1,updated_at=? WHERE id=?').run(encoded.dimensions,this.now(),generation);db.exec('COMMIT');
      }catch(error){db.exec('ROLLBACK');throw error;}
      return true;
    });
  }
  complete({generation,chunks,validate=()=>true}={}){
    if(!Array.isArray(chunks)||chunks.some(chunk=>!validate(chunk)))return false;
    return this.withDb(true,db=>{
      const current=this.generation(db,generation);if(!current||this.meta(db,'candidate')!==generation||current.state!=='building')return false;
      const expected=db.prepare('SELECT chunk_id,fingerprint FROM embedding_expected WHERE generation=? ORDER BY chunk_id').all(generation);
      const provided=new Map(chunks.map(chunk=>[chunk.id,embeddingChunkFingerprint(chunk)]));
      if(expected.length!==provided.size||expected.some(row=>provided.get(row.chunk_id)!==row.fingerprint))return false;
      if(db.prepare('SELECT COUNT(DISTINCT chunk_id) AS count FROM embedding_vectors WHERE generation=?').get(generation).count!==expected.length)return false;
      if(chunks.some(chunk=>!validate(chunk)))return false;
      db.exec('BEGIN IMMEDIATE');try{
        const previous=this.meta(db,'active');
        db.prepare("UPDATE embedding_generations SET state='ready',revision=revision+1,updated_at=?,reason=NULL WHERE id=?").run(this.now(),generation);
        db.prepare("INSERT INTO embedding_meta(key,value) VALUES('active',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(generation);
        db.prepare("DELETE FROM embedding_meta WHERE key='candidate'").run();
        this.prune(db,[generation,previous]);db.exec('COMMIT');
      }catch(error){db.exec('ROLLBACK');throw error;}return true;
    });
  }
  pause({generation,expectedRevision}={}){return this.transition('paused',{generation,expectedRevision});}
  resume({generation,expectedRevision}={}){return this.transition('building',{generation,expectedRevision});}
  transition(state,{generation,expectedRevision}={}){
    return this.withDb(true,db=>{
      const id=this.meta(db,'candidate');if(!id||generation&&generation!==id)throw new Error('待处理索引代次已变化。');const row=this.generation(db,id);
      if(expectedRevision!==undefined&&row.revision!==expectedRevision)throw new Error('索引状态已变化，请刷新。');
      if(!['building','paused','interrupted'].includes(row.state))throw new Error('当前索引不能暂停或继续。');
      db.prepare('UPDATE embedding_generations SET state=?,revision=revision+1,updated_at=?,owner_pid=? WHERE id=?').run(state,this.now(),process.pid,id);return {generation:id,state,revision:row.revision+1};
    });
  }
  invalidate(sourceIds){
    const ids=[...new Set(sourceIds||[])];if(!ids.length||!fs.existsSync(this.file))return 0;
    return this.withDb(true,db=>{let removed=0;db.exec('BEGIN IMMEDIATE');try{for(const id of ids){removed+=db.prepare('DELETE FROM embedding_vectors WHERE source_id=?').run(String(id)).changes;db.prepare('DELETE FROM embedding_expected WHERE source_id=?').run(String(id));}db.prepare('UPDATE embedding_generations SET revision=revision+1,updated_at=?').run(this.now());db.exec('COMMIT');return removed;}catch(error){db.exec('ROLLBACK');throw error;}});
  }
  search(queryFragments,{allowedChunks=[],validate=()=>true,generation,configHash}={}){
    const started=performance.now();
    return this.withDb(false,db=>{
      if(!db)return {scores:new Map(),status:'not-built',generation:null,elapsedMs:performance.now()-started};
      const id=generation||this.meta(db,'active'),current=this.generation(db,id);
      if(!current||current.state!=='ready'||current.config_hash!==embeddingConfigHash(this.model))return {scores:new Map(),status:'not-ready',generation:id,elapsedMs:performance.now()-started};
      if(configHash!==current.config_hash)return {scores:new Map(),status:'configuration-mismatch',generation:id,elapsedMs:performance.now()-started};
      const allowed=new Map(allowedChunks.filter(chunk=>validate(chunk)).map(chunk=>[chunk.id,chunk]));
      const queries=(queryFragments||[]).map(fragment=>fragment.vector||fragment).filter(vector=>Array.isArray(vector)&&vector.length===current.dimensions&&vector.every(Number.isFinite));
      if(!queries.length)return {scores:new Map(),status:'invalid-query',generation:id,elapsedMs:performance.now()-started};
      const scores=new Map();
      for(const row of db.prepare('SELECT chunk_id,fingerprint,expires_at,vector FROM embedding_vectors WHERE generation=?').iterate(id)){
        const chunk=allowed.get(row.chunk_id);if(!chunk||row.fingerprint!==embeddingChunkFingerprint(chunk)||row.expires_at!=null&&row.expires_at<=this.now()||!validate(chunk))continue;
        const vector=vectorValues(row.vector);if(vector.length!==current.dimensions)continue;
        let score=-Infinity;for(const query of queries){let sum=0;for(let n=0;n<vector.length;n++)sum+=vector[n]*query[n];score=Math.max(score,sum);}
        if(Number.isFinite(score))scores.set(chunk.id,Math.max(scores.get(chunk.id)??-Infinity,score));
      }
      // A final source check prevents a result prepared against a stale permission snapshot.
      for(const chunk of allowed.values())if(scores.has(chunk.id)&&!validate(chunk))scores.delete(chunk.id);
      return {scores,status:'ready',generation:id,configHash:current.config_hash,dimensions:current.dimensions,elapsedMs:performance.now()-started};
    });
  }
  close(){}
}
