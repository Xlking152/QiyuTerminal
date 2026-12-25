import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createLounge} from '../src/lounge.mjs';
import {prepareProviderInput,loungeImages} from '../src/providers/attachments.mjs';

test('lounge files persist by room, with an early receipt and optional vision input',async t=>{
 const dir=fs.mkdtempSync(path.resolve('test/.lounge-files-'));
 const db=new DatabaseSync(':memory:');
 t.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true})});
 const ready=Promise.withResolvers(),reply=Promise.withResolvers();
 const agents={active:()=>true,current:()=>null,profile:()=>({}),checks:new Map([['a',{capabilities:['text']}]]),
  invoke:async(_,v)=>{ready.resolve(v.payload);return reply.promise}};
 const call=createLounge({db},agents,dir);
 const make=()=>call({operation:'create',title:'test',members:['a']});
 const id=await make(),other=await make(),requestId='files-001';
 const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=','base64');
 const doc=Buffer.alloc(1200000,65);
 let offset=0;
 for(const chunk of [doc.subarray(0,900000),doc.subarray(900000),png]){
  offset=await call({operation:'stage',id,requestId,data:chunk.toString('base64'),offset});
 }
 const send={operation:'send',id,requestId,attachments:[{name:'笔记.md',size:doc.length},{name:'截图.png',size:png.length}]};
 const pending=call(send);
 const payload=await ready.promise;
 const {message,files}=await call({operation:'receipt',id,requestId});
 assert.equal(files.length,2);
 assert.equal(message.body,'');
 assert.equal((await call({operation:'list'})).find(r=>r.id===id).preview,'笔记.md、截图.png');
 assert.equal(await call({operation:'receipt',id:other,requestId}),null);
 const lookup={operation:'resolveFile',id,fileId:files[0].id};
 const file=await call(lookup);
 assert.deepEqual(fs.readFileSync(file),doc);
 assert(payload.text.includes(JSON.stringify(file))&&payload.text.includes('text/markdown'));
 assert(loungeImages.has(payload.attachments[0]));
 for(const imageInput of [true,false]){
  const result=await prepareProviderInput({prompt:payload.text,attachments:payload.attachments,imageInput});
  assert.equal(result.input.length,imageInput?2:1);
 }
 await assert.rejects(call({...lookup,id:other}));
 reply.resolve({text:'OK'});
 assert.equal((await pending)[0].status,'sent');
 await assert.rejects(call(send));
 assert.deepEqual(await createLounge({db},agents,dir)({operation:'files',id}),files);
 const again='files-002';
 await call({operation:'stage',id,requestId:again,offset:0,data:'YQ=='});
 await assert.rejects(call({...send,requestId:again,attachments:[{name:'../outside',size:1}]}));
 assert.equal((await call({operation:'history',id})).length,2);
 await call({operation:'stage',id,requestId:again,offset:0,data:'YQ=='});
 await call({...send,requestId:again,text:'附件加文字',attachments:[{name:'笔记.md',size:1}]});
 assert.equal((await call({operation:'files',id})).length,3);
 assert.deepEqual(fs.readFileSync(file),doc);
});
