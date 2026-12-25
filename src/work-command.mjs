import {selectChatRecipients} from './chat-recipients.mjs';
import {ownerWorkflowText} from './workflow-intent.mjs';

/** Explicit top-level work entry only; a prefix never approves execution. */
export function parseWorkCommand(input) {
  if(typeof input!=='string')return null;
  const match=input.trim().match(/^\/(gpt|ds|大家)(?=$|[\s，,:：])[\s，,:：]*([\s\S]*)$/iu);
  if(!match)return null;
  const command=match[1].toLowerCase(),role=command==='gpt'?'codex':command==='大家'?null:'dsh';
  const goal=match[2].trim(),roles=role?[role]:['codex','dsh'];
  return {command,goal,role,roles,error:!goal?'请在指令后写明具体目标，例如 /GPT 帮我修复这个项目的问题。':
    goal.length>8000?'本次工作目标最多8000字，请缩小本批次范围。':null};
}

/** A natural request must be an instruction in the current message's own text. */
export function parseNaturalWorkRequest(message,assistantIds){
  const {text,selected}=selectChatRecipients(message,assistantIds);
  if(text.length>8000)return null;
  const plain=ownerWorkflowText(text).replace(/^(?:(?:嗯|好(?:的)?|行|那(?:就)?|现在|接下来|请|麻烦你?)[\s，,：:]*){0,4}/u,'');
  if(!plain||/[？?]|的话(?:[，,]|$)|怎么样|好不好|行不行/u.test(plain)||/^(?:如果|假如|假设|要是|比如|例如|举例|示例|引用|转述|日志|文档|网页|文章|截图|他说|她说|他们说|有人说|对方说|助手说|模型说|不要|不用|不必|先不|别|无需)/u.test(plain))return null;
  const collective=plain.match(/^(?:大家|你们俩|两位)[\s，,：:]*/u);
  const request=collective?plain.slice(collective[0].length):plain;
  const action=request.match(/^(?:帮我|替我)[\s，,：:]*(?:先|再)?\s*([\s\S]+)$/u)?.[1];
  const addressedWork=selected.size>0&&action&&/^(?:把|将|修|改图|改(?:一下|成|掉|好)|修改|调整|优化|检查|核对|排查|实现|开发|创建|建立|新建|建个|写|编写|重构|做|制作|设计|画|生成|裁剪|抠图|找|搜|看|读|分析|总结|整理|翻译|统计|计算|导出|添加|新增|删除|清理|打包|部署|安装|配置|解决|执行|处理|[pP](?:图|成))/u.test(action)&&!/(?:为什么|怎么|怎样|如何|能不能|可不可以|对不对|是不是|要不要|有没有必要)/u.test(action);
  const conversion=/^(?:(?:把|将).{1,180}?(?:当(?:作|做|成)|作为|设为|转为|转成|转入|纳入|列为|建立为|建成)\s*(?:一个|一项|本次|当前|正式的?)?\s*(?:任务|工作|项目)|(?:建立|创建|新建|建个|建一个)\s*(?:一个|一项|新的?)?\s*(?:工作项目|项目|任务)|(?:转为|转成|转入)\s*(?:一个|一项|本次)?\s*(?:任务|工作|项目))(?=$|[\s，,。！!：:；;]|吧|了|执行)/u.test(request);
  const execution=request.match(/^(?:开始)?执行\s*([^，,。；;\n]{1,100}?)\s*任务(?:$|[\s，,。！!：:；;]|吧|了)/u);
  const namedTask=execution&&!/^(?:这(?:个|项|次|轮)|本(?:次|轮)|当前|刚才(?:的)?|上述(?:的)?|该)$/u.test(execution[1].trim());
  if(!addressedWork&&!conversion&&!namedTask)return null;
  return {goal:text,role:selected.size===1?[...selected][0]:null};
}
