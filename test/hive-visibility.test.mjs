import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {realpathSync} from 'node:fs';
import {localWork} from '../src/local-work.mjs';
import {workOverview} from '../src/work-overview.mjs';
import {activityFor,createWorkFeed,currentAssignments,hiveTasks,partState,taskState,teamFor} from '../src/desktop/ui/hive-state.mjs';
import {assistantName,setAssistantIdentities} from '../src/desktop/ui/assistant-names.mjs';

function sample() {
  return {id:'one',batch:'current',roomId:'room',goal:'example',mode:'hive',updated:10,approved:4,
    status:'executing',actor:['p',1,'private-binding'],lead:['p'],reviewer:['r'],workers:[['a'],['b']],
    plan:'private-plan',dir:'private-directory',hash:'private-hash',permissionLog:['private-log'],
    subtasks:[
      {id:'1',title:'UI',assignee:'a',status:'done',result:'private-result',completedAt:7},
      {id:'2',title:'table',assignee:'a',status:'executing',scope:['private-location'],startedAt:8},
      {id:'3',title:'feed',assignee:'b',status:'pending',attempts:1,prompt:'private-instruction'},
      {id:'4',title:'extra',assignee:'b',status:'skipped',permissionLog:['private-log']}]
  };
}

test('overview shows duties and counts while keeping raw payloads out of the monitor',()=>{
  const t=sample(),view=workOverview(t);
  assert.doesNotMatch(JSON.stringify(view),/private-/);
  assert.deepEqual(view.actor,['p']);
  assert.equal(view.roomId,'room');
  const a=teamFor(t),b=teamFor(view);
  for(const team of [a,b]){
    assert.equal(team.lead.id,'p');
    assert.equal(team.review.id,'r');
    assert.equal(team.people,4);
    assert.deepEqual([team.done,team.total,team.skipped],[1,3,1]);
    assert.equal(team.workers[0].title,'table');
    assert.equal(team.workers[0].done,1);
    assert.equal(team.workers[0].total,2);
    assert.equal(team.workers[1].status,'等待重试');
    assert.equal(team.workers[1].total,1);
    assert.equal(team.review.tone,'idle');
  }
});

test('human approval, self-check, interruption and acceptance remain distinct',()=>{
  const t=sample();
  t.lead=['a'];t.reviewer=['a'];t.status='pending';t.approved=0;
  t.subtasks.forEach(s=>{if(s.status!=='skipped')s.status='pending'});
  let team=teamFor(t);
  assert.equal(team.people,2);
  assert.equal(team.selfCheck,true);
  assert.equal(team.workers[1].status,'待批准');
  assert.notEqual(team.workers[0].key,team.lead.key);
  t.status='interrupted';t.safeMode=true;t.subtasks[1].status='executing';t.subtasks[2].status='failed';
  team=teamFor(t);
  assert.equal(team.agents.some(m=>m.tone==='working'),false);
  assert.deepEqual(partState(t,t.subtasks[1]),['已中止','error']);
  assert.equal(team.workers[1].tone,'error');
  t.safeMode=false;t.approved=11;t.status='reviewing';
  t.subtasks.forEach(s=>{if(s.status!=='skipped')s.status='done'});
  assert.equal(teamFor(t).review.tone,'working');
  t.status='reviewed';t.review='review';
  assert.equal(taskState(t)[0],'待验收');
  assert.equal(teamFor(workOverview(t)).review.status,'已复核');
  t.status='completed';
  assert.equal(taskState(t)[0],'已完成');
});

test('the same assistant may hold three seats, with running duties first even across tasks',()=>{
  const t={...sample(),lead:['a'],reviewer:['a']};
  const other={...sample(),id:'other',updated:20,workers:[['b']],reviewer:['a'],subtasks:[]};
  const lookup=()=>currentAssignments([t,other].map(workOverview)).get('a');
  let match=lookup();
  assert.equal(match.task.id,'one');
  assert.deepEqual(match.roles,['总控','执行','复核 · 含自查']);
  assert.equal(match.member.key,'worker-a');
  t.subtasks.forEach(s=>{if(s.status!=='skipped')s.status='done'});
  t.status='reviewing';
  match=lookup();
  assert.equal(match.member.key,'review-a');
  other.mode='single';t.status='interrupted';
  assert.equal(lookup(),undefined);
  t.status='completed';
  assert.equal(lookup(),undefined);
});

test('assignment keys stay distinct when assistants share the same display name',t=>{
  t.after(()=>setAssistantIdentities());
  setAssistantIdentities({},[{id:'a',name:'同名',label:'old'},{id:'b',label:'同名'},{id:'codex',name:'自定义'}]);
  assert.equal(assistantName('a'),assistantName('b'));
  assert.equal(assistantName('codex'),'自定义');
  const byId=currentAssignments([workOverview(sample())]);
  assert.equal(byId.get('a').member.title,'table');
  assert.equal(byId.get('b').member.title,'feed');
});

test('the feed coalesces notifications and discards stale snapshots, logs and batches',async()=>{
  const slow=Promise.withResolvers(),seen=[],signals=[];
  let notify,closed=false,requests=0,fail=false;
  const feed=createWorkFeed({load:async()=>{
    if(fail)throw Error('offline');
    return ++requests===1?slow.promise:[sample()];
  },listen:fn=>{notify=fn;return()=>{closed=true}}});
  const stop=feed.watch((rows,failed)=>seen.push([rows.map(r=>r.id),failed]));
  feed.onSignal(e=>signals.push(e));
  const start=feed.start();
  await Promise.resolve();
  const e={taskId:'one',type:'subtask-started',batch:'current',subtaskId:'2',updated:8,entry:'private-entry'};
  notify({...e,batch:'old'});
  notify({...e,type:'permission-audit'});
  notify(e);
  slow.resolve([{id:'stale'}]);
  await start;
  assert.deepEqual(seen,[[[],false],[['one'],false]]);
  assert.equal(requests,2);
  assert.equal(feed.events(sample()).length,1);
  assert.equal(feed.events({...sample(),batch:'old'}).length,0);
  assert.doesNotMatch(JSON.stringify([feed.rows,feed.events(sample()),signals]),/private-/);
  fail=true;await feed.refresh();
  assert.equal(feed.error,true);assert.equal(feed.rows[0].id,'one');
  fail=false;await feed.refresh();
  assert.deepEqual(seen.slice(-2),[[['one'],true],[['one'],false]]);
  stop();feed.close();assert.equal(closed,true);
});

test('only hive tasks appear in the global monitor and the activity list has no invented timestamps',()=>{
  const t=sample();
  assert.deepEqual(hiveTasks([{...t,id:'busy-single',mode:'single'},{...t,id:'past',status:'completed',updated:77},
    {...t,id:'confirm',status:'reviewed'},t]).map(x=>x.id),['one','confirm','past']);
  const rows=activityFor(t,[{taskId:t.id,batch:'obsolete',type:'draft-started',at:81},
    {taskId:t.id,batch:t.batch,type:'subtask-failed',subtaskId:'3',retrying:true,at:9}]);
  assert.deepEqual(rows.map(e=>e.at),[9,8,7,4]);
  assert.match(rows[0].what,/等待重试/);
  assert.equal(rows[0].worker,'b');
  assert.deepEqual(rows.filter(r=>!r.worker||r.worker==='a').map(e=>e.at),[8,7,4]);
  assert.deepEqual(activityFor({id:'legacy',batch:'legacy',status:'reviewed'}),[]);
});

test('in-memory local work drives the actual overview, scope, approval, review and deletion events',async t=>{
  const db=new DatabaseSync(':memory:');
  db.exec("CREATE TABLE rooms(id TEXT PRIMARY KEY); INSERT INTO rooms VALUES('room')");
  const submitted=Promise.withResolvers(),release=Promise.withResolvers(),review=Promise.withResolvers(),accept=Promise.withResolvers();
  const calls=[];
  const agents={
    active:()=>true,profile:id=>({id,revision:1}),current:()=>({id:'private-binding'}),
    checks:new Map(['p','a','b','r'].map(id=>[id,{capabilities:['read','execute']}])),
    async invoke(id,{capability,payload}){
      calls.push([id,capability]);
      if(id==='p')return {text:JSON.stringify({plan:'private-plan',subtasks:[
        {id:'one',title:'screen',assignee:'a',scope:['ui'],prompt:'private-task'},
        {id:'two',title:'logic',assignee:'b',scope:['work'],prompt:'private-task'}]})};
      if(id==='r'){review.resolve();await accept.promise;return {text:'private-review'}}
      payload.onPermissionAudit({decision:'allow',summary:'private-audit'});
      submitted.resolve();await release.promise;
      return {text:'private-code'};
    }
  };
  let notify;
  const work=localWork({db},agents,{notify:e=>notify(e)});
  const load=()=>work({operation:'list',overview:true});
  const feed=createWorkFeed({load,listen:f=>{notify=f}});
  t.after(()=>{release.resolve();accept.resolve();feed.close();db.close()});
  await feed.start();
  const dir=realpathSync.native(import.meta.dirname);
  const task=await work({operation:'draft',mode:'hive',lead:'p',workers:['a','b'],reviewer:'r',goal:'UI',dir,roomId:'room'});
  await feed.refresh();
  assert.equal(feed.rows[0].status,'pending');
  assert.equal(teamFor(feed.rows[0]).workers[1].title,'logic');
  const changed=await work({operation:'updateSubtasks',id:task.id,hash:task.hash,batch:task.batch,
    subtasks:[{id:'two',assignee:'a',skipped:true}]});
  assert.equal((await load())[0].subtasks[1].assignee,'a');
  assert.notEqual(task.hash,changed.hash);
  const command={operation:'execute',id:task.id,hash:changed.hash,batch:task.batch,confirm:true};
  await assert.rejects(work({...command,hash:task.hash}));
  assert.deepEqual(calls,[['p','read']]);
  const running=work(command);
  await submitted.promise;
  await assert.rejects(work({operation:'delete',id:task.id,batch:task.batch,status:'executing',confirm:true}));
  await feed.refresh();
  const team=teamFor(feed.rows[0]);
  assert.equal(team.workers[0].tone,'working');
  assert.equal(team.workers[1].status,'待命');
  assert.equal(team.skipped,1);
  assert.equal(team.total,1);
  assert.doesNotMatch(JSON.stringify([feed.rows,feed.events(task)]),/private-|permissionLog/);
  assert.equal(feed.rows[0].dir,undefined);
  assert.equal((await work({operation:'list',overview:true,roomId:'room'}))[0].dir,dir);
  assert.deepEqual(await work({operation:'list',overview:true,roomId:'unrelated'}),[]);
  release.resolve();await review.promise;await feed.refresh();
  assert.equal(teamFor(feed.rows[0]).review.tone,'working');
  accept.resolve();const result=await running;
  assert.equal(result.status,'reviewed');
  assert.deepEqual(calls,[['p','read'],['a','execute'],['r','read']]);
  assert.ok(result.created<=result.plannedAt&&result.plannedAt<=result.approved&&result.approved<=result.reviewStartedAt&&result.reviewStartedAt<=result.reviewedAt);
  const complete=await work({operation:'complete',id:task.id,batch:task.batch});
  assert.equal(activityFor(complete)[0].what,'已人工验收');
  assert.equal((await work({operation:'list'}))[0].review,'private-review');
  const remove={operation:'delete',id:task.id,batch:task.batch,status:'completed',confirm:true};
  for(const patch of [{confirm:false},{batch:'old'},{status:'interrupted'},{id:'other'}]){
    await assert.rejects(work({...remove,...patch}));
    assert.equal((await load())[0].id,task.id);
  }
  db.prepare('INSERT INTO local_tasks VALUES(?,?)').run('other',JSON.stringify({...complete,id:'other',batch:'new'}));
  await work(remove);
  await feed.refresh();
  assert.deepEqual(feed.rows.map(t=>t.id),['other']);
  assert.deepEqual(feed.events(task),[]);
});
