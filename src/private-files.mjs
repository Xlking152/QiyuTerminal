import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

/** Windows ignores POSIX mode bits: restrict secrets to this user and SYSTEM. */
export function protectPrivatePathSync(file) {
  return protectPrivatePathsSync([file]);
}
export function protectPrivatePathsSync(paths) {
  if(!paths.length)return;
  const files=paths.map(file=>path.resolve(file));
  if(process.platform!=='win32'){
    for(const file of files)fs.chmodSync(file,fs.statSync(file).isDirectory()?0o700:0o600);
    return;
  }
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$taskPaths = ConvertFrom-Json -InputObject ([Environment]::GetEnvironmentVariable('AICHATROOM_PRIVATE_PATHS'))
$taskIdentity = [Security.Principal.WindowsIdentity]::GetCurrent().User
$taskSystem = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
foreach ($taskPrivatePath in $taskPaths) {
$taskIsDirectory = [IO.Directory]::Exists($taskPrivatePath)
$taskAcl = if ($taskIsDirectory) { [IO.Directory]::GetAccessControl($taskPrivatePath) } else { [IO.File]::GetAccessControl($taskPrivatePath) }
$taskAcl.SetAccessRuleProtection($true, $false)
foreach ($taskRule in @($taskAcl.Access)) { [void]$taskAcl.RemoveAccessRuleSpecific($taskRule) }
foreach ($taskSid in @($taskIdentity, $taskSystem)) {
  if ($taskIsDirectory) {
    $taskRule = New-Object Security.AccessControl.FileSystemAccessRule($taskSid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
  } else {
    $taskRule = New-Object Security.AccessControl.FileSystemAccessRule($taskSid, 'FullControl', 'Allow')
  }
  [void]$taskAcl.AddAccessRule($taskRule)
}
if ($taskIsDirectory) { [IO.Directory]::SetAccessControl($taskPrivatePath, $taskAcl) } else { [IO.File]::SetAccessControl($taskPrivatePath, $taskAcl) }
}
`;
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, AICHATROOM_PRIVATE_PATHS: JSON.stringify(files) }, windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'], timeout: 15_000,
    });
  } catch { throw new Error('无法限制本机私有文件权限，已停止保存敏感配置。'); }
}

/** Protect the empty staging file before putting any secret bytes into it. */
export function writePrivateFileSync(file, content) {
  const target = path.resolve(file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.private-${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, '', { mode: 0o600, flag: 'wx' });
    protectPrivatePathSync(temporary);
    fs.writeFileSync(temporary, content);
    fs.renameSync(temporary, target);
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}
