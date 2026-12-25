import { publicMediaRecord } from './media-store.mjs';

const tag = /<qq-media-read>\s*([\s\S]*?)\s*<\/qq-media-read>/gi;
const strip = text => String(text || '').replace(tag, '').replace(/<qq-media-read\b[\s\S]*$/gi, '').trim();
const intent = text => {
  text = String(text || '');
  if (/(?<!要)(?:不要|不用|不需要|别|无需|不必)(?:(?!保存|收藏)[^\n，。；、,;!?！？]){0,8}(?:看|读|听|下载|分析|识别)/u.test(text)) return 'deny';
  if (/(?<!要)(?:不要|不用|不需要|别|无需|不必)[^\n，。；、,;!?！？]{0,8}(?:保存|收藏)/u.test(text)) return 'preview-only';
  if (/(?:感兴趣|有兴趣|想看).{0,12}(?:再|才|的话|可以|就)|要不要(?:看|读|听|保存|收藏)|(?:自己|自行).{0,6}(?:决定|选择).{0,10}(?:看|读)|(?:想|愿意)(?:看|读)(?:吗|么|不|？|\?)/u.test(text)) return 'optional';
  return /(?:看(?:看|下|一下)?|读|听|分析|识别|解读|收藏|保存|修图|改图|p图|p成|编辑|裁剪|抠图|画|生成|内容是什么|什么内容|什么意思|啥意思|什么含义|这是(?:什么|啥)|怎么样|如何)|(?:图片|照片|截图|图).{0,30}(?:改|修改|换|替换)/iu.test(text) ? 'read' : 'defer';
};
const mergeUsage = (a, b) => {
  const result = { ...(a || {}), ...(b || {}) };
  for (const key of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) if (typeof a?.[key] === 'number' && typeof b?.[key] === 'number') result[key] = a[key] + b[key];
  return Object.keys(result).length ? result : undefined;
};
const mergeStates = (a, b) => [...new Map([...(a || []), ...(b || [])].map(row => [row.id, row])).values()];
const marker = row => ({ ...row, status: 'deferred', readStatus: 'unread', path: null, error: '本轮仅提供资源占位，内容没有提交。' });

/** A normal read-only reply can request one bounded, explicit media follow-up. */
export async function runMediaAware(c, role, input, task, call) {
  const candidates = [...new Map((input.attachments || []).filter(row => row?.id && String(row.groupId) === c.groupId).map(row => [row.id, publicMediaRecord(row)])).values()];
  if (!c.loadMedia || !candidates.length) return call(input);
  const decision = intent(task.workflow?.guidance?.at(-1)?.text || task.prompt);
  const policyFor = row => {
    const request = task.mediaRequests?.findLast(item=>item.ids.includes(row.id));
    const local=request?intent(request.text):'defer';
    if(local==='deny'||decision==='deny')return 'deny';
    if(local==='preview-only'||decision==='preview-only')return 'preview-only';
    return local==='defer'?decision:local;
  };
  const explicitIds=candidates.filter(row=>!['deny','optional','preview-only'].includes(policyFor(row))&&(input.mode==='work'||policyFor(row)==='read')).map(row=>row.id);
  const previewCandidates=candidates.filter(row=>policyFor(row)!=='deny'&&!explicitIds.includes(row.id));
  const interestIds=previewCandidates.filter(row=>policyFor(row)!=='preview-only').map(row=>row.id);
  const blockedStickerMediaIds=candidates.filter(row=>['deny','preview-only'].includes(policyFor(row))).map(row=>row.id);
  const explicit = explicitIds.length>0;
  const allowStickerSave = input.allowStickerSave !== false && !['deny', 'preview-only'].includes(decision);
  const live = () => {
    if (input.signal?.aborted || task.status !== 'running') throw input.signal?.reason || new Error('本轮已结束，未继续读取资源。');
  };
  const load = async ids => {
    live(); await c.ensureGroupRole(role); live();
    const records = await c.loadMedia({ groupId: c.groupId, role, mode: input.mode, ids, signal: input.signal });
    live(); await c.ensureGroupRole(role); live();
    const loaded = c.providerAttachments(records);
    if (Array.isArray(input.attachments)) {
      const durable = new Map([...input.attachments, ...loaded].map(row => [row.id, row]));
      input.attachments.splice(0, input.attachments.length, ...durable.values());
    }
    return loaded;
  };
  let submitted = [];
  submitted = candidates.map(marker);
  if (explicit) {const loaded=await load(explicitIds),byId=new Map(loaded.map(row=>[row.id,row]));submitted=submitted.map(row=>byId.get(row.id)||row);for(const row of loaded)if(!submitted.some(item=>item.id===row.id))submitted.push(row);}
  const canPreview = previewCandidates.length>0 && input.mode === 'casual';
  const eligible = interestIds.length>0 && input.mode === 'casual';
  let preview;
  if (canPreview && c.previewMedia) {
    try {
      live(); await c.ensureGroupRole(role); live();
      preview = await c.previewMedia({ groupId: c.groupId, role, ids: previewCandidates.map(row => row.id), signal: input.signal });
      live(); await c.ensureGroupRole(role); live();
      const byId = new Map(preview.attachments.map(row => [row.id, row]));
      submitted = submitted.map(row => byId.get(row.id) || row);
      for (const failed of preview.failures || []) {
        const row = submitted.find(item => item.id === failed.id);
        if (row && !row.previewOnly) row.error = failed.detail;
      }
      if (preview.attachments.length || preview.failures.length) c.recordEvent(task, role, task.stageIndex || 0,
        { type: 'status', id: `${task.id}:${role}:media-preview`, status: 'running', text: `本轮准备${preview.attachments.length}张临时低清预览${preview.failures.length ? `，${preview.failures.length}项未生成` : ''}；没有因此保存原图。` });
    } catch {
      preview?.release(); preview = null; submitted = submitted.map(row=>row.previewOnly?marker(row):row);
      live(); await c.ensureGroupRole(role); live();
      c.recordEvent(task, role, task.stageIndex || 0, { type: 'status', id: `${task.id}:${role}:media-preview`, status: 'running', text: '临时预览未准备完成，本轮先按文字与占位接话；没有保存原图。' });
    }
  }
  const previewIds = submitted.filter(row => row.previewOnly).map(row => row.id);
  const prompt = input.prompt + (explicit ? '\n本批明确要求的部分资源已按需读取，其余以各自接收状态为准。' : '') +
    (previewIds.length ? `\n本轮以下附件只提交了最长边384像素的临时低清预览：${previewIds.join('、')}。可以结合这些小图自然接话；看不清就明确说明，不猜细字、完整动画或视频内容。视频预览仅为已有封面，不代表看过视频。预览未进入长期媒体库，模型接收情况以原生附件状态为准。` :
      explicit?'\n本批原图是否收到以附件状态为准；未提交的项目不可猜测内容。':'\n本轮媒体只提供占位，未向你提交画面；不要根据文件名或文字猜测内容。') +
    '\n其他附件仍只有占位。只回应当前话题，不逐张补答，不必每次都申请原图。' + (eligible ?
      '\n只有这些本轮资源可以申请细看：'+interestIds.join('、')+'。需要时输出且只输出一个 <qq-media-read>{"ids":["本轮附件编号"],"reason":"简短理由"}</qq-media-read>，最多4项，核对保存后继续一次只读答复。无需细看就自然回复，不输出标记。' :
      '\n本轮没有可主动保存的其他资源，不受理 qq-media-read。') + (blockedStickerMediaIds.length?'\n这些资源要求不保存或不读取：'+blockedStickerMediaIds.join('、')+'，不得收藏或申请原图。':'');
  let first;
  try { live(); first = await call({ ...input, allowStickerSave, blockedStickerMediaIds, mediaRequestSources:task.mediaRequests, prompt, attachments: submitted }); }
  finally {
    if (preview && !preview.release()) c.recordEvent(task, role, task.stageIndex || 0, { type: 'status', id: `${task.id}:${role}:preview-cleanup`, status: 'running', text: '部分临时预览文件被占用，已加入缓存清理；没有归入长期资料。' });
  }
  const controls = [...String(first.text || '').matchAll(tag)];
  if (!controls.length) return { ...first, text: strip(first.text) || (/<qq-media-read\b/i.test(first.text || '') ? '资源读取标记不完整，本轮未读取资源。' : '') };
  let ids;
  try {
    const request = controls.length === 1 && controls[0][1].length <= 2000 ? JSON.parse(controls[0][1]) : null;
    if (!eligible || !Array.isArray(request?.ids) || !request.ids.length || request.ids.length > 4 || request.ids.some(id => typeof id !== 'string' || !interestIds.includes(id))) throw new Error();
    ids = [...new Set(request.ids)];
  } catch { return { ...first, text: [strip(first.text), '本轮资源读取请求未通过范围核对，未读取资源。'].filter(Boolean).join('\n') }; }
  c.recordEvent(task, role, task.stageIndex || 0, {type:'status',id:`${task.id}:${role}:media-interest`,status:'running',text:'本轮主动选择查看 '+ids.length+' 项资源；未读取其他占位。'});
  let loaded;
  try { loaded = await load(ids); }
  catch (error) {
    live();
    return { ...first, text: [strip(first.text), '这次未能读取所选原图或完整资源；已提交的低清预览不代表看过原图，可以重新引用原消息。'].filter(Boolean).join('\n') };
  }
  live();
  if(!loaded.some(row=>row.status==='downloaded'))return { ...first, text: [strip(first.text),'所选原图或完整资源没有读取成功；本轮仅以已提交的低清预览为准，可以重新引用原消息。'].filter(Boolean).join('\n') };
  let second;
  try { second = await call({ ...input, allowStickerSave, blockedStickerMediaIds, mediaRequestSources:task.mediaRequests, sessionId: first.sessionId, attachments: loaded,
    prompt: '这是你刚才主动选择读取资源后的继续答复，不是新的工作授权。只回答原来的当前消息；不补答历史、不修改项目。\n资源读取结果：\n' +
      loaded.map(row => `${row.id}：${row.type}；${row.status}；${row.error || row.analysis?.detail || '以原生附件接收状态为准'}`).join('\n') +
      '\n原始当前消息：'+String(task.prompt || '本轮资源分享')+'\n现在自然回复。此次不再受理 qq-media-read，未提交的资源不得声称看过。' }); }
  catch (error) { if (error instanceof Error) error.attachmentReadStates = mergeStates(first.attachmentReadStates, error.attachmentReadStates); throw error; }
  return { ...second, text: strip(second.text), attachmentReadStates: mergeStates(first.attachmentReadStates, second.attachmentReadStates), usage: mergeUsage(first.usage, second.usage) };
}
