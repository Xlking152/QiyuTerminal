import {assistantName} from './desktop/ui/assistant-names.mjs';

export const CHAT_ROLES=['codex','dsh'];
const roleNames=new Map(CHAT_ROLES.map(role=>[assistantName(role).toLowerCase(),role]));
for(const [name,role] of Object.entries({codex:'codex',gpt:'codex',dsh:'dsh',deepseek:'dsh',ds:'dsh'}))if(!roleNames.has(name))roleNames.set(name,role);
const leadingName=new RegExp(`^@?(${[...roleNames.keys()].sort((a,b)=>b.length-a.length).map(name=>name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|')})(?![a-z0-9_])`,'iu');

// Only a direct address in the message's own text. Quoted/forwarded material
// is normalized separately and never chooses recipients.
export function leadingRoleNames(text,selected) {
  let rest=String(text||'').trim();
  for(;;) {
    const match=rest.match(leadingName);
    if(!match)break;
    selected.add(roleNames.get(match[1].toLowerCase()));
    rest=rest.slice(match[0].length).replace(/^[\s,，:：、;；/&+和与及]+/,'').trim();
  }
  if(/^(?:(?:我(?:想|想要)?(?:问问|问一下|问|请问)|想问(?:一下)?|问问|问一下|请问|请|喂|嗨|哈喽|hello|嗯|好|好的|那么|那|现在|所以|我们)[\s，,:：]*){0,3}(?:大家(?!庭)|你们(?:俩|两个|两位)?|你俩|两位(?!数)|二位(?!数)|各位(?!数))(?![a-zA-Z0-9_])/iu.test(rest)) {
    CHAT_ROLES.forEach(role=>selected.add(role));
  }
  return rest;
}
export function selectChatRecipients(message={},assistantIds={}) {
  const selected=new Set();
  for(const mention of message.mentions || []) {
    if(String(mention)==='all'){CHAT_ROLES.forEach(role=>selected.add(role));continue;}
    for(const role of CHAT_ROLES)if(assistantIds[role]!=null&&String(mention)===String(assistantIds[role]))selected.add(role);
  }
  return {selected,text:leadingRoleNames(message.text,selected)};
}
