import test from 'node:test';
import assert from 'node:assert/strict';
import {messageTime,dateLabel,roomTime,sameChatTurn,responseBlocks,responseBody} from '../src/desktop/ui/lounge-message.mjs';

test('room list timestamps distinguish today, yesterday and a previous year in local time',()=>{
 const now=new Date(2026,0,1,12,30);
 assert.equal(roomTime(new Date(2026,0,1,9,5),now),'09:05');
 assert.equal(roomTime(new Date(2025,11,31,23,58),now),'昨天');
 assert.equal(roomTime(new Date(2025,11,30),now),'2025/12/30');
 assert.equal(dateLabel('2026/03/02',new Date(2026,2,6)),'03/02');
 assert.equal(messageTime(0).label,'时间未记录');
 assert.equal(roomTime('invalid',now),'');
});
test('speaker grouping keeps identities, calendar breaks and interruptions distinct',()=>{
 const previous={author:'a',created:+new Date(2026,10,4,23,57)};
 const next=(minutes,author='a')=>({author,created:previous.created+minutes*60000});
 assert.ok(sameChatTurn(previous,next(2)));
 assert.ok(!sameChatTurn(previous,next(2,'b')));
 assert.ok(!sameChatTurn(previous,next(3)));
 assert.ok(!sameChatTurn(previous,next(-1)));
 assert.ok(!sameChatTurn(undefined,previous));
 assert.ok(!sameChatTurn(next(-10),previous));
 assert.ok(!sameChatTurn({author:'a',created:0},{author:'a',created:0}));
});
test('code fences preserve code and keep unmatched or inline backticks as text',()=>{
 const source='标题\r\n```c++\r\n  a();\r\n  b();\r\n```\r\n解释\n```\n第二段\n```';
 assert.deepEqual(responseBlocks(source),[
  {text:'标题'},{code:'  a();\r\n  b();',language:'c++'},{text:'解释'},{code:'第二段',language:''}
 ]);
 for(const text of ['普通消息','开头\n```js\n未闭合','正文 ``` 与符号','```js\n'.repeat(512)]){
  assert.deepEqual(responseBlocks(text),[{text}]);
 }
 assert.deepEqual(responseBlocks(''),[]);
});
test('reply formatting only constructs text, emphasis and inert code nodes',()=>{
 const tags=[],copied=[];
 const el=(tag,...contents)=>{
  tags.push(tag);
  return {tag,contents,append(...nodes){contents.push(...nodes)}};
 };
 const box=(name,...nodes)=>Object.assign(el('div',...nodes),{className:name});
 const source='## 主题\n**标题** 和 `x`\n<img src="untrusted">\n```html\n<script>demo()</script>\n```';
 const view=responseBody(source,{box,el,copyButton:(value,label)=>{copied.push([value,label]);return el('button')}});
 assert.deepEqual(copied,[['<script>demo()</script>','复制代码']]);
 assert.ok(tags.includes('strong')&&tags.includes('code')&&tags.includes('pre'));
 assert.ok(tags.every(tag=>['div','strong','button','code','pre','span'].includes(tag)));
 assert.ok(JSON.stringify(view).includes('<img src='));
});
