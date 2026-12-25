export const DEFAULT_MEMORY_POLICY={audience:'home-only',revision:0};
export function mayRecallEpisodes({data,targetGroupId,requesterId}){
 if(String(targetGroupId)===data.mainGroupId)return true;
 const policy=data.getSetting('cross-group-memory-policy',DEFAULT_MEMORY_POLICY);
 return policy.audience==='members'||policy.audience==='owner-anywhere'&&String(requesterId)===data.ownerId;
}
export function generalLearning(content,sources=[]){
 if(typeof content!=='string'||/(?:主人|群友|群主|群号|QQ号|私聊|身份证|手机号|联系方式|住址|家庭住址|昨天我们|今天我们|我和他|我和她)|\b\d{5,}\b|@[\w\u4e00-\u9fff]+|[\w.+-]+@[\w.-]+\.[a-z]{2,}/iu.test(content))return false;
 const names=sources.flatMap(row=>[row.senderName,row.sender?.card,row.sender?.nickname]).filter(name=>typeof name==='string'&&name.length>=2);
 return !names.some(name=>content.includes(name));
}
