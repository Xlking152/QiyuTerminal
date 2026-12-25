import { createHash } from 'node:crypto';

/** Opaque stale-view check only; never an execution or approval credential. */
export function taskCompletionToken(task) {
  return createHash('sha256').update(JSON.stringify({id:task.id,mode:task.mode,title:task.title,prompt:task.prompt,
    topicId:task.topicId,workItemId:task.workItemId,status:task.status,stage:task.stage,stageIndex:task.stageIndex,
    startedAt:task.startedAt,finishedAt:task.finishedAt,workflow:task.workflow,stages:task.stages,
    outputs:task.outputs,completion:task.completion})).digest('hex');
}
