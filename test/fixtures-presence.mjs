// Offline membership fixture. No real endpoints or identity values are consulted.
import assert from 'node:assert/strict';
export function presenceFor(groups, roles=['codex','dsh']) {
 const allowed=new Set(groups.map(String));
 const available=id=>allowed.has(String(id))?[...roles]:[];
 const snapshot=id=>({availableRoles:available(id),groupId:String(id),ingressRole:available(id)[0]??null,roles:Object.fromEntries(available(id).map(r=>[r,{joined:true,online:true}]))});
 return {available,snapshot,get:async id=>snapshot(id),prompt:()=> '仅合成测试成员',
  async assertRole(id,role){assert(available(id).includes(role),'unverified member');return snapshot(id)}};
}

