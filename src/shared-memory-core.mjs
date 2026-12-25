import {DataService} from './data-service.mjs';
import {MemoryService} from './memory-service.mjs';
import {SoulMemory} from './soul-memory.mjs';
import {ContentPolicy} from './content-policy.mjs';
import {readPrivateSources} from './private-sources.mjs';
import {DesktopMemorySources} from './desktop-memory-sources.mjs';
import {readPersistentEnv} from './desktop/presets.mjs';
import {SemanticRetrievalManager} from './semantic-retrieval.mjs';

/** Data-only service: no provider, QQ connection, task runner or native thread manager. */
export function createSharedMemoryCore({root,ownerId,mainGroupId,now=Date.now}){
 const env=readPersistentEnv(root,{allowSealedView:true});
 const account=env.QQ_OWNER_ID?.trim(),group=env.QQ_GROUP_ID?.trim();
 if((account||group)&&(account!==String(ownerId)||group!==String(mainGroupId))){
  throw Error('本机记忆服务归属与保存的主人或主群不符，未打开资料库。');
 }
 const data=new DataService({root,ownerId,mainGroupId,now});
 const secrets=Object.entries(env).filter(([key,value])=>/(?:TOKEN|SECRET|PASSWORD|KEY)/i.test(key)&&typeof value==='string'&&value.length>=8).map(([,value])=>value);
 const policy=new ContentPolicy({root,ownerId,mainGroupId,now,knownSecrets:secrets});
 const memory=new MemoryService({assistantMode:env.QIYU_ASSISTANTS,root,ownerId,mainGroupId,now,policy,personalVersionFor:()=>data.getPersonal().version});
 memory.isDeleted=id=>Boolean(data.db.prepare("SELECT 1 FROM sqlite_master WHERE name='shared_memory_tombstones'").get()&&data.db.prepare('SELECT 1 FROM shared_memory_tombstones WHERE id=?').get(id));
 const config={projectRoot:root,dataDir:root+'/.local',onebot:{ownerId,groupId:mainGroupId}},soul=new SoulMemory({config,data,memory,policy,now});
 const sources=new DesktopMemorySources({data,policy,now});
 soul.archive.privateRows=(role,ids)=>readPrivateSources(config,role,data,policy,ids);
 const core={data,memory,soul,policy,sources,config,close(){core.retrievalManager?.close();memory.close();policy.close?.();data.close();}};
 core.retrievalManager=new SemanticRetrievalManager({root,core,now});
 return core;
}
