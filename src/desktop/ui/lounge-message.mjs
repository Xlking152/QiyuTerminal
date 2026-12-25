// Renderer-only formatting. The raw message continues to be used for search,
// copying and creating tasks. No HTML, links, media or commands are evaluated.
const pad=n=>String(n).padStart(2,'0');
export function messageTime(value){
 const date=new Date(value);
 if(!value||!Number.isFinite(+date))return {time:'',date:'',label:'时间未记录'};
 const time=pad(date.getHours())+':'+pad(date.getMinutes());
 const dateKey=[date.getFullYear(),pad(date.getMonth()+1),pad(date.getDate())].join('/');
 return {time,date:dateKey,label:dateKey+' '+time};
}
export function dateLabel(date,now=new Date()){
 if(!date)return '';
 if(date===messageTime(now).date)return '今天';
 const yesterday=new Date(now);
 yesterday.setDate(now.getDate()-1);
 if(date===messageTime(yesterday).date)return '昨天';
 return date.startsWith(now.getFullYear()+'/')?date.slice(5):date;
}
export function roomTime(value,now){
 const {time,date}=messageTime(value);
 const day=dateLabel(date,now);
 return day==='今天'?time:day;
}
export function sameChatTurn(previous,current){
 if(!previous||!current.author||previous.author!==current.author)return false;
 const gap=current.created-previous.created;
 const {date}=messageTime(current.created);
 return !!date&&gap>=0&&gap<4*60000&&date===messageTime(previous.created).date;
}

// Restrict markdown to a few local typographic conveniences. Unclosed fences
// stay literal, including while a response is still being streamed.
export function responseBlocks(text){
 const blocks=[];
 let start=0,open=null;
 // Scan each fence once, including messages with many incomplete code blocks.
 for(const fence of text.matchAll(/^```([\w.+#-]*)[ \t]*\r?$/gm)){
  const after=fence.index+fence[0].length;
  const next=after+(text[after]==='\n'?1:0);
  if(!open){open={index:fence.index,language:fence[1],next};continue}
  if(fence[1])continue;
  const before=text.slice(start,open.index).replace(/\r?\n$/,'');
  if(before)blocks.push({text:before});
  const code=text.slice(open.next,fence.index).replace(/\r?\n$/,'');
  blocks.push({language:open.language,code});
  start=next;
  open=null;
 }
 if(start<text.length)blocks.push({text:text.slice(start)});
 return blocks;
}
function inlineText(parent,text,el){
 let start=0;
 for(const match of text.matchAll(/`([^`\n]+)`|\*\*([^*\n]+)\*\*/g)){
  parent.append(text.slice(start,match.index),match[1]?el('code',match[1]):el('strong',match[2]));
  start=match.index+match[0].length;
 }
 parent.append(text.slice(start));
}
export function responseBody(text,{el,box,copyButton}){
 const body=box('responseBody');
 for(const block of responseBlocks(text)){
  if(block.code!==undefined){
   const code=el('code',block.code);
   body.append(box('responseCode',box('codeBar',el('span',block.language||'代码'),copyButton(block.code,'复制代码')),el('pre',code)));
   continue;
  }
  const paragraph=box('responseText');
  if(!/[`#]|\*\*/.test(block.text)){
   paragraph.textContent=block.text;
   body.append(paragraph);
   continue;
  }
  const lines=block.text.split(/\r?\n/);
  for(const [i,line] of lines.entries()){
   if(i)paragraph.append('\n');
   const heading=line.match(/^#{1,4}\s+(.+)$/);
   if(heading){
    const strong=el('strong');
    strong.className='responseHeading';
    inlineText(strong,heading[1],el);
    paragraph.append(strong);
   }else inlineText(paragraph,line,el);
  }
  body.append(paragraph);
 }
 return body;
}

// A single scroll container serves both layouts. Saved positions use the first
// visible message so wrapping changes and older pages don't jump to the bottom.
export function createLoungeTimeline({history,byMessage,bubble,loadOlder,el,box,btn,tool,field,empty}){
 const find=field('搜索已加载的消息和文件');
 find.setAttribute('aria-label',find.placeholder);
 const count=el('small');
 count.setAttribute('aria-live','polite');
 const flow=box('chatFlow'),live=box('chatLive');
 const older=btn('加载更早的消息',async()=>{
  const page=await loadOlder(history[0].seq);
  const anchor=position(true);
  history.unshift(...page);
  older.hidden=page.length<80;
  draw();
  restore(anchor);
 },'quiet chatOlder');
 older.hidden=history.length<80;
 const messages=box('messages',older,flow,live);
 messages.tabIndex=0;
 messages.setAttribute('aria-label','会话消息');
 const latest=tool('arrow-down','回到底部',()=>{follow=true;sync()},'toLatest');
 latest.hidden=true;
 const stage=box('messageStage',messages,latest);
 const close=tool('x','关闭搜索',()=>toggleSearch(false));
 const findBar=box('messageFind',find,count,close);
 findBar.hidden=true;
 const searchBtn=tool('search','搜索本会话消息',()=>toggleSearch(findBar.hidden),'headAction');
 searchBtn.setAttribute('aria-keyshortcuts','Control+f');
 searchBtn.title='搜索本会话消息 · Ctrl + F';
 searchBtn.setAttribute('aria-expanded','false');
 let follow=true,prior=null,unseen=false,lastBottom=0;

 function sync(){
  if(!messages.isConnected)return;
  if(follow){
   messages.scrollTop=messages.scrollHeight;
   lastBottom=messages.scrollTop;
   unseen=false;
  }
  updateJump();
 }
 function updateJump(){
  latest.hidden=follow||messages.scrollHeight<=messages.clientHeight;
  if(latest.classList.contains('hasNew')!==unseen){
   latest.classList.toggle('hasNew',unseen);
   latest.title=unseen?'有新消息，回到底部':'回到底部';
   latest.setAttribute('aria-label',latest.title);
  }
 }
 messages.addEventListener('scroll',()=>{
  if(!messages.isConnected)return;
  // A queued scroll event may run after the composer grows but before the
  // resize observer fires. The viewport moved, the reader did not.
  if(follow&&messages.scrollTop===lastBottom)return;
  follow=messages.scrollHeight-messages.scrollTop-messages.clientHeight<32;
  if(follow){lastBottom=messages.scrollTop;unseen=false}
  updateJump();
 });
 const resize=new ResizeObserver(()=>sync());
 for(const element of [messages,flow,live])resize.observe(element);
 function position(force=false){
  if(!force&&follow)return null;
  const top=messages.getBoundingClientRect().top;
  const node=[...flow.querySelectorAll('[data-seq]')].find(n=>n.getBoundingClientRect().bottom>top);
  return {seq:node?.dataset.seq,offset:node?node.getBoundingClientRect().top-top:0,y:messages.scrollTop};
 }
 function restore(anchor){
  follow=!anchor;
  if(anchor){
   const node=[...flow.querySelectorAll('[data-seq]')].find(n=>n.dataset.seq===anchor.seq);
   messages.scrollTop=node?messages.scrollTop+node.getBoundingClientRect().top-messages.getBoundingClientRect().top-anchor.offset:anchor.y;
   follow=messages.scrollHeight-messages.scrollTop-messages.clientHeight<32;
  }
  sync();
 }
 function toggleSearch(open){
  searchBtn.setAttribute('aria-expanded',String(open));
  if(open){
   if(findBar.hidden)prior=position();
   findBar.hidden=false;
   find.focus();find.select();
  }else{
   findBar.hidden=true;
   if(find.value){find.value='';draw()}
   restore(prior);
   searchBtn.focus({preventScroll:true});
  }
 }
 find.onkeydown=e=>{if(e.key==='Escape'){e.preventDefault();toggleSearch(false)}};
 find.oninput=()=>{
  draw();
  if(find.value){messages.scrollTop=0;follow=messages.scrollHeight<=messages.clientHeight;sync()}
  else restore(prior);
 };
 function appendRow(r,previous){
  const {date}=messageTime(r.created);
  if(date&&date!==messageTime(previous?.created).date)flow.append(box('chatDay',el('span',dateLabel(date))));
  const node=bubble(r,find.value?null:previous);
  node.dataset.seq=r.seq;
  flow.append(node);
 }
 function draw(){
  const q=find.value.toLowerCase();
  const rows=q?history.filter(r=>r.body?.toLowerCase().includes(q)||byMessage.get(r.seq)?.some(f=>f.name.toLowerCase().includes(q))):history;
  count.textContent=q?rows.length+' 条':'';
  live.hidden=!!q;
  flow.replaceChildren();
  rows.forEach((r,i)=>appendRow(r,rows[i-1]));
  if(!rows.length)flow.append(q?empty('无匹配消息','换个关键词，或加载更早的消息。'):empty('从一句问候开始','消息只会发给选中的助手。'));
 }
 function push(r){
  if(!r||history.some(item=>item.seq===r.seq))return false;
  const previous=history.at(-1);
  history.push(r);
  if(find.value||!previous)draw();
  else appendRow(r,previous);
  if(!find.value){
   if(r.author==='user')follow=true;
   unseen=!follow;
   sync();
  }
  return true;
 }
 function stream(node){
  if(node.parentNode!==live)live.append(node);
  if(!find.value){
   if(node.classList.contains('mine'))follow=true;
   unseen=!follow;
   sync();
  }
 }
 draw();
 return {stage,findBar,searchBtn,search:()=>toggleSearch(true),draw,push,stream,position,restore,dispose:()=>resize.disconnect()};
}
