'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');

function retire(root,expected){
 const base=path.resolve(root);
 if(base!==fs.realpathSync.native(base)||base===path.parse(base).root)throw Error('Unexpected install path');
 const brand=path.join(base,'qiyu-install.marker');
 if(!fs.existsSync(brand))return 0;
 if(!fs.lstatSync(brand).isFile()||fs.readFileSync(brand,'utf8')!==expected||!['QiyuTerminal','QiyuTerminal-Validation'].includes(expected))throw Error('Invalid installation');
 const approved=JSON.parse(fs.readFileSync(path.join(__dirname,'retired-modules.json'),'utf8'));
 let removed=0;
 for(const [name,hashes] of Object.entries(approved)){
  if(!/^resources\/(app|service)\/src\/(?:[\w-]+\/)*[\w-]+\.mjs$/.test(name))throw Error('Invalid module');
  const file=path.resolve(base,name);
  if(!file.startsWith(base+path.sep)||!fs.existsSync(file))continue;
  let current=base,unsafe=false;
  for(const part of name.split('/')){
   current=path.join(current,part);
   if(fs.lstatSync(current).isSymbolicLink()){unsafe=true;break}
  }
  if(unsafe||fs.realpathSync.native(file)!==file)continue;
  const before=fs.lstatSync(file);
  if(!before.isFile()||before.nlink!==1)continue;
  const digest=createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if(!hashes.includes(digest))continue;
  const now=fs.lstatSync(file);
  if(now.ino!==before.ino||now.ctimeMs!==before.ctimeMs||now.nlink!==1||!now.isFile())continue;
  fs.unlinkSync(file);
  removed++;
 }
 return removed;
}
module.exports=retire;
if(require.main===module)retire(process.argv[2],process.argv[3]);
