import { createHash, randomInt, randomUUID } from 'node:crypto';
import { parseDiscussionRounds } from './collaboration-settings.mjs';
import {stripSoulControls} from './soul-memory.mjs';

export const exchangeOrder = roles => {
  const result = [...new Set(roles)].filter(Boolean);
  for (let i = result.length - 1; i > 0; i--) { const j = randomInt(i + 1); [result[i], result[j]] = [result[j], result[i]]; }
  return result;
};
const fingerprint = text => createHash('sha256').update(String(text).normalize('NFKC').replace(/\s+/g, ' ').trim()).digest('hex');
export const stripExchangeControls = value => String(value||'').trim();

/** Host-owned state; model controls can choose speech, never permissions or another role. */
export class AutonomousExchange {
  constructor({ scope, roles, priority = [], initialRecipients=priority.length?priority:roles, sourceMessageIds = [], roundLimit, inputVersion = 0 }) {
    const participants = [...new Set(roles)];
    this.state = { version: 2, scheduling: 'independent', id: randomUUID(), scope, participants, sourceMessageIds: sourceMessageIds.map(String), inputVersion,
      roundLimit: parseDiscussionRounds(roundLimit), roundIndex: 1, calls: 0, status: 'running', stopReason: null,
      available: Object.fromEntries(participants.map(role => [role, initialRecipients.includes(role) ? 1 : 0])),
      cursors: Object.fromEntries(participants.map(role => [role, 0])), roleCalls:Object.fromEntries(participants.map(role=>[role,0])), roleStops:{}, runningRoles:[], publicRevision:1, ready: {}, published: [], decisions: [] };
    this.preferred = priority.filter(role => participants.includes(role)); this.revision = 1;
  }
  stop(reason) { this.state.status = 'finished'; this.state.stopReason = reason; return null; }
  addInput(sourceMessageIds, priority = [], inputVersion = this.state.inputVersion + 1, recipients=priority.length?priority:this.state.participants) {
    const s=this.state;s.inputVersion=inputVersion;
    if(['ready-for-user','no-new-input','round-limit'].includes(s.stopReason)){s.status='running';s.stopReason=null;}
    s.sourceMessageIds=[...new Set([...s.sourceMessageIds,...sourceMessageIds.map(String)])];
    const revision=++this.revision;s.publicRevision=revision;
    for(const role of recipients)if(s.participants.includes(role)){
      s.available[role]=revision;s.roleCalls[role]=0;delete s.ready[role];delete s.roleStops[role];
    }
    this.preferred=[...new Set([...this.preferred,...priority])];
  }
  failRole(role,reason='failed',inputVersion=this.state.inputVersion){if(inputVersion===this.state.inputVersion)this.state.roleStops[role]=reason;}
  nextFor(role,availableRoles=this.state.participants) {
    const s=this.state;
    if(s.status!=='running'||!availableRoles.includes(role)||s.roleStops[role]||s.available[role]<=s.cursors[role]||s.roleCalls[role]>=s.roundLimit)return null;
    const direct=this.preferred.includes(role);this.preferred=this.preferred.filter(item=>item!==role);
    delete s.ready[role];
    const round=++s.roleCalls[role],index=s.calls++;s.roundIndex=Math.max(...Object.values(s.roleCalls));
    const peer=s.published.findLast(row=>row.role!==role&&row.inputVersion===s.inputVersion&&row.revision>s.cursors[role]&&row.revision<=s.available[role]);
    return {role,inputRevision:s.available[role],inputVersion:s.inputVersion,round,index,direct,peerOutputId:peer?.outputId,sourceMessageIds:[...s.sourceMessageIds]};
  }
  next(availableRoles = this.state.participants) {
    const s = this.state;
    if (s.status !== 'running') return null;
    if (s.participants.some(role => !availableRoles.includes(role)) || availableRoles.some(role => !s.participants.includes(role))) return this.stop('membership-changed');
    for(const role of [...this.preferred,...s.participants]){const turn=this.nextFor(role,availableRoles);if(turn)return turn;}
    return this.stop(s.participants.some(role=>s.roleCalls[role]>=s.roundLimit)?'round-limit':'no-new-input');
  }
  instructions(turn) {
    return '独立判断是否接话，仅回复公开正文，无新增信息时只回 [SILENT]。';
  }
  parse(value, turn) {
    const text = stripSoulControls(stripExchangeControls(value));
    let action = text === '[SILENT]' || !text ? 'silent' : 'speak', newInformation = action === 'speak', readyForDecision = false, error = null, replyTo = 'none';
    const visible = text === '[SILENT]' ? '' : text;
    const repeated = action === 'speak' && visible && this.state.published.some(row => row.role===turn.role&&row.inputVersion===turn.inputVersion&&row.fingerprint === fingerprint(visible));
    if (repeated) { this.failRole(turn.role,'repeated-output',turn.inputVersion); action = 'silent'; }
    if (!visible) action = 'silent';
    return { text: action === 'speak' ? visible : '', action, newInformation, readyForDecision, error, repeated, replyTo };
  }
  record(turn, decision, { sent = false, outputId } = {}) {
    const s = this.state;
    s.cursors[turn.role] = Math.max(s.cursors[turn.role], turn.inputRevision);
    if (decision.readyForDecision) s.ready[turn.role] = turn.inputVersion;
    else delete s.ready[turn.role];
    s.decisions.push({ role: turn.role, round: turn.round, inputVersion:turn.inputVersion, inputRevision: turn.inputRevision, action: decision.action,
      sent, ...(decision.error ? { error: decision.error } : {}) });
    s.decisions=s.decisions.slice(-256);
    if (sent && decision.action === 'speak') {
      const revision=decision.newInformation?++this.revision:0;
      s.published.push({ role: turn.role, inputVersion:turn.inputVersion, revision, outputId: String(outputId || `${s.id}:${turn.index}`), fingerprint: fingerprint(decision.text) });
      s.published=s.published.slice(-256);
      if (revision) { s.publicRevision=revision; for (const role of s.participants) if (role !== turn.role) s.available[role] = revision; }
    }
    if (decision.action === 'speak' && !sent) this.failRole(turn.role,'send-failed',turn.inputVersion);
    if (s.status==='running' && s.participants.every(role => s.ready[role] === s.inputVersion)) this.stop('ready-for-user');
  }
}

/** At most one outstanding opportunity per role; completion/publication wakes peers. */
export async function runIndependentExchange(exchange,{signal,roles,invoke,onError,refresh=()=>{},canDispatch=()=>true,canContinue=()=>true,subscribe=()=>()=>{}}){
  const flights=new Map();let notify=()=>{};
  const wake=()=>notify();const unsubscribe=subscribe(wake),abort=()=>wake();signal?.addEventListener('abort',abort);
  try{
    for(;;){
      const changed=new Promise(resolve=>{notify=resolve;});
      refresh(exchange);
      const available=roles();
      if(signal?.aborted)exchange.stop('stopped');
      else if(!canContinue())exchange.stop('paused');
      else if(exchange.state.participants.some(role=>!available.includes(role))||available.some(role=>!exchange.state.participants.includes(role)))exchange.stop('membership-changed');
      if(exchange.state.status==='running')for(const role of exchange.state.participants){
        if(flights.has(role)||!canDispatch(role))continue;
        const turn=exchange.nextFor(role,available);if(!turn)continue;
        const job=Promise.resolve().then(()=>invoke(turn)).catch(async error=>{
          if(error?.code==='EXCHANGE_SUPERSEDED'){
            // This opportunity was cancelled in the queue before inference.
            // Preserve its explicit address and do not spend its loop budget.
            if(exchange.state.roleCalls[role]===turn.round)exchange.state.roleCalls[role]--;
            if(turn.direct&&!exchange.preferred.includes(role))exchange.preferred.push(role);
            return;
          }
          exchange.failRole(role,signal?.aborted?'stopped':'failed',turn.inputVersion);
          try{await onError?.(error,turn);}catch{exchange.failRole(role,'failed');}
        }).finally(()=>{flights.delete(role);exchange.state.runningRoles=[...flights.keys()];wake();});
        flights.set(role,job);exchange.state.runningRoles=[...flights.keys()];
      }
      if(!flights.size)break;
      await Promise.race([...flights.values(),changed]);
    }
    if(exchange.state.status==='running')exchange.stop(Object.values(exchange.state.roleStops).includes('send-failed')?'send-failed':Object.values(exchange.state.roleCalls).some(count=>count>=exchange.state.roundLimit)?'round-limit':'no-new-input');
  }finally{
    unsubscribe?.();signal?.removeEventListener('abort',abort);
    await Promise.allSettled([...flights.values()]);exchange.state.runningRoles=[];
  }
}

/** Timers only flush newly received messages. No old queue is reconstructed after restart. */
export class MessageBatch {
  constructor({ quietMs, maxWaitMs = quietMs, flush, now = Date.now }) { Object.assign(this, { quietMs, maxWaitMs, flush, now }); this.entries = []; this.since = null; this.timer = null; this.due = false; }
  add(entry, { immediate = false } = {}) {
    if (!this.entries.length) this.since = this.now();
    this.entries.push(entry); clearTimeout(this.timer);
    const wait = immediate ? 0 : Math.max(0, Math.min(this.quietMs, this.since + this.maxWaitMs - this.now()));
    if (!wait) { this.due = true; void this.flush(); }
    else { this.timer = setTimeout(() => { this.timer = null; this.due = true; void this.flush(); }, wait); this.timer.unref?.(); }
  }
  take() { clearTimeout(this.timer); this.timer = null; const entries = this.entries; this.entries = []; this.since = null; this.due = false; return entries; }
  clear() { this.take(); }
}
