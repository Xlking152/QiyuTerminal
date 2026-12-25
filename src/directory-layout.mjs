import path from 'node:path';

/** The managed application may move; project artifacts keep their original root. */
export function workspaceRoot(appRoot) {
  const root = path.resolve(appRoot);
  return path.join(path.basename(root) === '聊天工具' ? path.dirname(root) : root, 'workspace');
}
