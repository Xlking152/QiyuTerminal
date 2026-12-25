import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {inspectImports} from './verify-imports.mjs';

// Move only byte-identical program files inside a fresh, marked test copy.
export function connectorFixture(root){
 const program=fileURLToPath(new URL('../',import.meta.url));
 const base=path.resolve(program,'../.qiyu-restore-check/host20/local');
 const expected=path.resolve(root);
 assert.equal(path.dirname(expected),base);
 assert.match(path.basename(expected),/^(native|retention)-[a-zA-Z0-9_-]+$/);
 assert.equal(fs.realpathSync.native(expected),expected);
 assert(fs.existsSync(path.join(expected,'results/test.only')));
 const graph=inspectImports(program);
 for(const key of ['cycles','missing','direct'])assert.deepEqual(graph[key],[]);
 const sources=graph.connectorFiles;
 assert(sources.length>=20);
 const hash=p=>createHash('sha256').update(fs.readFileSync(p)).digest('hex');
 const targets=sources.map(file=>{
   const local=path.resolve(expected,file);
   assert(local.startsWith(path.join(expected,'src')+path.sep));
   return {file,local,original:hash(path.resolve(program,file))};
 });
 return off=>{
   const moves=targets.map(({local,original})=>{
     const from=off?local:local+'.off',to=off?local+'.off':local;
     const stat=fs.lstatSync(from);
     assert(stat.isFile()&&!stat.isSymbolicLink()&&stat.nlink===1);
     assert.equal(fs.realpathSync.native(from),from);
     assert.equal(hash(from),original);
     assert.equal(fs.lstatSync(to,{throwIfNoEntry:false}),undefined);
     return {from,to};
   });
   for(const {from,to} of moves)fs.renameSync(from,to);
   if(off)fs.writeFileSync(path.join(expected,'results/removed-modules.json'),JSON.stringify(sources,null,2),{flag:'wx'});
 };
}
