$ErrorActionPreference="Stop"
Set-Location (Split-Path $PSScriptRoot -Parent)
$proof=(Resolve-Path ../.qiyu-restore-check).Path
$env:QQ_TERMINAL_NO_PREWARM='1'
$run=New-Item -ItemType Directory -Path (Join-Path $proof ('suite-rerun-'+[Guid]::NewGuid().ToString('N').Substring(0,6)));
$env:USERPROFILE=$env:HOME=$env:TEMP=$env:TMP=$env:LOCALAPPDATA=$env:APPDATA=(New-Item -ItemType Directory -Path (Join-Path $run.FullName 'tmp')).FullName;
$env:CODEX_HOME=Join-Path $env:TEMP 'codex';
$env:DSH_HOME=Join-Path $env:TEMP 'dsh';
$env:CI='1';
$null=New-Item -ItemType Directory -Path (Join-Path $run.FullName '.qiyu-restore-check');
$pkg=New-Item -ItemType Directory -Path (Join-Path $run.FullName 'app');
foreach($f in @('src','test','tools','docs','examples','package.json','package-lock.json','.env.example')){Copy-Item -LiteralPath $f -Destination $pkg.FullName -Recurse};
 $modules=New-Item -ItemType Directory -Path (Join-Path $pkg.FullName 'node_modules');
Copy-Item -LiteralPath 'node_modules/ws' -Destination $modules.FullName -Recurse;
$three=New-Item -ItemType Directory -Path (Join-Path $modules.FullName 'three/build') -Force;
Copy-Item -LiteralPath 'node_modules/three/build/three.module.js','node_modules/three/build/three.core.js' -Destination $three.FullName;
Set-Location $pkg.FullName;
 $tests=Get-ChildItem -Path test -Filter '*.test.mjs' |Where-Object {!(Select-String -LiteralPath $_.FullName -Pattern 'spawn\(desktopRuntime\(' -Quiet)};
if(-not $tests){throw 'empty'};
$run.Name;
$tests.Count;
node --test --test-concurrency=2 --test-timeout=120000 $tests.FullName *> "$($run.FullName)/rerun.txt";
 Get-Content "$($run.FullName)/rerun.txt" | Select-String -Pattern '^(ℹ (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) |# (tests|pass|fail|skip))'|Select-Object -First 9
exit $LASTEXITCODE
