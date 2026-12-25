import { publicText } from './providers/telemetry.mjs';

const fields = ['model', 'configuredModel', 'requestedModel', 'confirmedModel',
  'configuredReasoningEffort', 'requestedReasoningEffort', 'confirmedReasoningEffort', 'reasoningEffort'];

/** Freeze display evidence for this reply, independently of later agent/session state. */
export function replyMetadata(result = {}, provenance = {}) {
  const metadata = {};
  if(Array.isArray(result.attachments))metadata.attachments=structuredClone(result.attachments.slice(0,4));
  if(result.mediaOnly===true)metadata.mediaOnly=true;
  for (const field of fields) {
    const value = publicText(result[field], 128)?.trim();
    if (value) metadata[field] = value;
  }
  if (['runtime', 'configured'].includes(result.modelSource)) metadata.modelSource = result.modelSource;
  if (['runtime', 'requested', 'configured', 'client-managed'].includes(result.reasoningEffortSource)) metadata.reasoningEffortSource = result.reasoningEffortSource;
  if (Array.isArray(result.attachmentReadStates)) metadata.attachmentReadStates = result.attachmentReadStates.slice(0, 64).map(state => ({
    id: publicText(state.id, 200), type: publicText(state.type, 32),
    status: ['submitted', 'unread', 'failed'].includes(state.status) ? state.status : 'unread',
    detail: publicText(state.detail, 500),
  }));
  return { ...metadata, provenance: structuredClone({ ...provenance, ...metadata }) };
}
