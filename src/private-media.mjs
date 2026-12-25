import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {MediaStore,publicMediaRecord} from './media-store.mjs';
import {containedPlainPath} from './backup-service.mjs';
import {normalizeOneBotMessage} from './onebot-message.mjs';
import {refreshMediaReferences} from './lazy-media.mjs';
import {ReplyMedia} from './reply-media.mjs';
import {VideoReader} from './video-reader.mjs';

/** Private index and bytes are separate; the shared byte transport's bucket is never a QQ destination. */
export class PrivateMedia{
 constructor({config,role,store,bot,data,policy,accounts,onChange,now=Date.now}){
  Object.assign(this,{config,role,bot,data,policy,accounts,onChange,now});this.archiveStore=store;this.conversationId=store.conversationId;
  this.root=config.projectRoot;this.mediaRoot=path.join(config.dataDir,'private-media',role+'-'+createHash('sha256').update(config.onebot.ownerId).digest('hex').slice(0,24));
  this.transport=new MediaStore({root:this.root,mediaRoot:this.mediaRoot,mainGroupId:config.onebot.groupId,now});
  store.db.exec('CREATE TABLE IF NOT EXISTS media_records(id TEXT PRIMARY KEY,group_id TEXT NOT NULL,message_id TEXT,type TEXT,status TEXT,created_at INTEGER,expires_at INTEGER,payload TEXT NOT NULL)');
  const facade={db:store.db,getGroup:id=>String(id)===config.onebot.groupId?data.getGroup(config.onebot.groupId):null,getMedia:({id})=>this.get(id),registerMedia:row=>this.register(row)};
  this.reply=new ReplyMedia({config,data:facade,policy,accounts,now,mediaStore:this,resolveMediaFile:(_root,_group,file)=>this.file(file)});
  this.video=new VideoReader({mediaStore:this,data:facade,config:config.media,resolveMediaFile:(_root,_group,file)=>this.file(file)});this.operations=0;
 }
 context(input){return {...input,groupId:this.config.onebot.groupId};}
 public(row){if(!row)return null;const {groupId,...value}=publicMediaRecord(row);return {...value,channel:'private',conversationId:this.conversationId};}
 owned(row){const {groupId,...value}=row;return {...value,channel:'private',conversationId:this.conversationId};}
 placeholder(segment,input){return this.owned(this.transport.placeholder(segment,this.context(input)));}
 async store(segment,input){return this.owned(await this.transport.store(segment,this.context(input)));}
 storeDerived(bytes,input){return this.owned(this.transport.storeDerived(bytes,this.context(input)));}
 file(relative){return containedPlainPath(this.mediaRoot,path.isAbsolute(relative)?relative:path.resolve(this.root,relative));}
 register(row){
  if(!row?.id)throw new Error('缺少私聊资源编号。');const old=this.get(row.id,{includeDeleted:true,includeSource:true});if(old?.status==='deleted')return this.public(old);
  const value={...old,...row,channel:'private',conversationId:this.conversationId,expiresAt:null};delete value.groupId;delete value.localPath;if(value.path)this.file(value.path);
  this.archiveStore.db.prepare('INSERT INTO media_records(id,group_id,message_id,type,status,created_at,expires_at,payload) VALUES(?,?,?,?,?,?,NULL,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,payload=excluded.payload').run(value.id,this.config.onebot.groupId,value.messageId||null,value.type,value.status,value.createdAt||this.now(),JSON.stringify(value));return this.public(value);
 }
 get(id,{includeDeleted=false,includeSource=false}={}){const r=this.archiveStore.db.prepare('SELECT payload FROM media_records WHERE id=?').get(String(id));if(!r)return null;const row=JSON.parse(r.payload);if(row.conversationId!==this.conversationId||!includeDeleted&&row.status==='deleted')return null;return includeSource?row:this.public(row);}
 list(){return this.archiveStore.db.prepare("SELECT payload FROM media_records WHERE status<>'deleted' ORDER BY created_at DESC LIMIT 100").all().map(row=>this.public(JSON.parse(row.payload)));}
 async checkedMessage(id){
  const packet=await this.bot.readMessage('get_msg',{message_id:Number(id)}),owner=this.config.onebot.ownerId;
  const sender=String(packet.sender?.user_id??packet.user_id),self=this.config.onebot.assistantIds[this.role];
  const known=this.archiveStore.qqHistoryIndex().ids.has(String(id));
  const ownReply=sender===self&&(String(packet.peer_id??packet.target_id)===owner||known);
  if(packet.message_type!=='private'||!(sender===owner||ownReply))throw new Error('私聊原消息身份无法核对。');return {...packet,conversationId:this.conversationId};
 }
 rpc(action,params){if(action==='get_group_file_url')throw new Error('私聊不能读取群文件接口。');return this.bot.readMessage(action,params);}
 async read(input){this.operations++;try{return await this.readResources(input);}finally{this.operations--;}}
 async readResources({ids,signal}={}){
  if(!Array.isArray(ids)||!ids.length||ids.length>12)throw new Error('请选择私聊资源，单次最多12项。');
  const output=[];for(const id of new Set(ids)){
   if(signal?.aborted)throw signal.reason;let row=this.get(id,{includeSource:true});if(!row)throw new Error('私聊资源已删除或不属于本会话。');
   if(row.status!=='downloaded'){
    await this.checkedMessage(row.messageId);
    row=this.register(await this.store(row.fetchSource?.segment,{...row,recordId:row.id,timestamp:row.createdAt,rpc:(action,p)=>this.rpc(action,p),isCurrent:()=>!signal?.aborted&&Boolean(this.get(id))}));
   }
   if(row.type==='video'&&row.status==='downloaded'){
    const parsed=await this.video.enrich({id:row.messageId,attachments:[row],groupId:undefined},{isCurrent:()=>!signal?.aborted&&Boolean(this.get(id))});output.push(...parsed.attachments);
   }else output.push(row);
  }
  refreshMediaReferences(this.archiveStore.state,output);this.archiveStore.save();this.onChange?.();return output;
 }
 normalize(message,{archiveOnly=false}={}){return normalizeOneBotMessage(message,{mediaStore:this,onMedia:row=>this.register(row),rpc:archiveOnly?undefined:async(action,params)=>action==='get_msg'?this.checkedMessage(params.message_id):this.rpc(action,params)});}
 preview(id){const row=this.get(id);if(row?.type!=='image'||row.status!=='downloaded'||!row.path)throw new Error('私聊图片尚未保存。');const file=this.file(row.path),stat=fs.statSync(file);if(!stat.isFile()||stat.size>8*1024**2)throw new Error('本地预览超过限制。');
  const bytes=fs.readFileSync(file),mime=bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))?'image/png':bytes[0]===255&&bytes[1]===216?'image/jpeg':/^GIF8[79]a$/.test(bytes.subarray(0,6).toString())?'image/gif':bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP'?'image/webp':null;if(!mime)throw new Error('图片格式无法预览。');return {id:row.id,dataUrl:`data:${mime};base64,${bytes.toString('base64')}`};
 }
}
