import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import { RELEASE } from '../src/version.mjs';
const output=path.resolve(process.argv[2]);
const root=path.join(output,'win-unpacked');
const files=fs.readdirSync(root,{recursive:true,withFileTypes:true});
const issues=[],assets=[];
const digest=createHash('sha256');
for(const entry of files){
 const file=path.join(entry.parentPath,entry.name),name=path.relative(root,file).replaceAll('\\','/');
 if(entry.isSymbolicLink()||/(^|\/)(\.env|\.local|\.qiyu-|workspace|test|tools|examples|记忆资料|profiles|\.git)|\.(db|sqlite|sqlite3|log|jsonl|bak|zip|key|pem|pfx|asar)$/i.test(name))issues.push(name);
 if(/[/]src[/]desktop[/](backend|assembly|bridge|qq-connector|preview-fixture|preload|ui[/](index|app|bootstrap))\.(?:mjs|cjs|html|css)$/.test(name))issues.push(name);
 if(!entry.isFile())continue;
 const data=fs.readFileSync(file);
 digest.update(name).update(data);
 if(/\.(png|jpg|jpeg|svg|webp|ico)$/i.test(name))assets.push(name);
 if(/\.(mjs|cjs|js|html|json|css|txt)$/i.test(name)){
 const text=data.toString();
 if(/D:[\\/]+AIChatRoom|[A-Z]:[\\/]+Users[\\/]+\d{4,}|sk-[a-zA-Z0-9_-]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:QQ_OWNER_ID|QQ_GROUP_ID)\s*=\s*\d{5,}/i.test(text))issues.push(name);
 }
}
for(const file of [...["src/providers/dsh-auth-probe.mjs","src/providers/dsh-approval-plugin.mjs","src/providers/dsh-casual-plugin.mjs","src/providers/dsh-persistence-plugin.mjs","src/providers/dsh-model-probe.mjs"].map(x=>'resources/service/'+x),'resources/runtime/node.exe','resources/service/node_modules/ws/index.js','resources/service/src/desktop/terminal-bridge.mjs','resources/app/src/desktop/ui/terminal.html'])if(!fs.existsSync(path.join(root,file)))issues.push(file);
for(const tree of ['app','service']){
 const dir=path.join(root,'resources',tree);
 const pkg=JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8'));
 if(pkg.version!==RELEASE&&!(process.argv.includes('--baseline')&&pkg.version==='1.99.99'))issues.push(tree+' version');
 for(const file of ['version.mjs','image-intent.mjs','work-overview.mjs']){
  if(!fs.existsSync(path.join(dir,'src',file)))issues.push(tree+'/src/'+file);
 }
}
for(const file of ['terminal-skin.css','hive-panel.css','hive-panel.mjs','hive-state.mjs','terminal-icons.mjs','lounge-message.mjs','extension-catalog.mjs','rpg-panel.mjs']){
 if(!fs.existsSync(path.join(root,'resources/app/src/desktop/ui',file)))issues.push(file);
}
for(const file of ['native-images.mjs','native-drawing.mjs','desktop/rpg-host-api.mjs','desktop/rpg-lounge-context.mjs','desktop/rpgmap-mcp-client.mjs']){
 if(!fs.existsSync(path.join(root,'resources/service/src',file)))issues.push(file);
}
console.log({entries:files.length,assets,issues,digest:digest.digest('hex')});
if(issues.length)process.exitCode=1;
