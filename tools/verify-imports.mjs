import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {isBuiltin} from 'node:module';

const root=fileURLToPath(new URL('../',import.meta.url));
const source=f=>/\.[cm]?js$/.test(f);
const runtime=/^src\/(?:(?:onebot(?:-room|-coordinator)?|qq|qq-history-sync|snowluma(?:-[\w-]+)?)|desktop\/(?:qq-(?:cli|connector|data|window)|connection-startup|snowluma-updates|ui\/(?:qq-slot|snowluma-update-ui)))\.mjs$/;
const entrypoints=['desktop/main.mjs','desktop/terminal-bridge.mjs','desktop/ui/terminal.mjs',
 'desktop/ui/space.mjs','desktop/launch.mjs','memory-broker/daemon.mjs','main.mjs'].map(f=>'src/'+f);
const trusted=new Set(['src/desktop/catalog.mjs','src/desktop/ui/connector-status.mjs']);

// Inventory local literal edges only. No project code is executed. Explicit
// browser entry points and worker/child-process entry files are reviewed
// separately from ESM/CJS edges and exercised by the cold-start tests.
export function inspectImports(dir=root){
 const files=fs.readdirSync(path.join(dir,'src'),{recursive:true}).filter(source)
   .map(f=>'src/'+f.replaceAll('\\','/')).sort();
 const graph=new Map(files.map(f=>[f,new Set()]));
 const dynamic=[],missing=[],external=new Set(),late=[],direct=[],cycles=[];
 for(const file of files){
   const text=fs.readFileSync(path.join(dir,file),'utf8');
   for(const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire(?:\.resolve)?\s*\(\s*)['"]([^'"\s]+)['"]/g)){
     const spec=m[1];
     if(!spec.startsWith('.')){
       if(!isBuiltin(spec)&&/^[a-z@][a-z0-9@/_.-]*$/i.test(spec))external.add(spec);
       continue;
     }
     const dynamicImport=/^import\s*\(/.test(m[0]);
     const target=path.posix.join(path.posix.dirname(file),spec);
     if(file==='src/desktop/ui/space.mjs'&&target==='node_modules/three/build/three.module.js'){
       external.add('three');
       for(const part of [target,'node_modules/three/build/three.core.js']){
         if(!fs.statSync(path.join(dir,part),{throwIfNoEntry:false})?.isFile())missing.push([file,part]);
       }
       continue;
     }
     if(!graph.has(target)){missing.push([file,target]);continue}
     if(dynamicImport){
       dynamic.push([file,target]);
       if(runtime.test(target)&&!trusted.has(file))direct.push([file,target]);
     }else graph.get(file).add(target);
   }
   for(const m of text.matchAll(/\bimport\s*\(\s*(?!['"\s])([a-zA-Z_$][\w$]*)/g)){
     if(m[1]!=='input')late.push([file,m[1]]);
   }
 }
 const seen=new Set(),stack=[];
 function visit(file){
   const i=stack.indexOf(file);
   if(i!==-1){cycles.push([...stack.slice(i),file]);return}
   if(seen.has(file))return;
   seen.add(file);stack.push(file);
   for(const target of graph.get(file)||[])visit(target);
   stack.pop();
 }
 for(const f of files)visit(f);
 const reach={};
 for(const entry of entrypoints.filter(f=>graph.has(f))){
   const visited=new Set();
   function follow(file,route){
     if(visited.has(file))return;
     visited.add(file);
     const next=[...route,file];
     if(runtime.test(file)){if(file!=='src/onebot.mjs'||route.at(-1)!=='src/desktop/plugin-center.mjs')direct.push(next);return}
     for(const target of graph.get(file)||[])follow(target,next);
   }
   follow(entry,[]);
   reach[entry]=visited.size;
 }
 const edges=Object.fromEntries([...graph].map(([f,targets])=>[f,[...targets]]));
 return {
   sources:files.length,staticEdges:Object.values(edges).reduce((sum,a)=>sum+a.length,0),
   packages:[...external].sort(),dynamic:[...new Map(dynamic.map(x=>[JSON.stringify(x),x])).values()],
   late,cycles,missing,direct,reach,connectorFiles:files.filter(f=>runtime.test(f)),edges
 };
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const report=inspectImports();
 const {edges,...summary}=report;
 console.log(JSON.stringify(process.argv.includes('--json')?report:summary,null,2));
 if(report.direct.length||report.missing.length||report.cycles.length)process.exitCode=1;
}
