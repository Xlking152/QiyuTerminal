// The UI and Bridge both parse the request. Only the Bridge chooses a verified account.
export const nativeEngine = adapter => adapter === 'builtin.codex-desktop' ? 'images'
  : adapter === 'local.agy' ? 'star' : null;

export function artIntent(text, labels = []) {
  let body = String(text || '').trim();
  if (!body || body.length > 1600 || /[\r\n]/.test(body)) return;
  const named = [];
  const names = labels.filter(x => x.name).sort((a,b) => b.name.length - a.name.length);
  for (let i = 0; i < names.length; i++) {
    const s = body.replace(/^@/,'');
    const hit = names.find(x => s.startsWith(x.name) && /^(?:[，,、:：！! \t]|请|帮我|给我|画一|画张)/.test(s.slice(x.name.length)));
    if (!hit) break;
    named.push(...names.filter(x => x.name === hit.name).map(x => x.id));
    body = s.slice(hit.name.length).replace(/^[，,、:：！! \t]+/,'');
  }
  body = body.replace(/^大家[，,:：！! \t]+/,'');
  const command = /^\/(Images|Nano\s*Banana|随手画|画图|画画|draw)(?:\s+|$)(.*)$/i.exec(body);
  if (/^\/本地(?:\s|$)/.test(body) ||
      (/(?:不上传|不联网|不要联网|离线|本地|不外发)/.test(body) && (command || /画|绘制|生图|生成.*图/.test(body)))) {
    return { blocked:true, named };
  }
  if (!command) {
    if (/(?:不要|不用|别|不画|不想|禁止|取消|能否|能不能|会不会|可以吗|怎么画|帮我写|提示词|假设|如果|比如|例如|转发|引用|[?？]|[吗么][。！!]*$)/.test(body)) return;
    if (!/^(?:请|麻烦|请你|麻烦你)?\s*(?:帮我|给我|为我|替我)?\s*(?:用(?:Images?|Nano\s*Banana)\s*)?(?:画(?:一[张幅只个套组匹朵棵]|个|张|幅|一下)|绘制一[张幅]|生成一[张幅]|随手画|重画一[张幅])\s*\S/i.test(body)) return;
  }
  const prompt = (command?.[2] ?? body).trim();
  const preferred = command?.[1] || '';
  const engine = /^Images$/i.test(preferred) ? 'images' : /^(Nano\s*Banana)$/i.test(preferred) ? 'star'
    : /用\s*(Nano\s*Banana)/i.test(prompt) ? 'star' : /用\s*Images?/i.test(prompt) ? 'images' : 'native';
  return { engine, prompt, named };
}

export function chooseArtist(intent, candidates, target) {
  if (intent.blocked || !intent.prompt) throw Error('请提供可提交给原生账号的文字绘画描述');
  const ids = [...new Set(intent.named)];
  if (ids.length > 1) throw Error('请只点名一位绘画助手');
  const artist = candidates.find(({id, ready, adapter}) => ready && (!target || id === target)
    && (!ids.length || ids.includes(id)) && nativeEngine(adapter)
    && (intent.engine === 'native' || nativeEngine(adapter) === intent.engine));
  if (!artist) throw Error('本会话没有符合要求的已核验绘画助手，请检查点名、目标和引擎');
  return { ...intent, artist:artist.id, engine:nativeEngine(artist.adapter) };
}
