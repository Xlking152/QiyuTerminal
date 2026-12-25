import { publicText, publicPath, emitPublicEvent } from './telemetry.mjs';

export const APPROVAL_REVIEW_BLOCKED = '审批信息不完整或含隐藏内容，本次操作已拒绝；请拆分操作并提供完整、可公开核对的说明。';
const KINDS = new Set(['command', 'file', 'permissions', 'network']);
const hidden = /已截断|已隐藏|敏感命令内容|\[已省略\]|[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u;
const visible = (value, limit, required = false) => {
  if (value === undefined || value === null) return !required;
  return typeof value === 'string' && (!required || Boolean(value.trim())) && value.length <= limit &&
    !hidden.test(value) && publicText(value, limit) === value;
};

/** Unknown or clipped permission scopes must never receive the native grant. */
export function permissionReviewComplete(value) {
  if (value === undefined || value === null) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['network', 'fileSystem'].includes(key))) return false;
  if (value.network !== undefined) {
    const network = value.network;
    if (!network || typeof network !== 'object' || Array.isArray(network) || Object.keys(network).some(key => key !== 'enabled') || typeof network.enabled !== 'boolean') return false;
  }
  if (value.fileSystem !== undefined) {
    const files = value.fileSystem;
    if (!files || typeof files !== 'object' || Array.isArray(files) || Object.keys(files).some(key => !['read', 'write'].includes(key))) return false;
    for (const key of ['read', 'write']) if (files[key] !== undefined && (!Array.isArray(files[key]) || files[key].some(item => !visible(item, 1024, true) || publicPath(item) !== item))) return false;
  }
  return true;
}

/** Inspect raw data before public display drops, hides or truncates any of it. */
export function approvalReview(input = {}, { strict = false } = {}) {
  const kind = input.kind;
  let complete = input.reviewComplete !== false && (!strict || KINDS.has(kind));
  let command;
  if (typeof input.command === 'string') emitPublicEvent(event => { command = event.command; }, { type: 'command', command: input.command });
  complete &&= visible(input.command, 1500, kind === 'command') && (input.command == null || command === input.command);
  complete &&= visible(input.summary, 4000, true) && visible(input.reason, 1500);
  complete &&= input.cwd == null || visible(input.cwd, 1024, true) && publicPath(input.cwd) === input.cwd;
  const rawPaths = input.paths ?? [];
  const pathsValid = Array.isArray(rawPaths) && rawPaths.every(item => visible(item, 1024, true) && publicPath(item) === item);
  const paths = Array.isArray(rawPaths) ? [...new Set(rawPaths.map(publicPath).filter(Boolean))].slice(0, 12) : [];
  complete &&= pathsValid && new Set(rawPaths).size <= 12;
  if (kind === 'file') complete &&= paths.length > 0;
  // Legacy in-process callers may provide a full generic summary. Native
  // providers use strict mode and must expose the actual requested scope.
  if (strict && kind === 'permissions') complete &&= paths.length > 0 || /权限范围：网络访问/.test(input.summary || '');
  const summary = complete ? input.summary : APPROVAL_REVIEW_BLOCKED;
  return { summary, command, cwd: publicPath(input.cwd), paths, reviewComplete: Boolean(complete),
    ...(!complete ? { reviewBlockedReason: APPROVAL_REVIEW_BLOCKED } : {}) };
}
