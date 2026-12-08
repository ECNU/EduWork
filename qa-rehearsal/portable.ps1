$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows') { throw 'Disposable hosted Windows runner required' }
$qa = Join-Path $env:RUNNER_TEMP 'transition-qa'
$src = Join-Path $qa 'windows-upgrade-full/EduWork'
$evidence = Join-Path $qa 'evidence'
$version = '0.4.16-dev.20261208.1'
$expected = '4b02304330afddfb24de9e694a7da45c16973756'
New-Item -ItemType Directory -Path $evidence -Force | Out-Null
$old = Join-Path $qa 'EduWork-0.4.15-windows-x64-electron.zip'
& curl.exe -fsSL --retry 3 -o $old 'https://github.com/ECNU/EduWork/releases/download/v0.4.15/EduWork-0.4.15-windows-x64-electron.zip'
if ($LASTEXITCODE -ne 0 -or (Get-FileHash $old).Hash -ne '82b9b1f2f0be4cbb609a0d6fe64dff93900675bf5b70048f6ae273b86ef19f44') { throw 'Old release bytes mismatch' }
$tools = Join-Path $env:GITHUB_WORKSPACE 'qa-rehearsal'
Copy-Item "$tools/extract.py" "$qa/extract.py"
& python "$qa/extract.py" $old "$qa/windows-upgrade-full" "$evidence/old-source.json"
if ($LASTEXITCODE) {throw '0.4.15 original release verification failed'}
Write-Output 'Original 0.4.15 archive extracted and checked'
Copy-Item "$tools/seed-profile.mjs" "$qa/seed-profile.mjs"
Copy-Item "$tools/upgrade-session-fixture.mjs" "$qa/upgrade-session-fixture.mjs"
& node "$qa/seed-profile.mjs"
if ($LASTEXITCODE) {throw 'Could not seed synthetic data'}
$receipt = Get-Content "$qa/bridge/release-receipt.json" -Raw | ConvertFrom-Json
if ($receipt.coreCommit -ne $expected -or $receipt.version -ne $version -or $receipt.asset.name -ne "EduWork-$version-windows-x64-electron.zip") {throw 'Bridge provenance mismatch'}
$zip=Join-Path "$qa/bridge" $receipt.asset.name
if ((Get-Item $zip).Length -ne $receipt.asset.bytes -or (Get-FileHash $zip).Hash -ne $receipt.asset.sha256) {throw 'Bridge digest mismatch'}
$state=Join-Path $src 'data/state/updates'
$download=Join-Path $state "downloads/$version"
New-Item -ItemType Directory -Path $download -Force | Out-Null
$staged=Join-Path $download $receipt.asset.name
New-Item -ItemType HardLink -Path $staged -Target $zip | Out-Null
$pending=Join-Path $state 'pending-update.json'
@{schemaVersion=1;version=$version;channel='development';flavor='offline';zipPath=$staged;sha256=$receipt.asset.sha256;installDir=$src;executableName='EduWork-Electron.exe';restartArgs=@();state='ready';installOnNextStart=$false;targetShell='electron';allowShellMigration=$true;createdAt=[DateTime]::UtcNow.ToString('o')} | ConvertTo-Json | Set-Content -Encoding utf8NoBOM $pending
$env:CHATECNU_UPDATE_HELPER_HEADLESS='1'
$started = Get-Date
$run = Start-Process -FilePath "$qa/original-0415-updater.exe" -ArgumentList @('apply-update','--pending',('"' + $pending + '"'),'--pid','0') -WindowStyle Hidden -PassThru -RedirectStandardError "$evidence/updater.stderr.log" -RedirectStandardOutput "$evidence/updater.stdout.log"
# The updater intentionally leaves the newly launched desktop running. Wait for the updater PID only.
if (!$run.WaitForExit(900000)) {throw 'Original updater process has not exited after its health check window'}
if ($run.ExitCode -ne 0 -or (Test-Path $pending)) {throw "0.4.15 updater did not commit ($($run.ExitCode))"}
$app=Join-Path $src 'EduWork-Electron.exe'
$rows=@(Get-CimInstance Win32_Process -Filter "Name='EduWork-Electron.exe'" | Where-Object { $_.ExecutablePath -eq $app -and $_.CommandLine -match '--update-health-file' -and $_.CommandLine -notmatch '--type=' })
if ($rows.Count -ne 1) {throw 'Did not find the real first automatic relaunch'}
$id=$rows[0].ProcessId
$config=Get-Content "$src/resources/app/eduwork.desktop.json" -Raw | ConvertFrom-Json
if ($config.productVersion -ne $version -or $config.portableMigration -ne $true -or $config.dataLayout -eq 'installed') {throw 'Not a migration-capable portable bridge'}
@{old='0.4.15';bridge=$version;source=$expected;updaterExit=$run.ExitCode;relaunchPID=$id;committed=$true;seconds=((Get-Date)-$started).TotalSeconds;portableMigration=$config.portableMigration} | ConvertTo-Json | Set-Content "$evidence/portable.json"
# Normal WM_CLOSE to the exact disposable bridge process. The synthetic configuration selects Exit.
$desktop=Get-Process -Id $id
for ($i=0;$i -lt 30 -and !$desktop.HasExited;$i++) {
  $desktop.Refresh()
  if ($desktop.MainWindowHandle -ne 0 -and $desktop.CloseMainWindow()) {break}
  Start-Sleep -Seconds 2
}
if (!$desktop.WaitForExit(60000)) {throw 'Bridge did not exit normally'}
