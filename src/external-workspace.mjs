import fs from 'node:fs';
import path from 'node:path';
import { workspaceRoot } from './directory-layout.mjs';
import { containedPlainPath } from './backup-service.mjs';
import { protectPrivatePathSync } from './private-files.mjs';

/** Stable per-group artifacts; independent of the currently selected main project. */
export function externalGroupWorkspace(appRoot, groupId) {
  const id = String(groupId || '');
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw new Error('外群工作目录需要有效群号。');
  return path.join(workspaceRoot(appRoot), '外群', id);
}

/** Called only after owner configuration or an explicit per-task grant. */
export function prepareExternalGroupWorkspace(appRoot, groupId) {
  const root = workspaceRoot(appRoot), target = externalGroupWorkspace(appRoot, groupId);
  const parent = containedPlainPath(root, path.dirname(target));
  containedPlainPath(root, target);
  fs.mkdirSync(parent, { recursive: true });
  containedPlainPath(root, parent);
  protectPrivatePathSync(parent);
  fs.mkdirSync(target, { recursive: true });
  containedPlainPath(root, target);
  if (!fs.statSync(target).isDirectory()) throw new Error('该群的默认工作路径不是文件夹。');
  protectPrivatePathSync(target);
  return fs.realpathSync(target);
}

export function resolveExternalGroupWorkspace(appRoot, groupId, workspace) {
  if (workspace != null && typeof workspace !== 'string') throw new Error('工作目录必须是本机绝对路径。');
  const selected = workspace?.trim() || '';
  const managed = externalGroupWorkspace(appRoot, groupId);
  const same = value => process.platform === 'win32' ? value.toLowerCase() : value;
  if (!selected || path.isAbsolute(selected) && same(path.resolve(selected)) === same(managed)) {
    return prepareExternalGroupWorkspace(appRoot, groupId);
  }
  if (!path.isAbsolute(selected)) throw new Error('自定义工作目录必须是本机绝对路径。');
  const directory = fs.realpathSync(selected);
  if (!fs.statSync(directory).isDirectory()) throw new Error('自定义工作目录不存在。');
  return directory;
}
