// Review the first-party source subset used by the packaged candidate.
// This produces hashes, never a public repository or an upload.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
const output=path.resolve(process.argv[2]);
if(path.dirname(path.dirname(output))!==path.resolve('build-local')||path.basename(output)!=='out')throw Error('Candidate output required');
const files=new Set(['tools/build-win.mjs','tools/setup.mjs','tools/retire-modules.cjs','tools/retired-modules.json','tools/verify-package.mjs','tools/audit-source.mjs','docs/CleanTerminal.md','examples/echo.mjs','examples/echo.qiyuext','package.json','package-lock.json']);
for(const tree of ['app','service']){
 const dir=path.join(output,'win-unpacked/resources',tree);
 for(const f of fs.readdirSync(path.join(dir,'src'),{recursive:true,withFileTypes:true})){
  if(f.isSymbolicLink())throw Error('Unexpected link');
  if(!f.isFile())continue;
  const name=path.relative(dir,path.join(f.parentPath,f.name)).replaceAll('\\','/');
  files.add(name);
 }
}
const issues=[],checksums=[];
for(const f of [...files].sort()){
 if(!/^(src|docs|examples|tools)\/[\w./-]+\.(mjs|cjs|json|html|css|svg|png|md|qiyuext)$|^package(-lock)?\.json$/.test(f)||fs.realpathSync(f)!==path.resolve(f))throw Error('Source path outside selection');
 const data=fs.readFileSync(f);
 checksums.push(createHash('sha256').update(data).digest('hex')+'  '+f);
 if(f.endsWith('.png'))continue;
 const s=data.toString('utf8');
 const rules={absolute:/[a-z]:[\\/]+(?:AIChatRoom|Users[\\/]+[^\\/\s]+)/i,key:/sk-[a-zA-Z0-9_-]{28,}|-----BEGIN [A-Z ]*PRIVATE KEY-----/,identity:/(?:QQ_OWNER_ID|QQ_GROUP_ID)\s*=\s*\d{5,}/,url:/https?:\/\/[^\s/]+:[^\s/]+@/,personal:/[\w.+-]+@(?:qq|gmail|outlook)\.com\b/i};
 for(const [kind,rule] of Object.entries(rules))if(rule.test(s))issues.push({f,kind});
}
fs.writeFileSync(path.join(output,'source-review.sha256'),checksums.join('\n')+'\n');
console.log({selected:files.size,issues});
if(issues.length)process.exitCode=1;
