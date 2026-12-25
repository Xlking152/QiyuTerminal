import { createInterface } from 'node:readline';

/** Exposes a bounded capability declaration for the existing account route. */
export const name = 'aichatroom-model-capability';
export const inject = ['llm'];

export function apply(ctx, config = {}) {
  const model = typeof config.model === 'string' ? config.model.slice(0, 128) : '';
  const probe = async requestId => {
    const params = { model, imageInput: false, source: 'unknown' };
    if (requestId) params.requestId = requestId;
    try {
      const info = await ctx.llm.resolveModelInfo('deepseek-account', model, AbortSignal.timeout(5000));
      if (info?.provider === 'deepseek-account' && info.id === model && Array.isArray(info.inputModalities)) {
        params.imageInput = info.inputModalities.includes('image');
        params.source = 'runtime-catalog';
      }
    } catch { /* Missing capability evidence leaves media explicitly unread. */ }
    (config.write ?? (line => process.stdout.write(line)))(`${JSON.stringify({
      jsonrpc: '2.0', method: 'aichatroom.modelCapability', params,
    })}\n`);
  };
  // The adapter registry is committed by other plugins' deferred effects. An
  // early startup miss must not permanently disable a capable account route.
  ctx.effect(() => {
    const lines = createInterface({ input: config.input ?? process.stdin });
    lines.on('line', line => {
      let frame;
      try { frame = JSON.parse(line); } catch { return; }
      if (frame?.method === 'aichatroom.modelCatalogRequest' && !Object.hasOwn(frame, 'id') && /^[a-zA-Z0-9-]{1,128}$/.test(frame.params?.requestId || '')) {
        void (async () => {
          const params = { requestId: frame.params.requestId, models: [] };
          try {
            const models = (await ctx.llm.listModels('deepseek-account')).slice(0, 80);
            params.models = await Promise.all(models.map(async m => {
              const info = await ctx.llm.resolveModelInfo('deepseek-account', m.id, AbortSignal.timeout(5000));
              if (info.provider !== 'deepseek-account') throw new Error('Unexpected provider');
              return { id: m.id, name: m.name || m.id, defaultEffort: info.reasoning?.defaultEffort,
                efforts: (info.reasoning?.efforts || []).map(e => ({ id: e.id, name: e.name })) };
            }));
          } catch { params.error = '无法读取当前 DeepSeek 账号的原生模型目录。'; }
          (config.write ?? (line => process.stdout.write(line)))(JSON.stringify({jsonrpc:'2.0',method:'aichatroom.modelCatalog',params})+'\n');
        })().catch(() => {});
        return;
      }
      if (frame?.method !== 'aichatroom.modelCapabilityRequest' || Object.hasOwn(frame, 'id') ||
          frame.params?.model !== model || typeof frame.params.requestId !== 'string' ||
          !/^[a-zA-Z0-9-]{1,128}$/.test(frame.params.requestId)) return;
      void probe(frame.params.requestId).catch(() => {});
    });
    return () => lines.close();
  }, 'aichatroom: on-demand exact account model capability');
  ctx.effect(() => probe(), 'aichatroom: initial exact account model capability');
}
