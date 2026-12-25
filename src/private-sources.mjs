import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {privateDatabaseFile,openPrivateDatabase} from './sqlite-store.mjs';
import {privateConversationId} from './conversation-bindings.mjs';
import {messageContext} from './message-context.mjs';
const ROLES=['codex','dsh'];

export function readPrivateSources(config,role,data,policy,ids=null){
 if(!ROLES.includes(role))return [];const file=privateDatabaseFile(config,role);if(!fs.existsSync(file))return [];
 const db=openPrivateDatabase(file,{readOnly:true});try{
  const conversationId=privateConversationId(role,config.onebot.ownerId),generation=data.getGroup(config.onebot.groupId)?.generation;
  const blocked=new Set(db.prepare('SELECT source_message_id FROM chat_record_tombstones').all().map(r=>r.source_message_id));
  return db.prepare("SELECT project_id,id,payload,created_at FROM records WHERE kind='message'"+(ids?" AND CAST(json_extract(payload,'$.sourceMessageId') AS TEXT) IN (SELECT value FROM json_each(?))":"")+" ORDER BY created_at,id").all(...(ids?[JSON.stringify(ids.map(String))]:[])).map(r=>{
   const v=JSON.parse(r.payload);if(blocked.has(v.sourceMessageId)||!['user',role].includes(v.role)||v.role!=='user'&&v.delivery!=='sent'&&v.historySource?.kind!=='qq-private-history')return null;
   const text=messageContext(v);if(!policy.inspect(text,{context:'memory'}).allowed)return null;
   const safe=policy.redact(text),fingerprint=createHash('sha256').update(safe).digest('hex');
   return {id:'private-arc-'+role+'-'+createHash('sha256').update(r.project_id+':'+r.id).digest('hex').slice(0,32),role:v.role,userId:v.userId,sourceMessageId:v.sourceMessageId,qqMessageIds:v.qqMessageIds||[],privateRole:role,conversationId,groupId:config.onebot.groupId,generation,text:safe,time:v.time||new Date(r.created_at).toISOString(),createdAt:r.created_at,memoryEligible:true,fingerprint,expiresAt:null,locations:[{projectId:r.project_id,kind:'message',id:r.id,topicId:v.topicId||'default',mode:v.mode||'casual'}]};
  }).filter(Boolean);
 }finally{db.close();}
}
