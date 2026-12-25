param(
 [Parameter(Mandatory)][string]$Baseline,
 [Parameter(Mandatory)][string]$Candidate,
 [ValidatePattern('^\d+\.\d+\.\d+$')][string]$BaselineVersion='2.0.0',
 [switch]$FilesOnly,
 [switch]$Fresh
)
$ErrorActionPreference='Stop'
$releaseVersion=(Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot '..\package.json') | ConvertFrom-Json).version
if($Fresh -and !$FilesOnly){throw 'Fresh install verification requires -FilesOnly'}
$testDir=New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('qiyu-validation-'+[guid]::NewGuid()))
$target=Join-Path $testDir.FullName 'QiyuTerminal-Validation'
$marker=Join-Path $target 'qiyu-install.marker'
$registry='HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\QiyuTerminal-Validation'
if((Test-Path -LiteralPath $target) -or (Test-Path -LiteralPath $registry)){throw 'Validation instance already exists'}
function Confirm-QiyuValidationInstall([string]$Base,[string]$Version){
 $setup=Get-Item -LiteralPath (Join-Path $Base "QiyuTerminal-$Version-Setup-x64.exe")
 $sum=Get-Content -LiteralPath (Join-Path $Base 'SHA256SUMS.txt') -Encoding UTF8
 $expected=(Get-FileHash -LiteralPath $setup.FullName -Algorithm SHA256).Hash+'  '+$setup.Name
 if($sum -notcontains $expected){throw 'Checksum mismatch'}
 $copy=Copy-Item -LiteralPath $setup.FullName -Destination $testDir.FullName -PassThru
 $p=Start-Process -FilePath $copy.FullName -ArgumentList @('/S','/VALIDATION') -WindowStyle Hidden -PassThru -Wait
 if($p.ExitCode -ne 0){throw "Install exited $($p.ExitCode)"}
 if((Get-Content -LiteralPath $marker) -ne 'QiyuTerminal-Validation'){throw 'Missing marker'}
 if((Get-Content -LiteralPath (Join-Path $target 'qiyu-validation.version')) -ne $Version){throw 'Invalid installed version'}
 if($Version -eq $BaselineVersion -and $FilesOnly -and !(Test-Path -LiteralPath (Join-Path $Base 'win-unpacked'))){
  Write-Output "Verified baseline $Version checksum, marker and version"
  return
 }
 $source=(Resolve-Path -LiteralPath (Join-Path $Base 'win-unpacked')).Path
 $files=Get-ChildItem -LiteralPath $source -File -Recurse
 foreach($f in $files){
  $dest=Join-Path $target $f.FullName.Substring($source.Length+1)
  if((Get-FileHash -LiteralPath $dest).Hash -ne (Get-FileHash -LiteralPath $f.FullName).Hash){throw 'Installed content mismatch'}
 }
 if($Version -eq $releaseVersion){
  $obsolete=Get-Content -Raw -LiteralPath (Join-Path $Base 'retired-modules.json') | ConvertFrom-Json
  foreach($key in $obsolete.PSObject.Properties.Name){if(Test-Path -LiteralPath (Join-Path $target $key)){throw 'Retired code still present'}}
  Write-Output 'Retired program modules verified'
  $expectedFiles=@('qiyu-install.marker','qiyu-validation.version','Uninstall.exe')+@($files | ForEach-Object {$_.FullName.Substring($source.Length+1)})
  $extra=@(Get-ChildItem -LiteralPath $target -File -Recurse -Force | Where-Object { $_.FullName.Substring($target.Length+1) -notin $expectedFiles })
  if($extra.Count){throw "Unexpected installed files: $($extra.Count)"}
 }
 Write-Output "Verified $Version, $($files.Count) files"
}
if(!$Fresh){Confirm-QiyuValidationInstall $Baseline $BaselineVersion}
$data=(New-Item -ItemType Directory -Path (Join-Path $testDir.FullName 'test-data')).FullName
if($FilesOnly){
 $sentinel=Join-Path $data 'sample.txt'
 [IO.File]::WriteAllText($sentinel,'untouched')
 Confirm-QiyuValidationInstall $Candidate $releaseVersion
 if([IO.File]::ReadAllText($sentinel) -ne 'untouched'){throw 'Test-data marker changed'}
 Write-Output 'Isolated file check only. No desktop application launched.'
 return
}
node tools/check-clean.mjs $target installed (Join-Path $Baseline 'installed-evidence') $data
if($LASTEXITCODE -ne 0){throw 'Baseline app failed'}
Confirm-QiyuValidationInstall $Candidate $releaseVersion
node tools/check-clean.mjs $target installed (Join-Path $Candidate 'installed-evidence') $data resume
if($LASTEXITCODE -ne 0){throw 'Installed app failed'}
if((Get-Content -LiteralPath $marker) -ne 'QiyuTerminal-Validation' -or (Get-Item -LiteralPath $target).Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)){throw 'Unknown target'}
$p=Start-Process -FilePath (Join-Path $target 'Uninstall.exe') -ArgumentList '/S' -WindowStyle Hidden -PassThru -Wait
if($p.ExitCode -ne 0 -or (Test-Path -LiteralPath $registry) -or (Test-Path -LiteralPath (Join-Path $target 'QiyuTerminal.exe'))){throw 'Uninstall incomplete'}
if(!(Test-Path -LiteralPath (Join-Path $data 'QiyuTerminal\Data\.local\qiyu-host\registry.sqlite'))){throw 'Data removed'}
Write-Output 'Uninstall verified'

