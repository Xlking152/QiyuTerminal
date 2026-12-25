const shared=Object.freeze(['codex','dsh']);
const solo=Object.freeze(['codex']);
export function activeRoles(mode='dual'){
 if(mode==='codex')return solo;
 if(mode==='dual'||mode==='')return shared;
 throw new Error('未识别的助手模式，请检查运行配置。');
}
