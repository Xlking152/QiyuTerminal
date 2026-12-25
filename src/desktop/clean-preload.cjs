const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('qiyu',{
 onLounge:callback=>{
  const listener=(_,progress)=>callback(progress);
  ipcRenderer.on('qiyu:lounge',listener);
  return ()=>ipcRenderer.removeListener('qiyu:lounge',listener);
 },
 onWork:callback=>{
  const listener=(_,event)=>callback(event);
  ipcRenderer.on('qiyu:work',listener);
  return ()=>ipcRenderer.removeListener('qiyu:work',listener);
 },
 onHandoff:callback=>{
  const listener=(_,event)=>callback(event);
  ipcRenderer.on('qiyu:handoff',listener);
  return ()=>ipcRenderer.removeListener('qiyu:handoff',listener);
 },
 getState:()=>ipcRenderer.invoke('qq-terminal:invoke','getState'),
 manageData:v=>ipcRenderer.invoke('qq-terminal:invoke','manageData',v)
});
