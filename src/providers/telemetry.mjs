// Only public, bounded display data crosses the provider observer boundary.
// This is deliberately not a generic runtime-frame serializer.
const TYPES = new Set(['session', 'message', 'command', 'file', 'plan', 'usage', 'status']);
const USAGE_FIELDS = ['inputTokens', 'cachedInputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'];
const privateFile = value => /(?:^|[\s"'\\/])(?:\.env(?:\.[\w.-]+)?|auth\.json|\.?credentials\.(?:ya?ml|json))(?:$|[\s"'])/i.test(value);

export function publicText(value, limit = 12_000) {
  if (typeof value !== 'string') return undefined;
  const truncated = value.length > limit;
  const text = value.slice(0, limit)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\bsk-[A-Za-z0-9_-]+/g, '[已隐藏密钥]')
    .replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer [已隐藏]')
    .replace(/(--[\w-]{0,80}(?:token|secret|password|api-key))(?:=|\s+)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, '$1 [已隐藏]')
    .replace(/\b((?:[\w-]{0,80}(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|passwd)|authorization|cookie|token)\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi, '$1[已隐藏]')
    .replace(/([?&](?:token|key|password|secret|access_token|refresh_token)=)[^&#\s]+/gi, '$1[已隐藏]')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[已隐藏]@');
  return text.slice(0, limit) + (truncated || text.length > limit ? '…（已截断）' : '');
}

export function publicPath(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024 || /[\x00-\x1f]/.test(value) || /:\/\//.test(value) || privateFile(value)) return undefined;
  return publicText(value.trim(), 1024);
}

export function modelMetadata(configuredModel, runtimeModel, details) {
  const configured = publicText(configuredModel, 128)?.trim();
  const runtime = publicText(runtimeModel, 128)?.trim();
  const metadata = {
    ...(configured ? { configuredModel: configured } : {}),
    ...(runtime ? { model: runtime, modelSource: 'runtime' } : configured ? { model: configured, modelSource: 'configured' } : {}),
  };
  if (!details || typeof details !== 'object') return metadata;
  if (runtime) metadata.confirmedModel = runtime;
  for (const key of ['requestedModel', 'configuredReasoningEffort', 'requestedReasoningEffort', 'confirmedReasoningEffort']) {
    const value = publicText(details[key], 128)?.trim();
    if (value) metadata[key] = value;
  }
  const effort = metadata.confirmedReasoningEffort || metadata.requestedReasoningEffort || metadata.configuredReasoningEffort;
  if (effort) {
    metadata.reasoningEffort = effort;
    metadata.reasoningEffortSource = metadata.confirmedReasoningEffort ? 'runtime' : metadata.requestedReasoningEffort ? 'requested' : 'configured';
  } else metadata.reasoningEffortSource = 'client-managed';
  return metadata;
}

export function publicUsage(value) {
  if (!value || typeof value !== 'object') return undefined;
  const usage = Object.fromEntries(USAGE_FIELDS.filter(key => Number.isFinite(value[key]) && value[key] >= 0).map(key => [key, value[key]]));
  return Object.keys(usage).length ? usage : undefined;
}

export function publicChanges(value) {
  if (!Array.isArray(value)) return undefined;
  return value.slice(0, 12).flatMap(change => {
    const path = publicPath(change?.path);
    if (!path) return [];
    const kind = typeof change.kind === 'string' ? change.kind : change.kind?.type;
    const diff = publicText(change.diff, 6000);
    return [{ path, ...(typeof kind === 'string' ? { kind: publicText(kind, 48) } : {}), ...(diff ? { diff } : {}) }];
  });
}

export function emitPublicEvent(callback, value) {
  if (typeof callback !== 'function' || !TYPES.has(value?.type)) return;
  const event = { type: value.type };
  for (const key of ['id', 'sessionId', 'model', 'configuredModel', 'requestedModel', 'confirmedModel',
    'configuredReasoningEffort', 'requestedReasoningEffort', 'confirmedReasoningEffort', 'reasoningEffort', 'status']) {
    const text = publicText(value[key], key === 'id' || key === 'sessionId' ? 256 : 128);
    if (text) event[key] = text;
  }
  if (['runtime', 'configured'].includes(value.modelSource)) event.modelSource = value.modelSource;
  if (['runtime', 'requested', 'configured', 'client-managed'].includes(value.reasoningEffortSource)) event.reasoningEffortSource = value.reasoningEffortSource;
  const text = publicText(value.text);
  if (text !== undefined) event.text = text;
  const path = publicPath(value.path);
  if (path) event.path = path;
  if (typeof value.command === 'string') event.command = privateFile(value.command) ? '（敏感命令内容已隐藏）' : publicText(value.command, 1500);
  const changes = publicChanges(value.changes);
  if (changes) event.changes = changes;
  const usage = publicUsage(value.usage);
  if (usage) event.usage = usage;
  // Observers are best-effort. Their exceptions/rejections cannot alter execution
  // or turn a successfully completed inference into another model request.
  try { Promise.resolve(callback(event)).catch(() => {}); } catch {}
}
