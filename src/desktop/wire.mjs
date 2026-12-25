import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import {randomBytes,createHash,createHmac,timingSafeEqual} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {spawn} from 'node:child_process';
import {protectPrivatePathsSync} from '../private-files.mjs';
import {containedPlainPath} from '../backup-service.mjs';

export const nonce = () => randomBytes(32).toString('hex');
export const validNonce = value => typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
export const sameProof = (value,expected) => validNonce(value) && timingSafeEqual(Buffer.from(value),Buffer.from(expected));

export function address(root,{protectLocal=false}={}) {
  const dir=containedPlainPath(root,path.join(root,'.local','qiyu-host'));
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const file=containedPlainPath(root,path.join(dir,'key'));
  // Protect the empty parent and host directory before writing any key.
  // Include an existing key as older installations may have explicit ACLs.
  const paths=protectLocal?[path.dirname(dir),dir]:[dir];
  if(fs.existsSync(file))paths.push(file);
  protectPrivatePathsSync(paths);
  try {fs.writeFileSync(file,randomBytes(32),{flag:'wx',mode:0o600});}
  catch(e){if(e.code!=='EEXIST')throw e}
  const key=fs.readFileSync(file);
  if(key.length!==32)throw Error('Bridge key');
  return {dir,pipe:'\\\\.\\pipe\\qiyu-'+createHash('sha256').update(key).digest('hex').slice(0,32),
    proof:data=>createHmac('sha256',key).update(data).digest('hex')};
}

// A read may contain the end of one snapshot and the start of the next.
// Apply the size limit per frame and scan every piece only once.
export function packets(socket,receive,limit=64*1024*1024) {
  let parts=[],bytes=0;
  socket.setEncoding('utf8');
  socket.on('data',chunk=>{
    let start=0;
    while(start<chunk.length){
      const end=chunk.indexOf('\n',start);
      const part=chunk.slice(start,end<0?undefined:end);
      bytes+=Buffer.byteLength(part);
      if(bytes>limit)return socket.destroy();
      parts.push(part);
      if(end<0)return;
      try {
        const packet=JSON.parse(parts.join(''));
        parts=[];bytes=0;
        if(!packet||typeof packet!=='object'||Array.isArray(packet))return socket.destroy();
        receive(packet);
        if(socket.destroyed)return;
      } catch {return socket.destroy()}
      start=end+1;
    }
  });
  return (p,done)=>{
    if(socket.destroyed||!socket.writable){done?.(Error('Bridge disconnected'));return false}
    return socket.write(JSON.stringify(p)+'\n',done);
  };
}

export function connectBridge(_,args,{cwd,env,execPath},prepared){
  const {pipe,proof}=prepared||address(cwd),c=new EventEmitter(),pending=[];
  let ready=false,closed=false,send,socket,tries=0;
  const exit=()=>{if(!closed){closed=true;c.exitCode=1;c.emit('exit',1)}};
  c.send=(p,cb)=>{if(closed)return cb?.(Error('closed'));if(!ready)pending.push(p);else send(p)};
  c.cancelPending=id=>{const index=pending.findIndex(p=>p.id===id);if(index>=0)pending.splice(index,1)};
  c.disconnect=()=>{socket?.destroy();exit()};
  function open(){
    if(closed)return;
    const channel=net.connect(pipe);
    socket=channel;
    let connected=false;
    channel.on('connect',()=>{
      connected=true;
      const client=nonce();
      let expected;
      channel.setTimeout(10000,()=>channel.destroy());
      send=packets(channel,p=>{
        if(ready)return c.emit('message',p);
        if(!expected){
          if(!validNonce(p.challenge))return channel.destroy();
          const context=':'+p.challenge+':'+client;
          expected=proof('server'+context);
          send({client,auth:proof('client'+context)});
          return;
        }
        if(!sameProof(p.auth,expected))return channel.destroy();
        ready=true;channel.setTimeout(0);
        for(const x of pending.splice(0))send(x);
      });
    });
    channel.on('error',e=>{
      if(!connected&&['ENOENT','ECONNREFUSED'].includes(e.code)&&tries++<100){
        if(tries===1){
          const child=spawn(execPath,[_ || path.resolve(cwd,'src/desktop/terminal-bridge.mjs'),...args],{cwd,env,windowsHide:true,detached:true,stdio:'ignore'});
          child.on('error',exit);child.unref();
        }
        setTimeout(open,125);
      }else exit();
    });
    channel.on('close',()=>{if(connected)exit()});
  }
  open();return c;
}

