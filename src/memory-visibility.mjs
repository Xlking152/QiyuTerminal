/** One role-owned library; visibility is decided from trusted caller scope. */
export const desktopPrivate=value=>value?.audience==='desktop-private';
export function memoryScope(value,mainGroupId){
 if(value?.visibility==='source-private')return 'source-private';
 if(value?.generalApproval?.version===value.version)return 'general';
 if(value?.visibility==='owner')return 'owner';
 if(value?.origin==='codex-native-import'||desktopPrivate(value)||value?.audience==='qq-shared'||String(value?.groupId)===String(mainGroupId))return 'owner';
 return 'group';
}
export function memoryVisible(value,audience='qq',scope={}){
 if(scope.role&&value.role&&value.role!==scope.role)return false;
 if(audience==='owner-ui')return true;
 const codexHome=scope.role==='codex'&&(audience==='desktop'||String(scope.groupId)===String(scope.mainGroupId));
 const dshHome=scope.role==='dsh'&&(audience==='desktop'||audience==='home'||audience==='owner-ui'||String(scope.groupId)===String(scope.mainGroupId));
 const home=codexHome||dshHome;
 const desktopOrigin=['codex-desktop','codex-native-import','dsh-desktop'].includes(value?.origin);
 if(value?.visibility==='source-private')return audience==='desktop'?desktopOrigin:!desktopOrigin&&String(scope.groupId)===String(value.groupId);
 if(home){
  if(scope.role==='dsh'&&String(value.groupId)!==String(scope.mainGroupId))return value?.generalApproval?.version===value.version&&Boolean(value.generalApproval);
  return true;
 }
 if(value?.generalApproval?.version===value.version&&value?.generalApproval)return true;
 if(scope.role==='codex'&&value?.visibility==='owner')return false;
 if(desktopPrivate(value)||value?.origin==='codex-native-import')return false;
 if(scope.role==='codex'){
  if(memoryScope(value,scope.mainGroupId)==='general')return true;
  if(value.portable)return false; // Old automatic promotion is not owner approval.
  if(String(value.groupId)!==String(scope.groupId))return false;
  if((value.sourceRefs||[]).some(ref=>ref.desktopRole||ref.privateRole||ref.nativeRole||String(ref.groupId)!==String(scope.groupId)))return false;
 }
 if(scope.role==='dsh'){
  if(desktopPrivate(value)||value?.origin==='dsh-desktop')return false;
  if(value?.visibility==='owner'||value?.visibility==='source-private')return false;
  if(String(value.groupId)!==String(scope.groupId))return false;
  if((value.sourceRefs||[]).some(ref=>ref.desktopRole||ref.privateRole||ref.nativeRole||String(ref.groupId)!==String(scope.groupId)))return false;
 }
 return true;
}
