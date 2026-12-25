import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';

export const IMAGE_BYTES_LIMIT=12*1024*1024;
export function imageFormat(bytes){
  if(bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return {extension:'png',mimeType:'image/png'};
  if(bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return {extension:'jpg',mimeType:'image/jpeg'};
  if(/^GIF8[79]a/.test(bytes.subarray(0,6).toString('ascii')))return {extension:'gif',mimeType:'image/gif'};
  if(bytes.subarray(0,4).toString()==='RIFF'&&bytes.subarray(8,12).toString()==='WEBP')return {extension:'webp',mimeType:'image/webp'};
  throw new Error('图片格式未通过检查。');
}
const contained=(root,file)=>{const relative=path.relative(root,file);return relative!==''&&!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative);};
export async function readImageFile(file,roots){
  if(typeof file!=='string'||!path.isAbsolute(file))throw new Error('图片没有有效的本机绝对路径。');
  const resolved=path.resolve(file),root=roots.map(value=>path.resolve(value)).find(value=>contained(value,resolved));
  if(!root)throw new Error('图片不在本次允许的产物目录内。');
  let cursor=path.parse(resolved).root;
  for(const part of path.relative(cursor,resolved).split(path.sep)){
    cursor=path.join(cursor,part);if((await fs.lstat(cursor)).isSymbolicLink())throw new Error('图片路径包含目录链接。');
  }
  if(!contained(await fs.realpath(root),await fs.realpath(resolved)))throw new Error('图片实际路径超出允许目录。');
  const handle=await fs.open(resolved,'r');
  try{const before=await handle.stat();if(!before.isFile()||before.size<=0||before.size>IMAGE_BYTES_LIMIT)throw new Error('图片为空或超过12MB。');
    const bytes=Buffer.alloc(before.size);let offset=0;
    while(offset<bytes.length){const {bytesRead}=await handle.read(bytes,offset,bytes.length-offset,offset);if(!bytesRead)break;offset+=bytesRead;}
    const after=await handle.stat();if(offset!==bytes.length||after.size!==before.size||after.mtimeMs!==before.mtimeMs)throw new Error('读取期间图片发生变化。');
    return {bytes,...imageFormat(bytes)};
  }finally{await handle.close();}
}
export function decodeImageResult(value){
  if(typeof value!=='string'||value.length>Math.ceil(IMAGE_BYTES_LIMIT/3)*4+100)throw new Error('原生图片结果为空或超过12MB。');
  const encoded=value.replace(/^data:image\/(?:png|jpeg|webp|gif);base64,/, '');
  if(!encoded.length||encoded.length%4!==0||!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded))throw new Error('原生结果不是有效的图片数据。');
  const bytes=Buffer.from(encoded,'base64');if(!bytes.length||bytes.length>IMAGE_BYTES_LIMIT||bytes.toString('base64')!==encoded)throw new Error('原生图片数据无效。');
  return {bytes,...imageFormat(bytes)};
}

export async function saveProjectImage(cwd,image,id){
  if(typeof cwd!=='string'||!path.isAbsolute(cwd))throw new Error('工作图片缺少授权项目目录。');
  const root=path.resolve(cwd),directory=path.join(root,'生成图片');let cursor=path.parse(directory).root;
  for(const part of path.relative(cursor,directory).split(path.sep)){
    cursor=path.join(cursor,part);
    try{if((await fs.lstat(cursor)).isSymbolicLink())throw new Error('项目产物路径包含链接。');}
    catch(error){if(error.code!=='ENOENT')throw error;if(cursor!==directory)throw error;}
  }
  await fs.mkdir(directory,{recursive:true});
  if(!contained(await fs.realpath(root),await fs.realpath(directory))||(await fs.lstat(directory)).isSymbolicLink())throw new Error('项目图片目录实际范围已改变。');
  const name='generated-'+String(id).replace(/[^\w-]/g,'_').slice(0,64)+'-'+createHash('sha256').update(image.bytes).digest('hex').slice(0,16)+'.'+image.extension;
  const target=path.join(directory,name);if(!contained(root,target))throw new Error('图片产物路径超出项目。');
  try{await fs.writeFile(target,image.bytes,{flag:'wx',mode:0o600});}
  catch(error){if(error.code!=='EEXIST')throw error;const previous=await readImageFile(target,[root]);if(!previous.bytes.equals(image.bytes))throw new Error('同名产物已存在，未覆盖。');}
  return target;
}
