import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { writePrivateFileSync } from '../src/private-files.mjs';

function assertPrivateFile(file) {
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    return;
  }
  // Inspect the real Windows DACL through .NET without depending on PowerShell
  // module discovery, and never return account names or SIDs in test output.
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$taskFile = [Environment]::GetEnvironmentVariable('AICHATROOM_TEST_PRIVATE_FILE')
$taskAcl = [IO.File]::GetAccessControl($taskFile)
$taskIdentity = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$taskRules = @($taskAcl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
$taskCurrentCount = 0
$taskSystemCount = 0
$taskUnknownCount = 0
$taskExplicitAllows = $true
$taskFullControl = $true
foreach ($taskRule in $taskRules) {
  if ($taskRule.IdentityReference.Value -eq $taskIdentity) { $taskCurrentCount++ }
  elseif ($taskRule.IdentityReference.Value -eq 'S-1-5-18') { $taskSystemCount++ }
  else { $taskUnknownCount++ }
  if ($taskRule.IsInherited -or $taskRule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) { $taskExplicitAllows = $false }
  if (($taskRule.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -ne [Security.AccessControl.FileSystemRights]::FullControl) { $taskFullControl = $false }
}
$taskResult = '{"protected":' + $taskAcl.AreAccessRulesProtected.ToString().ToLowerInvariant() + ',"currentCount":' + $taskCurrentCount + ',"systemCount":' + $taskSystemCount + ',"unknownCount":' + $taskUnknownCount + ',"explicitAllows":' + $taskExplicitAllows.ToString().ToLowerInvariant() + ',"fullControl":' + $taskFullControl.ToString().ToLowerInvariant() + '}'
[Console]::WriteLine($taskResult)
`;
  let report;
  try {
    report = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, AICHATROOM_TEST_PRIVATE_FILE: file },
      encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000,
    }));
  } catch {
    assert.fail('Unable to inspect the private file Windows ACL.');
  }
  assert.deepEqual(report, { protected: true, currentCount: 1, systemCount: 1,
    unknownCount: 0, explicitAllows: true, fullControl: true });
}

test('private atomic writes retain restricted permissions when creating and replacing a file', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aichatroom-private-files-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const file = path.join(directory, 'private-config.json');
  for (const content of ['{"value":"first"}\n', '{"value":"replacement"}\n']) {
    writePrivateFileSync(file, content);
    assert.equal(fs.readFileSync(file, 'utf8'), content);
    assert.deepEqual(fs.readdirSync(directory), ['private-config.json']);
    assertPrivateFile(file);
  }
});
