import fs from 'node:fs';
import path from 'node:path';

export class FileStore {
  constructor(file) {
    this.file = file;
    this.state = { version: 1, bindings: {}, sessions: {}, tasks: [], seen: [] };
    if (fs.existsSync(file)) {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (value.version !== 1 || !value.bindings || !value.sessions || !Array.isArray(value.tasks) || !Array.isArray(value.seen)) {
        throw new Error('本地任务记录格式异常，请备份后检查 .local/state.json。');
      }
      this.state = value;
      for (const task of this.state.tasks) {
        if (task.status === 'running') {
          task.status = 'interrupted';
          task.error = '上次程序退出时任务尚未结束；不会自动重跑。';
          if (task.collaborationVersion === 3 && task.workflow) task.workflow.state = 'interrupted';
        }
        for (const output of task.outputs || []) if (output.delivery === 'pending') output.delivery = 'unknown';
        for (const agent of Object.values(task.agents || {})) if (['running', 'waiting'].includes(agent.status)) agent.status = 'interrupted';
      }
      for (const message of this.state.onebot?.messages || []) if (message.delivery === 'pending') message.delivery = 'unknown';
      for (const session of this.state.onebot?.sessionsInfo || []) if (['running', 'waiting'].includes(session.status)) session.status = 'interrupted';
    }
  }
  save() {
    this.state.tasks = this.state.tasks.slice(-100);
    this.state.seen = this.state.seen.slice(-1000);
    for (const task of this.state.tasks) if (Array.isArray(task.events)) {
      task.events = task.events.slice(-120);
      while (task.events.length > 1 && JSON.stringify(task.events).length > 160_000) task.events.shift();
    }
    const trim = topic => {
      for (const mode of ['casual', 'work']) if (Array.isArray(topic?.transcripts?.[mode])) topic.transcripts[mode] = topic.transcripts[mode].slice(-200);
    };
    trim(this.state.onebot);
    for (const topic of Object.values(this.state.onebot?.topicStates || {})) trim(topic);
    if (Array.isArray(this.state.onebot?.messages)) this.state.onebot.messages = this.state.onebot.messages.slice(-600);
    if (Array.isArray(this.state.onebot?.sessionsInfo)) this.state.onebot.sessionsInfo = this.state.onebot.sessionsInfo.slice(-400);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    fs.renameSync(temp, this.file);
  }
}
