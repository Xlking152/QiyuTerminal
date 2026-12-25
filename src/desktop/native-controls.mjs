const cancelled = () => { throw new Error('旧“客户端双会话”方案已由主人取消；QQ 终端使用独立存储的持久聊天会话，不绑定两位本体客户端的聊天列表。DSH持久接入另见交接文档。'); };
export async function bindNativePair() { cancelled(); }
export async function setDshNative() { cancelled(); }
export function disableDshNative() { cancelled(); }
export async function rotateDshPair() { cancelled(); }
export function verifyDshPair() { cancelled(); }
