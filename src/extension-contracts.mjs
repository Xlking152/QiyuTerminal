import {createHash} from 'node:crypto';

const allowedFields=new Set(['type','entry','id','version','host','permissions','capabilities','dependencies','slots']);
export const modalities=['text','image','audio','video','structured'];
export const policies=['mention','free','turn','event','observe','silent'];
export const isReference=value=>typeof value==='string'&&/^[\w:.-]{1,160}$/.test(value);
export const isId=value=>typeof value==='string'&&value.length<=80&&/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/.test(value);
export function requireOk(value,detail='扩展拒绝操作'){
 if(!value)throw Error(detail);
}
export function checkManifest(m,binding){
 requireOk(m&&typeof m==='object'&&!Array.isArray(m)&&Object.keys(m).every(k=>allowedFields.has(k)),'扩展声明字段无效');
 const raw=JSON.stringify(m);
 requireOk(Buffer.byteLength(raw)<=16384&&isId(m.id)&&['Connector','Activity','Capability'].includes(m.type)
  &&m.host===1&&m.entry==='managed','标识、类型、入口或宿主版本不兼容');
 requireOk(typeof m.version==='string'&&/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(m.version)
  &&m.version.split('.').map(Number).every(Number.isSafeInteger),'扩展版本不合法');
 for(const k of ['permissions','dependencies','capabilities','slots']){
  const a=m[k];
  requireOk(Array.isArray(a)&&a.length<=64&&new Set(a).size===a.length&&a.every(s=>typeof s==='string'&&/^[\w.-]{1,80}$/.test(s)),'重复或无效声明');
 }
 requireOk(m.dependencies.every(isId),'依赖标识无效');
 if(binding)requireOk(raw===JSON.stringify(binding.manifest),'内置来源不符');
 else requireOk(!m.id.startsWith('qiyu.'),'扩展标识已保留');
 return raw;
}
export function checkLocalPackage(manifest,id){
 checkManifest(manifest);
 requireOk(manifest.id===id&&id.startsWith('local.')&&manifest.dependencies.every(d=>d.startsWith('local.'))
  &&!manifest.capabilities.length&&!manifest.permissions.length,'本机声明不得申请执行或访问权限');
 return manifest;
}
export function fingerprint(raw){return createHash('sha256').update(raw).digest('hex')}
export function checkUpgrade(prior,next,reinstall=false){
 const a=prior.version.split('.').map(Number),b=next.version.split('.').map(Number);
 const change=b.findIndex((v,i)=>v!==a[i]);
 requireOk(prior.type===next.type&&(change<0?reinstall&&JSON.stringify(prior)===JSON.stringify(next):b[change]>a[change]),'类型变更、覆盖或降级');
}

export function checkEvent(kind,ref,key,range){
 requireOk([...modalities,'status','message','receipt','presence','history','media'].includes(kind)
  &&isReference(ref)&&isReference(key),'事件需要不含路径或正文的引用');
 if(range===undefined)return;
 requireOk(['audio','video'].includes(kind)&&range&&Object.keys(range).every(k=>k==='startMs'||k==='endMs')
  &&Number.isSafeInteger(range.startMs)&&range.startMs>=0&&Number.isSafeInteger(range.endMs)&&range.endMs>range.startMs,
  '时间片范围无效');
}

// A narrow invocation facade for host-owned adapters. Ids refer to registered
// tools/resources, not arbitrary URLs, commands, executable paths or secrets.
export function managedTool(protocol,handle,adapter){
 requireOk(['mcp','http','ws','cli','skill'].includes(protocol)&&isReference(handle)&&typeof adapter==='function');
 return async (payload,signal)=>{
  signal.throwIfAborted();
  requireOk(payload&&typeof payload==='object'&&Buffer.byteLength(JSON.stringify(payload))<=65536,'工具参数无效');
  const value=await adapter({protocol,handle,payload:structuredClone(payload),signal});
  signal.throwIfAborted();
  return structuredClone(value);
 };
}

