import {compileSetup} from './setup.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {build,Platform,Arch} from 'electron-builder';
import { RELEASE } from '../src/version.mjs';
const manifest=JSON.parse(fs.readFileSync('package.json','utf8'));
const lock=JSON.parse(fs.readFileSync('package-lock.json','utf8'));
const html=fs.readFileSync('src/desktop/ui/terminal.html','utf8');
if(!/^\d+\.\d+\.\d+$/.test(RELEASE)||[manifest.version,lock.version,lock.packages[''].version].some(v=>v!==RELEASE)
 ||!html.includes(`<title>栖羽终端 ${RELEASE}</title>`)||!html.includes(`QIYU　·　${RELEASE}</small>`))throw Error('Inconsistent Qiyu Terminal release version');
const base=path.resolve('build-local');
fs.mkdirSync(base,{recursive:true});
const stage=fs.mkdtempSync(path.join(base,'candidate-'));
const projectDir=path.join(stage,'app'), service=path.join(stage,'service');
const pkg={name:'qiyu-terminal',productName:'QiyuTerminal',version:process.argv.includes('--baseline')?'1.99.99':RELEASE,private:true,type:'module',main:'src/desktop/main.mjs',description:manifest.description};
const seen=new Set();
function copy(file,root){
 file=path.normalize(file);
 if(!/^(src|node_modules)[\\/]/.test(file)||fs.lstatSync(file).isSymbolicLink())throw Error(file);
 const dest=path.join(root,file);
 if(seen.has(dest))return;
 seen.add(dest);
 fs.mkdirSync(path.dirname(dest),{recursive:true});
 fs.copyFileSync(file,dest);
 if(file.endsWith('.mjs')){
 const source=fs.readFileSync(file,'utf8');
 for(const [,rel] of source.matchAll(/(?:from\s*|import\s*)['"](\.[^'"]+\.mjs)['"]/g))copy(path.join(path.dirname(file),rel),root);
 }
}
for(const file of ['main.mjs','clean-preload.cjs','ui/terminal.html','ui/terminal.css','ui/terminal-skin.css','ui/hive-panel.css','ui/terminal.mjs','ui/space.mjs','ui/feather.svg','ui/qiyu-bridge.png'])copy('src/desktop/'+file,projectDir);
copy('src/desktop/terminal-bridge.mjs',service);
for(const file of ["src/providers/dsh-auth-probe.mjs","src/providers/dsh-approval-plugin.mjs","src/providers/dsh-casual-plugin.mjs","src/providers/dsh-persistence-plugin.mjs","src/providers/dsh-model-probe.mjs"])copy(file,service);
for(const root of [projectDir,service]){
 fs.writeFileSync(path.join(root,'package.json'),JSON.stringify(pkg));
 fs.cpSync('node_modules/ws',path.join(root,'node_modules/ws'),{recursive:true});
}
for(const file of ['build/three.module.js','build/three.core.js','LICENSE'])copy('node_modules/three/'+file,projectDir);
fs.cpSync(path.join(projectDir,'node_modules/three'),path.join(projectDir,'vendor/three'),{recursive:true});
const graph=path.join(projectDir,'src/desktop/ui/space.mjs');
fs.writeFileSync(graph,fs.readFileSync(graph,'utf8').replace('node_modules/three','vendor/three'));
const output=path.join(stage,'out');
console.log(stage);
if(process.argv.includes('--stage-only'))process.exit(0);
await build({projectDir,publish:'never',targets:Platform.WINDOWS.createTarget(['dir'],Arch.x64),config:{
 appId:'org.qiyu.terminal',electronVersion:'45.1.0',electronDist:path.resolve('node_modules/electron/dist'),
 afterPack:async({appOutDir})=>{
 const dest=path.join(appOutDir,'resources');
 fs.cpSync('node_modules/ws',path.join(dest,'service/node_modules/ws'),{recursive:true});
 fs.rmSync(path.join(dest,'default_app.asar'),{force:true});
 for(const f of ['service/node_modules/ws/index.js','runtime/node.exe','app/vendor/three/build/three.module.js'])fs.accessSync(path.join(dest,f));
},directories:{output},asar:false,npmRebuild:false,files:['**/*'],
 extraResources:[{from:service,to:'service'},{from:process.execPath,to:'runtime/node.exe'}],
 win:{signAndEditExecutable:false},nsis:{oneClick:true,runAfterFinish:false,useZip:true,perMachine:false,deleteAppDataOnUninstall:false,artifactName:'QiyuTerminal-'+pkg.version+'-Setup-x64.exe'}
}});
if(process.argv.includes('--dir-only')){
 console.log('Windows directory build ready');
}else{
const files=[compileSetup(output,pkg.version)];
fs.writeFileSync(path.join(output,'SHA256SUMS.txt'),files.filter(f=>f.endsWith('.exe')).map(f=>createHash('sha256').update(fs.readFileSync(f)).digest('hex')+'  '+path.basename(f)).join('\n')+'\n');
}
