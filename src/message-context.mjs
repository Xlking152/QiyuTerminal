import { qqAuthorMetadata } from './qq-identity.mjs';

const fields = ['attachments', 'reply', 'forwards', 'links', 'contentStatus', 'contextText', 'sender'];

export function messageAttachments(source={}){
  const found=new Map();let budget=100;
  const visit=(value,depth=0)=>{
    if(!value||typeof value!=='object'||depth>5||budget--<=0)return;
    for(const item of Array.isArray(value.attachments)?value.attachments:[])if(typeof item?.id==='string'&&!found.has(item.id))found.set(item.id,item);
    visit(value.reply,depth+1);for(const key of ['forwards','nodes'])for(const child of Array.isArray(value[key])?value[key]:[])visit(child,depth+1);
  };visit(source);return [...found.values()].slice(0,20);
}
export function taskMediaReferences(source){return messageAttachments(source).map(({id,groupId,type,status,expiresAt})=>({id,groupId,type,status,...(Number.isFinite(expiresAt)?{expiresAt}:{})}));}

/** Only normalized, locally produced content enters durable message metadata. */
export function messageMetadata(source = {}) {
  const result = qqAuthorMetadata(source);
  if(Array.isArray(source.observedRoles))result.observedRoles=source.observedRoles.filter(r=>['codex','dsh'].includes(r));
  if(source.channel==='private'&&/^private:(codex|dsh):[1-9]\d*$/.test(source.conversationId||'')){result.channel='private';result.conversationId=source.conversationId;}
  if(['codex','dsh'].includes(source.ingressRole))result.ingressRole=source.ingressRole;
  if(/^[1-9]\d*$/.test(String(source.messageSeq||''))&&Number.isSafeInteger(Number(source.messageSeq)))result.messageSeq=String(source.messageSeq);
  for (const field of fields) if (source[field] !== undefined) result[field] = structuredClone(source[field]);
  if (Number.isFinite(source.timestamp) && Number.isFinite(new Date(source.timestamp).getTime())) result.time = new Date(source.timestamp).toISOString();
  return result;
}

export function messageContext(row) {
  return typeof row.contextText === 'string' && row.contextText ? row.contextText : row.text || '';
}

export function messageTime(value) {
  if (value == null || value === '') return '时间未知';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '时间未知';
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23' }).formatToParts(date).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second} +08:00（Asia/Shanghai）`;
}

export function contextProvenance(context, { role, groupId, topicId, mode, access, phase,
  scope, now = Date.now() }) {
  const owner = role === 'codex' ? 'Codex' : 'DSH';
  const structured = context !== null && typeof context === 'object' && !Array.isArray(context);
  const text = structured ? typeof context.text === 'string' ? context.text : '' : String(context ?? '');
  const source = structured && context.provenance && typeof context.provenance === 'object' ? context.provenance : {};
  // Production contexts carry exact store selections. Headers appearing in note
  // bodies, personal facts or quoted text must never add injected memories.
  // String callbacks remain supported for older, application-owned adapters.
  const headers = structured ? (Array.isArray(source.memories) ? source.memories : []).slice(0, 64)
    .filter(row => row?.author === owner && typeof row.id === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(row.id) &&
      Number.isSafeInteger(row.version) && row.version > 0 && ['main', 'group', 'project', 'global'].includes(row.scope))
    .map(row => ({ author: owner, id: row.id, version: row.version, scope: row.scope,personaCore:row.personaCore===true }))
    : [...text.matchAll(new RegExp(`^\\[${owner}:([^\\]@\\s]+)@(\\d+)\\][^\\r\\n]*\\r?\\n记忆范围：(main|group|project|global)\\s*$`, 'gm'))]
      .map(match => ({ author: owner, id: match[1], version: Number(match[2]), scope: match[3] }));
  const references = [...text.matchAll(new RegExp(`\\[${owner}:([^\\]@\\s]+)@(\\d+)\\]`, 'g'))]
    .map(match => ({ author: owner, id: match[1], version: Number(match[2]), scope: 'unknown' }));
  const key = row => `${row.author}:${row.id}@${row.version}`;
  const injected = new Set(headers.map(key));
  const contextScope = structured ? ['main', 'group'].includes(source.scope) ? source.scope : 'group'
    : scope || (/当前范围：三人主群/.test(text) ? 'main' : 'group');
  const revision = structured ? typeof source.rulesRevision === 'string' && /^[a-z0-9]{1,64}$/i.test(source.rulesRevision) ? source.rulesRevision : null
    : text.match(/本机内容规则代次：([a-z0-9]+)/i)?.[1] || null;
  return { role, groupId, topicId, mode, access, phase, scope: contextScope, time: new Date(now).toISOString(),
    timezone: 'Asia/Shanghai', memories: [...new Map(headers.map(row => [key(row), row])).values()],
    references: [...new Map(references.filter(row => !injected.has(key(row))).map(row => [key(row), row])).values()],
    rulesRevision: revision,
    ...(structured?{
      retrievalTraceWarning:typeof source.retrievalTraceWarning==='string'?source.retrievalTraceWarning.slice(0,100):undefined,
      retrievalTraceId:/^retrieval-[a-f0-9-]{36}$/.test(source.retrievalTraceId||'')?source.retrievalTraceId:null,
      soulRecords:(Array.isArray(source.soulRecords)?source.soulRecords:[]).filter(row=>typeof row?.id==='string'&&row.id.startsWith(role+'-')&&Number.isSafeInteger(row.version)).slice(0,30).map(row=>({id:row.id,version:row.version})),
      historySources:(Array.isArray(source.historySources)?source.historySources:[]).filter(row=>/^(?:arc-|private-arc-(?:codex|dsh)-)[a-f0-9]+$/.test(row?.id||'')).slice(0,30).map(row=>({id:row.id,fingerprint:row.fingerprint})),
      summaryVersions:(Array.isArray(source.summaryVersions)?source.summaryVersions:[]).filter(row=>row?.id?.startsWith(role+'-')).slice(0,8).map(row=>({id:row.id,version:row.version})),
      profileCards:(Array.isArray(source.profileCards)?source.profileCards:[]).filter(row=>row?.role==='owner'||row?.role===role).slice(0,40).map(row=>({id:row.id,version:row.version,role:row.role,kind:row.kind})),
      profileCardsOmitted:source.profileCardsOmitted||0,
    }:{}),
    ...(structured&&source.scope==='main'?{
      personalVersion:Number.isSafeInteger(source.personalVersion)?source.personalVersion:0,
      understandingVersion:Number.isSafeInteger(source.understandingVersion)?source.understandingVersion:0,
      understandings:(Array.isArray(source.understandings)?source.understandings:[]).filter(row=>row?.author===owner&&typeof row.id==='string'&&row.id.startsWith(role+'-m')&&Number.isSafeInteger(row.version)&&row.version>0).slice(0,100).map(row=>({author:owner,id:row.id,version:row.version,entryId:row.entryId,entryVersion:row.entryVersion,personaCore:row.personaCore===true})),
      personalTruncated:source.personalTruncated===true,personalLegacy:source.personalLegacy===true,personalBlocked:source.personalBlocked===true,
      understandingOmitted:Number.isSafeInteger(source.understandingOmitted)?source.understandingOmitted:0,memoryTruncated:source.memoryTruncated===true,
    }:{}) };
}
