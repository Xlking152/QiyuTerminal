import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import {episodes,initEpisodes,splitReply} from '../src/memory-broker/episodes.mjs';

test('episode restart, per-channel ownership, version checks, deletion and expiry',t=>{
 const dir=fs.mkdtempSync(path.resolve('tools/.episodes-')),file=path.join(dir,'fixture.sqlite');
 let db=new DatabaseSync(file);
 t.after(()=>{db.close();fs.unlinkSync(file);fs.rmdirSync(dir)});
 initEpisodes(db);
 const scope={room:'same',profile:'first',channel:'private',identity:'binding'};
 const action={kind:'observation',topics:['设备','测试'],focus:'结果复盘',result:'测试通过'};
 const input='设备测试通过';
 const read=(opts={},msg=input)=>episodes(db,{...scope,...opts},msg);
 read().save([action],'turn','reply','收到');
 db.close();db=new DatabaseSync(file);initEpisodes(db);
 assert.equal(read().items.length,1);
 assert.match(read().hint,/我注意到本轮关于设备、测试.*「测试通过」/);
 for(const other of [{channel:'group'},{channel:'qq'},{profile:'second'},{room:'other'},{identity:'other'}]){
  assert.equal(read(other).items.length,0);
  assert.doesNotMatch(read(other).hint,/我注意到本轮/)
 }
 read().save([action],'turn','reply','收到');
 read().save([action],'another','reply','收到');
 const before=read();
 assert.equal(before.items.length,1);
 before.configure({enabled:true,remove:[before.items[0].id],episodeStamp:before.stamp,confirm:true});
 assert.equal(before.current(),false);
 assert.equal(read().items.length,0);
 for(const invalid of [{kind:'preferences'},{kind:'core'},{kind:'card-change'},{content:'私密内容'},{room:'elsewhere'},{topics:['游戏']},{result:'已删除'}]){
  read().save([{...action,...invalid}],'new','reply','收到')
 }
 for(const text of ['不要保存','密码','身份证','稳定偏好','我喜欢','人格核心','手机13812345678','号11010119900101123X','卡6222021234567890123','座机010-88886666']){
  read({},text+input).save([action],'new','reply','收到')
 }
 assert.equal(read().items.length,0);
 // Normal QQ/group IDs, dates and port numbers must not falsely trigger sensitive skip.
 for(const [idx,safeText] of ['群 888888888 设备测试通过','20261218 在端口 18080 设备测试通过','QQ 123456 反馈设备测试通过'].entries()){
  const cur=read({room:'safe-'+idx},safeText);
  assert.match(cur.hint,/aichatroom-soul/);
  cur.save([action],'safe-turn-'+idx,'reply-'+idx,'收到 20261218 端口 18080');
  assert.equal(read({room:'safe-'+idx},safeText).items.length,1);
 }
 assert.equal(splitReply('正文\n```aichatroom-soul\n{"actions":[').text,'正文');
 assert.equal(splitReply('正文\n```json\n{"actions":[{"kind":"experience"}]}\n```').text,'正文');
 read().save([action],'next','reply','收到');
 assert.equal(read().items.length,1);
 db.prepare('UPDATE chat_episodes SET expires=0').run();
 assert.equal(read().items.length,0);
 initEpisodes(db);
 assert.equal(db.prepare('SELECT count(*) n FROM chat_episodes').get().n,0)
});
