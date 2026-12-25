import { biliDependencies } from './bili-reader.mjs';
import { RELEASE } from './version.mjs';
export { RELEASE };
export function runtimeInfo(root,config={}) {
  return {version:RELEASE,programRoot:root,validation:'验证范围见对应版本的更新说明',dependencies:biliDependencies(config.media),
    capabilities:[
      ['图片','用户已验证可用；分别提交各自原生图片通道'],
      ['QQ视频','用户已验证可用；只读局部抽帧，不代表完整视频或声音'],
      ['B站内容','待做：转发读取与浏览视频学习；本轮不继续调试或验收'],
      ['引用与转发','转发正文用户已验证；引用和嵌套附件的细分用例保留人工验收状态'],
      ['搜索与溯源','共享检索；分别记录模型、来源与附件状态'],
      ['记忆与学习','各自提出候选；仅用户确认后分别保存'],
      ['讨论与工作','两位均可起草、执行、审阅；计划与操作分别审批'],
    ].map(([name,detail])=>({name,codex:detail,dsh:detail,status:['图片','QQ视频'].includes(name)?'用户已验证可用':name==='B站内容'?'待做':'代码已接入，待人工验证'}))};
}
