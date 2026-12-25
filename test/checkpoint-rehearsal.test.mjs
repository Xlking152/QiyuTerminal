import test from 'node:test';
import assert from 'node:assert/strict';
import {rehearseCodexTables} from '../src/codex-checkpoint.mjs';

const sample=patch=>({format:'Qiyu.Codex.logical.v1',tables:{notes:[],soul_entries:[],...patch}});
const record={id:'ref',role:'codex',version:1,created_at:0};
test('scoped rehearsal restores role, relation and withdrawal rows into real SQLite schemas',()=>{
 const data=sample({
  qiyu_relations_v1:[{id:'fixture',version:3,active:0,payload:'{}',updated_at:5}],
  role_memory_deletions:[{id:'withdrawn',created_at:3,version:2}],
  shared_memory_tombstones:[record],
  role_library_withdrawals:[{id:'legacy',role:'codex',min_version:4,created_at:12}]
 });
 const result=rehearseCodexTables(data);
 assert(result.verified&&result.schemaVerified&&!result.liveWrite);
 assert.deepEqual(result.counts,{records:4,databases:2});
});
test('rehearsal rejects mismatched roles, unretained sources, schema changes and duplicate keys',()=>{
 for(const rows of [[{...record,role:'dsh'}],[record,record],[{...record,added:1}],[{id:'missing'}]]){
  assert.throws(()=>rehearseCodexTables(sample({shared_memory_tombstones:rows})));
 }
 for(const fields of [{desktopRole:'dsh',retained:true},{desktopRole:'codex',retained:false}]){
  const row={id:'ref',payload:JSON.stringify(fields),created_at:1,expires_at:null,deleted_at:null};
  assert.throws(()=>rehearseCodexTables(sample({desktop_memory_sources:[row]})));
 }
 assert.throws(()=>rehearseCodexTables(sample({approvals:[]})));
 assert.throws(()=>rehearseCodexTables(sample({soul_cards:[{id:'fixture',version:1,payload:'bad'}]})));
});
