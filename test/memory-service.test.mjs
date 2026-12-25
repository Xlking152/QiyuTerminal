import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MemoryService, parseMemoryProposals, stripMemoryProposals, memoryProposalPrompt } from '../src/memory-service.mjs';

test('memory control parsing binds the actual role and hides malformed or streaming blocks', () => {
  const payload = {title:'学习结论',content:'可公开观点',scope:'project',sources:['QQ:msg-1'],ownerRelated:false};
  const block = '公开回答\n```aichatroom-memory\n'+JSON.stringify(payload)+'\n```';
  const parsed = parseMemoryProposals(block,{role:'dsh',groupId:'30001',projectId:'p1'});
  assert.equal(parsed.text,'公开回答');
  assert.equal(parsed.proposals[0].role,'dsh');
  assert.equal(parsed.proposals[0].groupId,'30001');
  assert.deepEqual(parsed.errors,[]);
  assert.equal(parseMemoryProposals(block+block,{role:'dsh'}).proposals.length,0);
  assert.equal(parseMemoryProposals('```aichatroom-memory\n'+JSON.stringify({...payload,role:'codex'})+'\n```',{role:'dsh'}).proposals.length,0);
  assert.equal(parseMemoryProposals('```aichatroom-memory\n'+JSON.stringify({...payload,path:'../../.env'})+'\n```',{role:'dsh'}).proposals.length,0);
  for (const tail of ['```aichatroom-memory\n{"content":"private-candidate-body"','```aichatroom-mem','```aichatroom-']) assert.equal(stripMemoryProposals('公开回答\n'+tail),'公开回答');
  assert.ok(memoryProposalPrompt({role:'codex',groupId:'30001'}).includes('正式笔记、终端所有者资料、稳定偏好、角色核心及正式纳入理解仍须终端所有者确认'));
});

test('role stores, owner confirmations, scope isolation and expiration remain independent', async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'aichatroom-memory-'));
  let now=1700000000000;
  const config={root,ownerId:'10001',mainGroupId:'30001',now:()=>now};
  let service=new MemoryService(config);
  t.after(()=>{service.close();assert.equal(path.dirname(root),os.tmpdir());fs.rmSync(root,{recursive:true,force:true});});
  const create=(role,content,options={})=>service.propose({role,groupId:'30001',projectId:'project1',scope:'project',title:content.slice(0,60),content,sources:['QQ:source1'],...options});
  const approve=note=>service.confirm({id:note.id,version:note.version,actorId:'10001'});

  await t.test('candidates never load before exact-version owner confirmation',()=>{
    const note=create('codex','CODEX_PRIVATE_ALPHA');
    assert.equal(service.buildContext({role:'codex',groupId:'30001',projectId:'project1'}).includes(note.content),false);
    assert.throws(()=>service.confirm({id:note.id,version:note.version,actorId:'99999'}),/只有你的账号/);
    assert.throws(()=>service.confirm({id:note.id,version:note.version+1,actorId:'10001'}),/版本/);
    const confirmed=approve(note);
    assert.equal(confirmed.status,'confirmed');
    assert.equal(service.confirm({id:note.id,version:note.version,actorId:'10001'}).alreadyConfirmed,true);
    assert.equal(service.snapshot().notes.filter(item=>item.id===note.id).length,1);
    assert.ok(fs.existsSync(path.join(root,'记忆资料','Codex','理解与观点',note.id+'.md')));
    assert.ok(service.read({role:'codex',id:note.id,groupId:'30001',projectId:'project1'}).content.includes('ALPHA'));
    assert.throws(()=>service.read({role:'dsh',id:note.id,groupId:'30001',projectId:'project1'}),/当前范围/);
  });
  await t.test('every access phase loads only its own role, group and project',()=>{
    approve(create('dsh','DSH_PRIVATE_BETA'));
    approve(create('codex','OTHER_PROJECT_SECRET',{projectId:'project2'}));
    for(const mode of ['casual','work'])for(const access of ['read-only','execute'])for(const phase of ['discuss','plan','execute','review']){
      const c=service.buildContext({role:'codex',groupId:'30001',projectId:'project1',topicId:'t1',mode,access,phase});
      const d=service.buildContext({role:'dsh',groupId:'30001',projectId:'project1',topicId:'t1',mode,access,phase});
      assert.ok(c.includes('CODEX_PRIVATE_ALPHA'));assert.equal(c.includes('DSH_PRIVATE_BETA'),false);assert.equal(c.includes('OTHER_PROJECT_SECRET'),false);
      assert.ok(d.includes('DSH_PRIVATE_BETA'));assert.equal(d.includes('CODEX_PRIVATE_ALPHA'),false);
    }
    const external=service.buildContext({role:'codex',groupId:'30002',projectId:'project1'});
    assert.equal(external.includes('CODEX_PRIVATE_ALPHA'),false);
    assert.equal(external.includes('OTHER_PROJECT_SECRET'),false);
  });
  await t.test('global notes require explicit public confirmation and cannot contain owner understanding',()=>{
    const note=create('codex','PUBLIC_GENERAL_KNOWLEDGE',{groupId:'30002',scope:'global'});
    assert.throws(()=>approve(note),/明确允许/);
    service.confirm({id:note.id,version:note.version,actorId:'10001',allowCrossGroup:true});
    assert.ok(service.buildContext({role:'codex',groupId:'30003'}).includes('PUBLIC_GENERAL_KNOWLEDGE'));
    assert.equal(service.buildContext({role:'dsh',groupId:'30003'}).includes('PUBLIC_GENERAL_KNOWLEDGE'),false);
    assert.throws(()=>create('codex','owner private',{scope:'global',ownerRelated:true}),/私人理解/);
    assert.throws(()=>create('codex','owner private',{groupId:'30002',ownerRelated:true}),/外群不能/);
  });
  await t.test('opposing opinions and attributed peer summaries never overwrite the other role',()=>{
    const c=approve(create('codex','我倾向方案A；参考[DSH分享:public-2]，但目前不同意。'));
    const d=approve(create('dsh','我倾向方案B；保留不确定性。'));
    assert.equal(service.read({role:'codex',id:c.id,groupId:'30001',projectId:'project1'}).content,c.content);
    assert.equal(service.read({role:'dsh',id:d.id,groupId:'30001',projectId:'project1'}).content,d.content);
  });
  await t.test('revision invalidates old confirmation and rejected candidate bodies are removed',()=>{
    const note=create('dsh','first-draft');
    const changed=service.revise({id:note.id,version:1,actorId:'10001',content:'second-draft'});
    assert.equal(changed.version,2);
    assert.throws(()=>approve(note),/版本/);
    approve(changed);
    const reject=create('dsh','candidate-to-reject');
    service.reject({id:reject.id,actorId:'10001'});
    assert.equal(service.databases.dsh.prepare('SELECT content FROM notes WHERE id=?').get(reject.id).content,'');
  });
  await t.test('new rules hide old memory without deleting or exporting its body again',()=>{
    const note=approve(create('codex','later-policy-blocked-phrase'));
    const phrases=service.policy.snapshot().refusalPhrases;
    service.policy.save({refusalPhrases:[...phrases,'later-policy-blocked-phrase']},{actorId:'10001'});
    assert.equal(service.buildContext({role:'codex',groupId:'30001',projectId:'project1'}).includes(note.content),false);
    assert.throws(()=>service.read({role:'codex',id:note.id,groupId:'30001',projectId:'project1'}),/规则拒绝/);
    assert.ok(service.snapshot().notes.find(item=>item.id===note.id).blocked);
    assert.equal(service.databases.codex.prepare('SELECT status FROM notes WHERE id=?').get(note.id).status,'confirmed');
    assert.throws(()=>create('codex','password=never-store-this'),/凭据/);
  });
  await t.test('native context deadline follows only the current role and eligible group notes',()=>{
    const note=approve(create('codex','TEMP_CONTEXT_DEADLINE',{groupId:'30002',scope:'group',projectId:''}));
    assert.equal(service.contextExpiresAt({role:'codex',groupId:'30002'}),now+30*86400_000);
    assert.equal(service.contextExpiresAt({role:'codex',groupId:'30003'}),null);
    assert.equal(service.contextExpiresAt({role:'dsh',groupId:'30002'}),null);
    assert.equal(service.contextExpiresAt({role:'codex',groupId:'30002',selectedIds:[note.id]}),Date.parse(note.expiresAt));
    assert.throws(()=>service.contextExpiresAt({role:'dsh',groupId:'30002',selectedIds:[note.id]}),/当前角色或群范围/);
  });
  await t.test('promoting a temporary summary creates a separate exact-version candidate with original author',()=>{
    const source=create('dsh','SUMMARY_FOR_LONG_TERM',{groupId:'30002',scope:'group',projectId:''});
    assert.throws(()=>service.promote({id:source.id,version:1,actorId:'99999',scope:'main'}),/只有你的账号/);
    assert.throws(()=>service.promote({id:source.id,version:2,actorId:'10001',scope:'main'}),/版本/);
    const candidate=service.promote({id:source.id,version:1,actorId:'10001',scope:'main'});
    assert.equal(candidate.role,'dsh');assert.equal(candidate.groupId,'30001');assert.equal(candidate.scope,'main');assert.equal(candidate.status,'pending');assert.equal(candidate.expiresAt,null);
    assert.ok(candidate.sources[0].includes(`[DSH:${source.id}@1]`));
    assert.equal(service.buildContext({role:'dsh',groupId:'30001'}).includes(source.content),false);
    assert.equal(service.promote({id:source.id,version:1,actorId:'10001',scope:'main'}).id,candidate.id);
    approve(candidate);
    assert.ok(service.buildContext({role:'dsh',groupId:'30001'}).includes(source.content));
    assert.equal(service.buildContext({role:'codex',groupId:'30001'}).includes(source.content),false);
    assert.equal(service.buildContext({role:'dsh',groupId:'30003'}).includes(source.content),false);
    const cross=service.promote({id:source.id,version:1,actorId:'10001',scope:'global'});
    assert.throws(()=>approve(cross),/明确允许/);
    service.confirm({id:cross.id,version:1,actorId:'10001',allowCrossGroup:true});
    assert.ok(service.buildContext({role:'dsh',groupId:'30003'}).includes(source.content));
    assert.equal(service.databases.dsh.prepare('SELECT status FROM notes WHERE id=?').get(source.id).status,'pending');
    assert.throws(()=>service.promote({id:candidate.id,version:1,actorId:'10001',scope:'global'}),/临时群摘要/);
  });
  await t.test('expiration is enforced on read before physical cleanup and never erases long-term notes',()=>{
    const candidate=create('dsh','TEMP_CANDIDATE',{groupId:'30002',scope:'group',projectId:''});
    const local=approve(create('dsh','TEMP_LOCAL',{groupId:'30002',scope:'group',projectId:''}));
    now+=30*86400_000+1;
    assert.throws(()=>service.confirm({id:candidate.id,version:1,actorId:'10001'}),/失效/);
    assert.throws(()=>service.read({role:'dsh',id:local.id,groupId:'30002'}),/当前范围/);
    const result=service.cleanup();
    assert.ok(result.removed.includes(candidate.id));assert.ok(result.removed.includes(local.id));
    assert.equal(fs.existsSync(path.join(root,'记忆资料','DSH','理解与观点',local.id+'.md')),false);
    assert.ok(service.buildContext({role:'codex',groupId:'30003'}).includes('PUBLIC_GENERAL_KNOWLEDGE'));
    assert.ok(service.buildContext({role:'codex',groupId:'30001',projectId:'project1'}).includes('CODEX_PRIVATE_ALPHA'));
    assert.throws(()=>service.cleanup({groupId:'30001',all:true}),/主群记忆不参与/);
    assert.ok(service.buildContext({role:'codex',groupId:'30001',projectId:'project1',maxCharacters:1000}).length<=1000);
  });
  await t.test('restart retains role ownership and direct Markdown edits are not authoritative',()=>{
    service.close();service=new MemoryService(config);
    fs.writeFileSync(path.join(root,'记忆资料','Codex','理解与观点','unconfirmed.md'),'UNCONFIRMED_MANUAL_FILE');
    fs.writeFileSync(path.join(root,'记忆资料','Codex','身份与引用说明.md'),'MANUALLY_CHANGED_IDENTITY_MUST_NOT_LOAD');
    const c=service.buildContext({role:'codex',groupId:'30001',projectId:'project1'});
    assert.ok(c.includes('CODEX_PRIVATE_ALPHA'));assert.equal(c.includes('DSH_PRIVATE_BETA'),false);assert.equal(c.includes('UNCONFIRMED_MANUAL_FILE'),false);
    assert.equal(c.includes('MANUALLY_CHANGED_IDENTITY_MUST_NOT_LOAD'),false);
    assert.ok(fs.existsSync(path.join(root,'记忆资料','DSH','身份与引用说明.md')));
  });
  await t.test('memory paths reject traversal, peer paths and directory junctions',()=>{
    assert.throws(()=>service.memoryPath('codex','../../.env'),/超出资料库/);
    assert.throws(()=>service.memoryPath('codex','../DSH/索引.md'),/超出资料库/);
    const outside=path.join(root,'outside-memory');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside,'private.md'),'OUTSIDE_PRIVATE');
    const link=path.join(service.roleDirectory('codex'),'test-junction');
    fs.symlinkSync(outside,link,process.platform==='win32'?'junction':'dir');
    assert.throws(()=>service.memoryPath('codex','test-junction/private.md'),/目录联接/);
    fs.unlinkSync(link);
    assert.equal(fs.readFileSync(path.join(outside,'private.md'),'utf8'),'OUTSIDE_PRIVATE');
  });
});
