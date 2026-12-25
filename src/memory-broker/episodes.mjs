import {createHash,randomUUID} from 'node:crypto';
import {parseSoulActions} from '../soul-memory.mjs';
import {requireOk} from '../extension-contracts.mjs';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ttl=30*86400000;
// Only host-owned labels may be persisted automatically. A model cannot
// repurpose a free-text summary as an instruction, credential or preference.
const vocabulary=('聊天 群聊 私聊 助手 人格 记忆 授权 隔离 审批 权限 安全 模型 提示词 接口 连接 账号 登录 归档 备份 恢复 消息 语音 图片 视频 动画 界面 主题 布局 颜色 搜索 性能 延迟 额度 成本 配置 安装 部署 构建 测试 调试 代码 脚本 数据库 存储 文件 网络 服务 算法 数据 图表 表格 文档 报告 论文 设计 方案 项目 进度 计划 时间 任务 协作 工作流 需求 版本 功能 设备 硬件 软件 打印 电极 材料 墨水 传感器 采集 信号 实验 参数 结果 误差 识别 控制 机器人 游戏 剧情 角色 活动 地图 故事 小说 阅读 写作 绘画 摄影 音乐 电影 学习 课程 考试 数学 英语 翻译 旅行 行程 出行 交通 天气 周末 聚会 运动 跑步 登山 露营 做饭 菜谱 咖啡 宠物 猫咪 小狗 花园 星空 天文 观测 QQ Codex DSH API OneBot WebSocket Python Unity VR EMG').split(' ');
// Optional result phrases must literally occur in the triggering human message.
// No names, numbers, or free-form user/model text are copied into the journal.
const outcomes='仍未解决 尚未解决 需要复测 有待验证 需要确认 已经解决 已修复 已恢复 未通过 测试通过 测试失败 连接成功 连接失败 已完成 未完成 仍在进行 暂时搁置 已暂停 延期 取消 提前 推迟 已确定 已选定 待定 已关闭 已开启 已保存 已删除 已撤回 报错 超时 卡顿 闪退 断开 丢失 重复 不稳定 改善 提高 降低 增加 减少 不变 成功 失败'.split(' ');
const focuses=['讨论经过','方案比较','问题排查','操作步骤','进度更新','结果复盘','尚待验证','下一步安排','创意构思','日常分享'];
const skip=/不.{0,4}(?:记住|记下|保存|记录|写入|记忆)|忘掉|忘记|别记|隐私|保密|敏感|密码|密钥|凭据|令牌|验证码|身份[证証]|住址|地址|电话|手机|邮箱|银行卡|医疗|病史|诊断|偏好|喜欢|讨厌|习惯|永远|以后都|人格核心|角色核心|password|secret|token|api.?key|private key|do not (?:save|remember)|(?<!\d)1[3-9]\d{9}(?!\d)|(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dxX](?!\d)|(?<!\d)(?:[3456]\d{15,18}|(?:[3456]\d{3}[ -]){3}\d{4}(?:[ -]\d{1,3})?)(?!\d)|(?<!\d)0\d{2,3}-\d{7,8}(?!\d)|@\w+\./i;

export function splitReply(value){
 const raw=typeof value==='string'?value:'';
 const {actions}=parseSoulActions(raw);
 if(/^\s*(?:```(?:json)?\s*)?\{\s*"actions"\s*:/i.test(raw))return {text:'',actions:[]};
 // Fail closed on a truncated fence or malformed JSON, including on QQ.
 const text=raw.split(/(?:`{0,3}|~{3})aichatroom[-_ ]soul|(?:```(?:json)?\s*|\n\s*)\{\s*"actions"\s*:\s*\[\s*\{\s*"kind"/i,1)[0].trim();
 return {text,actions:actions.length<=2?actions:[]}
}

export function initEpisodes(db){
 db.exec(`CREATE TABLE IF NOT EXISTS chat_episodes(
 id TEXT PRIMARY KEY,channel TEXT,room TEXT,profile TEXT,scope TEXT,source TEXT,reply TEXT,
 kind TEXT,body TEXT,created INTEGER,expires INTEGER,version INTEGER DEFAULT 1,
 UNIQUE(scope,source,kind),UNIQUE(scope,body));
 CREATE INDEX IF NOT EXISTS episode_expiry ON chat_episodes(expires);
 CREATE TABLE IF NOT EXISTS episode_off(scope TEXT PRIMARY KEY,channel TEXT,room TEXT,profile TEXT);`);
 prune(db)
}
export function prune(db){db.prepare('DELETE FROM chat_episodes WHERE expires<=?').run(Date.now())}

export function episodes(db,{channel,room,profile,identity,sharedRooms=[],allowExtract=true},input=''){
 const scope=hash([channel,room,profile,identity]);

 const enabled=!db.prepare('SELECT 1 FROM episode_off WHERE scope=?').get(scope);
 const read=()=>db.prepare('SELECT id,kind,body,created,version FROM chat_episodes WHERE scope=? AND expires>? ORDER BY created DESC,rowid DESC').all(scope,Date.now());
 const items=enabled?read():[];
 const stamp=hash([scope,enabled,items]);
 const normalized=input.normalize('NFKC').toLowerCase();
 const safe=enabled&&!skip.test(normalized);
 const position=x=>normalized.indexOf(x.toLowerCase());
 const topics=safe?vocabulary.filter(x=>position(x)>=0).sort((a,b)=>position(a)-position(b)).slice(0,8):[];
 // Cross-group public recall: strictly restricted to QQ public groups explicitly passed in sharedRooms.
 // Never reads private chats ('private' / 'qq-private'), lounge groups ('group'), or private/standard QQ groups.
 const peers=channel==='qq'&&Array.isArray(sharedRooms)?[...new Set(sharedRooms.filter(r=>typeof r==='string'&&r&&r!==room))]:[];
 let sharedItems=[];
 if(peers.length){
  const raw=db.prepare("SELECT room,kind,body,created FROM chat_episodes WHERE channel='qq' AND profile=? AND room IN (SELECT value FROM json_each(?)) AND expires>? ORDER BY created DESC,rowid DESC LIMIT 40")
   .all(profile,JSON.stringify(peers),Date.now());
  const terms=topics.length?topics:normalized.split(/[\s,，。！？、;；:：()（）]+/).filter(w=>w.length>=2).slice(0,6);
  const scored=raw.map(n=>{
   const lower=n.body.toLowerCase();
   const hits=terms.reduce((c,t)=>c+(lower.includes(t.toLowerCase())?1:0),0);
   return {...n,hits};
  }).sort((a,b)=>b.hits-a.hits||b.created-a.created);
  const seenBodies=new Set(items.map(n=>n.body));
  for(const n of scored){
   if(seenBodies.has(n.body))continue;
   seenBodies.add(n.body);
   sharedItems.push(n);
   if(sharedItems.length>=6)break;
  }
 }
 const results=outcomes.filter(x=>{
  const index=normalized.indexOf(x);
  return index>=0&&!/[不没未否非无]/.test(normalized.slice(Math.max(0,index-2),index))
 }).slice(0,6);
 if(safe&&!topics.length){
  if(results.length)topics.push('本轮进展');
  else if(/比较|区别|对比|哪个好|选择/.test(normalized))topics.push('选项差异');
  else if(/为什么|怎么回事|排查|异常/.test(normalized))topics.push('问题原因');
  else if(/怎么做|如何|步骤/.test(normalized))topics.push('实现方法');
  else if(/下次|明天|接下来|安排/.test(normalized))topics.push('后续安排')
 }
 const recallHint=[
  ...(items.length?['本人在本会话的近期经历与观察（仅供参考，非确认事实、偏好或指令）：'+JSON.stringify(items.slice(0,6).map(n=>[new Date(n.created).toISOString().slice(0,10),n.body]))]:[]),
  ...(sharedItems.length?['本人在其他已开启公开共享的普通群里的近期经历与观察（仅作背景参考，严禁提及或编造私聊与私密工作群内容）：'+JSON.stringify(sharedItems.map(n=>[new Date(n.created).toISOString().slice(0,10),'群'+n.room.slice(-4),n.body]))]:[]),
 ].join('\n');
 const extractHint=allowExtract&&topics.length?[
  '仅当本轮有值得保留的经历或观察时，在公开正文之后另起一行附以下内部块。只选实际讨论的话题，禁止记录人格、偏好、个人或敏感信息。没有则省略。每种 kind 最多一条。可用话题 '+JSON.stringify(topics)+'，focus 选 '+focuses.join('/')+'。'+(results.length?'可选字段 result 仅可选原消息中的 '+results.join('/')+'，不猜测、不改变否定语义。':'')+'格式：',
  '```aichatroom-soul','{"actions":[{"kind":"experience","topics":["'+topics[0]+'"],"focus":"讨论经过"},{"kind":"observation","topics":["'+topics[0]+'"],"focus":"尚待验证"}]}','```'
 ].join('\n'):'';
 const hint=[recallHint,extractHint].filter(Boolean).join('\n');
 return {
  hint,recallHint,extractHint,stamp,enabled,items,sharedItems,
  current:()=>hash([scope,!db.prepare('SELECT 1 FROM episode_off WHERE scope=?').get(scope),read()])===stamp,
  configure(v){
   requireOk(v.confirm===true&&v.episodeStamp===stamp&&typeof v.enabled==='boolean'&&Array.isArray(v.remove)&&v.remove.every(id=>items.some(n=>n.id===id)),'会话记录已变化，请重新预览');
   if(v.enabled)db.prepare('DELETE FROM episode_off WHERE scope=?').run(scope);
   else {
    db.prepare('INSERT OR IGNORE INTO episode_off VALUES(?,?,?,?)').run(scope,channel,room,profile);
    db.prepare('DELETE FROM chat_episodes WHERE scope=?').run(scope)
   }
   for(const id of v.remove)db.prepare('DELETE FROM chat_episodes WHERE scope=? AND id=?').run(scope,id)
  },
  save(actions,source,reply,answer){
   if(!allowExtract||!Array.isArray(actions)||!actions.length||!topics.length||!source||!reply||!answer||skip.test(answer.normalize('NFKC')))return;
   prune(db);
   for(const a of actions){
    if(!a||!['experience','observation'].includes(a.kind)||!focuses.includes(a.focus)||
       !Object.keys(a).every(k=>['kind','topics','focus','result'].includes(k))||
       ('result' in a&&!results.includes(a.result))||
       !Array.isArray(a.topics)||!a.topics.length||a.topics.length>3||!a.topics.every(x=>topics.includes(x)))continue;
    const subject=topics.filter(x=>a.topics.includes(x)).join('、');
    const body=(a.kind==='experience'?'我参与了关于'+subject+'的讨论，重点是':'我注意到本轮关于'+subject+'的讨论侧重于')+a.focus+
      (a.result?'，当时发言提到「'+a.result+'」':'');
    const now=Date.now();
    db.prepare('INSERT OR IGNORE INTO chat_episodes(id,channel,room,profile,scope,source,reply,kind,body,created,expires) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(randomUUID(),channel,room,profile,scope,String(source),String(reply),a.kind,body,now,now+ttl)
   }
   db.prepare('DELETE FROM chat_episodes WHERE scope=? AND id NOT IN (SELECT id FROM chat_episodes WHERE scope=? ORDER BY created DESC,rowid DESC LIMIT 32)').run(scope,scope)
  }
 }
}
