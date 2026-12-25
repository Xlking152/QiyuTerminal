import fs from 'node:fs';
import {privateDatabaseFile,openPrivateDatabase} from '../sqlite-store.mjs';
import {privateConversationId} from '../conversation-bindings.mjs';
import {projectViewFromState} from '../project-view.mjs';

export function privateRole(config,id){return ['codex','dsh'].find(role=>privateConversationId(role,config.onebot.ownerId)===id);}
export function privateView(backend,config){
 const id=backend.selectedConversationId,role=privateRole(config,id);if(!role)return null;
 const live=backend.room?.privateChats?.byId(id);if(live)return backend.publicValue(backend.room.privateChats.view(id));
 const file=privateDatabaseFile(config,role);if(!fs.existsSync(file))return {...projectViewFromState(),channel:'private',conversationId:id};
 const db=openPrivateDatabase(file,{readOnly:true});try{
  const views=db.prepare('SELECT project_id,snapshot FROM projects ORDER BY updated_at DESC').all().map(row=>{const view=projectViewFromState(JSON.parse(row.snapshot));for(const t of view.tasks)t.projectId=row.project_id;return view;});
  const unique=(rows,key)=>[...new Map(rows.map(row=>[key(row),row])).values()];
  return backend.publicValue({channel:'private',conversationId:id,activeTopicId:views[0]?.activeTopicId||'default',topics:unique(views.flatMap(v=>v.topics),r=>r.id),messages:unique(views.flatMap(v=>v.messages),r=>r.id).sort((a,b)=>String(a.time).localeCompare(String(b.time))),tasks:views.flatMap(v=>v.tasks),sessions:views.flatMap(v=>v.sessions),artifacts:views.flatMap(v=>v.artifacts),taskRecordLog:views.flatMap(v=>v.taskRecordLog)});
 }finally{db.close();}
}
export function selectedPrivateCoordinator(backend){return backend.selectedConversationId?backend.room?.privateChats?.byId(backend.selectedConversationId).coordinator:null;}
export function privateStickers(backend,config){
 const role=privateRole(config,backend.selectedConversationId);if(!role)return [];
 const file=privateDatabaseFile(config,role);if(!fs.existsSync(file))return [];
 const db=openPrivateDatabase(file,{readOnly:true});try{
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='stickers'").get())return [];
  return db.prepare("SELECT s.payload FROM stickers s JOIN media_records m ON m.id=s.media_id WHERE s.role=? AND m.status='downloaded' ORDER BY s.rowid DESC LIMIT 400").all(role).map(r=>JSON.parse(r.payload));
 }finally{db.close();}
}
