import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

export const EMBEDDING_RUNTIME_VERSION = '3.8.1';
export const EMBEDDING_MODEL_FILES=Object.freeze(['config.json','tokenizer.json','tokenizer_config.json','special_tokens_map.json','vocab.txt','onnx/model_quantized.onnx']);
export const DEFAULT_EMBEDDING_MODEL = Object.freeze({
  key:'bge-small-zh-v1.5',adapter:'onnx-transformers',modelId:'Xenova/bge-small-zh-v1.5',
  revision:'75c43b069aac4d136ba6bc1122f995fedcfd2781',dtype:'q8',pooling:'cls',normalize:true,
  queryPrefix:'为这个句子生成表示以用于检索相关文章：',device:'cpu',threads:2,
});
export const embeddingHash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function resolveEmbeddingModel(value=DEFAULT_EMBEDDING_MODEL){
  if(typeof value==='string'&&value===DEFAULT_EMBEDDING_MODEL.key)value=DEFAULT_EMBEDDING_MODEL;
  if(!value||value.key!==DEFAULT_EMBEDDING_MODEL.key||Object.entries(DEFAULT_EMBEDDING_MODEL).some(([key,item])=>value[key]!==undefined&&value[key]!==item))throw new Error('向量模型尚未注册；需先核对本机模型清单，不能通过任意路径或URL加载。');
  return {...DEFAULT_EMBEDDING_MODEL};
}
export function embeddingConfigHash(value=DEFAULT_EMBEDDING_MODEL){
  const model=resolveEmbeddingModel(value);
  return embeddingHash({schema:1,adapter:model.adapter,modelId:model.modelId,revision:model.revision,dtype:model.dtype,pooling:model.pooling,normalize:model.normalize,queryPrefix:model.queryPrefix,runtime:EMBEDDING_RUNTIME_VERSION});
}
export function embeddingPaths(root,model=DEFAULT_EMBEDDING_MODEL){
  model=resolveEmbeddingModel(model);root=path.resolve(root);
  const runtime=path.join(root,'.local','embedding-runtime');
  const modelBase=path.join(root,'.local','embedding-models',model.key+'-'+model.revision.slice(0,12));
  return {root,runtime,modelBase,modelDirectory:path.join(modelBase,...model.modelId.split('/')),manifest:path.join(modelBase,'manifest.json')};
}
export function assertManagedEmbeddingPath(root,file){
  const absolute=path.resolve(file),relative=path.relative(path.resolve(root),absolute);
  if(relative.startsWith('..')||path.isAbsolute(relative))throw new Error('向量运行文件超出受管目录。');
  for(let at=absolute;;at=path.dirname(at)){
    if(fs.existsSync(at)&&fs.lstatSync(at).isSymbolicLink())throw new Error('向量运行文件不接受目录联接或符号链接。');
    if(at===path.resolve(root))break;
  }
  return absolute;
}
/** Reads installation metadata only. It never starts a model or creates a directory. */
export function embeddingAvailability(root,model=DEFAULT_EMBEDDING_MODEL,{verify=false}={}){
  model=resolveEmbeddingModel(model);const files=embeddingPaths(root,model),configHash=embeddingConfigHash(model);
  const result={model:model.key,modelId:model.modelId,revision:model.revision,configHash,adapter:model.adapter,device:model.device,dtype:model.dtype,pooling:model.pooling,dimensions:null,installed:false,status:'not-installed',reason:'本机向量模型与运行依赖尚未准备。'};
  try{
    assertManagedEmbeddingPath(files.root,files.manifest);
    if(!fs.existsSync(files.manifest))return result;
    const manifest=JSON.parse(fs.readFileSync(files.manifest,'utf8'));
    if(manifest.schema!==1||manifest.configHash!==configHash||manifest.runtimeVersion!==EMBEDDING_RUNTIME_VERSION||!Array.isArray(manifest.files)||!manifest.files.length)throw new Error('向量模型安装清单与配置不一致。');
    const required=new Set(EMBEDDING_MODEL_FILES.map(file=>model.modelId+'/'+file));
    if(manifest.files.length!==required.size||manifest.files.some(row=>!required.delete(row.file))||required.size)throw new Error('模型清单未完整覆盖本次固定文件。');
    const packageFile=assertManagedEmbeddingPath(files.root,path.join(files.runtime,'node_modules','@huggingface','transformers','package.json'));
    const pkg=JSON.parse(fs.readFileSync(packageFile,'utf8'));
    if(pkg.version!==EMBEDDING_RUNTIME_VERSION)throw new Error('向量运行依赖版本不匹配。');
    if(verify){const lock=fs.readFileSync(assertManagedEmbeddingPath(files.root,path.join(files.runtime,'package-lock.json')));if(!/^[a-f0-9]{64}$/.test(manifest.packageLockFingerprint||'')||createHash('sha256').update(lock).digest('hex')!==manifest.packageLockFingerprint)throw new Error('向量依赖锁文件指纹变化。');}
    for(const row of manifest.files){
      if(typeof row.file!=='string'||!Number.isSafeInteger(row.bytes)||!/^[a-f0-9]{64}$/.test(row.sha256||''))throw new Error('模型指纹清单格式无效。');
      const file=assertManagedEmbeddingPath(files.modelBase,path.resolve(files.modelBase,row.file)),stat=fs.statSync(file);
      if(!stat.isFile()||stat.size!==row.bytes)throw new Error('模型文件缺失或长度变化。');
      if(verify&&createHash('sha256').update(fs.readFileSync(file)).digest('hex')!==row.sha256)throw new Error('模型文件指纹变化。');
    }
    const config=JSON.parse(fs.readFileSync(path.join(files.modelDirectory,'config.json'),'utf8'));
    if(!Number.isSafeInteger(config.hidden_size)||config.hidden_size<=0||!Number.isSafeInteger(config.max_position_embeddings)||config.max_position_embeddings<8)throw new Error('模型维度或窗口配置无效。');
    return {...result,installed:true,status:'installed',reason:null,dimensions:config.hidden_size,maxTokens:config.max_position_embeddings,manifestFingerprint:embeddingHash(manifest),files};
  }catch(error){return {...result,status:'invalid-installation',reason:String(error.message||'向量文件读取失败。')};}
}
