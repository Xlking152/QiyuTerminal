import {WebSocketServer} from 'ws';
import {randomUUID} from 'node:crypto';
const server=new WebSocketServer({host:'127.0.0.1',port:38472,path:'/echo',maxPayload:65536});
server.on('connection',(ws,req)=>{
 if(req.headers.origin)return ws.close();
 ws.on('error',()=>ws.terminate());
 ws.on('message',data=>{
  try{
   const {id,method,params}=JSON.parse(data);
   if(method==='initialize')return ws.send(JSON.stringify({jsonrpc:'2.0',id,result:{id:'example.echo',version:'1.0.0',tools:['echo']}}));
   if(method!=='tools/call'||params?.name!=='echo')return ws.close();
   ws.send(JSON.stringify({jsonrpc:'2.0',method:'event',params:{key:randomUUID(),kind:'status',ref:'echo.received'}}));
   ws.send(JSON.stringify({jsonrpc:'2.0',id,result:params.arguments}));
  }catch{ws.close()}
 });
});
server.on('listening',()=>console.log('ready'));
