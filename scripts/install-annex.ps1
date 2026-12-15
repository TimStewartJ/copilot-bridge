param([ValidateSet('install','stage','rollback','startup')] [string] $Action = 'install')
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = if ($env:ANNEX_HOME) { $env:ANNEX_HOME } else { Join-Path $HOME '.bridge-annex' }
$root = [IO.Path]::GetFullPath($root)
$wrapper = Join-Path $root 'annex.ps1'
$current = Join-Path $root 'current'
$previous = Join-Path $root 'previous'
$release = '__RELEASE__'
if ($Action -eq 'startup') {
  if (!(Test-Path -LiteralPath "$root\pairing.json") -or !(Test-Path -LiteralPath $wrapper)) { throw 'Pair the worker first.' }
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  $task = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument "-NoProfile -WindowStyle Hidden -File `"$wrapper`" start"
  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  $name = 'Bridge Annex ' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  Register-ScheduledTask -TaskName $name -Action $task -Settings $settings -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $user) -Principal (New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited) -Force | Out-Null
  Start-ScheduledTask -TaskName $name
  return
}
if ($Action -eq 'rollback') {
  $release = (Get-Content -LiteralPath $previous -Raw).Trim()
}
if ($release -cnotmatch '^[a-f0-9]{64}$') { throw 'Invalid release.' }
$destination = Join-Path $root "releases\$release"
if ($Action -eq 'rollback' -and !(Test-Path -LiteralPath $destination -PathType Container)) { throw 'No previous release.' }
$tmp = Join-Path $root ([guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $tmp | Out-Null
function Check-Hash ($file, $expected) {
  if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $expected) { throw "Checksum mismatch: $file" }
}
function Fetch-Zip ($uri, $expected, $dir) {
  Invoke-WebRequest -UseBasicParsing -Uri $uri -OutFile "$tmp\input.zip"
  Check-Hash "$tmp\input.zip" $expected
  & "$env:SystemRoot\System32\tar.exe" -xf "$tmp\input.zip" -C $dir
  if ($LASTEXITCODE) { throw 'Could not unpack runtime.' }
}
$oldPath = $env:PATH
try {
  if (!(Test-Path -LiteralPath $destination)) {
    switch ($env:PROCESSOR_ARCHITECTURE) {
      AMD64 {
        $arch = 'x64'
        $nodeHash = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
        $psHash = '8f4c3878c8da9a5a599c23294fd585ab3c4269a4ec140cf18b7904cdca132a48'
      }
      ARM64 {
        $arch = 'arm64'
        $nodeHash = 'e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f'
        $psHash = 'b0717912547d5ec7c1cf02ab61543fe1034ac6d1e91a4bba96d317cab5b9fe42'
      }
      default { throw 'Use 64-bit Windows PowerShell or pwsh.' }
    }
    $slot = Join-Path $tmp 'release'
    New-Item -ItemType Directory -Path $slot | Out-Null
    Fetch-Zip "https://nodejs.org/dist/v24.24.0/node-v24.24.0-win-$arch.zip" $nodeHash $slot
    Rename-Item -LiteralPath "$slot\node-v24.24.0-win-$arch" -NewName 'node'
    $pwsh = Get-Command pwsh.exe -CommandType Application -ErrorAction SilentlyContinue
    if (!$pwsh -or $pwsh.Path -match '\\releases\\[a-f0-9]{64}\\pwsh\\pwsh\.exe$') {
      New-Item -ItemType Directory -Path "$slot\pwsh" | Out-Null
      Fetch-Zip "https://github.com/PowerShell/PowerShell/releases/download/v7.7.1/PowerShell-7.7.1-win-$arch.zip" $psHash "$slot\pwsh"
    }
    [IO.File]::WriteAllBytes("$tmp\worker.tgz", [Convert]::FromBase64String('__PAYLOAD__'))
    Check-Hash "$tmp\worker.tgz" '__HASH__'
    & "$env:SystemRoot\System32\tar.exe" -xzf "$tmp\worker.tgz" -C $slot
    if ($LASTEXITCODE) { throw 'Could not unpack worker.' }
    $env:PATH = "$slot\node;$slot\pwsh;$oldPath"
    & "$slot\node\node.exe" "$slot\node\node_modules\npm\bin\npm-cli.js" ci --prefix "$slot\package" --ignore-scripts --omit=dev --include=optional --no-audit --no-fund
    if ($LASTEXITCODE) { throw 'Dependency installation failed.' }
    & "$slot\node\node.exe" "$slot\package\worker.mjs" check
    if ($LASTEXITCODE) { throw 'Worker check failed.' }
    [IO.Directory]::CreateDirectory("$root\releases") | Out-Null
    if ($Action -eq 'stage') { [IO.File]::WriteAllText("$slot\.automatic", $release) }
    [IO.Directory]::Move($slot, $destination)
  } elseif ($Action -eq 'stage') {
    $env:PATH = "$destination\node;$destination\pwsh;$oldPath"
    & "$destination\node\node.exe" "$destination\package\worker.mjs" check
    if ($LASTEXITCODE) { throw 'Worker check failed.' }
  }
  if ($Action -eq 'stage') { return }
  @'
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$oldPath = $env:PATH
$oldHome = $env:ANNEX_HOME
$oldSupervisor = $env:ANNEX_SUPERVISOR
$oldTrial = $env:ANNEX_TRIAL
$start = $args.Count -gt 0 -and $args[0] -ceq 'start'
$pointer = 'current'
try {
  $env:ANNEX_HOME = $PSScriptRoot
  $env:ANNEX_SUPERVISOR = if ($start) { '1' } else { $null }
  while ($true) {
    $release = (Get-Content -LiteralPath "$PSScriptRoot\$pointer" -Raw).TrimEnd([char[]]"`r`n")
    if ($release -cnotmatch '^[a-f0-9]{64}$') { throw "Invalid $pointer release." }
    $slot = "$PSScriptRoot\releases\$release"
    $env:PATH = "$slot\node;$slot\pwsh;$oldPath"
    $env:ANNEX_TRIAL = if ($pointer -eq 'update-target') { '1' } else { $null }
    & "$slot\node\node.exe" "$slot\package\worker.mjs" @args
    if ($start -and $LASTEXITCODE -eq 75) { $pointer = 'update-target' }
    elseif ($pointer -eq 'update-target' -and $LASTEXITCODE -eq 76) { $pointer = 'current' }
    else { exit $LASTEXITCODE }
  }
} finally {
  $env:PATH = $oldPath
  $env:ANNEX_HOME = $oldHome
  $env:ANNEX_SUPERVISOR = $oldSupervisor
  $env:ANNEX_TRIAL = $oldTrial
}
'@ | Set-Content -Encoding ASCII -LiteralPath "$tmp\annex.ps1"
  Move-Item -LiteralPath "$tmp\annex.ps1" -Destination $wrapper -Force
  if ($Action -eq 'rollback') { [IO.File]::WriteAllText("$root\manual-updates", '') }
  [IO.File]::WriteAllText("$tmp\current", $release)
  if (!(Test-Path -LiteralPath $current)) { [IO.File]::Move("$tmp\current", $current) }
  elseif ((Get-Content -LiteralPath $current -Raw).Trim() -ne $release) { [IO.File]::Replace("$tmp\current", $current, $previous) }
  if ($Action -eq 'rollback') {
    Write-Output 'Automatic updates are paused until you run the installer again.'
  } else {
    [IO.File]::Delete("$destination\.automatic")
    [IO.File]::Delete("$root\update-target")
    [IO.File]::Delete("$root\trial-pending")
    [IO.File]::Delete("$root\manual-updates")
    Write-Output 'On startup or reconnect, this worker automatically installs and runs updates from its paired Bridge.'
  }
  Write-Output "Installed $wrapper. Restart a running worker to switch versions."
  if (!(Test-Path -LiteralPath "$root\pairing.json")) {
    Write-Output 'Run annex.ps1 login, annex.ps1 pair <private-url> "Device name", then annex.ps1 start.'
  }
} finally {
  $env:PATH = $oldPath
  Remove-Item -LiteralPath $tmp -Recurse -Force
}
