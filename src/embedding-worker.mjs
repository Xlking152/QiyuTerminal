import path from 'node:path';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {performance} from 'node:perf_hooks';
import {embeddingAvailability,embeddingConfigHash} from './embedding-model.mjs';

const queue=[],cancelled=new Set();let running=false,extractor=null,identity=null,configuration=null,lastActivity=Date.now(),closing=false,disposed=false;
const send=value=>{if(process.connected)process.send(value);};
async function load(message){
  const availability=embeddingAvailability(message.root,message.model,{verify:true});if(!availability.installed)throw new Error(availability.reason);
  if(identity&&identity!==message.configHash)throw new Error('运行中的向量模型不能原地切换配置。');
  if(extractor)return {coldStart:false,loadMs:0};
  const started=performance.now(),require=createRequire(path.join(availability.files.runtime,'package.json'));
  const loaded=await import(pathToFileURL(require.resolve('@huggingface/transformers')).href),lib=loaded.pipeline?loaded:loaded.default;
  lib.env.allowRemoteModels=false;lib.env.allowLocalModels=true;lib.env.useBrowserCache=false;
  lib.env.localModelPath=availability.files.modelBase+path.sep;lib.env.cacheDir=path.join(availability.files.runtime,'cache');
  if(lib.env.backends?.onnx?.wasm){lib.env.backends.onnx.wasm.numThreads=2;lib.env.backends.onnx.wasm.proxy=false;}
  extractor=await lib.pipeline('feature-extraction',message.model.modelId,{revision:message.model.revision,dtype:message.model.dtype,device:'cpu',local_files_only:true,session_options:{intraOpNumThreads:2,interOpNumThreads:1}});
  configuration=availability;identity=message.configHash;return {coldStart:true,loadMs:performance.now()-started};
}
async function perform(message){
  const started=performance.now(),loaded=await load(message);const items=[];
  if(message.configHash!==embeddingConfigHash(message.model))throw new Error('向量配置标识不匹配。');
  const special=extractor.tokenizer.num_special_tokens_to_add?.(false)??2;
  const prefix=message.kind==='query'?message.model.queryPrefix:'';
  const prefixTokens=prefix?Array.from((await extractor.tokenizer(prefix,{add_special_tokens:false,truncation:false,padding:false,return_tensor:false})).input_ids||[]).length:0;
  const window=configuration.maxTokens-special-prefixTokens;if(window<8)throw new Error('模型编码窗口不足。');
  for(const item of message.items){
    if(cancelled.has(message.id))throw new Error('向量编码已取消。');
    const tokenized=await extractor.tokenizer(item.text,{add_special_tokens:false,truncation:false,padding:false,return_tensor:false});
    const tokens=Array.from(tokenized.input_ids||[]).flat();const fragments=[];
    if(!tokens.length){items.push({id:item.id,fragments:[]});continue;}
    for(let start=0;start<tokens.length;start+=window){
      if(cancelled.has(message.id))throw new Error('向量编码已取消。');
      const end=Math.min(tokens.length,start+window),part=await extractor.tokenizer.decode(tokens.slice(start,end),{skip_special_tokens:true,clean_up_tokenization_spaces:false});
      const output=await extractor(prefix+part,{pooling:message.model.pooling,normalize:true,truncation:false,padding:false});
      const vector=Array.from(output.data,Number),dimensions=output.dims?.at(-1);
      if(dimensions!==configuration.dimensions||vector.length!==dimensions||vector.some(value=>!Number.isFinite(value)))throw new Error('模型实际向量维度或数值与配置不一致。');
      fragments.push({vector,tokenStart:start,tokenEnd:end,totalTokens:tokens.length});
    }
    items.push({id:item.id,fragments});
  }
  return {items,dimensions:configuration.dimensions,configHash:identity,coldStart:loaded.coldStart,timings:{loadMs:loaded.loadMs,encodeMs:performance.now()-started-loaded.loadMs,totalMs:performance.now()-started}};
}
async function drain(){
  if(running)return;running=true;
  try{while(queue.length&&!closing){queue.sort((a,b)=>(a.priority==='query'?0:1)-(b.priority==='query'?0:1));const message=queue.shift();if(cancelled.delete(message.id))continue;
    try{const result=await perform(message);if(!cancelled.has(message.id))send({id:message.id,result});}catch(error){if(!cancelled.has(message.id)){const detail=String(error.message||'');send({id:message.id,error:/^(?:本机|向量|模型|运行中的)/u.test(detail)?detail.slice(0,500):'本机向量编码失败，请核对模型文件和运行依赖；未输出输入正文或工具日志。'});}}finally{cancelled.delete(message.id);lastActivity=Date.now();}
  }}finally{running=false;if(closing)await dispose();}
}
async function dispose(){if(disposed)return;disposed=true;closing=true;queue.length=0;try{await extractor?.dispose?.();}catch{}if(process.connected)process.disconnect();}
process.on('message',message=>{lastActivity=Date.now();if(message?.type==='cancel'){cancelled.add(message.id);return;}if(message?.type==='close'){closing=true;if(!running)void dispose();return;}if(message?.type==='encode'&&typeof message.id==='string'){queue.push(message);void drain();}});
process.once('disconnect',()=>{void dispose();});
setInterval(()=>{if(!running&&!queue.length&&Date.now()-lastActivity>=300000)void dispose();},15000).unref();
